import { api, ApiError, upload } from './client';
import { releaseError, size, type Artifact, type ArtifactType, type UploadOptions } from './releases';

interface Selection {
  file: File;
  target: string;
  role: ArtifactType;
  format: string;
  signature?: { field: 'signature' | 'standalone_signature'; file: File };
}
type Progress = (percent: number, message?: string) => void;

async function retry<T>(action: () => Promise<T>, signal: AbortSignal, onRetry: () => void): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    signal.throwIfAborted();
    try { return await action(); }
    catch (error) {
      signal.throwIfAborted();
      if (attempt >= 3 || (error instanceof ApiError && ![408, 502, 503, 504].includes(error.status)
          && error.code !== 'upload_checksum_mismatch')) throw error;
      onRetry();
      await new Promise((resolve) => setTimeout(resolve, 300 * attempt));
    }
  }
}

export async function uploadArtifact(path: string, selection: Selection, options: UploadOptions, signal: AbortSignal, progress: Progress): Promise<Artifact> {
  const { file, target, role, format, signature } = selection;
  const partSize = options.upload_chunk_bytes;
  if (!partSize || file.size <= partSize / 2) {
    const data = new FormData();
    data.append('target', target);
    data.append('distribution_role', role);
    if (format) data.append('file_type', format);
    data.append('file', file, file.name);
    if (signature) data.append(signature.field, signature.file, signature.file.name);
    return upload<Artifact>(path, data, signal, progress);
  }
  if (!globalThis.crypto?.subtle) throw new Error('Для проверки SHA-256 откройте панель по HTTPS или через localhost.');
  const metadata = {
    filename: file.name, size_bytes: file.size, target, distribution_role: role, file_type: format || undefined,
    ...(signature && { [signature.field]: await signature.file.text() }),
  };
  const { id } = await api<{id: string}>(`${path}/uploads`, 'POST', metadata, signal);
  const item = `${path}/uploads/${encodeURIComponent(id)}`;
  // Retry a stalled acknowledgement while the server still holds this transfer.
  const idleMs = Math.min(60_000, options.upload_idle_seconds * 500);
  let received = 0;
  try {
    while (received < file.size) {
      signal.throwIfAborted();
      const end = Math.min(received + partSize, file.size);
      const bytes = await file.slice(received, end).arrayBuffer();
      const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
      const digest = `sha-256=:${btoa(String.fromCharCode(...hash))}:`;
      const body = new Blob([bytes]);
      await retry(async () => {
        const ack = await upload<{received_bytes: number}>(`${item}?offset=${received}`, body, signal, undefined, {digest, idleMs});
        if (ack?.received_bytes !== end) throw new Error('Сервер не подтвердил размер принятой части.');
      }, signal, () => progress(received / file.size * 100, 'Повторяем передачу неподтверждённой части…'));
      received = end;
      progress(received / file.size * 100, received < file.size ? `Сервер проверил ${size(received)} из ${size(file.size)}.` : undefined);
    }
    return await retry(async () => {
      const artifact = await api<Artifact>(`${item}/complete`, 'POST', undefined, signal, idleMs);
      if (artifact?.id !== id || artifact.size_bytes !== file.size) throw new Error('Сервер не подтвердил сохранение файла.');
      return artifact;
    }, signal, () => progress(100, 'Проверяем, сохранил ли сервер файл…'));
  } catch (error) {
    void api(item, 'DELETE').catch(() => {}); // The server also expires an abandoned writer.
    signal.throwIfAborted();
    const reason = error instanceof ApiError && error.status === 404 ? 'Временная загрузка больше недоступна. Начните загрузку заново.' : releaseError(error);
    const checkList = received === file.size ? ' Проверьте список файлов релиза перед повторной загрузкой.' : '';
    throw new Error(`${reason} Подтверждено ${size(received)} из ${size(file.size)}. Код загрузки ${id}.${checkList}`);
  }
}
