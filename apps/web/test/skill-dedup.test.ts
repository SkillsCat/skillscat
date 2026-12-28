import { createSkill } from '../workers/indexing';
import { createMigratedDb } from './helpers/migrated-db';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';

import {
  chooseCanonicalSkillCandidate,
  computeBundleHashes,
  computeBundleManifestHash,
  computeExactBundleFingerprint,
  computeSkillMdHashes,
  computeStandaloneSkillBundleHashes,
  findSkillsByExactHashGroup,
  findSkillsByHashGroup,
  storeSkillHashes,
} from '../src/lib/server/skill/dedup';

describe('combined bundle hashing', () => {
  it('matches fingerprints captured from the pre-optimization revision', async () => {
    // 4b17b853: fixed expectations must not follow refactors of the old helpers.
    expect(await computeBundleHashes([
      { path: ' z\\nested//file.ts ', sha: 'def', size: 23, type: 'text' },
      { path: '/skill.md', sha: 'abc', size: 12, type: 'text' },
      { path: '目录/文件', sha: '', size: 0, type: '' },
      { path: 'no-metadata' },
    ], 'normalized-readme')).toEqual({
      bundleExactHash: '278b94d730a58089930c8d819425f9d32911e4331ed7e96d01077f6f3ee90f7c',
      bundleManifestHash: '7b44c4a80e5bf4b64a0f93f9d3fd5d3bb09b1484c07eaaf79575893631211e03',
    });
  });

  it('preserves both existing fingerprints and leaves input untouched', async () => {
    const manifests = [
      [],
      [{ path: '/skill.md', sha: 'abc', size: 12, type: 'text' }],
      [
        { path: ' z\\nested//file.ts ', sha: 'def', size: 23, type: 'text' },
        { path: '/skill.md', sha: 'abc', size: 12, type: 'text' },
        { path: '目录/文件', sha: '', size: 0, type: '' },
        { path: 'no-metadata' },
      ],
    ];
    for (const files of manifests) {
      const before = structuredClone(files);
      const expected = {
        bundleExactHash: await computeExactBundleFingerprint(files),
        bundleManifestHash: await computeBundleManifestHash(files, 'normalized-readme'),
      };
      expect(await computeBundleHashes(files, 'normalized-readme')).toEqual(expected);
      expect(await computeBundleHashes([...files].reverse(), 'normalized-readme')).toEqual(expected);
      expect(files).toEqual(before);
    }
  });
});

class SqliteD1Statement {
  private params: unknown[] = [];

  constructor(
    private readonly db: DatabaseSync,
    private readonly sql: string
  ) {}

  bind(...params: unknown[]) {
    this.params = params;
    return this;
  }

  async all<T>() {
    return {
      results: this.db.prepare(this.sql).all(...this.params) as T[],
    };
  }

  async first<T>() {
    return (this.db.prepare(this.sql).get(...this.params) as T | undefined) ?? null;
  }

  async run() {
    this.db.prepare(this.sql).run(...this.params);
    return { success: true };
  }
}

class SqliteD1Database {
  constructor(private readonly db: DatabaseSync) {}

  prepare(sql: string) {
    return new SqliteD1Statement(this.db, sql);
  }

  async batch(statements: SqliteD1Statement[]) {
    return Promise.all(statements.map((statement) => statement.run()));
  }
}

function createHashDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE skills (
      license_status TEXT NOT NULL DEFAULT 'redistributable',
      license_label TEXT, license_source TEXT, license_checked_at INTEGER, license_next_check_at INTEGER,
      first_published_at INTEGER,
      id TEXT PRIMARY KEY NOT NULL,
      name TEXT,
      slug TEXT NOT NULL,
      description TEXT,
      repo_owner TEXT,
      repo_name TEXT,
      skill_path TEXT,
      github_url TEXT,
      source_type TEXT NOT NULL,
      visibility TEXT NOT NULL,
      owner_id TEXT,
      org_id TEXT,
      stars INTEGER DEFAULT 0,
      forks INTEGER DEFAULT 0,
      content_hash TEXT,
      commit_sha TEXT,
      last_commit_at INTEGER,
      skill_md_first_commit_at INTEGER,
      repo_created_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER,
      indexed_at INTEGER,
      file_structure TEXT,
      readme TEXT
    );

    CREATE TABLE content_hashes (
      id TEXT PRIMARY KEY NOT NULL,
      skill_id TEXT NOT NULL,
      hash_type TEXT NOT NULL,
      hash_value TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE UNIQUE INDEX content_hashes_unique_idx
      ON content_hashes (skill_id, hash_type);
    CREATE INDEX content_hashes_lookup_idx
      ON content_hashes (hash_type, hash_value);
  `);
  return db;
}

describe('skill dedup helpers', () => {
  it('stores all available hashes in one D1 batch', async () => {
    const sqlite = createHashDb();
    const db = new SqliteD1Database(sqlite);

    await storeSkillHashes(db as never, 'skill-1', {
      fullHash: 'full-hash',
      normalizedHash: 'normalized-hash',
      bundleExactHash: 'bundle-exact-hash',
      bundleManifestHash: 'bundle-manifest-hash',
    });

    expect(sqlite.prepare(`
      SELECT hash_type, hash_value
      FROM content_hashes
      WHERE skill_id = 'skill-1'
      ORDER BY hash_type
    `).all()).toEqual([
      { hash_type: 'bundle_exact', hash_value: 'bundle-exact-hash' },
      { hash_type: 'bundle_manifest', hash_value: 'bundle-manifest-hash' },
      { hash_type: 'full', hash_value: 'full-hash' },
      { hash_type: 'normalized', hash_value: 'normalized-hash' },
    ]);
  });

  it('keeps the bundle hash stable when SKILL.md only differs by formatting', async () => {
    const compact = '# Agent\n\nUse the tool.\n';
    const spaced = '  # Agent\r\n\r\nUse the tool.\r\n';
    const compactHashes = await computeSkillMdHashes(compact);
    const spacedHashes = await computeSkillMdHashes(spaced);

    expect(compactHashes.fullHash).not.toBe(spacedHashes.fullHash);
    expect(compactHashes.normalizedHash).toBe(spacedHashes.normalizedHash);

    const leftBundle = await computeBundleManifestHash([
      { path: 'SKILL.md', sha: compactHashes.fullHash, size: compact.length, type: 'text' },
      { path: 'templates/prompt.txt', sha: 'prompt-sha', size: 12, type: 'text' },
    ], compactHashes.normalizedHash);
    const rightBundle = await computeBundleManifestHash([
      { path: 'skill.md', sha: spacedHashes.fullHash, size: spaced.length, type: 'text' },
      { path: 'templates/prompt.txt', sha: 'prompt-sha', size: 12, type: 'text' },
    ], spacedHashes.normalizedHash);

    expect(leftBundle).toBe(rightBundle);
  });

  it('treats formatting-only SKILL.md changes as distinct exact snapshots', async () => {
    const compact = '# Agent\n\nUse the tool.\n';
    const spaced = '  # Agent\r\n\r\nUse the tool.\r\n';
    const compactHashes = await computeSkillMdHashes(compact);
    const spacedHashes = await computeSkillMdHashes(spaced);

    const leftExact = await computeExactBundleFingerprint([
      { path: 'SKILL.md', sha: compactHashes.fullHash, size: compact.length, type: 'text' },
      { path: 'templates/prompt.txt', sha: 'prompt-sha', size: 12, type: 'text' },
    ]);
    const rightExact = await computeExactBundleFingerprint([
      { path: 'skill.md', sha: spacedHashes.fullHash, size: spaced.length, type: 'text' },
      { path: 'templates/prompt.txt', sha: 'prompt-sha', size: 12, type: 'text' },
    ]);

    expect(leftExact).not.toBe(rightExact);
  });

  it('treats different companion files as distinct bundles even when SKILL.md matches', async () => {
    const hashes = await computeStandaloneSkillBundleHashes('# Agent\n\nUse the tool.\n');

    const leftBundle = await computeBundleManifestHash([
      { path: 'SKILL.md', sha: hashes.fullHash, size: 24, type: 'text' },
      { path: 'templates/prompt.txt', sha: 'prompt-a', size: 12, type: 'text' },
    ], hashes.normalizedHash);
    const rightBundle = await computeBundleManifestHash([
      { path: 'SKILL.md', sha: hashes.fullHash, size: 24, type: 'text' },
      { path: 'templates/prompt.txt', sha: 'prompt-b', size: 12, type: 'text' },
    ], hashes.normalizedHash);

    expect(leftBundle).not.toBe(rightBundle);
  });

  it('matches legacy rows without bundle_manifest and backfills the missing hash', async () => {
    const sqlite = createHashDb();
    const db = new SqliteD1Database(sqlite) as never;
    const skillMd = '# Agent\n\nUse the tool.\n';
    const hashes = await computeSkillMdHashes(skillMd);
    const bundleManifestHash = await computeBundleManifestHash([
      { path: 'SKILL.md', sha: 'legacy-skill-sha', size: skillMd.length, type: 'text' },
      { path: 'templates/prompt.txt', sha: 'prompt-sha', size: 18, type: 'text' },
    ], hashes.normalizedHash);

    sqlite.exec(`
      INSERT INTO skills (
        id, slug, repo_owner, repo_name, skill_path, source_type, visibility,
        stars, created_at, file_structure, readme
      ) VALUES (
        'legacy-skill',
        'demo/repo/claude',
        'demo',
        'repo',
        '.claude',
        'github',
        'public',
        10,
        1710000000000,
        '{"files":[{"path":"SKILL.md","sha":"legacy-skill-sha","size":24,"type":"text"},{"path":"templates/prompt.txt","sha":"prompt-sha","size":18,"type":"text"}]}',
        '# Agent\\n\\nUse the tool.\\n'
      );

      INSERT INTO content_hashes (id, skill_id, hash_type, hash_value, created_at) VALUES
        ('hash-normalized', 'legacy-skill', 'normalized', '${hashes.normalizedHash}', 1710000000000);
    `);

    const matches = await findSkillsByHashGroup(db, hashes.normalizedHash, bundleManifestHash, {
      visibility: 'public',
      sourceType: 'github',
    });

    expect(matches.map((match) => match.id)).toEqual(['legacy-skill']);
    expect(sqlite.prepare(`
      SELECT hash_value
      FROM content_hashes
      WHERE skill_id = 'legacy-skill'
        AND hash_type = 'bundle_manifest'
    `).get()).toEqual({
      hash_value: bundleManifestHash,
    });
  });

  it('matches legacy rows without bundle_exact and backfills the missing exact hash', async () => {
    const sqlite = createHashDb();
    const db = new SqliteD1Database(sqlite) as never;
    const skillMd = '# Agent\n\nUse the tool.\n';
    const hashes = await computeStandaloneSkillBundleHashes(skillMd);

    sqlite.exec(`
      INSERT INTO skills (
        id, slug, repo_owner, repo_name, skill_path, source_type, visibility,
        stars, created_at, file_structure, readme
      ) VALUES (
        'legacy-exact',
        'demo/repo/claude',
        'demo',
        'repo',
        '.claude',
        'github',
        'public',
        10,
        1710000000000,
        '{"files":[{"path":"SKILL.md","sha":"${hashes.fullHash}","size":23,"type":"text"}]}',
        '# Agent\\n\\nUse the tool.\\n'
      );

      INSERT INTO content_hashes (id, skill_id, hash_type, hash_value, created_at) VALUES
        ('hash-full', 'legacy-exact', 'full', '${hashes.fullHash}', 1710000000000);
    `);

    const matches = await findSkillsByExactHashGroup(
      db,
      hashes.fullHash,
      hashes.bundleExactHash!,
      {
        visibility: 'public',
        sourceType: 'github',
      }
    );

    expect(matches.map((match) => match.id)).toEqual(['legacy-exact']);
    expect(sqlite.prepare(`
      SELECT hash_value
      FROM content_hashes
      WHERE skill_id = 'legacy-exact'
        AND hash_type = 'bundle_exact'
    `).get()).toEqual({
      hash_value: hashes.bundleExactHash,
    });
  });

  it('prefers the earliest SKILL.md first commit when choosing a canonical skill', () => {
    const canonical = chooseCanonicalSkillCandidate([
      {
        id: 'copy',
        slug: 'later-copy',
        repoOwner: 'copycat',
        repoName: 'toolbox',
        skillPath: '.claude',
        sourceType: 'github',
        visibility: 'public',
        stars: 200,
        lastCommitAt: 1_730_000_000_000,
        skillMdFirstCommitAt: 1_720_000_000_000,
        repoCreatedAt: 1_719_000_000_000,
        createdAt: 1_731_000_000_000,
        indexedAt: 1_731_000_000_000,
      },
      {
        id: 'original',
        slug: 'original-author',
        repoOwner: 'origin',
        repoName: 'toolbox',
        skillPath: '.claude',
        sourceType: 'github',
        visibility: 'public',
        stars: 10,
        lastCommitAt: 1_735_000_000_000,
        skillMdFirstCommitAt: 1_710_000_000_000,
        repoCreatedAt: 1_709_000_000_000,
        createdAt: 1_736_000_000_000,
        indexedAt: 1_736_000_000_000,
      },
    ]);

    expect(canonical?.id).toBe('original');
  });

  it('preserves private uploads, their grants and their slugs when the same owner publishes an identical GitHub skill', async () => {
    const { sqlite, db } = createMigratedDb();
    sqlite.exec(`INSERT INTO user(id,name,email,email_verified,created_at,updated_at) VALUES ('user_1','Alice','alice@example.test',1,0,0);
      INSERT INTO account(id,user_id,provider_id,account_id,created_at,updated_at) VALUES ('a','user_1','github','42',0,0)`);

    sqlite.exec(`
      INSERT INTO skills (
        id, name, slug, source_type, visibility, owner_id, created_at, indexed_at, readme
      ) VALUES (
        'private-upload', 'demo',
        'alice/copied-skill',
        'upload',
        'private',
        'user_1',
        1710000000000,
        1710000000000,
        '# Agent'
      );
    `);

    // The indexer fetched 42 stars before a newer repository refresh completed.
    sqlite.exec(`INSERT INTO skills(id, name, slug, source_type, visibility, repo_owner, repo_name, skill_path, stars, forks, created_at, indexed_at)
      VALUES ('sibling', 'sibling', 'upstream/sibling', 'github', 'public', 'UPSTREAM', 'TOOLBOX', 'sibling', 38, 5, 1710000000000, 1710000000000)`);
    try {
      sqlite.exec(`UPDATE skills SET content_hash = 'content-hash', slug='upstream/toolbox' WHERE id='private-upload';
        INSERT INTO skill_permissions (id, skill_id, grantee_type, grantee_id, granted_by)
        VALUES ('grant', 'private-upload', 'user', 'reader', 'user_1')`);
      const repository = {
        id: 19, owner: { id: 42, login: 'upstream', type: 'User' }, name: 'toolbox', html_url: 'https://github.com/upstream/toolbox',
        stargazers_count: 42, forks_count: 7,
      } as Parameters<typeof createSkill>[0];
      const created = await createSkill(repository, { name: 'Original Skill', description: 'Synced from GitHub' },
        { DB: db } as Parameters<typeof createSkill>[2], {
          contentHash: 'content-hash', lastCommitAt: 1711000000000,
          skillMdFirstCommitAt: 1710500000000, repoCreatedAt: 1710000000000,
        }, 'head', { files: [], fileTree: [], commitSha: 'head', indexedAt: new Date().toISOString() });
      expect(created.id).not.toBe('private-upload');
      expect(created.slug).not.toBe('upstream/toolbox');
      expect(sqlite.prepare("SELECT visibility,source_type,readme,slug FROM skills WHERE id='private-upload'").get())
        .toEqual({ visibility: 'private', source_type: 'upload', readme: '# Agent', slug: 'upstream/toolbox' });
      expect(sqlite.prepare("SELECT skill_id FROM skill_permissions WHERE id='grant'").get()).toEqual({ skill_id: 'private-upload' });
      expect(sqlite.prepare('SELECT visibility,source_type,stars,forks,owner_id FROM skills WHERE id=?').get(created.id))
        .toEqual({ visibility: 'public', source_type: 'github', stars: 38, forks: 5, owner_id: 'user_1' });
    } finally { sqlite.close(); }
  });
});
