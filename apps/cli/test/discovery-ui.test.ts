import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import inquirer from 'inquirer';
import stringWidth from 'fast-string-width';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { audit } from '../src/commands/audit';
import { add } from '../src/commands/add';
import { list } from '../src/commands/list';
import { publish } from '../src/commands/publish';
import { remove } from '../src/commands/remove';
import { search } from '../src/commands/search';
import { start } from '../src/commands/start';
import { update } from '../src/commands/update';
import * as ui from '../src/utils/core/ui';
import { getSkillsCacheDir } from '../src/utils/storage/cache';
import { getInstalledSkills, recordInstallation } from '../src/utils/storage/db';
import { configureAuth, configureRegistry, createWorkspace, resetTestCacheDir, resetTestConfigDir } from './helpers/env';
import { mockInteractiveTerminal, runCommand } from './helpers/output';

const skill = {
  owner: 'team', repo: 'collection', name: 'Release notes', slug: 'team/nested/release-notes',
  description: '编写发布文档 👩🏽‍💻', platform: 'github', stars: 17, categories: ['tools'], visibility: 'private',
};

function localFile(agent: string): string {
  const base = join(process.cwd(), agent, 'skills', skill.name);
  mkdirSync(base, { recursive: true });
  const file = join(base, 'SKILL.md');
  writeFileSync(file, `---\nname: ${skill.name}\ndescription: Local version\n---\nKeep this`);
  return file;
}

