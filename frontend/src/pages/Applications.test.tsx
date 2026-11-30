import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { App } from 'antd';
import { MemoryRouter } from 'react-router-dom';
import { expect, it, vi } from 'vitest';
import { AppRoutes } from '../App';
import { suggestSlug, validSlug } from '../api/applications';
import { IconPicker } from './ApplicationForm';
const user = { id: 'owner-id', username: 'owner', role: 'admin', status: 'active', created_at: 1, updated_at: 1, last_login_at: 1 };
const session = { user, csrf_token: 'csrf-value' };
const app = { download_count: 0, id: 'b8daf7db-a749-4165-a559-860ddbc6f28c', name: 'Просто CRM', slug: 'prosto-crm', description: 'Система для команды', icon_url: null, visibility: 'private', status: 'active', created_at: 1, updated_at: 1 };
const firstDay = { total: 0, tracking_since: '2026-04-28', today: '2026-04-28', days: [{ date: '2026-04-28', download_count: 0 }] };
const response = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
function renderAt(path: string) { return render(<App><MemoryRouter initialEntries={[path]}><AppRoutes /></MemoryRouter></App>); }
it('suggests transliterated slugs and applies reserved and length rules', () => {
  expect(suggestSlug('Просто CRM')).toBe('prosto-crm'); expect(suggestSlug(' Ёж и Щука! ')).toBe('yozh-i-shchuka');
  for (const slug of ['admin', '-bad', 'good-', 'UPPER', 'a'.repeat(65)]) expect(validSlug(slug)).toBe(false);
  expect(validSlug('a')).toBe(true);
});
it('creates an application with a suggested slug and opens its detail page', async () => {
  const fetch = vi.fn((url: string, init?: RequestInit) => Promise.resolve(response(url.endsWith('/auth/me') ? session : url.endsWith('/download-history') ? firstDay : app, init?.method === 'POST' ? 201 : 200)));
  vi.stubGlobal('fetch', fetch); renderAt('/admin/applications/new');
  fireEvent.change(await screen.findByLabelText('Название'), { target: { value: 'Просто CRM' } });
  expect((screen.getByLabelText('Slug') as HTMLInputElement).value).toBe('prosto-crm');
  fireEvent.change(screen.getByLabelText('Описание'), { target: { value: 'Система для команды' } });
  fireEvent.click(screen.getByRole('button', { name: 'Создать приложение' }));
  expect(await screen.findByRole('heading', { name: 'Просто CRM' }, { timeout: 4000 })).toBeDefined();
  const request = fetch.mock.calls.find(([, init]) => init?.method === 'POST');
  expect(JSON.parse(request?.[1]?.body as string)).toMatchObject({ slug: 'prosto-crm', name: 'Просто CRM', visibility: 'private' });
  expect(request?.[1]?.headers).toMatchObject({ 'X-CSRF-Token': 'csrf-value' });
}, 10000);
it('keeps a manually chosen slug while the name changes and rejects reserved slugs', async () => {
  const fetch = vi.fn(() => Promise.resolve(response(session))); vi.stubGlobal('fetch', fetch); renderAt('/admin/applications/new');
  fireEvent.change(await screen.findByLabelText('Название'), { target: { value: 'Первое имя' } });
  fireEvent.change(screen.getByLabelText('Slug'), { target: { value: 'admin' } });
  fireEvent.change(screen.getByLabelText('Название'), { target: { value: 'Новое имя' } });
  expect((screen.getByLabelText('Slug') as HTMLInputElement).value).toBe('admin');
  fireEvent.click(screen.getByRole('button', { name: 'Создать приложение' }));
  expect(await screen.findByText('Недопустимый или служебный slug. Дефис не может стоять в начале или конце.')).toBeDefined();
  expect(fetch).not.toHaveBeenCalledWith('/api/v1/admin/applications', expect.anything());
});
it('restores a nested application route and loads real releases', async () => {
  vi.stubGlobal('fetch', vi.fn((url: string) => Promise.resolve(response(url.endsWith('/auth/me') ? session : url.includes('/releases?') ? { items: [], total: 0, page: 1, per_page: 20 } : app)))); renderAt(`/admin/applications/${app.id}/releases`);
  expect(await screen.findByRole('heading', { name: app.name })).toBeDefined(); expect(await screen.findByText('Релизов пока нет')).toBeDefined(); expect(screen.queryByText('1.0.0')).toBeNull();
});
it('edits settings without submitting slug, then archives and restores', async () => {
  let stored = { ...app };
  const fetch = vi.fn((url: string, init?: RequestInit) => {
    if (url.endsWith('/publication-tokens')) return Promise.resolve(response([]));
    if (url.endsWith('/auth/me')) return Promise.resolve(response(session));
    if (init?.method === 'PATCH') stored = { ...stored, ...JSON.parse(init.body as string) as Partial<typeof app> };
    if (url.endsWith('/archive')) stored = { ...stored, status: 'archived' };
    if (url.endsWith('/restore')) stored = { ...stored, status: 'active' };
    return Promise.resolve(response(stored));
  });
  vi.stubGlobal('fetch', fetch); renderAt(`/admin/applications/${app.id}/settings`);
  fireEvent.change(await screen.findByLabelText('Название'), { target: { value: 'Новое имя' } });
  expect((screen.getByLabelText('Slug') as HTMLInputElement).readOnly).toBe(true);
  fireEvent.click(screen.getByText('Сохранить изменения'));
  expect(await screen.findByRole('heading', { name: 'Новое имя' })).toBeDefined();
  const patch = fetch.mock.calls.find(([, init]) => init?.method === 'PATCH'); expect(JSON.parse(patch?.[1]?.body as string)).not.toHaveProperty('slug');
  fireEvent.click(screen.getByText('Архивировать приложение'));
  fireEvent.click(await screen.findByText('Архивировать'));
  fireEvent.click(await screen.findByText('Восстановить приложение'));
  fireEvent.click(await screen.findByText('Восстановить'));
  expect(await screen.findByRole('button', { name: 'Архивировать приложение' })).toBeDefined();
}, 25000);
it('allows operators to view the catalog but hides creation', async () => {
  const fetch = vi.fn((url: string) => Promise.resolve(response(url.endsWith('/auth/me') ? { ...session, user: { ...user, role: 'operator' } } : { items: [app], total: 1, page: 1, per_page: 24 })));
  vi.stubGlobal('fetch', fetch); renderAt('/admin/applications');
  expect(await screen.findByRole('heading', { name: app.name })).toBeDefined(); expect(screen.queryByRole('button', { name: 'Создать приложение' })).toBeNull();
});
it('rejects the direct operator settings route', async () => {
  vi.stubGlobal('fetch', vi.fn((url: string) => Promise.resolve(response(url.endsWith('/auth/me') ? { ...session, user: { ...user, role: 'operator' } } : app)))); renderAt(`/admin/applications/${app.id}/settings`);
  expect(await screen.findByText('Доступ ограничен')).toBeDefined(); expect(screen.queryByRole('button', { name: 'Сохранить изменения' })).toBeNull();
});
it('shows catalog errors and retries instead of reporting empty success', async () => {
  let failed = true;
  vi.stubGlobal('fetch', vi.fn((url: string) => url.endsWith('/auth/me') ? Promise.resolve(response(session)) : failed ? Promise.reject(new Error('offline')) : Promise.resolve(response({ items: [], total: 0, page: 1, per_page: 24 }))));
  renderAt('/admin/applications'); expect(await screen.findByText('Не удалось загрузить каталог')).toBeDefined(); expect(screen.queryByText('Приложений пока нет')).toBeNull();
  failed = false; fireEvent.click(screen.getByRole('button', { name: 'Повторить' })); expect(await screen.findByText('Приложений пока нет')).toBeDefined();
});
it('sends search to the server and resets pagination', async () => {
  const fetch = vi.fn((url: string) => Promise.resolve(response(url.endsWith('/auth/me') ? session : { items: [app], total: 1, page: 1, per_page: 24 })));
  vi.stubGlobal('fetch', fetch); renderAt('/admin/applications?page=2'); await screen.findByRole('heading', { name: app.name });
  const input = screen.getByLabelText('Поиск приложений'); fireEvent.change(input, { target: { value: 'CRM' } }); fireEvent.keyDown(input, { key: 'Enter', code: 'Enter', keyCode: 13 });
  await waitFor(() => expect(fetch.mock.calls.some(([url]) => url.includes('search=CRM') && url.includes('page=1'))).toBe(true));
});

