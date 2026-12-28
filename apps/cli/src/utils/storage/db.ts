import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { getInstalledDbPath, ensureConfigDir } from '../config/config';
import type { RepoSource } from '../source/source';
import { getAgentBasePath, getAgentById, getSkillPath } from '../agents/agents';

export type UpdateStrategy = 'git' | 'registry' | 'local';
export type InstallationScope = 'project' | 'global';

export interface InstalledSkill {
  name: string;
  description: string;
  source?: RepoSource;
  registrySlug?: string;
  registryUrl?: string;
  registryId?: string;
  visibility?: 'public' | 'private' | 'unlisted';
  updateStrategy?: UpdateStrategy;
  localPath?: string;
  agents: string[];
  global: boolean;
  installedAt: number;
  sha?: string;
  path: string;
  contentHash?: string;
  installRoot?: string;
}

export interface InstalledSkillsDb {
  version: number;
  skills: InstalledSkill[];
}

const CURRENT_DB_VERSION = 2;

function defaultDb(): InstalledSkillsDb {
  return { version: CURRENT_DB_VERSION, skills: [] };
}

function normalizeSource(raw: unknown): RepoSource | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const source = raw as Partial<RepoSource>;

  if (
    (source.platform !== 'github' && source.platform !== 'gitlab') ||
    typeof source.owner !== 'string' ||
    typeof source.repo !== 'string'
  ) {
    return undefined;
  }

  return {
    platform: source.platform,
    owner: source.owner,
    repo: source.repo,
    branch: typeof source.branch === 'string' ? source.branch : undefined,
    path: typeof source.path === 'string' ? source.path : undefined,
  };
}

export function getUpdateStrategy(skill: Pick<InstalledSkill, 'updateStrategy' | 'registrySlug'>): UpdateStrategy {
  if (skill.updateStrategy === 'local') return 'local';
  if (skill.updateStrategy === 'registry') return 'registry';
  if (skill.updateStrategy === 'git') return 'git';
  return skill.registrySlug ? 'registry' : 'git';
}

function normalizeSkill(raw: unknown): InstalledSkill | null {
  if (!raw || typeof raw !== 'object') return null;
  const candidate = raw as Partial<InstalledSkill>;

  if (typeof candidate.name !== 'string') return null;
  if (!Array.isArray(candidate.agents)) return null;
  if (typeof candidate.global !== 'boolean') return null;
  if (typeof candidate.installedAt !== 'number') return null;

  const path = typeof candidate.path === 'string' && candidate.path ? candidate.path : 'SKILL.md';
  const registrySlug = typeof candidate.registrySlug === 'string' ? candidate.registrySlug : undefined;
  const source = normalizeSource(candidate.source);

  return {
    name: candidate.name,
    description: typeof candidate.description === 'string' ? candidate.description : '',
    source,
    localPath: typeof candidate.localPath === 'string' ? candidate.localPath : undefined,
    registrySlug,
    registryUrl: typeof candidate.registryUrl === 'string' && candidate.registryUrl ? candidate.registryUrl : undefined,
    registryId: typeof candidate.registryId === 'string' && candidate.registryId ? candidate.registryId : undefined,
    visibility: candidate.visibility === 'private' || candidate.visibility === 'unlisted' || candidate.visibility === 'public'
      ? candidate.visibility : undefined,
    updateStrategy: getUpdateStrategy({
      updateStrategy: candidate.updateStrategy,
      registrySlug,
    }),
    agents: Array.from(new Set(candidate.agents.filter((id): id is string => typeof id === 'string'))),
    global: candidate.global,
    installedAt: candidate.installedAt,
    sha: typeof candidate.sha === 'string' ? candidate.sha : undefined,
    path,
    contentHash: typeof candidate.contentHash === 'string' ? candidate.contentHash : undefined,
    installRoot: typeof candidate.installRoot === 'string' && candidate.installRoot ? candidate.installRoot : undefined,
  };
}

function loadDb(): InstalledSkillsDb {
  const dbPath = getInstalledDbPath();

  if (!existsSync(dbPath)) {
    return defaultDb();
  }

  try {
    const content = readFileSync(dbPath, 'utf-8');
    const parsed = JSON.parse(content) as Partial<InstalledSkillsDb> | null;
    if (!parsed || !Array.isArray(parsed.skills)) {
      return defaultDb();
    }

    const normalized = parsed.skills
      .map((skill) => normalizeSkill(skill))
      .filter((skill): skill is InstalledSkill => skill !== null);

    return {
      version: CURRENT_DB_VERSION,
      skills: normalized,
    };
  } catch {
    return defaultDb();
  }
}

function saveDb(db: InstalledSkillsDb): void {
  ensureConfigDir();
  const dbPath = getInstalledDbPath();
  writeFileSync(
    dbPath,
    JSON.stringify({ version: CURRENT_DB_VERSION, skills: db.skills }, null, 2),
    'utf-8'
  );
}

