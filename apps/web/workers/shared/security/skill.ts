import type { FileNode } from '../../../src/lib/types';
import { readSkillObject } from '../../../src/lib/server/skill/r2-object';
import type { D1Database } from '@cloudflare/workers-types';
import {
  buildGithubSkillR2Keys,
  buildGithubSkillR2Prefix,
  buildUploadSkillR2Key,
  buildUploadSkillR2Prefix,
} from '../../../src/lib/skill-path';
import { githubRequest } from '../../../src/lib/server/github-client/request';
import { getGitHubRequestAuthFromEnv } from '../../../src/lib/server/github-client/env';
import { filterSecurityAnalysisFiles } from '../../../src/lib/server/security';
import type { BaseEnv, DirectoryFile } from '../types';

export interface SecuritySkillRow {
  id: string;
  slug: string;
  repo_owner: string | null;
  repo_name: string | null;
  skill_path: string | null;
  readme: string | null;
  visibility: string;
  source_type: string;
  stars: number;
  trending_score: number;
  tier: string;
  file_structure: string | null;
  commit_sha?: string | null;
  updated_at: number;
}

export interface SecurityStateRow {
  skill_id: string;
  content_fingerprint: string | null;
  dirty: number;
  next_update_at: number | null;
  status: string | null;
  open_security_report_count: number | null;
  report_risk_level: string | null;
  premium_due_reason: string | null;
  premium_requested_fingerprint: string | null;
  premium_last_analyzed_fingerprint: string | null;
  vt_eligibility: string | null;
  vt_priority: number | null;
  vt_status: string | null;
  vt_next_attempt_at: number | null;
  current_total_score: number | null;
  current_risk_level: string | null;
  current_free_scan_id: string | null;
  current_premium_scan_id: string | null;
}

export interface SecurityFileRecord {
  path: string;
  size: number;
  type: 'text' | 'binary';
  sha?: string;
  content?: string;
  bytes?: Uint8Array;
}

interface FileStructurePayload {
  files?: DirectoryFile[];
  fileTree?: FileNode[];
}

export interface LoadedSecuritySkillState {
  skill: SecuritySkillRow | null;
  state: SecurityStateRow | null;
}

function decodeBase64ToBytes(base64: string): Uint8Array {
  const clean = base64.replace(/\s+/g, '');
  return Uint8Array.from(Buffer.from(clean, 'base64'));
}

export function parseDirectoryFiles(fileStructure: string | null): DirectoryFile[] {
  if (!fileStructure) return [];
  try {
    const parsed = JSON.parse(fileStructure) as FileStructurePayload;
    if (Array.isArray(parsed.files) && parsed.files.length) return parsed.files;
    const pending = Array.isArray(parsed.fileTree) ? [...parsed.fileTree] : [];
    const files: DirectoryFile[] = [];
    while (pending.length) {
      const item = pending.pop()!;
      if (item.type === 'file' && item.path) {
        files.push({ path: item.path, size: item.size ?? 0, type: 'text', sha: '' });
      } else if (Array.isArray(item.children)) {
        pending.push(...item.children);
      }
    }
    return files.reverse();
  } catch {
    return [];
  }
}

function getGithubSkillR2Prefix(skill: Pick<SecuritySkillRow, 'repo_owner' | 'repo_name' | 'skill_path'>): string {
  if (!skill.repo_owner || !skill.repo_name) return '';
  return buildGithubSkillR2Prefix(skill.repo_owner, skill.repo_name, skill.skill_path);
}

export function getSkillR2Prefix(skill: Pick<SecuritySkillRow, 'slug' | 'source_type' | 'repo_owner' | 'repo_name' | 'skill_path'>): string {
  if (skill.source_type === 'upload') {
    return buildUploadSkillR2Prefix(skill.slug);
  }
  return getGithubSkillR2Prefix(skill);
}

