import { ApiError } from './client';
import { applicationPath } from './applications';
export interface Release {
  id: string; application_id: string; version: string; title: string | null; release_notes: string;
  status: 'draft' | 'published'; revision: number; created_at: number; updated_at: number; published_at: number | null; artifact_count: number; total_size_bytes: number;
  download_count: number;
}
export interface ReleaseValues { version: string; title?: string; release_notes: string }
export interface ReleasePage { items: Release[]; total: number; page: number; per_page: number }
export type ArtifactType = 'executable' | 'installer' | 'script' | 'updater' | 'archive';
export const artifactTypes: {value: ArtifactType; label: string; description: string}[] = [
  { value: 'installer', label: 'Установочный пакет', description: 'Готовый установщик приложения, например Setup EXE, MSI, DMG, DEB или RPM.' },
  { value: 'script', label: 'Установочный скрипт', description: 'Скрипт установки, например .sh или .ps1. Выберите ОС, для которой он предназначен.' },
  { value: 'executable', label: 'Исполняемый файл', description: 'Самостоятельное приложение: EXE, ELF или Mach-O. Для ручного скачивания подпись не нужна.' },
  { value: 'updater', label: 'Пакет обновления (Tauri Updater)', description: 'Для Tauri Updater. Подпись .sig нужна для автоматического обновления и добавления в опубликованный релиз.' },
  { value: 'archive', label: 'Архив', description: 'ZIP, TAR.GZ или другой архив с файлами приложения.' },
];
export const artifactTypeName = (value: string) => artifactTypes.find((kind) => kind.value === value)?.label ?? value;
export interface Artifact {
  id: string; release_id: string; filename: string; target: string; file_type: string; size_bytes: number; sha256: string; created_at: number; distribution_role: ArtifactType; signature_present: boolean;
  download_count: number; standalone_signature_present?: boolean;
}
export interface UploadOptions { targets: string[]; file_types: string[]; artifact_types?: ArtifactType[]; max_file_bytes: number; upload_idle_seconds: number; upload_chunk_bytes?: number }
export const releasesPath = (app: string) => `${applicationPath(app)}/releases`;
export const releasePath = (app: string, release: string) => `${releasesPath(app)}/${encodeURIComponent(release)}`;
export const releaseRoute = (app: string, release: string) => `/admin/applications/${encodeURIComponent(app)}/releases/${encodeURIComponent(release)}`;
export const artifactsPath = (app: string, release: string) => `${releasePath(app, release)}/artifacts`;
export function releaseError(error: unknown) { return error instanceof ApiError && error.code === 'not_found' ? 'Приложение, релиз или файл не найден.' : error instanceof Error ? error.message : 'Не удалось выполнить действие.'; }
export function size(bytes: number) {
  if (bytes === 0) return '0 B';
  const unit = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), 3);
  return `${(bytes / 1024 ** unit).toLocaleString('ru-RU', { maximumFractionDigits: unit ? 2 : 0 })} ${['B', 'KiB', 'MiB', 'GiB'][unit]}`;
}
export const targetOs = (target: string) => target.split('-', 1)[0] ?? target;
export const targetName = (value: string) => ({
  windows: 'Windows', 'windows-x86_64': 'Windows x64', 'windows-aarch64': 'Windows ARM64',
  linux: 'Linux', 'linux-x86_64': 'Linux x64', 'linux-aarch64': 'Linux ARM64',
  darwin: 'macOS', 'darwin-x86_64': 'macOS x64', 'darwin-aarch64': 'macOS ARM64',
  'darwin-universal': 'macOS Universal (Intel + Apple Silicon)', any: 'Любая платформа',
})[value] ?? value;
// Backend remains authoritative, including u64 bounds of numeric components.
export const validVersion = (value: string) => /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.test(value.trim()) && value.trim().length <= 201;
export function detectedType(filename: string, target?: string) {
  const lower = filename.toLowerCase();
  if (target && target !== 'any' && lower.endsWith(`-${target}`)) return undefined;
  return ['tar.gz', 'tar.xz', 'tar.bz2', 'tar.zst'].find((ext) => lower.endsWith(`.${ext}`)) ?? (lower.lastIndexOf('.') > 0 ? lower.split('.').pop() : undefined);
}
