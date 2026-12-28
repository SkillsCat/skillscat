import { describe, expect, it, vi } from 'vitest';
import { createMigratedDb } from './helpers/migrated-db';
import { buildUploadBundleFileTree, collectPreviewUploadBundle, computeUploadBundleMetadata } from '../src/lib/server/skill/upload-bundle';
import { loadSkillReadmeFromR2 } from '../src/lib/server/db/business/readme';
import { readSkillObject } from '../src/lib/server/skill/r2-object';
import { resolveSkillFiles } from '../src/lib/server/skill/files';
import { resolveOpenClawBundleFiles } from '../src/lib/server/openclaw/bundle-files';
import { deleteOpenClawCurrentFiles, replaceOpenClawCurrentFiles } from '../src/lib/server/openclaw/compat-store';
import { GET as readFile } from '../src/routes/api/skills/[slug]/file/+server';
import { loadSkillMdForClassification } from '../workers/classification';
import { loadSkillTextFilesFromR2, type SecuritySkillRow } from '../workers/shared/security/skill';

const slug = 'team/demo';
const prefix = 'skills/team/demo/';
const files = collectPreviewUploadBundle([
  { path: 'examples/data.csv', content: 'a,b,c' },
  { path: 'run.lua', content: 'return 1' },
], '# Current');
const tree = buildUploadBundleFileTree(files).fileTree;
const owned = { skillId: 'a', sourceType: 'upload' };
const other = { skillId: 'b', uploadedAt: '2025-01-01' };

async function fixture(legacy: boolean) {
  const { sqlite, db } = createMigratedDb();
  const { manifestFiles } = await computeUploadBundleMetadata(files);
  const structure = JSON.stringify({ fileTree: tree, files: legacy ? undefined : manifestFiles });
  sqlite.exec(`
    INSERT INTO user(id, name, email, email_verified, created_at, updated_at)
      VALUES ('owner', 'Owner', 'owner@example.org', 1, 1, 1);
    INSERT INTO skills(id, name, slug, owner_id, visibility, source_type, readme)
      VALUES ('a', 'Demo', 'team/demo', 'owner', 'private', 'upload', '# Current');
  `);
  sqlite.prepare("UPDATE skills SET file_structure = ? WHERE id = 'a'").run(structure);
  const entries = new Map<string, { content: string; metadata: Record<string, string> }>(
    files.map((file) => [prefix + file.path, { content: file.content, metadata: owned }])
  );
  entries.set(prefix + 'orphan.txt', { content: 'Another skill', metadata: other });
  const get = vi.fn(async (key: string) => {
    const entry = entries.get(key);
    if (!entry) return null;
    return { text: async () => entry.content, customMetadata: entry.metadata };
  });
  const r2 = { get } as unknown as R2Bucket;
  const request = new Request('https://skills.cat/api/skills/team%2Fdemo/files');
  const locals = { auth: async () => ({ user: { id: 'owner' } }) } as unknown as App.Locals;
  const bundle = (authorized = true) =>
    resolveSkillFiles({ db, r2, request, locals: authorized ? locals : {} as App.Locals }, { slug });
  const openClaw = () => resolveOpenClawBundleFiles({
    skill: { id: 'a', slug, repoOwner: 'team', repoName: 'demo', skillPath: '', sourceType: 'upload',
      fileStructure: tree, readme: '# Current' },
    r2,
  });
  const file = (path: string) => readFile({
    params: { slug }, platform: { env: { DB: db, R2: r2 } }, locals, request,
    url: new URL(`https://skills.cat/api/skills/team%2Fdemo/file?path=${encodeURIComponent(path)}`),
  } as never);
  const scan = () => loadSkillTextFilesFromR2({
    id: 'a', slug, source_type: 'upload', file_structure: structure, visibility: 'private',
  } as SecuritySkillRow, { R2: r2 });
  return { sqlite, entries, get, bundle, openClaw, file, scan };
}