export function getSkillR2Keys(
  skill: Pick<SecuritySkillRow, 'slug' | 'source_type' | 'repo_owner' | 'repo_name' | 'skill_path'>,
  filePath: string
): string[] {
  if (skill.source_type === 'upload') {
    const key = buildUploadSkillR2Key(skill.slug, filePath);
    return key ? [key] : [];
  }

  if (!skill.repo_owner || !skill.repo_name) {
    return [];
  }

  return buildGithubSkillR2Keys(skill.repo_owner, skill.repo_name, skill.skill_path, filePath);
}

export async function loadSecuritySkill(
  db: D1Database,
  skillId: string
): Promise<LoadedSecuritySkillState> {
  const row = await db.prepare(`
    SELECT
      s.id,
      s.slug,
      s.repo_owner,
      s.repo_name,
      s.skill_path,
      s.commit_sha,
      s.readme,
      s.visibility,
      s.source_type,
      s.stars,
      s.trending_score,
      s.tier,
      s.file_structure,
      s.updated_at,
      ss.skill_id,
      ss.content_fingerprint,
      ss.dirty,
      ss.next_update_at,
      ss.status,
      ss.open_security_report_count,
      ss.report_risk_level,
      ss.premium_due_reason,
      ss.premium_requested_fingerprint,
      ss.premium_last_analyzed_fingerprint,
      ss.vt_eligibility,
      ss.vt_priority,
      ss.vt_status,
      ss.vt_next_attempt_at,
      ss.current_total_score,
      ss.current_risk_level,
      ss.current_free_scan_id,
      ss.current_premium_scan_id
    FROM skills s
    LEFT JOIN skill_security_state ss ON ss.skill_id = s.id
    WHERE s.id = ?
    LIMIT 1
  `)
    .bind(skillId)
    .first<SecuritySkillRow & SecurityStateRow>();

  return mapLoadedSecuritySkillState(row);
}

export async function loadSecuritySkills(
  db: D1Database,
  skillIds: string[]
): Promise<Map<string, LoadedSecuritySkillState>> {
  if (skillIds.length === 0) {
    return new Map();
  }

  const placeholders = skillIds.map(() => '?').join(',');
  const result = await db.prepare(`
    SELECT
      s.id,
      s.slug,
      s.repo_owner,
      s.repo_name,
      s.skill_path,
      s.commit_sha,
      s.readme,
      s.visibility,
      s.source_type,
      s.stars,
      s.trending_score,
      s.tier,
      s.file_structure,
      s.updated_at,
      ss.skill_id,
      ss.content_fingerprint,
      ss.dirty,
      ss.next_update_at,
      ss.status,
      ss.open_security_report_count,
      ss.report_risk_level,
      ss.premium_due_reason,
      ss.premium_requested_fingerprint,
      ss.premium_last_analyzed_fingerprint,
      ss.vt_eligibility,
      ss.vt_priority,
      ss.vt_status,
      ss.vt_next_attempt_at,
      ss.current_total_score,
      ss.current_risk_level,
      ss.current_free_scan_id,
      ss.current_premium_scan_id
    FROM skills s
    LEFT JOIN skill_security_state ss ON ss.skill_id = s.id
    WHERE s.id IN (${placeholders})
  `)
    .bind(...skillIds)
    .all<SecuritySkillRow & SecurityStateRow>();

  return new Map(
    (result.results || []).map((row) => [row.id, mapLoadedSecuritySkillState(row)])
  );
}

