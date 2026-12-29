import { readSkillObject } from '../../src/lib/server/skill/r2-object';
import { getRepositoryExclusion, observeRepositoryAvailability } from './repository-removal';
import { buildProcessedCandidateKey } from './indexing-candidate';
import { licenseChangeStatements } from '../../src/lib/server/cache/license-discovery';
import { buildUploadSkillR2Key, buildUploadSkillR2Prefix } from '../../src/lib/skill-path';
import { PublicGitHubRepositoryReader } from '../../src/lib/server/github-client/public-web';
import { getGitHubRequestAuthFromEnv, hasGitHubAuthConfigured } from '../../src/lib/server/github-client/env';
import { graphqlBatchRepoMetadata } from '../../src/lib/server/github-client/queries';
import { getOpenClawManifestLatestVersion, readOpenClawManifest } from '../../src/lib/server/openclaw/compat-store';
import { encodeClawHubCompatSlug } from '../../src/lib/server/openclaw/clawhub-compat';
import { flattenFileTree } from '../../src/lib/server/skill/r2-bundle';
import { computeSha256Hex } from '../../src/lib/server/skill/dedup';
import type { FileNode } from '../../src/lib/types';
import {
  assessLicenseFile, assessSkillLicense, assessLicenseDeclaration, discoverableLicenseStatusSql, isDiscoverableLicenseStatus, isLicenseFile,
  LICENSE_TEXT_LIMIT, GITHUB_LICENSE_GRANT_SQL, nextLicenseCheck, unavailableLicense, unknownLicense,
  type LicenseAssessment,
} from '../../src/lib/server/skill/license';
import { GithubLicenseReader } from './github-license';
import type { IndexingEnv } from './types';

export const LICENSE_AUDIT_BATCH = 32;
export const LICENSE_AUDIT_GITHUB_REQUESTS = 60;
const LICENSE_AUDIT_RECHECK_RESERVE = 8;
const POLICY_BLOCK_RECHECK_KEY = 'license:policy-block-recheck:v2';
const POLICY_BLOCK_RECHECK_PAGE = 16;
const CONTENT_REFRESH_DEDUP_PREFIX = 'trending:content-refresh:';
const CONTENT_REFRESH_DEDUP_TTL_SECONDS = 24 * 60 * 60;
class LicenseBudgetExhausted extends Error {}

type LicenseAuditEnv = Pick<IndexingEnv, 'DB' | 'R2' | 'GITHUB_TOKEN' | 'GITHUB_TOKENS' | 'KV' | 'STATE_DO'> & {
  INDEXING_QUEUE?: IndexingEnv['INDEXING_QUEUE'];
};

async function schedulePolicyBlockRechecks(env: LicenseAuditEnv): Promise<void> {
  if (!env.KV) return;
  try {
    const cursor = await env.KV.get(POLICY_BLOCK_RECHECK_KEY);
    if (cursor === 'done') return;
    const rows = await env.DB.prepare(`
      SELECT repository FROM github_license_blocks
      WHERE blocked = 1 AND repository > ?
      ORDER BY repository ASC LIMIT ?
    `).bind(cursor ?? '', POLICY_BLOCK_RECHECK_PAGE).all<{ repository: string }>();
    const statements: D1PreparedStatement[] = [];
    for (const { repository } of rows.results) {
      const slash = repository.indexOf('/');
      if (slash <= 0 || slash >= repository.length - 1) continue;
      const owner = repository.slice(0, slash);
      const name = repository.slice(slash + 1);
      statements.push(
        env.DB.prepare('DELETE FROM github_license_blocks WHERE repository = ? AND blocked = 1').bind(repository),
        env.DB.prepare(`
          UPDATE skills INDEXED BY skills_github_repo_metrics_idx
          SET license_checked_head = NULL, license_checked_commit = NULL, license_next_check_at = 1
          WHERE source_type = 'github'
            AND repo_owner = ? COLLATE NOCASE AND repo_name = ? COLLATE NOCASE
            AND github_hidden_visibility IS NULL
            AND license_status = 'restricted'
        `).bind(owner, name)
      );
    }
    if (statements.length > 0) {
      await env.DB.batch(statements);
    }
    const last = rows.results.at(-1)?.repository;
    if (rows.results.length === POLICY_BLOCK_RECHECK_PAGE && last) {
      await env.KV.put(POLICY_BLOCK_RECHECK_KEY, last, { expirationTtl: 30 * 86_400 });
    } else {
      await env.KV.put(POLICY_BLOCK_RECHECK_KEY, 'done', { expirationTtl: 30 * 86_400 });
    }
  } catch (error) {
    console.warn('License policy block recheck sweep deferred', error);
  }
}