function sameSource(a?: RepoSource, b?: RepoSource): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return (
    a.platform === b.platform &&
    a.owner === b.owner &&
    a.repo === b.repo &&
    (a.branch ?? '') === (b.branch ?? '') &&
    (a.path ?? '') === (b.path ?? '')
  );
}

export function installationSourceKey(skill: InstalledSkill): string {
  if (skill.registrySlug) return JSON.stringify(['registry', skill.registryUrl, skill.registryId, skill.registrySlug]);
  if (skill.localPath) return JSON.stringify(['local', skill.localPath]);
  return JSON.stringify(['git', skill.source, skill.path]);
}

function sameInstallationIdentity(a: InstalledSkill, b: InstalledSkill): boolean {
  return (
    a.name === b.name &&
    a.global === b.global &&
    (a.installRoot ?? '') === (b.installRoot ?? '') &&
    a.path === b.path &&
    a.localPath === b.localPath &&
    a.registryUrl === b.registryUrl && a.registryId === b.registryId && a.visibility === b.visibility &&
    (a.registrySlug ?? '') === (b.registrySlug ?? '') &&
    getUpdateStrategy(a) === getUpdateStrategy(b) &&
    sameSource(a.source, b.source)
  );
}

function sameLegacyProjectIdentity(existing: InstalledSkill, next: InstalledSkill): boolean {
  return (
    !existing.global &&
    !next.global &&
    !existing.installRoot &&
    Boolean(next.installRoot) &&
    existing.name === next.name &&
    existing.path === next.path &&
    existing.localPath === next.localPath &&
    existing.registryUrl === next.registryUrl && existing.registryId === next.registryId && existing.visibility === next.visibility &&
    (existing.registrySlug ?? '') === (next.registrySlug ?? '') &&
    getUpdateStrategy(existing) === getUpdateStrategy(next) &&
    sameSource(existing.source, next.source)
  );
}

function saveDbIfChanged(db: InstalledSkillsDb, changed: boolean): InstalledSkillsDb {
  if (changed) {
    saveDb(db);
  }

  return db;
}

function matchesScope(skill: InstalledSkill, scope?: InstallationScope): boolean {
  if (!scope) return true;
  return scope === 'global' ? skill.global : !skill.global && skill.installRoot === process.cwd();
}

function reconcileInstallations(db: InstalledSkillsDb, scope?: InstallationScope): InstalledSkillsDb {
  let changed = false;
  const cwd = process.cwd();

  db.skills = db.skills.flatMap((skill) => {
    if (!matchesScope(skill, scope) && !(scope === 'project' && !skill.global && !skill.installRoot)) {
      return [skill];
    }
    let reconciledSkill = skill;

    if (!reconciledSkill.global && !reconciledSkill.installRoot) {
      const hasCurrentWorkspaceMatch = reconciledSkill.agents.some((agentId) => {
        const agent = getAgentById(agentId);
        if (!agent) {
          return false;
        }
        const skillDir = getSkillPath(agent, reconciledSkill.name, false, cwd);
        return existsSync(join(skillDir, 'SKILL.md'));
      });

      if (!hasCurrentWorkspaceMatch) {
        return [reconciledSkill];
      }

      reconciledSkill = {
        ...reconciledSkill,
        installRoot: cwd,
      };
      changed = true;
    }

    const remainingAgents = reconciledSkill.agents.filter((agentId) => {
      const agent = getAgentById(agentId);
      if (!agent) {
        changed = true;
        return false;
      }

      const skillDir = getSkillPath(agent, reconciledSkill.name, reconciledSkill.global, reconciledSkill.installRoot);
      return existsSync(join(skillDir, 'SKILL.md'));
    });

    if (remainingAgents.length === reconciledSkill.agents.length) {
      return [reconciledSkill];
    }

    changed = true;

    if (remainingAgents.length === 0) {
      return [];
    }

    return [{
      ...reconciledSkill,
      agents: remainingAgents,
    }];
  });

  return saveDbIfChanged(db, changed);
}

/**
 * Record a skill installation
 */
export function recordInstallation(skill: InstalledSkill): void {
  const normalized = normalizeSkill(skill);
  if (!normalized) {
    return;
  }

  const db = loadDb();
  mergeInstallation(db, normalized);
  saveDb(db);
}

function mergeInstallation(db: InstalledSkillsDb, normalized: InstalledSkill): void {
  const targetPaths = new Set(normalized.agents.flatMap((id) => {
    const agent = getAgentById(id);
    return agent ? [getSkillPath(agent, normalized.name, normalized.global, normalized.installRoot)] : [];
  }));
  db.skills = db.skills.flatMap((existing) => {
    const sameIdentity = sameInstallationIdentity(existing, normalized)
      || sameLegacyProjectIdentity(existing, normalized);
    // A target directory can belong to only one source/version. Preserve other
    // agents, including their old hashes so a later update can still find them.
    const remainingAgents = existing.agents.filter((id) => {
      const agent = getAgentById(id);
      if (sameIdentity && normalized.agents.includes(id)) return false;
      if (!existing.global && !existing.installRoot && !sameIdentity) return true;
      return !agent || !targetPaths.has(getSkillPath(agent, existing.name, existing.global, existing.installRoot));
    });
    if (sameIdentity && existing.contentHash === normalized.contentHash && existing.sha === normalized.sha) {
      normalized.agents = Array.from(new Set([...remainingAgents, ...normalized.agents]));
      return [];
    }
    return remainingAgents.length ? [{ ...existing, agents: remainingAgents }] : [];
  });

  db.skills.push(normalized);
}