it('preserves a created application when its icon upload fails', async () => {
  vi.stubGlobal('URL', class extends URL { static createObjectURL() { return 'blob:preview'; } static revokeObjectURL() {} });
  const fetch = vi.fn((url: string, init?: RequestInit) => Promise.resolve(url.endsWith('/auth/me') ? response(session)
    : url.endsWith('/publication-tokens') ? response([]) : url.endsWith('/icon') ? response({ error: { code: 'invalid_icon' } }, 400) : response(app, init?.method === 'POST' ? 201 : 200)));
  vi.stubGlobal('fetch', fetch); renderAt('/admin/applications/new');
  fireEvent.change(await screen.findByLabelText('Название'), { target: { value: app.name } });
  fireEvent.change(screen.getByLabelText('Файл иконки'), { target: { files: [new File(['bad'], 'icon.png', { type: 'image/png' })] } });
  fireEvent.click(screen.getByRole('button', { name: 'Создать приложение' }));
  expect(await screen.findByText(/Приложение создано, но иконка не сохранена/, {}, { timeout: 4000 })).toBeDefined();
  expect(screen.getByRole('button', { name: 'Сохранить изменения' })).toBeDefined();
  expect(fetch.mock.calls.filter(([url, init]) => url.endsWith('/applications') && init?.method === 'POST')).toHaveLength(1);
}, 10000);