describe('uploaded bundle identity and completeness', () => {
  it.each([true, false])('reads only declared text files with no listing (legacy tree = %j)', async (legacy) => {
    const { sqlite, get, bundle, openClaw, file, scan } = await fixture(legacy);
    try {
      await expect(bundle(false)).rejects.toMatchObject({ status: 401 });
      expect(get).not.toHaveBeenCalled();
      const result = await bundle();
      expect(result).toMatchObject({
        cacheControl: 'private, no-store', cacheStatus: 'BYPASS',
        data: { skillId: 'a', visibility: 'private', folderName: 'demo' },
      });
      expect(result.data.files).toHaveLength(3);
      expect(get).toHaveBeenCalledTimes(3);
      expect(await openClaw()).toEqual(files.map(({ path, content }) => ({ path, content })));
      expect((await scan()).map((f) => f.path).sort()).toEqual(['SKILL.md', 'examples/data.csv', 'run.lua']);
      expect(await (await file('run.lua')).json()).toEqual({ path: 'run.lua', content: 'return 1' });
      await expect(file('orphan.txt')).rejects.toMatchObject({ status: 404 });
      expect(get).not.toHaveBeenCalledWith(prefix + 'orphan.txt');
    } finally { sqlite.close(); }
  });

  it('keeps the matching DB readme but refuses an incomplete or foreign companion bundle', async () => {
    const { sqlite, entries, bundle, openClaw, file } = await fixture(false);
    try {
      entries.set(prefix + 'SKILL.md', { content: 'stale', metadata: { commitSha: 'abc' } });
      expect((await bundle()).data.files.find((f) => f.path === 'SKILL.md')?.content).toBe('# Current');
      entries.set(prefix + 'run.lua', { content: 'foreign', metadata: other });
      await expect(file('run.lua')).rejects.toMatchObject({ status: 404 });
      await expect(bundle()).rejects.toMatchObject({ status: 503 });
      await expect(openClaw()).rejects.toThrow(/incomplete/);
      entries.delete(prefix + 'run.lua');
      await expect(bundle()).rejects.toMatchObject({ status: 503 });
    } finally { sqlite.close(); }
  });

  it('ignores a conflicting legacy sibling during GitHub detail and classification reads', async () => {
    const cancel = vi.fn(async () => {});
    const get = vi.fn(async (key: string) => key === prefix + 'SKILL.md'
      ? { customMetadata: other, body: { cancel }, text: async () => 'wrong source' }
      : null);
    const R2 = { get } as unknown as R2Bucket;
    const detail = { id: 'a', slug, name: 'demo', repoOwner: 'team', repoName: 'demo', skillPath: '', sourceType: 'github' };
    expect(await loadSkillReadmeFromR2({ R2 }, detail)).toBeNull();
    expect(await loadSkillMdForClassification({ R2, DB: {} as D1Database }, 'a', 'skills/other/path/SKILL.md', {
      slug, source_type: 'github', repo_owner: 'team', repo_name: 'demo', skill_path: null, readme: 'Current',
    })).toBe('Current');
    expect(get).not.toHaveBeenCalledWith('skills/other/path/SKILL.md');
    expect(cancel).toHaveBeenCalledTimes(2);
    expect(await readSkillObject(R2, prefix + 'SKILL.md', 'github')).toBeNull();
  });

  it('limits OpenClaw replacement and rollback to objects belonging to the current skill', async () => {
    const objects = [
      { key: prefix + 'SKILL.md', customMetadata: owned, etag: 'old' },
      { key: prefix + 'other/SKILL.md', customMetadata: other, etag: 'other' },
      { key: prefix + 'repo.md', customMetadata: { blobSha: 'github' }, etag: 'git' },
    ];
    const put = vi.fn(async () => ({ etag: 'new' }));
    const remove = vi.fn();
    const r2 = { list: async () => ({ objects, truncated: false }), put, delete: remove } as unknown as R2Bucket;
    await replaceOpenClawCurrentFiles(r2, slug, files, 'a');
    expect(put).toHaveBeenCalledWith(prefix + 'SKILL.md', '# Current', expect.objectContaining({
      customMetadata: owned, onlyIf: { etagMatches: 'old' },
    }));
    expect(put).toHaveBeenCalledWith(prefix + 'run.lua', 'return 1', expect.objectContaining({
      customMetadata: owned, onlyIf: { etagDoesNotMatch: '*' },
    }));
    expect(remove).not.toHaveBeenCalled();
    await deleteOpenClawCurrentFiles(r2, slug, 'a');
    expect(remove).toHaveBeenCalledExactlyOnceWith([prefix + 'SKILL.md']);
  });

  it('rejects a path that is both file and directory regardless of input order', () => {
    const entries = [{ path: 'data', content: 'one' }, { path: 'data/other.csv', content: 'two' }];
    for (const input of [entries, [...entries].reverse()]) {
      expect(() => collectPreviewUploadBundle(input, '# Test')).toThrow(expect.objectContaining({
        status: 400, body: { message: expect.stringContaining('directory') },
      }));
    }
  });
});