/**
 * Remove a skill record
 */
export function removeInstallation(
  skillName: string,
  options?: {
    source?: RepoSource;
    agents?: string[];
    global?: boolean;
    installRoot?: string;
  }
): void {
  const db = loadDb();
  const targetAgents = options?.agents;

  db.skills = db.skills.flatMap((skill) => {
    if (skill.name !== skillName) {
      return [skill];
    }

    if (options?.source) {
      if (!sameSource(skill.source, options.source)) {
        return [skill];
      }
    }

    if (options?.global !== undefined && skill.global !== options.global) {
      return [skill];
    }

    if (options?.installRoot !== undefined && (skill.installRoot ?? '') !== options.installRoot) {
      return [skill];
    }

    if (targetAgents && targetAgents.length > 0) {
      const remainingAgents = skill.agents.filter((agentId) => !targetAgents.includes(agentId));
      if (remainingAgents.length === 0) {
        return [];
      }
      return [{ ...skill, agents: remainingAgents }];
    }

    return [];
  });

  saveDb(db);
}

export function copyInstallationAgent(
  sourceAgentId: string,
  targetAgentId: string,
  options?: {
    global?: boolean;
    installRoot?: string;
    sourceSkillDirs?: string[];
  }
): number {
  if (sourceAgentId === targetAgentId) {
    return 0;
  }

  const db = loadDb();
  const sourceAgent = getAgentById(sourceAgentId);
  const targetAgent = getAgentById(targetAgentId);
  if (!sourceAgent || !targetAgent) return 0;

  const unmatched = new Set(options?.sourceSkillDirs);
  const copies: InstalledSkill[] = [];
  for (const skill of db.skills) {
    if (options?.global !== undefined && skill.global !== options.global) continue;
    const installRoot = skill.installRoot ?? options?.installRoot;
    if (options?.installRoot && installRoot !== options.installRoot) continue;

    const source = getSkillPath(sourceAgent, skill.name, skill.global, installRoot);
    const isSource = skill.agents.some((id) => {
      const agent = getAgentById(id);
      return agent && getSkillPath(agent, skill.name, skill.global, installRoot) === source;
    });
    if (!isSource || (options?.sourceSkillDirs && !unmatched.has(source))) continue;
    if (options?.installRoot && !skill.installRoot && !existsSync(join(source, 'SKILL.md'))) continue;
    unmatched.delete(source);
    if (!skill.agents.includes(targetAgent.id)) copies.push({ ...skill, installRoot, agents: [targetAgent.id] });
  }

  // An untracked source copied over a tracked destination must remain untracked.
  if (unmatched.size) {
    const targetBase = getAgentBasePath(targetAgent, options?.global ?? false, options?.installRoot);
    const overwritten = new Set([...unmatched].map((source) => join(targetBase, basename(source))));
    db.skills = db.skills.flatMap((skill) => {
      if (options?.global !== undefined && options.global !== skill.global) return [skill];
      if (skill.installRoot && options?.installRoot && skill.installRoot !== options.installRoot) return [skill];
      const agents = skill.agents.filter((id) => {
        const agent = getAgentById(id);
        return !agent || !overwritten.has(getSkillPath(agent, skill.name, skill.global, skill.installRoot));
      });
      return agents.length ? [{ ...skill, agents }] : [];
    });
  }
  for (const copy of copies) mergeInstallation(db, copy);
  if (copies.length || unmatched.size) saveDb(db);
  return copies.length;
}

/**
 * Get all installed skills
 */
export function getInstalledSkills(options: { reconcile?: boolean; scope?: InstallationScope } = {}): InstalledSkill[] {
  const db = options.reconcile === false ? loadDb() : reconcileInstallations(loadDb(), options.scope);
  return db.skills.filter((skill) => matchesScope(skill, options.scope));
}

/**
 * Get installed skill by name
 */
export function getInstalledSkill(skillName: string): InstalledSkill | undefined {
  const db = reconcileInstallations(loadDb());
  return db.skills.find(s => s.name === skillName);
}

/**
 * Check if a skill is installed
 */
export function isSkillInstalled(skillName: string, source?: RepoSource): boolean {
  const db = reconcileInstallations(loadDb());

  if (source) {
    return db.skills.some(
      s => s.name === skillName && !!s.source && sameSource(s.source, source)
    );
  }

  return db.skills.some(s => s.name === skillName);
}

/**
 * Get skills that need updates
 */
export function getSkillsNeedingUpdate(skills: InstalledSkill[], updates: Map<string, string>): InstalledSkill[] {
  return skills.filter(skill => {
    const latestSha = updates.get(skill.name);
    return latestSha && latestSha !== skill.sha;
  });
}
