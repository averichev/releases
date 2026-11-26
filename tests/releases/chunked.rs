use super::*;
use base64::{Engine, engine::general_purpose::STANDARD};
use sha2::{Digest, Sha256};

fn metadata(size: u64) -> Value {
    json!({"filename":"package.dmg", "target":"darwin-universal","distribution_role":"installer","size_bytes":size})
}

async fn start(app: &TestApp, metadata: Value) -> (String, String) {
    let uploads = format!("{}/uploads", app.artifacts());
    let result = app.call("POST", &uploads, metadata, 201).await;
    let id = result["id"].as_str().unwrap().to_owned();
    (format!("{uploads}/{id}"), id)
}

async fn part(
    app: &TestApp,
    path: &str,
    offset: u64,
    bytes: &[u8],
    signed_bytes: &[u8],
) -> Response {
    stream_part(app, path, offset, Body::from(bytes.to_vec()), signed_bytes).await
}

async fn stream_part(
    app: &TestApp,
    path: &str,
    offset: u64,
    body: Body,
    signed_bytes: &[u8],
) -> Response {
    app.router
        .clone()
        .oneshot(
            Request::builder()
                .method("PUT")
                .uri(format!("{path}?offset={offset}"))
                .header("content-type", "application/octet-stream")
                .header(
                    "content-digest",
                    format!(
                        "sha-256=:{}:",
                        STANDARD.encode(Sha256::digest(signed_bytes))
                    ),
                )
                .header("origin", &app.config.auth.public_origin)
                .header("x-veruna-request", "1")
                .header("cookie", format!("veruna_session={}", app.token))
                .header("x-csrf-token", secrets::csrf(&app.token))
                .body(body)
                .unwrap(),
        )
        .await
        .unwrap()
}

#[tokio::test]
async fn checked_parts_can_be_retried_and_finalize_exactly_once() {
    let app = TestApp::new().await;
    let uploads = format!("{}/uploads", app.artifacts());
    app.call("POST", &uploads, metadata(0), 422).await;
    app.call("POST", &uploads, metadata(1025), 413).await;
    let (path, id) = start(&app, metadata(6)).await;
    let finish = format!("{path}/complete");
    let interrupted = futures_util::stream::iter([
        Ok(Bytes::from_static(b"ab")),
        Err(std::io::Error::other("connection lost during part")),
    ]);
    assert_eq!(
        stream_part(&app, &path, 0, Body::from_stream(interrupted), b"abc")
            .await
            .status(),
        422
    );
    let corrupt = part(&app, &path, 0, b"bad", b"abc").await;
    assert_eq!(corrupt.status(), 422);
    assert_eq!(
        json_body(corrupt).await["error"]["code"],
        "upload_checksum_mismatch"
    );
    assert_eq!(part(&app, &path, 3, b"def", b"def").await.status(), 409);
    assert_eq!(
        part(&app, &path, 0, b"too many", b"too many")
            .await
            .status(),
        409
    );
    assert_eq!(
        part(&app, &path, 0, &vec![0; 9000], b"").await.status(),
        413
    );
    for _ in 0..2 {
        let response = part(&app, &path, 0, b"abc", b"abc").await;
        assert_eq!(response.status(), 200);
        assert_eq!(json_body(response).await["received_bytes"], 3);
    }
    assert_eq!(part(&app, &path, 0, b"xyz", b"xyz").await.status(), 409);
    app.call("POST", &finish, json!({}), 409).await;
    assert_eq!(
        app.call("GET", &app.artifacts(), Value::Null, 200).await,
        json!([])
    );
    assert_eq!(
        json_body(part(&app, &path, 3, b"def", b"def").await).await["received_bytes"],
        6
    );
    let (a, b) = tokio::join!(
        app.call("POST", &finish, json!({}), 200),
        app.call("POST", &finish, json!({}), 200)
    );
    assert_eq!(a, b);
    assert_eq!(a["id"], id);
    assert_eq!(a["sha256"], format!("{:x}", Sha256::digest(b"abcdef")));
    assert_eq!(a["size_bytes"], 6);
    assert_eq!(a["target"], "darwin-universal");
    app.call("DELETE", &path, Value::Null, 204).await;
    assert_eq!(
        app.call("GET", &app.artifacts(), Value::Null, 200).await,
        json!([a])
    );
}

