use super::{
    AppState,
    artifacts::{ArtifactDto, BASE},
    error::ApiError,
    releases::ids,
};
use crate::{
    domain::artifact::UploadMetadata,
    services::{
        chunked_uploads::{UploadInput, UploadPart},
        error::ServiceError,
        sessions::Identity,
    },
};
use axum::{
    Extension, Json, Router,
    extract::{
        DefaultBodyLimit, Path, Query, Request,
        rejection::{JsonRejection, PathRejection, QueryRejection},
    },
    http::{StatusCode, header},
    routing::{post, put},
};
use base64::{Engine, engine::general_purpose::STANDARD};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use std::time::Duration;

pub(super) fn router(state: &AppState) -> Router<AppState> {
    let uploads = format!("{BASE}/uploads");
    let item = format!("{uploads}/{{upload}}");
    Router::new()
        .route(&uploads, post(start))
        .layer(DefaultBodyLimit::max(
            (64 * 1024).min(state.storage_config.max_request_bytes),
        ))
        .route(&item, put(part).delete(cancel))
        .route(&format!("{item}/complete"), post(finish))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Start {
    filename: String,
    size_bytes: u64,
    target: String,
    file_type: Option<String>,
    distribution_role: Option<String>,
    signature: Option<String>,
    standalone_signature: Option<String>,
}
#[derive(Serialize)]
struct Started {
    id: String,
}

async fn start(
    Extension(state): Extension<AppState>,
    Extension(actor): Extension<Identity>,
    path: Result<Path<[String; 2]>, PathRejection>,
    data: Result<Json<Start>, JsonRejection>,
) -> Result<(StatusCode, Json<Started>), ApiError> {
    let [app, release] = ids(path)?;
    let Json(data) = data.map_err(|error| {
        if error.status() == StatusCode::PAYLOAD_TOO_LARGE {
            ApiError::PayloadTooLarge
        } else {
            ApiError::InvalidArtifact
        }
    })?;
    let input = UploadInput {
        metadata: UploadMetadata {
            filename: data.filename,
            target: data.target,
            file_type: data.file_type,
            distribution_role: data.distribution_role,
        },
        size_bytes: data.size_bytes,
        signature: data.signature,
        standalone_signature: data.standalone_signature,
    };
    let id = state
        .chunked_uploads
        .start(&actor, &app, &release, input)
        .await?;
    Ok((StatusCode::CREATED, Json(Started { id })))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Offset {
    offset: u64,
}
#[derive(Serialize)]
struct Acknowledged {
    received_bytes: u64,
}

async fn part(
    Extension(state): Extension<AppState>,
    Extension(actor): Extension<Identity>,
    path: Result<Path<[String; 3]>, PathRejection>,
    query: Result<Query<Offset>, QueryRejection>,
    request: Request,
) -> Result<Json<Acknowledged>, ApiError> {
    let [app, release, id] = ids(path)?;
    let Query(Offset { offset }) = query.map_err(|_| ApiError::InvalidArtifact)?;
    let limit = state.chunked_uploads.part_bytes();
    let idle = Duration::from_secs(state.storage_config.upload_idle_seconds);
    let received_bytes = state
        .chunked_uploads
        .part(
            &actor,
            &app,
            &release,
            &id,
            offset,
            read_part(request, limit, idle),
        )
        .await?;
    Ok(Json(Acknowledged { received_bytes }))
}

async fn read_part(
    request: Request,
    limit: usize,
    idle: Duration,
) -> Result<UploadPart, ServiceError> {
    let expected_digest = request
        .headers()
        .get("content-digest")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("sha-256=:")?.strip_suffix(':'))
        .filter(|v| v.len() == 44)
        .and_then(|v| STANDARD.decode(v).ok())
        .and_then(|v| v.try_into().ok())
        .ok_or(ServiceError::InvalidArtifact)?;
    let length = request
        .headers()
        .get(header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse::<usize>().ok())
        .unwrap_or(0);
    if length > limit {
        return Err(ServiceError::PayloadTooLarge);
    }
    let mut body = request.into_body().into_data_stream();
    let mut part = Vec::with_capacity(length);
    while let Some(chunk) = tokio::time::timeout(idle, body.next())
        .await
        .map_err(|_| ServiceError::UploadTimeout)?
    {
        let chunk = chunk.map_err(|_| ServiceError::InvalidArtifact)?;
        if chunk.len() > limit - part.len() {
            return Err(ServiceError::PayloadTooLarge);
        }
        part.extend_from_slice(&chunk);
    }
    Ok(UploadPart {
        bytes: part,
        expected_digest,
    })
}

async fn finish(
    Extension(state): Extension<AppState>,
    Extension(actor): Extension<Identity>,
    path: Result<Path<[String; 3]>, PathRejection>,
) -> Result<Json<ArtifactDto>, ApiError> {
    let [app, release, id] = ids(path)?;
    Ok(Json(
        state
            .chunked_uploads
            .finish(&actor, &app, &release, &id)
            .await?
            .into(),
    ))
}

async fn cancel(
    Extension(state): Extension<AppState>,
    Extension(actor): Extension<Identity>,
    path: Result<Path<[String; 3]>, PathRejection>,
) -> Result<StatusCode, ApiError> {
    let [app, release, id] = ids(path)?;
    state
        .chunked_uploads
        .cancel(&actor, &app, &release, &id)
        .await?;
    Ok(StatusCode::NO_CONTENT)
}