async function maybeQueueRepoRefresh(
  env: LicenseAuditEnv,
  queuedInBatch: Set<string>,
  owner: string,
  name: string,
  headSha: string | null,
  now: number
): Promise<{ queued: boolean; alreadyProcessed: boolean }> {
  if (!env.INDEXING_QUEUE) return { queued: false, alreadyProcessed: false };
  const repoKey = `${owner}/${name}`.toLowerCase();
  const batchKey = `${repoKey}:${headSha ?? 'head'}`;
  if (queuedInBatch.has(batchKey)) return { queued: true, alreadyProcessed: false };
  try {
    if (env.KV) {
      if (headSha && await env.KV.get(buildProcessedCandidateKey(owner, name, null, headSha))) {
        return { queued: false, alreadyProcessed: true };
      }
      const dedupeKey = `${CONTENT_REFRESH_DEDUP_PREFIX}${batchKey}`;
      if (await env.KV.get(dedupeKey)) {
        queuedInBatch.add(batchKey);
        return { queued: true, alreadyProcessed: false };
      }
      await env.INDEXING_QUEUE.send({
        type: 'check_skill',
        repoOwner: owner,
        repoName: name,
        ...(headSha ? { headSha } : {}),
        submittedBy: 'trending-content-refresh',
        submittedAt: new Date(now).toISOString(),
      });
      await env.KV.put(dedupeKey, '1', { expirationTtl: CONTENT_REFRESH_DEDUP_TTL_SECONDS });
      queuedInBatch.add(batchKey);
      return { queued: true, alreadyProcessed: false };
    }
    await env.INDEXING_QUEUE.send({
      type: 'check_skill',
      repoOwner: owner,
      repoName: name,
      ...(headSha ? { headSha } : {}),
      submittedBy: 'trending-content-refresh',
      submittedAt: new Date(now).toISOString(),
    });
    queuedInBatch.add(batchKey);
    return { queued: true, alreadyProcessed: false };
  } catch (error) {
    console.warn(`Failed to queue content refresh from license audit for ${owner}/${name}`, error);
    return { queued: false, alreadyProcessed: false };
  }
}

interface AuditRow {
  id: string; slug: string; source_type: 'github' | 'upload'; repo_owner: string | null; repo_name: string | null;
  skill_path: string | null; commit_sha: string | null; content_hash: string | null; last_commit_at: number | null;
  license_source: string | null; license_checked_head: string | null; license_checked_commit: string | null;
  license_status: LicenseAssessment['status']; license_checked_at: number | null; license_next_check_at: number; readme: string | null;
  file_structure: string | null; tier: string | null; updated_at: number | null;
}