function mapLoadedSecuritySkillState(
  row: (SecuritySkillRow & SecurityStateRow) | null | undefined
): LoadedSecuritySkillState {
  if (!row) {
    return { skill: null, state: null };
  }

  const skill: SecuritySkillRow = {
    id: row.id,
    slug: row.slug,
    repo_owner: row.repo_owner,
    repo_name: row.repo_name,
    skill_path: row.skill_path,
    commit_sha: row.commit_sha ?? null,
    readme: row.readme,
    visibility: row.visibility,
    source_type: row.source_type,
    stars: row.stars,
    trending_score: row.trending_score,
    tier: row.tier,
    file_structure: row.file_structure,
    updated_at: row.updated_at,
  };

  const state = row.skill_id ? {
    skill_id: row.skill_id,
    content_fingerprint: row.content_fingerprint,
    dirty: row.dirty,
    next_update_at: row.next_update_at,
    status: row.status,
    open_security_report_count: row.open_security_report_count,
    report_risk_level: row.report_risk_level,
    premium_due_reason: row.premium_due_reason,
    premium_requested_fingerprint: row.premium_requested_fingerprint,
    premium_last_analyzed_fingerprint: row.premium_last_analyzed_fingerprint,
    vt_eligibility: row.vt_eligibility,
    vt_priority: row.vt_priority,
    vt_status: row.vt_status,
    vt_next_attempt_at: row.vt_next_attempt_at,
    current_total_score: row.current_total_score,
    current_risk_level: row.current_risk_level,
    current_free_scan_id: row.current_free_scan_id,
    current_premium_scan_id: row.current_premium_scan_id,
  } satisfies SecurityStateRow : null;

  return { skill, state };
}

export async function loadSkillTextFilesFromR2(
  skill: SecuritySkillRow,
  env: Pick<BaseEnv, 'R2'>
): Promise<SecurityFileRecord[]> {
  const directoryFiles = filterSecurityAnalysisFiles(parseDirectoryFiles(skill.file_structure));
  const textFiles = directoryFiles.filter((file) => file.type === 'text');
  const loaded: SecurityFileRecord[] = [];

  const R2_TEXT_READ_CONCURRENCY = 8;
  for (let offset = 0; offset < textFiles.length; offset += R2_TEXT_READ_CONCURRENCY) {
    const chunk = textFiles.slice(offset, offset + R2_TEXT_READ_CONCURRENCY);
    const chunkLoaded = await Promise.all(chunk.map(async (file): Promise<SecurityFileRecord | null> => {
      let object: R2ObjectBody | null = null;
      for (const key of getSkillR2Keys(skill, file.path)) {
        object = await readSkillObject(env.R2, key, skill.source_type, skill.id);
        if (object) break;
      }
      if (!object) return null;
      return {
        path: file.path,
        size: file.size,
        type: file.type,
        sha: file.sha,
        content: await object.text(),
      };
    }));
    for (const record of chunkLoaded) {
      if (record) loaded.push(record);
    }
  }

  if (loaded.length === 0 && skill.source_type === 'upload') {
    const object = await readSkillObject(env.R2, buildUploadSkillR2Key(skill.slug, 'SKILL.md'), 'upload', skill.id);
    if (object) {
      const content = await object.text();
      loaded.push({
        path: 'SKILL.md',
        size: content.length,
        type: 'text',
        content,
      });
    }
  }

  if (loaded.length === 0 && skill.readme) {
    loaded.push({
      path: 'SKILL.md',
      size: skill.readme.length,
      type: 'text',
      content: skill.readme,
    });
  }

  return loaded;
}

export function getSkillDirectoryFiles(skill: SecuritySkillRow): DirectoryFile[] {
  const parsed = filterSecurityAnalysisFiles(parseDirectoryFiles(skill.file_structure));
  if (parsed.length > 0) return parsed;

  if (skill.readme) {
    return [{
      path: 'SKILL.md',
      size: skill.readme.length,
      sha: '',
      type: 'text',
    }];
  }

  return [];
}

export async function fetchGitHubBlobBytes(
  owner: string,
  repo: string,
  sha: string,
  env: Pick<BaseEnv, 'GITHUB_TOKEN' | 'GITHUB_TOKENS' | 'KV'>
): Promise<Uint8Array | null> {
  const response = await githubRequest(`https://api.github.com/repos/${owner}/${repo}/git/blobs/${sha}`, {
    ...getGitHubRequestAuthFromEnv(env),
    userAgent: 'SkillsCat-Security-Worker/1.0',
  });

  if (!response.ok) {
    return null;
  }

  const data = await response.json() as { content?: string; encoding?: string };
  if (data.encoding !== 'base64' || !data.content) {
    return null;
  }

  return decodeBase64ToBytes(data.content);
}