describe('discovery and terminal workflows', () => {
  beforeEach(async () => {
    createWorkspace('discovery');
    resetTestConfigDir();
    resetTestCacheDir();
    await configureRegistry('http://localhost:3000/registry');
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  it('routes the start menu to interactive private search and keeps help and exit local', async () => {
    mockInteractiveTerminal();
    await configureAuth('local-search-fixture');
    const request = vi.fn(async (_url: string) => Response.json({ total: 1, skills: [skill] }));
    vi.stubGlobal('fetch', request);
    vi.spyOn(inquirer, 'prompt')
      .mockResolvedValueOnce({ action: 'private' }).mockResolvedValueOnce({ result: 'done' })
      .mockResolvedValueOnce({ action: 'help' }).mockResolvedValueOnce({ action: 'exit' });
    vi.spyOn(ui, 'prompt').mockResolvedValue(' release notes ');
    const help = vi.fn();
    const result = await runCommand(() => start(help));
    expect(result.stdout).toContain("npx skillscat search --private -i 'release notes'");
    expect(new URL(request.mock.calls[0][0]).searchParams.get('private_only')).toBe('true');
    await runCommand(() => start(help));
    await runCommand(() => start(help));
    expect(help).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledOnce();
    expect(getInstalledSkills()).toEqual([]);
  });

  it('offers login before the private menu asks for a query, and declines on Enter', async () => {
    mockInteractiveTerminal();
    const request = vi.fn();
    vi.stubGlobal('fetch', request);
    vi.spyOn(inquirer, 'prompt').mockResolvedValueOnce({ action: 'private' });
    const prompt = vi.spyOn(ui, 'prompt').mockResolvedValue('');
    const result = await runCommand(() => start(vi.fn()));
    expect(prompt).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('Sign in with your browser? [y/N]'));
    expect(result.stdout).toContain('npx skillscat login');
    expect(request).not.toHaveBeenCalled();
    expect(result.exitCode).toBeNull();
  });

  it('keeps paginated private search machine-readable and scoped to the authenticated principal', async () => {
    await configureAuth('local-search-fixture');
    const request = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({ total: 5, skills: [skill] }));
    vi.stubGlobal('fetch', request);
    const result = await runCommand(() => search('发布 文档', { private: true, page: '3', limit: '2', json: true }));
    expect(result.stderr).toBe('');
    expect(JSON.parse(result.stdout)).toEqual({ total: 5, limit: 2, page: 3, skills: [skill] });
    const [url, init] = request.mock.calls[0];
    expect(Object.fromEntries(new URL(url).searchParams)).toMatchObject({
      q: '发布 文档', limit: '2', offset: '4', include_private: 'true', private_only: 'true',
    });
    expect(init?.headers).toMatchObject({ Authorization: 'Bearer local-search-fixture' });
  });

  it('does not silently return public results on missing login, insufficient scope or an older registry', async () => {
    const request = vi.fn(async () => Response.json({ total: 1, skills: [{ ...skill, visibility: 'public' }] }));
    vi.stubGlobal('fetch', request);
    const run = () => runCommand(() => search('', { private: true, json: true }));
    expect(await run()).toMatchObject({ exitCode: 1, stdout: '', stderr: expect.stringContaining('login') });
    expect(request).not.toHaveBeenCalled();
    await configureAuth('local-search-fixture');
    request.mockResolvedValueOnce(new Response(null, { status: 403 }));
    expect(await run()).toMatchObject({ exitCode: 1, stdout: '', stderr: expect.stringContaining('Access denied') });
    expect(await run()).toMatchObject({ exitCode: 1, stdout: '', stderr: expect.stringContaining('private filter') });
  });

  it('keeps private installs on the registry and refuses changed visibility, aliases and repository flags', async () => {
    const run = () => runCommand(() => add(skill.slug, { private: true, yes: true }));
    const request = vi.fn(async (_url: string) => new Response(null, { status: 404 }));
    vi.stubGlobal('fetch', request);
    expect((await run()).stderr).toContain('login');
    await configureAuth('local-search-fixture');
    for (const mismatch of [{ repo: true }, { skill: ['other'] }, { list: true }]) {
      expect((await runCommand(() => add(skill.slug, { private: true, ...mismatch }))).exitCode).toBe(1);
    }
    expect(request).not.toHaveBeenCalled();
    for (const mismatch of [{ visibility: 'public' }, { visibility: 'unlisted' }, { slug: 'other/alias' }]) {
      request.mockResolvedValueOnce(Response.json({ ...skill, content: 'skill', ...mismatch }));
      expect((await run()).stderr).toContain('exact private skill');
    }
    expect((await run()).stderr).toContain('no longer available');
    expect(request.mock.calls.map(([url]) => new URL(url).pathname)).toEqual(
      Array(4).fill('/registry/skill/' + skill.slug)
    );
    expect(getInstalledSkills()).toEqual([]);
  });

  it('rejects invalid pages and unavailable terminal controls before making requests', async () => {
    const request = vi.fn();
    vi.stubGlobal('fetch', request);
    for (const options of [{ page: '0' }, { page: '1.5' }, { page: '9999999999999999999' }, { interactive: true, json: true }]) {
      expect(await runCommand(() => search('review', options))).toMatchObject({ exitCode: 1, stdout: '' });
    }
    expect(request).not.toHaveBeenCalled();
  });

  it('navigates the next and previous pages, previews and exits without installing', async () => {
    mockInteractiveTerminal();
    const request = vi.fn(async (_url: string) => Response.json({ total: 2, skills: [skill] }));
    vi.stubGlobal('fetch', request);
    vi.spyOn(inquirer, 'prompt')
      .mockResolvedValueOnce({ result: 'next' }).mockResolvedValueOnce({ result: 'previous' })
      .mockResolvedValueOnce({ result: '0' }).mockResolvedValueOnce({ action: 'back' })
      .mockResolvedValueOnce({ result: 'done' });
    const result = await runCommand(() => search('review', { interactive: true, limit: '1' }));
    expect(result.stdout).toContain(`npx skillscat add ${skill.slug} --private`);
    expect(request.mock.calls.map(([url]) => new URL(url).searchParams.get('offset'))).toEqual([null, '1', null]);
    expect(getInstalledSkills()).toEqual([]);
  });

  it('never resolves a stale selection as a repository or a local source', async () => {
    await configureAuth('local-search-fixture');
    mockInteractiveTerminal();
    const request = vi.fn(async (_url: string) => new Response(null, { status: 404 }))
      .mockResolvedValueOnce(Response.json({ total: 1, skills: [skill] }));
    vi.stubGlobal('fetch', request);
    vi.spyOn(inquirer, 'prompt').mockResolvedValueOnce({ result: '0' }).mockResolvedValueOnce({ action: 'install' });
    const result = await runCommand(() => search('review', { interactive: true }));
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('no longer available');
    expect(request.mock.calls.map(([url]) => new URL(url).pathname)).toEqual(['/registry/search', '/registry/skill/' + skill.slug]);
    expect(getInstalledSkills()).toEqual([]);
  });

  it('wraps wide characters, accents and long descriptions while preserving a copyable slug', async () => {
    const result = await runCommand(() => ui.skillSummary({
      index: 2, identifier: skill.slug, name: '文档', highlight: 'Visibility: private', metadata: ['tools'],
      description: ('脚本👩🏽‍💻e\u0301 \x1b]52;c;payload\x07').repeat(25),
    }, 32));
    expect(result.stdout).toContain(skill.slug);
    expect(result.stdout).not.toContain('payload');
    expect(result.stdout).toContain('脚本👩🏽‍💻e\u0301');
    for (const line of result.stdout.split('\n')) expect(stringWidth(line)).toBeLessThanOrEqual(32);
    expect(result.stdout.endsWith('…')).toBe(true);
  });

  it('cancels removal by default, distinguishes like-named sources, and removes only a selected target', async () => {
    mockInteractiveTerminal();
    const files = ['codex', 'cursor'].map((agent) => {
      const file = localFile('.' + agent);
      recordInstallation({ name: skill.name, registrySlug: agent + '/notes', agents: [agent], global: false,
        installedAt: 1, installRoot: process.cwd(), description: '', path: 'SKILL.md' });
      return file;
    });
    const confirm = vi.spyOn(ui, 'prompt').mockResolvedValue('');
    expect((await runCommand(() => remove(skill.name, { yes: true }))).exitCode).toBe(1);
    const check = await runCommand(() => update(skill.name, { yes: true }));
    expect(check.exitCode).toBe(1);
    expect(check.stderr).toContain('different sources');
    expect(confirm).not.toHaveBeenCalled();
    const cancelled = await runCommand(() => remove('codex/notes', {}));
    expect(cancelled.stdout).toContain('Removal cancelled');
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('[y/N]'));
    expect(files.every((file) => existsSync(file))).toBe(true);
    await runCommand(() => remove('codex/notes', { yes: true }));
    expect(existsSync(files[0])).toBe(false);
    expect(existsSync(files[1])).toBe(true);
    const output = await runCommand(() => list({ json: true }));
    expect(JSON.parse(output.stdout)).toMatchObject({ total: 1, skills: [{ slug: 'cursor/notes', scope: 'project', managed: true }] });
  });

  it.each(['private', 'unlisted'])('keeps %s installation and update content out of the reusable cache', async (visibility) => {
    let content = 'First';
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const path = decodeURIComponent(new URL(url).pathname);
      if (path === '/registry/skill/' + skill.slug) return Response.json({
        ...skill, visibility, content, license: 'MIT', licenseStatus: 'redistributable',
      });
      if (path.endsWith('/files')) return Response.json({ files: [{ path: 'SKILL.md', content }] });
      if (path.endsWith('/track-install')) return Response.json({});
      throw new Error('Unexpected request');
    }));
    await configureAuth('local-search-fixture');
    const result = await runCommand(() => add(skill.slug, { private: visibility === 'private', yes: true, agent: ['codex'] }));
    expect(result.exitCode).toBeNull();
    expect(existsSync(getSkillsCacheDir())).toBe(false);
    content = 'Second';
    expect((await runCommand(() => update(skill.slug, { project: true }))).exitCode).toBeNull();
    expect(readFileSync(join('.codex', 'skills', skill.name, 'SKILL.md'), 'utf8')).toBe(content);
    expect(existsSync(getSkillsCacheDir())).toBe(false);
  });

  it('binds updates and remote audits to the original registry and validates bundle identity before writes', async () => {
    let id = 'catalog-original';
    let bundleId = id;
    let visibility = 'private';
    let bundleVisibility = visibility;
    let content = 'Original';
    let offline = false;
    const request = vi.fn(async (url: string) => {
      const path = decodeURIComponent(new URL(url).pathname);
      if (path === '/registry/skill/' + skill.slug) return Response.json({ ...skill, id, visibility, content });
      if (path.endsWith('/files')) return offline
        ? Response.json({ error: 'Missing companion file' }, { status: 503 })
        : Response.json({ skillId: bundleId, visibility: bundleVisibility, files: [{ path: 'SKILL.md', content }] });
      if (path.endsWith('/track-install')) return Response.json({});
      throw new Error('Unexpected request');
    });
    vi.stubGlobal('fetch', request);
    await configureAuth('local-search-fixture');
    const addPrivate = () => runCommand(() => add(skill.slug, { private: true, yes: true, agent: ['codex'] }));
    const updatePrivate = () => runCommand(() => update(skill.slug, { project: true, yes: true }));
    expect((await addPrivate()).exitCode).toBeNull();
    const file = join('.codex', 'skills', skill.name, 'SKILL.md');
    const [record] = getInstalledSkills();
    expect(record).toMatchObject({
      registryUrl: 'http://localhost:3000/registry', registryId: id, visibility: 'private', registrySlug: skill.slug,
    });
    expect((await runCommand(() => list({}))).stdout).toContain('Private');
    await configureRegistry('https://other.example/registry');
    request.mockClear();
    expect((await updatePrivate()).stderr).toContain('different registry');
    expect((await runCommand(() => audit({ project: true }))).stderr).toContain('Only local files');
    expect(request).not.toHaveBeenCalled();
    await configureRegistry('http://localhost:3000/registry');
    content = 'New copy';
    visibility = 'public';
    expect((await updatePrivate()).exitCode).toBe(1);
    visibility = 'private';
    id = 'replacement';
    expect((await updatePrivate()).stderr).toContain('identity');
    id = 'catalog-original';
    bundleId = 'replacement';
    expect((await updatePrivate()).stderr).toContain('changed while fetching files');
    expect((await addPrivate()).exitCode).toBe(1);
    bundleId = id;
    bundleVisibility = 'public';
    expect((await updatePrivate()).exitCode).toBe(1);
    bundleVisibility = 'private';
    offline = true;
    expect((await updatePrivate()).stderr).toContain('left unchanged');
    expect(readFileSync(file, 'utf8')).toBe('Original');
    expect(getInstalledSkills()).toEqual([record]);

    offline = false;
    mockInteractiveTerminal();
    const confirmation = vi.spyOn(ui, 'prompt').mockResolvedValue('');
    expect((await runCommand(() => update(skill.slug, { project: true, check: true }))).exitCode).toBeNull();
    expect(confirmation).not.toHaveBeenCalled();
    const cancelled = await runCommand(() => update(skill.slug, { project: true }));
    expect(cancelled.stdout).toContain('Review updates');
    expect(cancelled.stdout).toContain(skill.slug);
    expect(cancelled.stdout).toContain('Update cancelled');
    expect(confirmation).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('[y/N]'));
    expect(readFileSync(file, 'utf8')).toBe('Original');
    expect((await updatePrivate()).exitCode).toBeNull();
    expect(confirmation).toHaveBeenCalledTimes(1);
    expect(readFileSync(file, 'utf8')).toBe(content);
    expect(existsSync(getSkillsCacheDir())).toBe(false);
  });

  it('rejects credential filenames before sending the first publishing preview', async () => {
    await configureAuth('local-search-fixture');
    localFile('.codex');
    const path = join('.codex', 'skills', skill.name);
    writeFileSync(join(path, '.dev.vars.local'), 'placeholder');
    const request = vi.fn();
    vi.stubGlobal('fetch', request);
    const result = await runCommand(() => publish(path, { yes: true, private: true }));
    expect(result.stderr).toContain('credential file');
    expect(request).not.toHaveBeenCalled();
  });
});