async function auditUpload(r2: R2Bucket, row: AuditRow): Promise<LicenseAssessment> {
  let declaredFromReadme: LicenseAssessment | null = null;
  if (row.readme) {
    declaredFromReadme = assessSkillLicense(row.readme, []);
    if (declaredFromReadme.status === 'restricted') return declaredFromReadme;
  }
  const prefix = buildUploadSkillR2Prefix(row.slug);
  if (!prefix) return unknownLicense('invalid_upload_path');
  // List the actual stored bundle. Legacy uploads may not have a file manifest.
  const listed = await r2.list({ prefix, limit: 256 });
  if (listed.truncated) return unknownLicense('incomplete_bundle');
  const notices: LicenseAssessment[] = [];
  const files = listed.objects.filter(file => isLicenseFile(file.key.slice(prefix.length)));
  if (row.file_structure) {
    try {
      const manifest = JSON.parse(row.file_structure) as { files?: Array<{ path: string }>; fileTree?: FileNode[] } | FileNode[];
      const paths = Array.isArray(manifest) ? flattenFileTree(manifest) : [
        ...(manifest.files ?? []).map(file => file.path), ...flattenFileTree(manifest.fileTree),
      ];
      const available = new Set(files.map(file => file.key.slice(prefix.length)));
      if (paths.some(path => isLicenseFile(path) && !available.has(path))) return unknownLicense('missing_license_file');
    } catch {
      return unknownLicense('incomplete_bundle');
    }
  }
  if (files.length > 4) return unknownLicense('multiple_license_files');
  for (const file of files) {
    const path = file.key.slice(prefix.length);
    if (file.size > LICENSE_TEXT_LIMIT) return unknownLicense(path);
    const object = await readSkillObject(r2, file.key, 'upload', row.id);
    if (!object) return unknownLicense(path);
    notices.push(assessLicenseFile(await object.text(), path));
  }
  let markdown = row.readme;
  if (!markdown) {
    const listedSkillMd = listed.objects.find(file => file.key.slice(prefix.length).toLowerCase() === 'skill.md');
    const object = await readSkillObject(r2, listedSkillMd?.key ?? buildUploadSkillR2Key(row.slug, 'SKILL.md'), 'upload', row.id, {
      range: { offset: 0, length: LICENSE_TEXT_LIMIT }
    });
    markdown = object ? await object.text() : null;
  }
  if (!markdown && row.tier === 'archived' && row.updated_at && row.content_hash) {
    const month = new Date(row.updated_at).toISOString().slice(0, 7).replace('-', '/');
    const object = await r2.get(`archive/${month}/${row.id}.json`);
    if (object && object.size <= 1024 * 1024) {
      const archive = await object.json<{ slug?: string; skillMdContent?: string }>();
      if (archive.slug === row.slug && archive.skillMdContent && await computeSha256Hex(archive.skillMdContent) === row.content_hash) {
        markdown = archive.skillMdContent;
      }
    }
  }
  if (!markdown) return unavailableLicense('missing_skill');

  const rootNotice = notices.find(file => !file.source.includes('/'));
  let bundle: LicenseAssessment;
  if (markdown === row.readme && declaredFromReadme) {
    if (notices.length === 0) {
      bundle = declaredFromReadme;
    } else if (declaredFromReadme.status === 'redistributable') {
      bundle = notices.find(item => item.status === 'restricted')
        ?? notices.find(item => item.status !== 'redistributable')
        ?? declaredFromReadme;
    } else {
      bundle = assessSkillLicense(markdown, notices, rootNotice);
    }
  } else {
    bundle = assessSkillLicense(markdown, notices, rootNotice);
  }
  if (bundle.status !== 'unknown' || bundle.source !== 'SKILL.md' || bundle.label) return bundle;

  const manifest = await readOpenClawManifest(r2, encodeClawHubCompatSlug(row.slug));
  const latest = getOpenClawManifestLatestVersion(manifest);
  if (manifest?.nativeSlug === row.slug && !manifest.deleted && latest?.createdAt === row.last_commit_at && latest?.license) {
    return assessSkillLicense(markdown, notices, assessLicenseDeclaration(latest.license, 'OpenClaw publish'));
  }
  return bundle;
}