it('uploads an SVG from application settings', async () => {
  vi.stubGlobal('URL', class extends URL { static createObjectURL() { return 'blob:svg-preview'; } static revokeObjectURL() {} });
  const iconUrl = `/api/v1/admin/applications/${app.id}/icon?v=svg`;
  const fetch = vi.fn((url: string) => Promise.resolve(response(url.endsWith('/auth/me') ? session : url.endsWith('/publication-tokens') ? [] : url.endsWith('/icon') ? { ...app, icon_url: iconUrl } : app)));
  vi.stubGlobal('fetch', fetch); renderAt(`/admin/applications/${app.id}/settings`);
  const picker = await screen.findByLabelText('Файл иконки');
  expect(picker.getAttribute('accept')).toContain('image/svg+xml');
  const file = new File(['<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M0 0H24V24Z"/></svg>'], 'icon.SVG', { type: 'image/svg+xml' });
  fireEvent.change(picker, { target: { files: [file] } });
  expect(screen.getByText('Выбрать другую иконку')).toBeDefined();
  fireEvent.click(screen.getByRole('button', { name: 'Загрузить иконку' }));
  await waitFor(() => expect(fetch.mock.calls.some(([url]) => url.endsWith('/icon'))).toBe(true));
  const upload = (fetch.mock.calls as unknown as [string, RequestInit][]).find(([url]) => url.endsWith('/icon'));
  expect(upload?.[1].body).toBe(file);
  expect(upload?.[1].headers).toMatchObject({ 'X-CSRF-Token': 'csrf-value' });
  await waitFor(() => expect(document.querySelector(`img[src="${iconUrl}"]`)).not.toBeNull());
});

it.each(['', 'application/octet-stream'])('accepts an SVG file when browser MIME is %s', (type) => {
  const onChange = vi.fn();
  render(<IconPicker file={null} onChange={onChange} disabled={false} />);
  const file = new File(['<svg xmlns="http://www.w3.org/2000/svg"/>'], 'icon.SVG', { type });
  fireEvent.change(screen.getByLabelText('Файл иконки'), { target: { files: [file] } });
  expect(onChange).toHaveBeenCalledWith(file);
});

it('opens the daily graph from the download count and navigates dates and months', async () => {
  const current = { ...firstDay, total: 1234, today: '2026-05-02', days: [
    { date: '2026-05-01', download_count: 7 }, { date: '2026-05-02', download_count: 0 },
  ] };
  vi.stubGlobal('fetch', vi.fn((url: string) => {
    if (url.endsWith('/auth/me')) return Promise.resolve(response({ ...session, user: { ...user, role: 'operator' } }));
    if (url.includes('/admin/applications?')) return Promise.resolve(response({ items: [app], total: 1, page: 1, per_page: 24 }));
    if (url.endsWith('/download-history')) return Promise.resolve(response(current));
    if (url.endsWith('/download-history?month=2026-04')) return Promise.resolve(response({ ...current, days: [
      { date: '2026-04-28', download_count: 2 }, { date: '2026-04-29', download_count: 0 }, { date: '2026-04-30', download_count: 3 },
    ] }));
    return Promise.resolve(response(app));
  }));
  renderAt('/admin/downloads');
  fireEvent.click(await screen.findByRole('link', { name: /График скачиваний — Просто CRM/ }));
  expect(await screen.findByText(/1\s234/)).toBeDefined();
  const graph = screen.getByRole('slider', { name: 'Дата на графике скачиваний' });
  expect(graph.getAttribute('aria-valuetext')).toMatch(/2 мая.*— 0$/);
  fireEvent.keyDown(graph, { key: 'ArrowLeft' });
  expect(graph.getAttribute('aria-valuetext')).toMatch(/1 мая.*— 7$/);
  expect((screen.getByRole('button', { name: 'Следующий месяц' }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Предыдущий месяц' }));
  await waitFor(() => expect(screen.getByRole('slider').getAttribute('aria-valuetext')).toMatch(/30 апреля.*— 3$/));
  expect((screen.getByRole('button', { name: 'Предыдущий месяц' }) as HTMLButtonElement).disabled).toBe(true);
});

it('keeps the lifetime total visible when the graph fails and retries the request', async () => {
  let failed = true;
  vi.stubGlobal('fetch', vi.fn((url: string) => {
    if (url.endsWith('/auth/me')) return Promise.resolve(response(session));
    if (url.endsWith('/download-history')) return Promise.resolve(failed ? response({}, 500) : response({ ...firstDay, total: 1234 }));
    return Promise.resolve(response({ ...app, download_count: 1234 }));
  }));
  renderAt(`/admin/applications/${app.id}`);
  expect(await screen.findByText('Не удалось загрузить график')).toBeDefined();
  expect(await screen.findByText(/1\s234/)).toBeDefined();
  expect(screen.queryByRole('slider')).toBeNull();
  failed = false;
  fireEvent.click(screen.getByRole('button', { name: 'Повторить' }));
  expect((await screen.findByRole('slider')).getAttribute('aria-valuetext')).toMatch(/28 апреля.*— 0$/);
});
