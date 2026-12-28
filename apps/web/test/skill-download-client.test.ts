import { afterEach, describe, expect, it, vi } from 'vitest';
import { downloadSkill } from '../src/lib/skill-download-client';

const skill = { id: 'one', name: 'My skill', slug: 'team/one', visibility: 'private' } as const;
const files = [{ path: 'SKILL.md', content: '# One' }, { path: 'docs/流程.md', content: 'Review' }];
const payload = { skillId: skill.id, visibility: skill.visibility, folderName: 'one', files };

function setup() {
  const controller = new AbortController();
  const writable = { write: vi.fn(), close: vi.fn(), abort: vi.fn() };
  const getFileHandle = vi.fn(async () => ({ createWritable: async () => writable }));
  const folder = { getFileHandle, getDirectoryHandle: vi.fn(async () => ({ getFileHandle })) };
  const getDirectoryHandle = vi.fn(async (_name: string, options?: { create?: boolean }) => {
    if (!options?.create) throw new DOMException('', 'NotFoundError');
    return folder;
  });
  const showDirectoryPicker = vi.fn(async () => ({ getDirectoryHandle }));
  const request = vi.fn(async () => Response.json(payload));
  vi.stubGlobal('window', { showDirectoryPicker });
  vi.stubGlobal('fetch', request);
  const start = (archiveOnly = false) => downloadSkill({ skill, signal: controller.signal, archiveOnly });
  return { controller, writable, getDirectoryHandle, showDirectoryPicker, request, start, folder, getFileHandle };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('skill downloads from a detail page', () => {
  it.each([401, 403, 404, 409, 429, 503])('does not redirect, retry or create a directory after HTTP %i', async status => {
    const { request, start, getDirectoryHandle } = setup();
    request.mockImplementation(async () => new Response(null, { status }));
    const result = status === 429 ? 'rate_limited' : status === 503 ? 'failed' : 'unavailable';
    expect(await start()).toBe(result);
    expect(await start(true)).toBe(result);
    expect(request).toHaveBeenCalledTimes(2);
    expect(getDirectoryHandle).not.toHaveBeenCalled();
  });

  it.each([
    { ...payload, skillId: 'different' },
    { ...payload, visibility: 'public' },
  ])('checks publication and audience before writing', async changed => {
    const { request, start, getDirectoryHandle } = setup();
    request.mockResolvedValue(Response.json(changed));
    expect(await start()).toBe('unavailable');
    expect(getDirectoryHandle).not.toHaveBeenCalled();
  });

  it.each([
    { ...payload, folderName: '..' },
    { ...payload, files: [] },
    { ...payload, files: files.slice(1) },
    ...['../test', 'src//x', 'src\\test', 'docS/流程.md', 'docs', 'SKILL.md/foo', 'src/.'].map(path => ({
      ...payload, files: [...files, { path, content: 'Test' }],
    })),
  ])('validates the entire bundle before writing', async invalid => {
    const { request, start, getDirectoryHandle } = setup();
    request.mockResolvedValue(Response.json(invalid));
    expect(await start()).toBe('failed');
    expect(getDirectoryHandle).not.toHaveBeenCalled();
  });

  it('checks a private folder is new and preserves nested file paths', async () => {
    const { request, start, getDirectoryHandle, writable, folder, getFileHandle } = setup();
    expect(await start()).toBe('installed');
    expect(request).toHaveBeenCalledWith('/api/skills/team%2Fone/files', expect.objectContaining({ cache: 'no-store' }));
    expect(getDirectoryHandle.mock.calls).toEqual([['one'], ['one', { create: true }]]);
    expect(folder.getDirectoryHandle).toHaveBeenCalledWith('docs', { create: true });
    expect(getFileHandle).toHaveBeenCalledWith('流程.md', { create: true });
    expect(writable.write.mock.calls).toEqual([['# One'], ['Review']]);
    expect(writable.close).toHaveBeenCalledTimes(2);
  });

  it('never merges private files with an existing directory', async () => {
    const { start, folder, getDirectoryHandle, getFileHandle } = setup();
    getDirectoryHandle.mockResolvedValueOnce(folder);
    expect(await start()).toBe('exists');
    expect(getDirectoryHandle).toHaveBeenCalledExactlyOnceWith('one');
    expect(getFileHandle).not.toHaveBeenCalled();
  });

  it('abandons the writable on disk failure without starting a second download', async () => {
    const { start, request, writable } = setup();
    writable.write.mockRejectedValueOnce(new Error('Disk is full'));
    writable.abort.mockResolvedValueOnce(undefined);
    expect(await start()).toBe('failed');
    expect(request).toHaveBeenCalledTimes(1);
    expect(writable.abort).toHaveBeenCalledOnce();
    expect(writable.close).not.toHaveBeenCalled();
  });

  it('does not start a download after leaving the page with a picker open', async () => {
    const { start, request, controller, showDirectoryPicker, getDirectoryHandle } = setup();
    showDirectoryPicker.mockImplementationOnce(async () => { controller.abort(); return { getDirectoryHandle }; });
    expect(await start()).toBe('cancelled');
    expect(request).not.toHaveBeenCalled();
  });

  it('cancels a dismissed directory picker without downloading a ZIP', async () => {
    const { start, request, showDirectoryPicker } = setup();
    showDirectoryPicker.mockRejectedValueOnce(new DOMException('Closed', 'AbortError'));
    expect(await start()).toBe('cancelled');
    expect(request).not.toHaveBeenCalled();
  });

  it('refuses a 200 error page or empty archive', async () => {
    const { start, request } = setup();
    request.mockResolvedValueOnce(new Response('<h1>Oops</h1>'));
    expect(await start(true)).toBe('failed');
    request.mockResolvedValueOnce(new Response('Not a ZIP', { headers: { 'Content-Type': 'application/zip' } }));
    expect(await start(true)).toBe('failed');
  });

  it('uses a single scoped request and releases the browser URL after the archive starts', async () => {
    const { start, request, showDirectoryPicker } = setup();
    vi.useFakeTimers();
    const anchor = { click: vi.fn(), remove: vi.fn(), href: '', download: '' };
    vi.stubGlobal('document', { createElement: () => anchor, body: { appendChild: vi.fn() } });
    const revoke = vi.spyOn(URL, 'revokeObjectURL');
    request.mockResolvedValueOnce(new Response('PK\x03\x04data', { headers: { 'Content-Type': 'application/zip' } }));
    expect(await start(true)).toBe('archive');
    expect(request).toHaveBeenCalledExactlyOnceWith('/api/skills/team%2Fone/download', expect.objectContaining({
      cache: 'no-store', headers: { 'X-SkillsCat-Target': 'private:one' },
    }));
    expect(showDirectoryPicker).not.toHaveBeenCalled();
    expect(anchor.download).toBe('my-skill.zip');
    expect(anchor.click).toHaveBeenCalledOnce();
    expect(anchor.remove).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(30_000);
    expect(revoke).toHaveBeenCalledExactlyOnceWith(anchor.href);
  });
});