export async function auditSkillLicenses(
  env: LicenseAuditEnv,
  now = Date.now(),
  reserveRequests?: (maxRequests: number, fetchImpl: typeof fetch) => Promise<boolean>
) {
  await schedulePolicyBlockRechecks(env);
  const columns = `id, slug, source_type, repo_owner, repo_name, skill_path, commit_sha, content_hash, last_commit_at,
      license_status, license_source, license_checked_at, license_checked_head, license_checked_commit, license_next_check_at,
      tier, updated_at, CASE WHEN source_type = 'upload' THEN substr(readme, 1, 16385) END AS readme,
      CASE WHEN source_type = 'upload' THEN substr(file_structure, 1, 65537) END AS file_structure`;
  const page = await env.DB.prepare(`
    SELECT ${columns} FROM skills INDEXED BY skills_license_review_idx
    WHERE license_next_check_at <= ? AND github_hidden_visibility IS NULL
    ORDER BY license_next_check_at, repo_owner, repo_name, id LIMIT ?
  `).bind(now, LICENSE_AUDIT_BATCH).all<AuditRow>();
  let candidates = page.results;
  // If initial reviews take the whole page, reserve slots for rechecks.
  if (candidates.length === LICENSE_AUDIT_BATCH && candidates[LICENSE_AUDIT_BATCH - LICENSE_AUDIT_RECHECK_RESERVE].license_next_check_at === 0) {
    const due = await env.DB.prepare(`
      SELECT ${columns} FROM skills INDEXED BY skills_license_review_idx
      WHERE license_next_check_at > 0 AND license_next_check_at <= ? AND github_hidden_visibility IS NULL
      ORDER BY license_next_check_at, repo_owner, repo_name, id LIMIT ?
    `).bind(now, LICENSE_AUDIT_RECHECK_RESERVE).all<AuditRow>();
    candidates = [...due.results, ...candidates.slice(0, LICENSE_AUDIT_BATCH - due.results.length)];
  }
  const counts = { reviewed: 0, redistributable: 0, restricted: 0, unavailable: 0, unknown: 0, pending: 0, deferred: 0,
    eligibilityChanges: 0, repositoryWithdrawals: 0, unchanged: 0, githubRequests: 0 };
  if (!candidates.length) return counts;
  const repositories = candidates.flatMap(row => row.source_type === 'github' && row.repo_owner && row.repo_name
    ? [{ id: row.id, owner: row.repo_owner, name: row.repo_name }] : []);
  const authenticated = hasGitHubAuthConfigured(env);
  let restAdmission: Promise<boolean> | undefined;
  const canReviewEvidence = () => restAdmission ??= authenticated && reserveRequests
    ? reserveRequests(LICENSE_AUDIT_GITHUB_REQUESTS, limitedFetch) : Promise.resolve(true);
  const deadline = Date.now() + 20_000;
  let exhausted = false;
  const limitedFetch: typeof fetch = (input, init) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0 || counts.githubRequests >= LICENSE_AUDIT_GITHUB_REQUESTS) {
      exhausted = true;
      throw new LicenseBudgetExhausted();
    }
    counts.githubRequests++;
    const timeout = AbortSignal.timeout(Math.min(5000, remaining));
    return fetch(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout });
  };
  const options = { ...getGitHubRequestAuthFromEnv(env), fetch: limitedFetch, maxRetries: 0,
    graphqlFallback: 'off' as const, userAgent: 'SkillsCat-License-Audit' };
  const heads = authenticated && repositories.length ? await graphqlBatchRepoMetadata(repositories, {
    onUnavailable: observeRepositoryAvailability(env.DB, limitedFetch),
    ...options, includeExtendedMetadata: false, includePublicHead: true, continueOnChunkError: true,
  }) : null;
  // Process each repository contiguously so large Git trees from the previous
  // repository can be collected before fetching the next one.
  const grouped = new Map<string, AuditRow[]>();
  for (const row of candidates) {
    const key = (row.repo_owner + '/' + row.repo_name).toLowerCase();
    const rows = grouped.get(key);
    if (rows) rows.push(row);
    else grouped.set(key, [row]);
  }
  let repository: string | undefined;
  let reader: GithubLicenseReader | undefined;
  let publicReader: PublicGitHubRepositoryReader | undefined;
  const queuedRefreshes = new Set<string>();
  const canonicalTargetState = new Map<string, Promise<{ blockedOrExcluded: boolean; hasDiscoverableSkill: boolean }>>();
  const loadCanonicalTargetState = (targetOwner: string, targetName: string) => {
    const targetKey = `${targetOwner}/${targetName}`.toLowerCase();
    let pending = canonicalTargetState.get(targetKey);
    if (!pending) {
      pending = (async () => {
        const [excluded, blocked, discoverable] = await Promise.all([
          getRepositoryExclusion(env.DB, targetOwner, targetName),
          env.DB.prepare('SELECT 1 FROM github_license_blocks WHERE repository = ? AND blocked = 1 LIMIT 1').bind(targetKey).first(),
          env.DB.prepare(`
            SELECT 1 FROM skills INDEXED BY skills_github_repo_metrics_idx
            WHERE source_type = 'github'
              AND repo_owner = ? COLLATE NOCASE AND repo_name = ? COLLATE NOCASE
              AND visibility = 'public' AND ${discoverableLicenseStatusSql()}
              AND github_hidden_visibility IS NULL
            LIMIT 1
          `).bind(targetOwner, targetName).first(),
        ]);
        return {
          blockedOrExcluded: Boolean(excluded || blocked),
          hasDiscoverableSkill: Boolean(discoverable),
        };
      })();
      canonicalTargetState.set(targetKey, pending);
    }
    return pending;
  };
  const writes: D1PreparedStatement[] = [];
  const outcomes: Array<{ index: number; status: LicenseAssessment['status']; changed: boolean; renewal: boolean }> = [];
  for (const row of [...grouped.values()].flat()) {
    let license: LicenseAssessment;
    let head: string | null = null;
    try {
      if (row.source_type === 'upload') {
        license = await auditUpload(env.R2, row);
      } else {
        const key = ((row.repo_owner ?? '') + '/' + (row.repo_name ?? '')).toLowerCase();
        const meta = heads?.get(row.id);
        if (!row.repo_owner || !row.repo_name) {
          repository = undefined;
          reader = undefined;
          publicReader = undefined;
        } else if (key !== repository) {
          repository = key;
          reader = new GithubLicenseReader(row.repo_owner, row.repo_name, options);
          publicReader = authenticated ? undefined : new PublicGitHubRepositoryReader(row.repo_owner, row.repo_name, { cache: false, fetch: limitedFetch });
        }
        const publicRepo = await publicReader?.getMetadata();
        head = publicRepo?.headSha ?? meta?.defaultBranchRef?.target?.oid ?? null;
        const canonicalName = publicRepo ? publicRepo.ownerLogin + '/' + publicRepo.name : meta?.nameWithOwner;
        const isPublicUpstream = Boolean(publicRepo || meta?.visibility === 'PUBLIC');
        if (!meta && !publicRepo) {
          // Never change a previously resolved skill status (either an existing
          // grant or a hidden restricted/unavailable state) on a transient GitHub
          // failure; defer to avoid head-of-line starvation.
          if (row.license_status !== 'pending') {
            counts.deferred++;
            writes.push(env.DB.prepare(`
              UPDATE skills SET license_next_check_at = ?
              WHERE id = ? AND license_status = ? AND license_next_check_at = ? AND github_hidden_visibility IS NULL
            `).bind(now + 3_600_000, row.id, row.license_status, row.license_next_check_at));
            continue;
          }
          license = { status: 'pending', label: null, source: 'github_unavailable' };
        } else if (!reader || !row.repo_owner || !row.repo_name || !isPublicUpstream || !canonicalName) {
          license = unavailableLicense('source_unavailable');
          head = null;
        } else if (canonicalName.toLowerCase() !== key) {
          const parts = canonicalName.split('/');
          const [targetOwner, targetName] = parts.length === 2 ? parts : [];
          if (targetOwner && targetName && env.INDEXING_QUEUE) {
            const targetState = await loadCanonicalTargetState(targetOwner, targetName);
            if (!targetState.blockedOrExcluded) {
              const refresh = await maybeQueueRepoRefresh(env, queuedRefreshes, targetOwner, targetName, head, now);
              if (!targetState.hasDiscoverableSkill && !refresh.alreadyProcessed && refresh.queued) {
                counts.deferred++;
                writes.push(env.DB.prepare(`
                  UPDATE skills SET license_next_check_at = ?
                  WHERE id = ? AND license_status = ? AND license_next_check_at = ? AND github_hidden_visibility IS NULL
                `).bind(now + 3_600_000, row.id, row.license_status, row.license_next_check_at));
                continue;
              }
            }
          }
          license = unavailableLicense('source_unavailable');
          head = null;
        } else if (!head || !row.commit_sha) {
          license = unknownLicense('missing_revision');
        } else if (row.license_status !== 'pending' && head === row.license_checked_head && row.commit_sha === row.license_checked_commit) {
          if (row.license_status === 'unavailable' && head !== row.commit_sha && row.license_source?.endsWith(':missing_skill')) {
            await maybeQueueRepoRefresh(env, queuedRefreshes, row.repo_owner, row.repo_name, head, now);
          }
          // Both proofs are immutable. Renew only the schedule, avoiding writes to
          // every partial discovery index that references license_status.
          outcomes.push({ index: writes.length, status: row.license_status, changed: false, renewal: true });
          writes.push(env.DB.prepare(`
            UPDATE skills SET license_checked_at = ?, license_next_check_at = ?
            WHERE id = ? AND commit_sha = ? AND license_checked_head = ? AND license_checked_commit = commit_sha
              AND license_checked_at IS ? AND license_next_check_at = ? AND license_status = ?
          `).bind(now, nextLicenseCheck({ status: row.license_status, label: null, source: '' }, 'github', now),
            row.id, row.commit_sha, head, row.license_checked_at, row.license_next_check_at, row.license_status));
          continue;
        } else {
          if (counts.githubRequests >= LICENSE_AUDIT_GITHUB_REQUESTS || !await canReviewEvidence()) throw new LicenseBudgetExhausted();
          let reviewedRevision = head;
          license = await reader.review(head, row.skill_path || '');
          if (license.status === 'unavailable' && license.source === 'missing_skill' && await reader.hasDiscoverableSkills(head)) {
            await maybeQueueRepoRefresh(env, queuedRefreshes, row.repo_owner, row.repo_name, head, now);
          }
          const root = await reader.observeCurrentRoot(env.DB, head, now, row.license_status === 'redistributable' ? row.license_source : null);
          counts.repositoryWithdrawals += root.withdrawn;
          if (root.coversPreviousGrant && isDiscoverableLicenseStatus(row.license_status)) continue;
          const provenIndexed = row.license_checked_commit === row.commit_sha && isDiscoverableLicenseStatus(row.license_status);
          const needsIndexedCheck = (license.status === 'redistributable' || row.license_status === 'restricted')
            && isDiscoverableLicenseStatus(license.status)
            && head !== row.commit_sha
            && !provenIndexed;
          if (needsIndexedCheck) {
            reviewedRevision = row.commit_sha;
            license = await reader.review(row.commit_sha, row.skill_path || '');
          }
          license = { ...license, source: reviewedRevision + ':' + license.source };
        }
      }
    } catch (error) {
      if (error instanceof LicenseBudgetExhausted || exhausted) {
        counts.deferred++;
        // Preserve untouched rows (including hidden restricted/unavailable rows)
        // for the next time slice; only downgrade a previously granted skill to
        // pending if we actually observed a different head.
        if (row.license_status !== 'redistributable' || !head || head === row.license_checked_head) continue;
      } else {
        console.warn('License audit deferred for', row.id, error);
        // Never reopen a restricted/unavailable skill on transient errors, and
        // keep an existing grant intact when no upstream head change was seen.
        if (
          row.license_status === 'restricted'
          || row.license_status === 'unavailable'
          || (row.license_status === 'redistributable' && (!head || head === row.license_checked_head))
        ) {
          counts.deferred++;
          writes.push(env.DB.prepare(`
            UPDATE skills SET license_next_check_at = ?
            WHERE id = ? AND license_status = ? AND license_next_check_at = ?
          `).bind(now + 3_600_000, row.id, row.license_status, row.license_next_check_at));
          continue;
        }
      }
      license = { status: 'pending', label: null, source: 'evidence_unavailable' };
    }
    const checkGithubBlock = isDiscoverableLicenseStatus(license.status) && row.source_type === 'github' && Boolean(row.repo_owner && row.repo_name);
    const blockGuardSql = !checkGithubBlock
      ? ''
      : head
        ? 'AND ' + GITHUB_LICENSE_GRANT_SQL
        : 'AND NOT EXISTS (SELECT 1 FROM github_license_blocks WHERE repository = ? AND blocked = 1)';
    const blockGuardValues = !checkGithubBlock
      ? []
      : head
        ? [(row.repo_owner + '/' + row.repo_name).toLowerCase(), head]
        : [(row.repo_owner + '/' + row.repo_name).toLowerCase()];
    const expected = {
      sql: `source_type = ? AND slug = ? AND repo_owner IS ? AND repo_name IS ? AND skill_path IS ?
        AND commit_sha IS ? AND content_hash IS ? AND last_commit_at IS ?
        AND license_checked_at IS ? AND license_next_check_at = ? ${blockGuardSql}`,
      values: [row.source_type, row.slug, row.repo_owner, row.repo_name, row.skill_path, row.commit_sha,
        row.content_hash, row.last_commit_at, row.license_checked_at, row.license_next_check_at,
        ...blockGuardValues],
    };
    const update = env.DB.prepare(`
      UPDATE skills SET license_status = ?, license_label = ?, license_source = ?, license_checked_at = ?, license_next_check_at = ?,
        license_checked_head = ?, license_checked_commit = ?
      WHERE id = ? AND ${expected.sql}
    `).bind(license.status, license.label, license.source, now, nextLicenseCheck(license, row.source_type, now),
      head, head ? row.commit_sha : null, row.id, ...expected.values);
    const changed = isDiscoverableLicenseStatus(row.license_status) !== isDiscoverableLicenseStatus(license.status);
    if (changed) writes.push(...licenseChangeStatements(env.DB, row.id, license.status, expected));
    outcomes.push({ index: writes.length, status: license.status, changed, renewal: false });
    writes.push(update);
  }
  // At most three statements per selected skill. Other isolates see all ordinary
  // withdrawals at one commit, even when several unrelated sources changed.
  if (writes.length) {
    const results = await env.DB.batch(writes);
    for (const outcome of outcomes) {
      if (!results[outcome.index].meta.changes) continue;
      counts.reviewed++;
      counts[outcome.status]++;
      if (outcome.renewal) counts.unchanged++;
      if (outcome.changed) counts.eligibilityChanges++;
    }
  }
  return counts;
}