#[tokio::test]
async fn every_transfer_route_requires_admin_session_and_csrf_and_checks_ownership() {
    let app = TestApp::new().await;
    let operator = app.operator().await;
    let other_session = app
        .state
        .authentication
        .login("owner", "test-password-123".into(), None)
        .await
        .unwrap()
        .token;
    let (item, _) = start(&app, metadata(3)).await;
    let uploads = format!("{}/uploads", app.artifacts());
    for (method, path) in [
        ("POST", uploads),
        ("PUT", format!("{item}?offset=0")),
        ("POST", format!("{item}/complete")),
        ("DELETE", item.clone()),
    ] {
        for (token, csrf, status) in [
            (None, false, 401),
            (Some(&operator[..]), true, 403),
            (Some(&app.token[..]), false, 403),
        ] {
            assert_eq!(
                app.request(
                    method,
                    &path,
                    Body::empty(),
                    "application/json",
                    token,
                    csrf
                )
                .await
                .status(),
                status
            );
        }
        if path.contains(&item) {
            assert_eq!(
                app.request(
                    method,
                    &path,
                    Body::empty(),
                    "application/json",
                    Some(&other_session),
                    true
                )
                .await
                .status(),
                404
            );
            let foreign = path.replace(&app.app, &uuid::Uuid::new_v4().to_string());
            assert_eq!(
                app.request(
                    method,
                    &foreign,
                    Body::empty(),
                    "application/json",
                    Some(&app.token),
                    true
                )
                .await
                .status(),
                404
            );
        }
    }
    assert_eq!(part(&app, &item, 0, b"abc", b"abc").await.status(), 200);
    app.state.sessions.logout(&app.actor).await.unwrap();
    assert_eq!(
        app.request(
            "POST",
            &format!("{item}/complete"),
            Body::empty(),
            "application/json",
            Some(&app.token),
            true
        )
        .await
        .status(),
        401
    );
    assert!(
        app.state
            .artifacts
            .list(&app.app, &app.release)
            .await
            .unwrap()
            .is_empty()
    );
}

#[tokio::test]
async fn full_size_parts_and_signature_checks_use_the_existing_artifact_pipeline() {
    let unit = 1024 * 1024;
    let app = TestApp::with_upload_limits((2 * unit) as u64, 3 * unit).await;
    let options = app
        .call("GET", "/api/v1/admin/artifact-options", Value::Null, 200)
        .await;
    assert_eq!(options["upload_chunk_bytes"], unit);
    let (path, _) = start(&app, metadata((unit + 1) as u64)).await;
    let data = vec![13; unit];
    assert_eq!(part(&app, &path, 0, &data, &data).await.status(), 200);
    assert_eq!(
        part(&app, &path, unit as u64, b"x", b"x").await.status(),
        200
    );
    let stored = app
        .call("POST", &format!("{path}/complete"), json!({}), 200)
        .await;
    let hash = Sha256::new()
        .chain_update(&data)
        .chain_update(b"x")
        .finalize();
    assert_eq!(stored["sha256"], format!("{hash:x}"));

    let mut signed = json!({"filename":"program","target":"linux-x86_64","distribution_role":"executable","size_bytes":3,"standalone_signature":"a.b.c"});
    let uploads = format!("{}/uploads", app.artifacts());
    let (signed_path, _) = start(&app, signed.clone()).await;
    assert_eq!(
        part(&app, &signed_path, 0, b"bin", b"bin").await.status(),
        200
    );
    let invalid = app
        .call("POST", &format!("{signed_path}/complete"), json!({}), 422)
        .await;
    assert_eq!(invalid["error"]["code"], "invalid_standalone");
    signed["standalone_signature"] = Value::String("x".repeat(4097));
    app.call("POST", &uploads, signed, 413).await;
    assert_eq!(
        app.call("GET", &app.artifacts(), Value::Null, 200).await,
        json!([stored])
    );
}

#[tokio::test]
async fn abandoned_and_cancelled_transfers_release_their_temporary_files() {
    let app = TestApp::new().await;
    let (cancelled, _) = start(&app, metadata(6)).await;
    assert_eq!(
        part(&app, &cancelled, 0, b"abc", b"abc").await.status(),
        200
    );
    app.call("DELETE", &cancelled, Value::Null, 204).await;
    wait_empty(&app.config.storage.temporary_directory()).await;
    let (expired, _) = start(&app, metadata(6)).await;
    assert_eq!(part(&app, &expired, 0, b"abc", b"abc").await.status(), 200);
    tokio::time::sleep(std::time::Duration::from_millis(1250)).await;
    wait_empty(&app.config.storage.temporary_directory()).await;
    assert_eq!(part(&app, &expired, 3, b"def", b"def").await.status(), 404);
    assert_eq!(
        app.call("GET", &app.artifacts(), Value::Null, 200).await,
        json!([])
    );
}
