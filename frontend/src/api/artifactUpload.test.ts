import { Blob as NodeBlob, File as NodeFile } from 'node:buffer';
import { createHash, webcrypto } from 'node:crypto';
import { beforeEach, expect, it, vi } from 'vitest';
import { uploadArtifact } from './artifactUpload';
import { setCsrf } from './client';

const options = { targets: [], file_types: [], max_file_bytes: 1000, upload_chunk_bytes: 4, upload_idle_seconds: 120 };
const selection = () => ({
  file: new NodeFile(['abcdefghij'], 'program') as unknown as File, target: 'linux-aarch64', role: 'executable' as const, format: '',
  signature: {field: 'standalone_signature' as const, file: new NodeFile(['a.b.c'], 'program.jws') as unknown as File},
});
beforeEach(() => {
  vi.stubGlobal('crypto', webcrypto);
  vi.stubGlobal('Blob', NodeBlob);
});

function transport(handle: (offset: number, data: Buffer, xhr: {headers: Record<string,string>; status: number; responseText: string; onload?: () => void; onerror?: () => void}) => void) {
  class Xhr {
    upload = {}; headers: Record<string,string> = {}; status = 200; responseText = ''; url = '';
    onload?: () => void; onerror?: () => void;
    open(method: string, url: string) { expect(method).toBe('PUT'); this.url = url; }
    setRequestHeader(name: string,value: string) { this.headers[name] = value; }
    async send(body: Blob) {
      const offset = Number(new URL(this.url, 'http://localhost').searchParams.get('offset'));
      handle(offset, Buffer.from(await body.arrayBuffer()), this);
    }
  }
  vi.stubGlobal('XMLHttpRequest', Xhr);
}

it('verifies each block, replays just the missing acknowledgement and reconciles a lost completion response', async () => {
  const receipt = {id: 'upload-id', size_bytes: 10, sha256: createHash('sha256').update('abcdefghij').digest('hex')};
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({id: receipt.id}))
    .mockRejectedValueOnce(new TypeError('connection reset')).mockResolvedValueOnce(Response.json(receipt));
  vi.stubGlobal('fetch',fetch);
  const offsets: number[] = [];
  setCsrf('test-csrf');
  transport((offset, data, xhr) => {
    offsets.push(offset);
    expect(data.toString()).toBe('abcdefghij'.slice(offset, offset + 4));
    expect(xhr.headers).toMatchObject({'Content-Digest': `sha-256=:${createHash('sha256').update(data).digest('base64')}:`, 'X-CSRF-Token':'test-csrf'});
    if (offset === 4 && offsets.length === 2) { xhr.onerror?.(); return; }
    xhr.responseText = JSON.stringify({received_bytes: offset + data.length}); xhr.onload?.();
  });
  const progress = vi.fn();
  try {
    expect(await uploadArtifact('/files', selection(), options, new AbortController().signal, progress)).toEqual(receipt);
    expect(offsets).toEqual([0,4,4,8]);
    expect(JSON.parse(fetch.mock.calls[0]![1].body)).toMatchObject({filename:'program',size_bytes:10,standalone_signature:'a.b.c'});
    expect(fetch.mock.calls.map(([url])=>url)).toEqual(['/api/v1/files/uploads','/api/v1/files/uploads/upload-id/complete','/api/v1/files/uploads/upload-id/complete']);
    expect(progress).toHaveBeenCalledWith(40,expect.stringMatching(/Повторяем/));
  } finally { setCsrf(); }
});

it('stops on a permanent error, cancels the temporary upload and reports the confirmed byte count', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({id:'upload-id'}))
    .mockResolvedValueOnce(new Response(null,{status:204}));
  vi.stubGlobal('fetch',fetch);
  const offsets: number[] = [];
  transport((offset, data, xhr) => {
    offsets.push(offset);
    if (offset) { xhr.status = 403; xhr.responseText = '{"error":{"code":"forbidden"}}'; }
    else xhr.responseText = JSON.stringify({received_bytes:data.length});
    xhr.onload?.();
  });
  await expect(uploadArtifact('/files',selection(),options,new AbortController().signal,vi.fn())).rejects.toThrow(/Недостаточно прав.*4 B из 10 B.*upload-id/);
  expect(offsets).toEqual([0,4]);
  expect(fetch.mock.calls.at(-1)?.[1].method).toBe('DELETE');
});

it('cancels between acknowledged parts without completing the file', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({id:'aborted'}))
    .mockResolvedValueOnce(new Response(null,{status:204}));
  vi.stubGlobal('fetch',fetch);
  const controller = new AbortController();
  const offsets: number[] = [];
  transport((offset,data,xhr) => {
    offsets.push(offset);
    xhr.responseText = JSON.stringify({received_bytes:data.length}); xhr.onload?.();
  });
  await expect(uploadArtifact('/files',selection(),options,controller.signal,() => controller.abort())).rejects.toMatchObject({name:'AbortError'});
  expect(offsets).toEqual([0]);
  expect(fetch.mock.calls.at(-1)?.slice(0,1)).toEqual(['/api/v1/files/uploads/aborted']);
  expect(fetch.mock.calls.at(-1)?.[1].method).toBe('DELETE');
});
