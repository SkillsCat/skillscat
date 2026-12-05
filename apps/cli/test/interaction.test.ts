import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import inquirer from 'inquirer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { add } from '../src/commands/add';
import { convert } from '../src/commands/convert';
import { list } from '../src/commands/list';
import { remove } from '../src/commands/remove';
import { search } from '../src/commands/search';
import { submit } from '../src/commands/submit';
import { update } from '../src/commands/update';
import * as ui from '../src/utils/core/ui';
import { getInstalledSkills, recordInstallation } from '../src/utils/storage/db';
import { configureAuth, configureRegistry, createWorkspace, resetTestConfigDir } from './helpers/env';
import { mockInteractiveTerminal, runCommand } from './helpers/output';

const catalog = [
  { name: 'First Skill', slug: 'owner/nested/first', skillPath: 'examples/one/demo' },
  { name: 'Second Skill', slug: 'owner/nested/second', skillPath: 'examples/two/demo' },
];
const content = (name: string, version: string) => `---\nname: ${name}\ndescription: Test\n---\n${version}`;

function mockRegistry() {
  const state = { version: 'v1', companions: [] as Array<{ path: string; content: string }> };
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const path = decodeURIComponent(new URL(String(input)).pathname);
    if (path === '/registry/repo/owner/repo') return Response.json({ skills: catalog, total: catalog.length });
    if (path.endsWith('/track-install')) return Response.json({});
    for (const entry of catalog) {
      const document = content(entry.name, state.version);
      if (path === '/registry/skill/' + entry.slug) return Response.json({ ...entry, owner: 'owner', repo: 'repo', licenseStatus: 'redistributable', license: 'MIT', content: document });
      if (path === '/api/skills/' + entry.slug + '/files') return Response.json({ files: [{ path: 'SKILL.md', content: document }, ...state.companions] });
    }
    return new Response(null, { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);
  return { state, fetchMock };
}

function writeSkill(path: string, name: string, version: string): string {
  mkdirSync(path, { recursive: true });
  const file = join(path, 'SKILL.md');
  writeFileSync(file, content(name, version));
  return file;
}

describe('CLI user workflows', () => {
  beforeEach(async () => {
    createWorkspace('interactions');
    resetTestConfigDir();
    await configureRegistry('http://localhost:3000/registry');
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  it('uses published slugs for search installation hints and labels legacy repository identifiers separately', async () => {
    const skill = { owner: 'team', repo: 'collection', stars: 1, categories: [], platform: 'github' };
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ total: 7, skills: [
      { ...skill, name: 'Legacy' }, { ...skill, name: 'Indexed', slug: 'team/nested/published' },
    ] })));
    const result = await runCommand(() => search('review'));
    expect(result.stdout).toContain('Showing 2 of 7 skills');
    expect(result.stdout).toContain('Repository');
    expect(result.stdout).toContain('team/collection');
    expect(result.stdout).toContain('npx skillscat add team/nested/published');
    expect(result.stdout).not.toContain('npx skillscat add team/collection');
  });

  it('previews the selected repository path and exact slug with one metadata request', async () => {
    const { fetchMock } = mockRegistry();
    const result = await runCommand(() => add('owner/repo', { list: true, skill: ['examples/two/demo'] }));
    expect(result.exitCode).toBeNull();
    expect(result.stdout).toContain('npx skillscat add owner/nested/second');
    expect(result.stdout).not.toContain(catalog[0].slug);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(getInstalledSkills()).toEqual([]);
  });

  it('uses checkbox selections for remote skills and target agents', async () => {
    mockRegistry();
    mockInteractiveTerminal();
    vi.spyOn(inquirer, 'prompt').mockResolvedValueOnce({ skills: ['1'] }).mockResolvedValueOnce({ agents: ['codex'] });
    vi.spyOn(ui, 'prompt').mockResolvedValue('y');
    await runCommand(() => add('owner/repo', { repo: true }));
    expect(getInstalledSkills()).toMatchObject([{ registrySlug: catalog[1].slug, agents: ['codex'] }]);
    expect(existsSync(join(process.cwd(), '.codex/skills/First Skill'))).toBe(false);
  });

  it.each(['add', 'update'])('keeps the installed bundle and its tracking record when %s cannot replace a companion', async (command) => {
    const { state } = mockRegistry();
    const entry = catalog[0];
    const options = { yes: true, agent: ['codex'] };
    state.companions = [{ path: 'old.md', content: 'original' }];
    await runCommand(() => add(entry.slug, options));
    const before = getInstalledSkills();
    const target = join(process.cwd(), '.codex/skills', entry.name);
    mkdirSync(join(target, 'notes'));
    writeFileSync(join(target, 'notes/local.md'), 'mine');
    state.version = 'v2';
    state.companions = [{ path: 'notes', content: 'upstream file' }];
    const result = await runCommand(() => command === 'add' ? add(entry.slug, { ...options, force: true }) : update(entry.slug, { project: true }));
    expect(result.exitCode).toBe(1);
    expect(readFileSync(join(target, 'SKILL.md'), 'utf8')).toBe(content(entry.name, 'v1'));
    expect(readFileSync(join(target, 'old.md'), 'utf8')).toBe('original');
    expect(readFileSync(join(target, 'notes/local.md'), 'utf8')).toBe('mine');
    expect(getInstalledSkills()).toEqual(before);
  });

  it.each(['private', 'unlisted', 'public'])('reports an unavailable %s upload bundle without querying a repository', async (visibility) => {
    const entry = catalog[0];
    const requests: URL[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      requests.push(url);
      if (url.pathname === '/registry/skill/' + entry.slug) return Response.json({ ...entry, githubUrl: '',
        owner: 'owner', repo: 'display-name', visibility, licenseStatus: visibility === 'private' ? undefined : 'redistributable', content: content(entry.name, 'v1') });
      return new Response(null, { status: 503 });
    }));
    const result = await runCommand(() => add(entry.slug, { yes: true, agent: ['codex'] }));
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('bundle');
    expect(requests.map((url) => url.hostname)).toEqual(['localhost', 'localhost']);
    expect(getInstalledSkills()).toEqual([]);
  });

  it('does not interpret a registry outage as permission to install a different repository', async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 503 }));
    vi.stubGlobal('fetch', fetchMock);
    const result = await runCommand(() => add('owner/repo', { yes: true }));
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('--repo');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(getInstalledSkills()).toEqual([]);
  });

  it('keeps changed copies with --yes, overwrites with --force, and only tracks actual writes', async () => {
    const { fetchMock } = mockRegistry();
    const skill = catalog[0];
    const file = writeSkill(join(process.cwd(), '.codex/skills', skill.name), skill.name, 'local');
    const flags = { yes: true, agent: ['codex'] };
    const kept = await runCommand(() => add(skill.slug, flags));
    expect(kept.stderr).toContain('--force');
    expect(kept.stdout).not.toContain('up to date');
    expect(readFileSync(file, 'utf8')).toContain('local');
    expect(getInstalledSkills()).toEqual([]);
    await runCommand(() => add(skill.slug, { ...flags, force: true }));
    await runCommand(() => add(skill.slug, flags));
    expect(readFileSync(file, 'utf8')).toBe(content(skill.name, 'v1'));
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/track-install'))).toHaveLength(1);
  });

  it('updates by slug in the requested scope and removes only the matching installation', async () => {
    const { state } = mockRegistry();
    const entry = catalog[0];
    const originalRoot = process.cwd();
    const relativeFile = join('.codex', 'skills', entry.name, 'SKILL.md');
    await runCommand(() => add(entry.slug, { yes: true, agent: ['codex'] }));
    await runCommand(() => add(entry.slug, { yes: true, globalAgent: ['codex'] }));
    const secondRoot = createWorkspace('second-project');
    await runCommand(() => add(entry.slug, { yes: true, agent: ['codex'] }));
    state.version = 'v2';
    await runCommand(() => update(entry.slug, { project: true, check: true }));
    expect(readFileSync(join(secondRoot, relativeFile), 'utf8')).toBe(content(entry.name, 'v1'));
    await runCommand(() => update(entry.slug, { project: true }));
    expect(readFileSync(join(secondRoot, relativeFile), 'utf8')).toBe(content(entry.name, 'v2'));
    expect(readFileSync(join(originalRoot, relativeFile), 'utf8')).toBe(content(entry.name, 'v1'));
    expect(readFileSync(join(process.env.SKILLSCAT_TEST_HOME!, relativeFile), 'utf8')).toBe(content(entry.name, 'v1'));
    await runCommand(() => update(entry.slug, { global: true }));
    expect(readFileSync(join(process.env.SKILLSCAT_TEST_HOME!, relativeFile), 'utf8')).toBe(content(entry.name, 'v2'));

    const cursor = writeSkill(join(secondRoot, '.cursor/skills', entry.name), entry.name, 'another source');
    recordInstallation({ name: entry.name, description: '', agents: ['cursor'], global: false, installedAt: 1,
      registrySlug: 'another/first', path: 'SKILL.md', installRoot: secondRoot });
    const listing = await runCommand(() => list({ agent: ['codex'] }));
    expect(listing.stdout).toContain(entry.slug);
    expect(listing.stdout).toContain('Tracked installations: 1');
    await runCommand(() => remove(entry.slug, {}));
    expect(existsSync(join(secondRoot, relativeFile))).toBe(false);
    expect(existsSync(cursor)).toBe(true);
    expect(existsSync(join(originalRoot, relativeFile))).toBe(true);
    await runCommand(() => remove(entry.slug, { global: true }));
  });

  it('removes a listed unmanaged skill by display name and preserves ordinary directories', async () => {
    const base = join(process.cwd(), '.codex/skills');
    writeSkill(join(base, 'folder'), 'Display Name', 'unmanaged');
    mkdirSync(join(base, 'scratch'));
    writeFileSync(join(base, 'scratch/notes.txt'), 'keep');
    expect((await runCommand(() => remove('scratch', {}))).exitCode).toBe(1);
    expect(readFileSync(join(base, 'scratch/notes.txt'), 'utf8')).toBe('keep');
    await runCommand(() => remove('Display Name', {}));
    expect(existsSync(join(base, 'folder'))).toBe(false);
  });

  it('preserves companion files in a non-empty destination without a definition', async () => {
    const source = join(process.cwd(), 'source');
    writeSkill(source, 'demo', 'v1');
    writeFileSync(join(source, 'guide.txt'), 'new');
    const target = join(process.cwd(), '.codex/skills/demo');
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, 'guide.txt'), 'keep');
    const result = await runCommand(() => add(source, { yes: true, agent: ['codex'] }));
    expect(result.stderr).toContain('--force');
    expect(readFileSync(join(target, 'guide.txt'), 'utf8')).toBe('keep');
    expect(existsSync(join(target, 'SKILL.md'))).toBe(false);
  });

  it('keeps files behind a linked agent directory when removal is requested', async () => {
    const base = join(process.cwd(), 'shared');
    const file = writeSkill(join(base, 'skills/demo'), 'demo', 'keep');
    symlinkSync(base, '.codex', 'dir');
    expect((await runCommand(() => remove('demo', { agent: ['codex'] }))).exitCode).toBe(1);
    expect(existsSync(file)).toBe(true);
  });

  it('retains the previous target after a failed conversion and clears obsolete tracking after a successful copy', async () => {
    const previous = writeSkill(join(process.cwd(), '.codex/skills/demo'), 'demo', 'previous');
    recordInstallation({ name: 'demo', description: '', registrySlug: 'owner/previous', path: 'SKILL.md',
      global: false, installRoot: process.cwd(), installedAt: 1, agents: ['codex'] });
    const source = writeSkill(join(process.cwd(), '.agents/demo'), 'demo', 'untracked');
    if (process.platform !== 'win32') {
      chmodSync(source, 0);
      try {
        expect((await runCommand(() => convert('codex', { force: true }))).exitCode).toBe(1);
        expect(readFileSync(previous, 'utf8')).toContain('previous');
        expect(getInstalledSkills()[0].registrySlug).toBe('owner/previous');
      } finally { chmodSync(source, 0o644); }
    }
    await runCommand(() => convert('codex', { force: true }));
    expect(readFileSync(previous, 'utf8')).toContain('untracked');
    expect(getInstalledSkills()).toEqual([]);
  });

  it('submits the current nested skill from a Git repository without package metadata', async () => {
    execFileSync('git', ['init', '-q']);
    execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:owner/example.git']);
    writeSkill(join(process.cwd(), 'a'), 'first', '');
    writeSkill(join(process.cwd(), 'b'), 'second', '');
    const root = process.cwd();
    await configureAuth('fixture-token');
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => Response.json({ success: true }));
    vi.stubGlobal('fetch', fetchMock);
    await runCommand(() => submit());
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toEqual({ url: 'https://github.com/owner/example' });
    process.chdir(join(root, 'b'));
    await runCommand(() => submit());
    expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body))).toEqual({ url: 'https://github.com/owner/example', skillPath: 'b' });
  });
});
