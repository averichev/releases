use super::{
    artifact::{ArtifactManagement, ArtifactUpload},
    error::{Result, ServiceError},
    sessions::Identity,
};
use crate::{
    config::StorageConfig,
    domain::artifact::{Artifact, UploadMetadata},
};
use futures_util::future::BoxFuture;
use sha2::{Digest, Sha256};
use std::{collections::HashMap, sync::Arc, time::Duration};
use tokio::sync::{Mutex, mpsc, oneshot};

pub const MAX_PART_BYTES: usize = 1024 * 1024;

pub struct UploadInput {
    pub metadata: UploadMetadata,
    pub size_bytes: u64,
    pub signature: Option<String>,
    pub standalone_signature: Option<String>,
}
pub struct UploadPart {
    pub bytes: Vec<u8>,
    pub expected_digest: [u8; 32],
}

type Reply<T> = oneshot::Sender<Result<T>>;
enum Command {
    Part {
        offset: u64,
        body: BoxFuture<'static, Result<UploadPart>>,
        reply: Reply<u64>,
    },
    Finish(Reply<Artifact>),
    Cancel(Reply<()>),
}
struct Active {
    app: String,
    release: String,
    session_hash: String,
    commands: mpsc::Sender<Command>,
}

#[derive(Clone)]
pub struct ChunkedUploads {
    artifacts: ArtifactManagement,
    active: Arc<Mutex<HashMap<String, Active>>>,
    max_file: u64,
    max_request: usize,
    idle: Duration,
}
impl ChunkedUploads {
    pub fn new(artifacts: ArtifactManagement, config: &StorageConfig) -> Self {
        Self {
            artifacts,
            active: Arc::default(),
            max_file: config.max_file_bytes,
            max_request: config.max_request_bytes,
            idle: Duration::from_secs(config.upload_idle_seconds),
        }
    }
    pub fn part_bytes(&self) -> usize {
        MAX_PART_BYTES.min(self.max_request)
    }
    pub async fn start(
        &self,
        actor: &Identity,
        app: &str,
        release: &str,
        input: UploadInput,
    ) -> Result<String> {
        let size = input.size_bytes;
        if size == 0 {
            return Err(ServiceError::InvalidArtifact);
        }
        let signature = input.signature.as_ref().map_or(0, String::len);
        let standalone = input.standalone_signature.as_ref().map_or(0, String::len);
        if signature > super::updater::MAX_SIGNATURE_BYTES
            || standalone > crate::domain::standalone::MAX_SIGNATURE_BYTES
            || size > self.max_file
            || size.saturating_add((signature + standalone) as u64) > self.max_request as u64
        {
            return Err(ServiceError::PayloadTooLarge);
        }
        let mut upload = self
            .artifacts
            .begin(actor, app, release, input.metadata)
            .await?;
        if let Some(sig) = input.signature {
            upload.set_signature(sig.as_bytes())?;
        }
        if let Some(jws) = input.standalone_signature {
            upload.set_standalone_signature(jws.as_bytes())?;
        }
        let id = upload.id.clone();
        let (commands, receiver) = mpsc::channel(1);
        self.active.lock().await.insert(
            id.clone(),
            Active {
                app: app.into(),
                release: release.into(),
                session_hash: actor.session_hash.clone(),
                commands,
            },
        );
        let registry = Arc::downgrade(&self.active);
        let key = id.clone();
        let artifacts = self.artifacts.clone();
        let actor = actor.clone();
        let idle = self.idle;
        // The writer owns the temporary file. Losing an HTTP response cannot cancel a
        // write halfway through updating the file, its hash, or the acknowledged offset.
        tokio::spawn(async move {
            receive_parts(receiver, artifacts, actor, upload, size, idle).await;
            if let Some(registry) = registry.upgrade() {
                registry.lock().await.remove(&key);
            }
        });
        Ok(id)
    }
    async fn commands(
        &self,
        actor: &Identity,
        app: &str,
        release: &str,
        id: &str,
    ) -> Result<Option<mpsc::Sender<Command>>> {
        let active = self.active.lock().await;
        let Some(entry) = active.get(id) else {
            return Ok(None);
        };
        if entry.session_hash != actor.session_hash || entry.app != app || entry.release != release
        {
            return Err(ServiceError::NotFound);
        }
        Ok(Some(entry.commands.clone()))
    }
    pub async fn part(
        &self,
        actor: &Identity,
        app: &str,
        release: &str,
        id: &str,
        offset: u64,
        body: impl Future<Output = Result<UploadPart>> + Send + 'static,
    ) -> Result<u64> {
        let commands = self
            .commands(actor, app, release, id)
            .await?
            .ok_or(ServiceError::NotFound)?;
        let (reply, ack) = oneshot::channel();
        commands
            .send(Command::Part {
                offset,
                body: Box::pin(body),
                reply,
            })
            .await
            .map_err(|_| ServiceError::NotFound)?;
        ack.await.map_err(|_| ServiceError::NotFound)?
    }
    pub async fn finish(
        &self,
        actor: &Identity,
        app: &str,
        release: &str,
        id: &str,
    ) -> Result<Artifact> {
        if let Some(commands) = self.commands(actor, app, release, id).await? {
            let (reply, ack) = oneshot::channel();
            if commands.send(Command::Finish(reply)).await.is_ok()
                && let Ok(result) = ack.await
            {
                return result;
            }
        }
        // A completed artifact is its own durable receipt, including after a restart.
        self.artifacts.get(app, release, id).await
    }
    pub async fn cancel(&self, actor: &Identity, app: &str, release: &str, id: &str) -> Result<()> {
        if let Some(commands) = self.commands(actor, app, release, id).await? {
            let (reply, ack) = oneshot::channel();
            if commands.send(Command::Cancel(reply)).await.is_ok()
                && let Ok(result) = ack.await
            {
                return result;
            }
        }
        Ok(())
    }
}

async fn receive_parts(
    mut commands: mpsc::Receiver<Command>,
    artifacts: ArtifactManagement,
    actor: Identity,
    mut upload: ArtifactUpload,
    total: u64,
    idle: Duration,
) {
    let mut written = 0u64;
    let id = upload.id.clone();
    let mut last = None;
    let mut replayed_parts = 0u64;
    let mut checksum_mismatches = 0u64;
    let outcome = loop {
        let Ok(Some(command)) = tokio::time::timeout(idle, commands.recv()).await else {
            break "expired_or_closed";
        };
        match command {
            Command::Part {
                offset,
                body,
                reply,
            } => {
                let UploadPart {
                    bytes,
                    expected_digest,
                } = match body.await {
                    Ok(part) => part,
                    Err(error) => {
                        let _ = reply.send(Err(error));
                        continue;
                    }
                };
                if let Err(error) = artifacts.authorize_part(&actor, &upload).await {
                    let _ = reply.send(Err(error));
                    break "authorization_or_release_changed";
                }
                if bytes.is_empty() || bytes.len() > MAX_PART_BYTES {
                    let _ = reply.send(Err(ServiceError::InvalidArtifact));
                } else if <[u8; 32]>::from(Sha256::digest(&bytes)) != expected_digest {
                    checksum_mismatches += 1;
                    let _ = reply.send(Err(ServiceError::UploadChecksum));
                } else if offset == written && bytes.len() as u64 <= total - written {
                    if let Err(error) = upload.write(&bytes).await {
                        // A failed filesystem write can already have written a prefix.
                        let _ = reply.send(Err(error));
                        break "write_failed";
                    }
                    written += bytes.len() as u64;
                    last = Some((offset, expected_digest));
                    let _ = reply.send(Ok(written));
                } else if last == Some((offset, expected_digest)) {
                    replayed_parts += 1;
                    let _ = reply.send(Ok(written));
                } else {
                    let _ = reply.send(Err(ServiceError::UploadConflict));
                }
            }
            Command::Finish(reply) => {
                if written == total {
                    let result = artifacts.complete(&actor, upload).await;
                    let outcome = if result.is_ok() {
                        "completed"
                    } else {
                        "completion_failed"
                    };
                    let _ = reply.send(result);
                    break outcome;
                }
                let _ = reply.send(Err(ServiceError::UploadConflict));
            }
            Command::Cancel(reply) => {
                let result = artifacts.authorize_part(&actor, &upload).await;
                let _ = reply.send(result);
                break "cancelled";
            }
        }
    };
    tracing::info!(upload_id = %id, expected_bytes = total, received_bytes = written, replayed_parts, checksum_mismatches, outcome, "Chunked artifact upload ended");
}
