import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import pc from 'picocolors';
import { parseSource } from '../utils/source/source';
import {
  assessGitSkillLicense,
  createGitHubRepoSnapshot,
  discoverSkills,
  fetchSkillCompanionFilesWithOptions,
  type GitHubRepoSnapshot,
  type GitLabRepoLicenseCache,
} from '../utils/source/git';
import {
  hasBlockingLicenseRisk,
  hasLicenseRisk,
  isSkillLicenseStatus,
  readSkillLicenseDeclaration,
  unknownLicense,
  type LicenseAssessment,
} from '../utils/source/license';
import {
  fetchSkill,
  fetchInstallBundle,
  RegistryRequestError,
  type RegistryRepoSkillSummary,
} from '../utils/api/registry';
import { submitRepoForIndexingInBackground } from '../utils/api/background-submit';
import {
  assertNotAgentBase,
  FALLBACK_AGENT_ID,
  getAgentBasePath,
  getSkillPath,
} from '../utils/agents/agents';
import { recordInstallation } from '../utils/storage/db';
import { trackInstallation } from '../utils/api/tracking';
import { box, cancelled, dataTable, hint, PromptInputClosedError, quoteShellArgument, success, error, warn, info, spinner } from '../utils/core/ui';
import { confirm, selectMany } from '../utils/core/prompts';
import { chooseInstallAgents, resolveAgentIds } from '../utils/agents/select';
import { getPublishedRepoSkills, inspectRepository, normalizeSkillPath, skillNameOrPathMatches } from '../utils/source/inspection';
import { cacheSkill, calculateContentHash } from '../utils/storage/cache';
import { verboseLog } from '../utils/core/verbose';
import { isDefaultRegistry } from '../utils/config/config';
import type { SkillRegistryItem } from '../utils/api/registry';
import type { SkillInfo, RepoSource } from '../utils/source/source';
import { isLocalSource } from '../utils/source/local';
import { installLocal } from './install-local';
import { assertSkillFilesSafe, companionFilesAreUpToDate, hasInstallationFiles, writeSkillBundle } from '../utils/storage/skill-files';
import {
  auditSkillBundle,
  hasBlockingSecurityRisk,
  type CliSkillAuditReport,
  type RegistrySecuritySummary,
} from '../utils/security/audit';

export { assertSkillFilesSafe, companionFilesAreUpToDate, syncCompanionFiles } from '../utils/storage/skill-files';

export interface AddOptions {
  global?: boolean;
  globalAgent?: string[];
  agent?: string[];
  repo?: boolean;
  skill?: string[];
  list?: boolean;
  yes?: boolean;
  force?: boolean;
  acceptLicenseRisk?: boolean;
  allowUnsafe?: boolean;
}

interface ResolvedInstallSkill {
  skill: SkillInfo;
  installSource?: RepoSource;
  registrySlug?: string;
  updateStrategy: 'git' | 'registry';
  trackingSlug: string;
  visibility?: 'public' | 'private' | 'unlisted';
  licenseAssessment?: LicenseAssessment | null;
  security?: RegistrySecuritySummary | null;
  upstreamUrl?: string;
  cacheOwner?: string;
  cacheRepo?: string;
  cachePath?: string;
  companionFilesHydrationFailed?: boolean;
}

type ResolveSelectionMode = 'default' | 'install-all';

interface ResolveInstallSkillsResult {
  resolved: ResolvedInstallSkill[];
  selectionMode: ResolveSelectionMode;
}

function isRegistryAccessError(error: unknown): error is RegistryRequestError {
  return error instanceof RegistryRequestError && (error.status === 401 || error.status === 403);
}

export async function add(source: string, options: AddOptions): Promise<void> {
  if (isLocalSource(source)) {
    await installLocal(source, options);
    return;
  }
  const explicitRepoInstall = options.repo === true;
  const repoSource = parseSource(source);
  if (!repoSource) {
    error('Invalid source. Supported formats:');
    console.log(pc.dim('  owner/repo'));
    console.log(pc.dim('  https://github.com/owner/repo'));
    console.log(pc.dim('  https://gitlab.com/owner/repo'));
    console.log(pc.dim('  https://skills.sh/owner/repo[/skill]'));
    process.exit(1);
  }

  // Aggregator URLs (e.g. skills.sh/owner/repo/skill) carry a skill name that
  // cannot be mapped to an in-repo path; treat it like a `--skill` filter.
  const requestedSkillNames = [...(options.skill ?? [])];
  if (
    repoSource.skillNameHint
    && !requestedSkillNames.some((name) => name.toLowerCase() === repoSource.skillNameHint!.toLowerCase())
  ) {
    requestedSkillNames.push(repoSource.skillNameHint);
  }

  const globalAgentIds = options.globalAgent ?? [];
  const requestedAgentIds = [
    ...(options.agent ?? []),
    ...globalAgentIds,
  ];
  const isGlobal = (options.global ?? false) || globalAgentIds.length > 0;
  const explicitTargetAgents = requestedAgentIds.length > 0
    ? resolveAgentIds(requestedAgentIds)
    : null;

  const sourceLabel = `${repoSource.owner}/${repoSource.repo}`;
  const isExplicitGitHubRefSource = repoSource.platform === 'github' && repoSource.hasExplicitRef === true;
  const githubSnapshot = createGitHubRepoSnapshot(repoSource);
  if (isExplicitGitHubRefSource) {
    verboseLog(`Explicit GitHub ${repoSource.refKind || 'ref'} source detected; using direct GitHub install path`);
  }

  info(`Fetching skills from ${pc.cyan(sourceLabel)}...`);

  const discoverSpinner = spinner('Discovering skills');
  let resolvedSkills: ResolvedInstallSkill[] = [];
  let selectionMode: ResolveSelectionMode = 'default';

  try {
    if (options.list) {
      const skills = await inspectRepository(repoSource, requestedSkillNames, 'install');
      discoverSpinner.stop(true);
      if (!skills.length) {
        warn('No skills found in this repository.');
        process.exitCode = 1;
        return;
      }
      dataTable(`Found ${skills.length} skill(s):`, ['Skill', 'Slug', 'Path', 'Description'],
        skills.map((skill) => [skill.name, skill.slug || '—', skill.path || '.', skill.description]));
      const slug = skills.find((skill) => skill.slug)?.slug;
      if (slug) hint('Install a published skill:', formatAddCommand(slug, options, false));
      else hint('Install from this repository:', formatAddCommand(source, options, true));
      return;
    }
    const resolution = await resolveInstallSkills({
      sourceInput: source,
      repoSource,
      requestedSkillNames,
      explicitRepoInstall,
      explicitRefBypassRegistry: isExplicitGitHubRefSource,
      githubSnapshot,
    });
    resolvedSkills = resolution.resolved;
    selectionMode = resolution.selectionMode;
  } catch (err) {
    discoverSpinner.stop(false);
    error(err instanceof Error ? err.message : 'Failed to discover skills');
    process.exit(1);
  }

  discoverSpinner.stop(true);

  if (resolvedSkills.length === 0) {
    warn('No skills found in this repository.');
    console.log(pc.dim('Make sure the repository contains SKILL.md files with valid frontmatter.'));
    process.exit(1);
  }

  const missingRequestedNames = getMissingRequestedNames(requestedSkillNames, resolvedSkills);
  if (missingRequestedNames.length > 0) {
    error(`No skills found matching: ${missingRequestedNames.join(', ')}`);
    if (resolvedSkills.length > 0) {
      showAvailableSkills(resolvedSkills);
    }
    process.exit(1);
  }

  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  if (selectionMode === 'install-all' && !options.yes && requestedSkillNames.length === 0) {
    info(explicitRepoInstall
      ? `Treating ${sourceLabel} as a repository install.`
      : `No published skill slug matched ${sourceLabel}. Showing repository skills.`);
    // Retain line-based confirmation for callers that provide answers on stdin.
    if (!interactive) {
      showAvailableSkills(resolvedSkills);
      if (!await confirm(`Install all ${resolvedSkills.length} skill(s) from ${sourceLabel}?`)) {
        cancelled('Installation cancelled.');
        return;
      }
    }
  }

  // Final name filter (safety net after mixed registry+git resolution)
  let selectedEntries = resolvedSkills;
  if (requestedSkillNames.length > 0) {
    const requestedNamesLower = new Set(requestedSkillNames.map((name) => name.toLowerCase()));
    selectedEntries = resolvedSkills.filter((entry) =>
      skillMatchesRequestedName(entry.skill.name, entry.skill.path, requestedNamesLower)
    );

    if (selectedEntries.length === 0) {
      error(`No skills found matching: ${requestedSkillNames.join(', ')}`);
      showAvailableSkills(resolvedSkills);
      process.exit(1);
    }
  } else if (!options.yes && resolvedSkills.length > 1 && (interactive || selectionMode !== 'install-all')) {
    const answer = await selectMany({
      name: 'skills', message: 'Choose skills to install',
      choices: resolvedSkills.map(({ skill, registrySlug }, index) => ({
        name: `${skill.name} (${registrySlug || skill.path})`, value: String(index),
      })),
    });
    selectedEntries = resolvedSkills.filter((_, index) => answer.includes(String(index)));
    if (!selectedEntries.length) { cancelled('Installation cancelled.'); return; }
  }

  await resolveLicenseAssessmentsForInstall(selectedEntries, githubSnapshot);
  if (!await confirmLicenseRisks(selectedEntries, options, source, explicitRepoInstall)) {
    return;
  }

  const targetAgents = explicitTargetAgents ?? await chooseInstallAgents(isGlobal, interactive && !options.yes);
  if (!targetAgents.length) { cancelled('Installation cancelled.'); return; }
  const usedFallbackAgent = !explicitTargetAgents && targetAgents.length === 1 && targetAgents[0].id === FALLBACK_AGENT_ID;
  if (usedFallbackAgent) info('Using the shared .agents directory.');

  const locationLabel = isGlobal ? 'global' : 'project';
  const destinationNames = new Map<string, ResolvedInstallSkill>();
  for (const entry of selectedEntries) {
    for (const agent of targetAgents) {
      const path = getSkillPath(agent, entry.skill.name, isGlobal);
      assertNotAgentBase(path, isGlobal);
      const key = path.toLowerCase();
      const previous = destinationNames.get(key);
      if (previous && previous !== entry) {
        error(`Multiple skills resolve to the same installation directory: ${entry.skill.name}. Install a specific slug or path.`);
        process.exit(1);
      }
      destinationNames.set(key, entry);
    }
  }

  dataTable(`Installing ${selectedEntries.length} skill(s) to ${targetAgents.length} agent(s) (${locationLabel}):`,
    ['#', 'Skill', 'Source'], selectedEntries.map((entry, i) => [String(i + 1), entry.skill.name,
      entry.registrySlug || `${sourceLabel}${formatSkillPathHint(entry.skill.path)}`]));
  dataTable('Target agents:', ['Agent', 'Destination'], targetAgents.map((agent) => [agent.name, getAgentBasePath(agent, isGlobal)]));

  if (!options.yes) {
    if (!await confirm(`Install to ${locationLabel} directory?`, true)) {
      cancelled('Installation cancelled.');
      process.exit(0);
    }
  }

  const prepareSpinner = spinner('Preparing skill files');
  try {
    await hydrateCompanionFilesForInstall(selectedEntries, githubSnapshot);
    prepareSpinner.stop(true);
  } catch (err) {
    prepareSpinner.stop(false);
    error(err instanceof Error ? err.message : 'Failed to prepare skill files');
    process.exit(1);
  }

  if (!await confirmSecurityRisks(selectedEntries, options, source, explicitRepoInstall)) {
    return;
  }

  let installed = 0;
  let unchanged = 0;
  let kept = 0;
  let installFailures = 0;
  let wroteGitDiscoveredSkill = false;

  for (const entry of selectedEntries) {
    const { skill } = entry;
    const activeAgentIds = new Set<string>();
    let wroteSkill = false;
    if (entry.companionFilesHydrationFailed) {
      warn(`${skill.name}: Companion files could not be retrieved. Existing companion files will be kept.`);
    }

    try {
      for (const agent of targetAgents) {
        const skillDir = getSkillPath(agent, skill.name, isGlobal);
        const skillFile = join(skillDir, 'SKILL.md');
        let needsOverwrite = false;
        try {
          assertSkillFilesSafe(skillDir, skill);
          if (!options.force && existsSync(skillFile) && readFileSync(skillFile, 'utf-8') === skill.content
            && companionFilesAreUpToDate(skillDir, skill, { skipValidation: entry.companionFilesHydrationFailed === true })) {
            unchanged++;
            activeAgentIds.add(agent.id);
            continue;
          }
          needsOverwrite = !options.force && hasInstallationFiles(skillDir);
        } catch (err) {
          error(`Failed to install ${skill.name} to ${agent.name}: ${err instanceof Error ? err.message : 'Unknown error'}`);
          installFailures += 1;
          continue;
        }
        if (needsOverwrite) {
          if (options.yes) {
            warn(`${skill.name} already exists for ${agent.name}; use --force to overwrite.`);
            kept++;
            continue;
          }
          if (!await confirm(`Overwrite ${skill.name} for ${agent.name}?`)) {
            kept++;
            continue;
          }
        }

        try {
          writeSkillBundle(skillDir, skill, { keepCompanions: entry.companionFilesHydrationFailed });
          installed++;
          wroteSkill = true;
          activeAgentIds.add(agent.id);

          if (entry.updateStrategy === 'git') {
            wroteGitDiscoveredSkill = true;
          }

          if (entry.cacheOwner && entry.cacheRepo) {
            const cacheSkillPath = normalizeSkillPath(entry.cachePath ?? skill.path);
            cacheSkill(
              entry.cacheOwner,
              entry.cacheRepo,
              skill.content,
              entry.updateStrategy === 'registry' ? 'registry' : 'github',
              cacheSkillPath,
              skill.sha
            );
            verboseLog(`Cached skill: ${skill.name}`);
          }
        } catch (err) {
          error(`Failed to install ${skill.name} to ${agent.name}: ${err instanceof Error ? err.message : 'Unknown error'}`);
          installFailures += 1;
        }
      }

    } finally {
      if (activeAgentIds.size > 0) {
        recordInstallation({
          name: skill.name,
          description: skill.description,
          source: entry.installSource,
          registrySlug: entry.registrySlug,
          updateStrategy: entry.updateStrategy,
          agents: Array.from(activeAgentIds),
          global: isGlobal,
          installedAt: Date.now(),
          sha: skill.sha,
          path: skill.path,
          contentHash: skill.contentHash,
          installRoot: isGlobal ? undefined : process.cwd(),
        });

        if (wroteSkill) void trackInstallation(entry.trackingSlug);
      }
    }
  }

  const hasRestrictedGitSkill = selectedEntries.some(
    (entry) => entry.updateStrategy === 'git' && entry.licenseAssessment?.status === 'restricted'
  );

  if (
    installed > 0 &&
    wroteGitDiscoveredSkill &&
    !hasRestrictedGitSkill &&
    repoSource.platform === 'github' &&
    !isExplicitGitHubRefSource &&
    isDefaultRegistry()
  ) {
    submitRepoForIndexingInBackground(repoSource);
  }

  console.log();

  if (installed > 0) {
    success(`Installed ${installed} agent installation(s).`);
  }

  if (unchanged) info(`Skipped ${unchanged} up-to-date agent installation(s).`);
  if (kept) info(`Kept ${kept} existing agent installation(s).`);

  if (installFailures > 0) {
    warn(`${installFailures} agent installation(s) could not be written.`);
  }

  if (installed > 0 || unchanged > 0) {
    console.log();
    info('Restart your agent or start a new session to use these skills.');
    if (usedFallbackAgent) {
      hint('Copy skills from .agents to another agent:', 'npx skillscat convert <agent>');
    }
  }

  if (installFailures > 0) {
    process.exit(1);
  }
}

async function resolveInstallSkills({
  sourceInput,
  repoSource,
  requestedSkillNames,
  explicitRepoInstall,
  explicitRefBypassRegistry,
  githubSnapshot,
}: {
  sourceInput: string;
  repoSource: RepoSource;
  requestedSkillNames: string[];
  explicitRepoInstall: boolean;
  explicitRefBypassRegistry: boolean;
  githubSnapshot?: GitHubRepoSnapshot | null;
}): Promise<ResolveInstallSkillsResult> {
  const requestedNamesLower = new Set(requestedSkillNames.map((name) => name.toLowerCase()));
  const needsRegistryFirst = repoSource.platform === 'github' && !explicitRefBypassRegistry;
  const ambiguousSlugOrRepoInput = isAmbiguousSlugOrRepoInput(sourceInput, repoSource);
  const preferRepoSelection = explicitRepoInstall || ambiguousSlugOrRepoInput;
  const canShortCircuitExactSlug = isBareRegistrySlugInput(sourceInput, repoSource)
    && !explicitRepoInstall
    && requestedNamesLower.size === 0;

  let resolved: ResolvedInstallSkill[] = [];
  let selectionMode: ResolveSelectionMode = 'default';
  let registryRepoMatchesFound = false;
  let registrySummariesNeedingGitBackfill: RegistryRepoSkillSummary[] = [];

  if (canShortCircuitExactSlug) {
    const registrySlugSkill = await fetchSkill(sourceInput).catch((err) => {
      if (isRegistryAccessError(err)) throw err;
      throw new Error(`Could not check the published slug: ${err instanceof Error ? err.message : 'Registry unavailable'}. Retry, or use --repo if you meant a repository.`);
    });

    if (registrySlugSkill?.content) {
      return {
        resolved: [toRegistryResolvedSkill(registrySlugSkill, sourceInput)],
        selectionMode,
      };
    }
  }

  if (needsRegistryFirst) {
    const summaries = await getPublishedRepoSkills(repoSource);
    if (summaries.length > 0) {
      registryRepoMatchesFound = true;
      const selectedSummaries = requestedNamesLower.size
        ? summaries.filter((item) => skillMatchesRequestedName(item.name, item.skillPath, requestedNamesLower))
        : summaries;
      if (!requestedNamesLower.size && preferRepoSelection) selectionMode = 'install-all';
      const registryFetch = await fetchRegistryResolvedSkills(selectedSummaries);
      resolved.push(...registryFetch.resolved);
      registrySummariesNeedingGitBackfill = registryFetch.missingSummaries;
    }
  }

  const missingRequestedNames = requestedSkillNames.filter((name) => {
    const nameLower = name.toLowerCase();
    return !resolved.some((entry) =>
      skillNameOrPathMatches(entry.skill.name, entry.skill.path, nameLower)
    );
  });

  const shouldRunGitDiscovery =
    explicitRefBypassRegistry ||
    repoSource.platform !== 'github' ||
    !registryRepoMatchesFound ||
    resolved.length === 0 ||
    missingRequestedNames.length > 0 ||
    registrySummariesNeedingGitBackfill.length > 0 ||
    (repoSource.path && resolved.length === 0);

  if (shouldRunGitDiscovery) {
    try {
      const gitSkills = await discoverSkills(repoSource, { githubSnapshot });
      const backfillSlugs = new Map(registrySummariesNeedingGitBackfill.map((summary) => [getRegistrySummaryIdentityKey(summary), summary.slug]));
      let gitResolved = gitSkills.map((skill) => {
        const entry = toGitResolvedSkill(skill, repoSource);
        const slug = backfillSlugs.get(getResolvedSkillIdentityKey(entry));
        return slug ? { ...entry, registrySlug: slug, trackingSlug: slug } : entry;
      });

      if (missingRequestedNames.length > 0) {
        const missingLower = new Set(missingRequestedNames.map((name) => name.toLowerCase()));
        gitResolved = gitResolved.filter((entry) =>
          skillMatchesRequestedName(entry.skill.name, entry.skill.path, missingLower)
        );
      } else if (requestedNamesLower.size > 0 && resolved.length === 0) {
        gitResolved = gitResolved.filter((entry) =>
          skillMatchesRequestedName(entry.skill.name, entry.skill.path, requestedNamesLower)
        );
      } else if (registrySummariesNeedingGitBackfill.length > 0) {
        gitResolved = gitResolved.filter((entry) => backfillSlugs.has(getResolvedSkillIdentityKey(entry)));
      }

      resolved = mergeResolvedSkills(resolved, gitResolved);
    } catch (err) {
      if (explicitRefBypassRegistry) {
        throw err;
      }

      // Fallback: preserve existing behavior for registry slugs or private skills.
      if (!explicitRepoInstall && !canShortCircuitExactSlug && resolved.length === 0 && isBareRegistrySlugInput(sourceInput, repoSource)) {
        const registrySkill = await fetchSkill(sourceInput).catch((registryError) => {
          if (isRegistryAccessError(registryError)) throw registryError;
          return null;
        });
        if (registrySkill?.content) {
          resolved.push(toRegistryResolvedSkill(registrySkill, sourceInput));
          return {
            resolved: mergeResolvedSkills([], resolved),
            selectionMode,
          };
        }
      }

      // If some registry skills were already resolved (partial hit), keep them.
      if (resolved.length > 0) {
        if (getMissingRequestedNames(requestedSkillNames, resolved).length > 0) {
          throw err;
        }
        return {
          resolved: mergeResolvedSkills([], resolved),
          selectionMode,
        };
      }

      throw err;
    }
  }

  if (requestedNamesLower.size > 0 && resolved.length > 0) {
    resolved = resolved.filter((entry) =>
      skillMatchesRequestedName(entry.skill.name, entry.skill.path, requestedNamesLower)
    );
  }

  return {
    resolved: mergeResolvedSkills([], resolved),
    selectionMode,
  };
}

async function fetchRegistryResolvedSkills(
  summaries: RegistryRepoSkillSummary[]
): Promise<{
  resolved: ResolvedInstallSkill[];
  missingSummaries: RegistryRepoSkillSummary[];
}> {
  const resolved: ResolvedInstallSkill[] = [];
  const missingSummaries: RegistryRepoSkillSummary[] = [];

  for (const summary of summaries) {
    if (!summary.slug) continue;
    try {
      const full = await fetchSkill(summary.slug);
      if (!full?.content) throw new Error('Registry returned no skill document.');
      const exact = {
        ...full,
        slug: full.slug || summary.slug,
        skillPath: full.skillPath ?? summary.skillPath,
        repo: full.repo || summary.repo,
        githubUrl: full.githubUrl || summary.githubUrl || '',
        visibility: full.visibility ?? summary.visibility,
        license: full.license ?? summary.license,
        licenseStatus: full.licenseStatus ?? summary.licenseStatus,
        security: full.security ?? summary.security,
      };
      resolved.push(toRegistryResolvedSkill(exact, summary.slug));
    } catch (err) {
      if (isRegistryAccessError(err) || summary.visibility === 'private' || summary.visibility === 'unlisted') throw err;
      verboseLog(`Failed to fetch registry skill ${summary.slug}: ${err instanceof Error ? err.message : 'unknown'}`);
      missingSummaries.push(summary);
    }
  }

  return {
    resolved,
    missingSummaries,
  };
}

function skillMatchesRequestedName(name: string, skillPath: string | undefined, requestedNamesLower: Set<string>): boolean {
  for (const requested of requestedNamesLower) {
    if (skillNameOrPathMatches(name, skillPath, requested)) {
      return true;
    }
  }
  return false;
}

function mergeResolvedSkills(existing: ResolvedInstallSkill[], incoming: ResolvedInstallSkill[]): ResolvedInstallSkill[] {
  const merged = [...existing];
  const seen = new Set(existing.map((entry) => getResolvedSkillIdentityKey(entry)));

  for (const entry of incoming) {
    const key = getResolvedSkillIdentityKey(entry);
    if (seen.has(key)) {
      continue;
    }
    merged.push(entry);
    seen.add(key);
  }

  return merged;
}

function getResolvedSkillIdentityKey(entry: ResolvedInstallSkill): string {
  const normalizedPath = normalizeSkillPath(entry.skill.path);
  if (normalizedPath) return `path:${normalizedPath.toLowerCase()}`;
  return `name:${entry.skill.name.toLowerCase()}`;
}

function getRegistrySummaryIdentityKey(summary: RegistryRepoSkillSummary): string {
  const normalizedPath = normalizeSkillPath(summary.skillPath);
  if (normalizedPath) return `path:${normalizedPath.toLowerCase()}`;
  return `name:${summary.name.toLowerCase()}`;
}

function toGitResolvedSkill(skill: SkillInfo, repoSource: RepoSource): ResolvedInstallSkill {
  const upstreamHost = repoSource.platform === 'gitlab' ? 'https://gitlab.com' : 'https://github.com';
  return {
    skill,
    installSource: repoSource,
    updateStrategy: 'git',
    trackingSlug: `${repoSource.owner}/${repoSource.repo}`,
    visibility: 'public',
    upstreamUrl: `${upstreamHost}/${repoSource.owner}/${repoSource.repo}`,
    cacheOwner: repoSource.owner,
    cacheRepo: repoSource.repo,
    cachePath: normalizeSkillPath(skill.path) || normalizeSkillPath(repoSource.path),
  };
}

function toRegistryResolvedSkill(skill: SkillRegistryItem, fallbackInput: string): ResolvedInstallSkill {
  // Uploaded skills can expose owner/repo display fields derived from the slug.
  // Only a published repository URL identifies a source for a public fallback.
  const parsedGitSource = skill.githubUrl && skill.visibility !== 'private' && skill.visibility !== 'unlisted'
    ? parseSource(skill.githubUrl) ?? undefined
    : undefined;
  const registrySlug = getRegistrySlug(skill, fallbackInput);
  const normalizedSkillPath = normalizeSkillPath(skill.skillPath);
  const skillPath = toSkillFilePath(normalizedSkillPath);
  const licenseAssessment: LicenseAssessment | null = skill.visibility === 'private'
    ? null
    : isSkillLicenseStatus(skill.licenseStatus)
      ? {
          status: skill.licenseStatus,
          label: skill.license ?? null,
          source: skill.licenseSource || 'registry',
        }
      : readSkillLicenseDeclaration(skill.content) ?? unknownLicense('registry');

  return {
    skill: {
      name: skill.name,
      description: skill.description || '',
      path: skillPath,
      content: skill.content,
      contentHash: skill.contentHash || calculateContentHash(skill.content),
    },
    installSource: parsedGitSource,
    registrySlug,
    updateStrategy: 'registry',
    trackingSlug: registrySlug,
    visibility: skill.visibility,
    licenseAssessment,
    security: skill.security ?? null,
    upstreamUrl: skill.githubUrl || undefined,
    cacheOwner: parsedGitSource?.owner || skill.owner,
    cacheRepo: parsedGitSource?.repo || skill.repo,
    cachePath: normalizeSkillPath(parsedGitSource?.path) || normalizedSkillPath,
  };
}

async function resolveLicenseAssessmentsForInstall(
  entries: ResolvedInstallSkill[],
  githubSnapshot?: GitHubRepoSnapshot | null
): Promise<void> {
  const gitlabCacheByRepo = new Map<string, GitLabRepoLicenseCache>();
  for (const entry of entries) {
    if (entry.visibility === 'private') continue;
    if (entry.licenseAssessment !== undefined) continue;
    if (entry.updateStrategy !== 'git' || !entry.installSource) continue;

    entry.licenseAssessment = await assessGitSkillLicense(
      entry.installSource,
      entry.skill.path,
      entry.skill.content,
      { githubSnapshot, gitlabCacheByRepo }
    );
  }
}

function formatLicenseStatusLabel(status: LicenseAssessment['status']): string {
  switch (status) {
    case 'restricted':
      return 'Restricted / Proprietary';
    case 'unavailable':
      return 'Upstream unavailable';
    case 'pending':
      return 'Pending verification';
    case 'unknown':
      return 'No recognized license';
    default:
      return 'Redistributable';
  }
}

function formatLicenseEvidence(entry: ResolvedInstallSkill): string {
  const raw = entry.licenseAssessment?.source?.replace(/^[0-9a-f]{7,40}:/i, '') ?? '';
  if (raw.startsWith('removed:')) {
    return `Removed ${raw.slice('removed:'.length) || 'license file'}`;
  }
  switch (raw) {
    case 'missing_license_file':
      return 'No LICENSE file found';
    case 'incomplete_tree':
      return 'Repository tree truncated';
    case 'multiple_license_files':
      return 'Multiple license files';
    case 'license_revision_mismatch':
      return 'License revision mismatch';
    case 'license_check_failed':
      return 'Unable to verify upstream license';
    case 'source_unavailable':
      return 'Upstream repository unavailable';
    case 'missing_revision':
      return 'Missing repository commit revision';
    case 'missing_skill':
      return 'Skill file missing in upstream revision';
    case 'incomplete_bundle':
      return 'Uploaded bundle incomplete';
    case 'invalid_upload_path':
      return 'Invalid file path in uploaded bundle';
    case 'registry':
      return entry.registrySlug || 'registry';
    default:
      return raw || entry.upstreamUrl || entry.registrySlug || '—';
  }
}

function formatAcceptLicenseCommand(
  source: string,
  options: AddOptions,
  repo: boolean,
  entries: ResolvedInstallSkill[] = []
): string {
  const singlePublishedSlug = entries.length === 1 && entries[0]?.registrySlug ? entries[0].registrySlug : null;
  const target = singlePublishedSlug ?? source;
  const parts = ['npx', 'skillscat', 'add', target];
  if (!singlePublishedSlug) {
    if (repo) parts.push('--repo');
    if (options.skill?.length) parts.push('--skill', ...options.skill);
  }
  if (options.globalAgent && options.globalAgent.length > 0) {
    parts.push('--global-agent', ...options.globalAgent);
  } else if (options.global) {
    parts.push('--global');
  }
  if (options.agent && options.agent.length > 0) {
    parts.push('--agent', ...options.agent);
  }
  if (options.yes) parts.push('--yes');
  if (options.force) parts.push('--force');
  parts.push('--accept-license-risk');
  return parts.map((part) => quoteShellArgument(part)).join(' ');
}

async function confirmLicenseRisks(
  entries: ResolvedInstallSkill[],
  options: AddOptions,
  source: string,
  explicitRepoInstall: boolean
): Promise<boolean> {
  const blockingEntries = entries.filter((entry) => hasBlockingLicenseRisk(entry.licenseAssessment, entry.visibility));
  const noticeEntries = entries.filter(
    (entry) => hasLicenseRisk(entry.licenseAssessment, entry.visibility) && !hasBlockingLicenseRisk(entry.licenseAssessment, entry.visibility)
  );
  if (blockingEntries.length === 0 && noticeEntries.length === 0) return true;

  if (blockingEntries.length === 0) {
    const upstreamUrls = Array.from(new Set(
      noticeEntries
        .map((entry) => entry.upstreamUrl)
        .filter((url): url is string => Boolean(url))
    ));
    warn(
      `License notice: ${noticeEntries.length} skill(s) have no recognized open-source license or are pending review.`
      + (upstreamUrls.length > 0 ? ` Review upstream terms: ${upstreamUrls.join(', ')}` : ' Review the upstream license before use.')
    );
    return true;
  }

  const riskyEntries = [...blockingEntries, ...noticeEntries];

  warn(`License risk detected for ${blockingEntries.length} skill(s):`);
  dataTable(
    'Skills with licensing concerns:',
    ['Skill', 'Status', 'License', 'Evidence'],
    riskyEntries.map((entry) => [
      entry.skill.name,
      formatLicenseStatusLabel(entry.licenseAssessment!.status),
      entry.licenseAssessment!.label || 'None detected',
      formatLicenseEvidence(entry),
    ])
  );

  const hasRestricted = riskyEntries.some((entry) => entry.licenseAssessment?.status === 'restricted');
  const hasUnavailable = riskyEntries.some((entry) => entry.licenseAssessment?.status === 'unavailable');
  const hasUnknown = riskyEntries.some((entry) => entry.licenseAssessment?.status === 'unknown');
  const hasPending = riskyEntries.some((entry) => entry.licenseAssessment?.status === 'pending');

  const lines: string[] = [];
  if (hasRestricted) {
    lines.push('• Restricted or proprietary terms were detected (e.g., written permission required, no redistribution, commercial license required, or non-commercial use only). Installing or using these files without authorization from the rights holder may violate their license.');
  }
  if (hasUnavailable) {
    lines.push('• The upstream repository or skill path could not be verified as available.');
  }
  if (hasUnknown) {
    lines.push('• No recognized open-source license was found, or the terms are custom/ambiguous. Publicly visible repositories without an explicit license remain all rights reserved by default.');
  }
  if (hasPending) {
    lines.push('• SkillsCat has not finished verifying the license terms for one or more skills.');
  }
  lines.push('SkillsCat does not grant you any license to third-party skills. Review the upstream license before installing or using these files. You proceed at your own legal risk.');

  const upstreamUrls = Array.from(new Set(
    riskyEntries
      .map((entry) => entry.upstreamUrl)
      .filter((url): url is string => Boolean(url))
  ));
  if (upstreamUrls.length > 0) {
    lines.push(`Upstream: ${upstreamUrls.join(', ')}`);
  }

  box(lines.join('\n'), 'License Risk Warning');

  if (options.acceptLicenseRisk) {
    warn('Proceeding because --accept-license-risk was provided. You are responsible for complying with the upstream license.');
    return true;
  }

  if (options.yes) {
    error('Installation blocked due to license risk.');
    hint(
      'Review the upstream license first. To install anyway at your own risk:',
      formatAcceptLicenseCommand(source, options, explicitRepoInstall, entries)
    );
    process.exit(1);
  }

  let proceed = false;
  try {
    proceed = await confirm('Proceed with installation and accept all license risks?', false);
  } catch (err) {
    if (err instanceof PromptInputClosedError) {
      error('Installation blocked due to license risk. Rerun interactively to confirm or pass --accept-license-risk.');
      hint(
        'To install anyway at your own risk:',
        formatAcceptLicenseCommand(source, { ...options, yes: true }, explicitRepoInstall, entries)
      );
      process.exit(1);
    }
    throw err;
  }

  if (!proceed) {
    cancelled('Installation cancelled due to license risk.');
    return false;
  }

  warn('Continuing at your own risk. Ensure your use complies with the upstream license.');
  return true;
}

function formatAllowUnsafeCommand(
  source: string,
  options: AddOptions,
  repo: boolean,
  entries: ResolvedInstallSkill[] = []
): string {
  const singlePublishedSlug = entries.length === 1 && entries[0]?.registrySlug ? entries[0].registrySlug : null;
  const target = singlePublishedSlug ?? source;
  const parts = ['npx', 'skillscat', 'add', target];
  if (!singlePublishedSlug) {
    if (repo) parts.push('--repo');
    if (options.skill?.length) parts.push('--skill', ...options.skill);
  }
  if (options.globalAgent && options.globalAgent.length > 0) {
    parts.push('--global-agent', ...options.globalAgent);
  } else if (options.global) {
    parts.push('--global');
  }
  if (options.agent && options.agent.length > 0) {
    parts.push('--agent', ...options.agent);
  }
  if (options.yes) parts.push('--yes');
  if (options.force) parts.push('--force');
  if (options.acceptLicenseRisk) parts.push('--accept-license-risk');
  parts.push('--allow-unsafe');
  return parts.map((part) => quoteShellArgument(part)).join(' ');
}

function formatSecurityRiskLabel(report: CliSkillAuditReport): string {
  if (report.blocked || report.riskLevel === 'fatal') return 'CRITICAL / BLOCKED';
  if (report.riskLevel === 'high') return 'HIGH';
  if (report.riskLevel === 'mid') return 'MEDIUM';
  return 'LOW';
}

async function confirmSecurityRisks(
  entries: ResolvedInstallSkill[],
  options: AddOptions,
  source: string,
  explicitRepoInstall: boolean
): Promise<boolean> {
  const audited = entries.map((entry) => ({
    entry,
    report: auditSkillBundle(entry.skill, entry.security),
  }));
  const blocking = audited.filter(({ report }) => hasBlockingSecurityRisk(report));

  if (blocking.length === 0) {
    return true;
  }

  warn(`Security risk detected for ${blocking.length} skill(s):`);
  dataTable(
    'Skills with security concerns:',
    ['Skill', 'Risk', 'Top Finding'],
    blocking.map(({ entry, report }) => {
      const top = report.findings[0];
      return [
        entry.skill.name,
        formatSecurityRiskLabel(report),
        top ? `${top.filePath}: ${top.reason}` : 'Flagged by security review',
      ];
    })
  );

  const hasCritical = blocking.some(({ report }) => report.blocked || report.riskLevel === 'fatal');
  const hasBundledDeps = blocking.some(({ report }) => report.hasBundledDependencies);
  const lines: string[] = [];
  if (hasCritical) {
    lines.push('• One or more skills triggered critical security or malware indicators (such as malicious payload delivery, VirusTotal detections, credential theft, or destructive commands).');
  } else {
    lines.push('• One or more skills triggered high-risk security indicators (such as unattended command execution, suspicious remote hosts, obfuscated scripts, or sensitive credential targeting).');
  }
  if (hasBundledDeps) {
    lines.push('• Pre-bundled node_modules dependencies were found inside the skill directory, which is a common supply-chain attack vector.');
  }
  lines.push('Inspect SKILL.md and all companion files carefully before trusting an AI coding agent with these instructions.');

  box(lines.join('\n'), 'Security Risk Warning');

  if (options.allowUnsafe) {
    warn('Proceeding despite security risks because --allow-unsafe was provided.');
    return true;
  }

  if (options.yes) {
    error('Installation blocked due to security risk.');
    hint(
      'Inspect the skill before installing. To override at your own risk:',
      formatAllowUnsafeCommand(source, options, explicitRepoInstall, entries)
    );
    process.exit(1);
  }

  let proceed = false;
  try {
    proceed = await confirm('Proceed with installation despite these security risks?', false);
  } catch (err) {
    if (err instanceof PromptInputClosedError) {
      error('Installation blocked due to security risk. Rerun interactively to confirm or pass --allow-unsafe.');
      hint(
        'To install anyway at your own risk:',
        formatAllowUnsafeCommand(source, { ...options, yes: true }, explicitRepoInstall, entries)
      );
      process.exit(1);
    }
    throw err;
  }

  if (!proceed) {
    cancelled('Installation cancelled due to security risk.');
    return false;
  }

  warn('Continuing despite security findings at your own risk.');
  return true;
}

function showAvailableSkills(entries: ResolvedInstallSkill[], title = 'Available skills:'): void {
  dataTable(title, ['#', 'Skill', 'Path', 'Description'],
    entries.map(({ skill }, i) => [String(i + 1), skill.name, skill.path || '.', skill.description]));
}

async function hydrateCompanionFilesForInstall(
  entries: ResolvedInstallSkill[],
  githubSnapshot?: GitHubRepoSnapshot | null
): Promise<void> {
  for (const entry of entries) {
    if (entry.skill.companionFiles) continue;

    if (await hydrateCompanionFilesFromRegistryBundle(entry)) {
      continue;
    }

    const installSource = entry.installSource;
    if (!installSource) throw new Error(`Registry bundle unavailable for ${entry.registrySlug}. Retry the installation.`);

    try {
      entry.skill.companionFiles = await fetchSkillCompanionFilesWithOptions(
        installSource,
        entry.skill.path,
        { githubSnapshot }
      );
      entry.companionFilesHydrationFailed = false;
    } catch (err) {
      verboseLog(`Failed to fetch companion files for ${entry.skill.name}: ${err instanceof Error ? err.message : 'unknown'}`);
      entry.companionFilesHydrationFailed = true;
    }
  }
}

async function hydrateCompanionFilesFromRegistryBundle(entry: ResolvedInstallSkill): Promise<boolean> {
  if (!entry.registrySlug) {
    return false;
  }

  try {
    const bundle = await fetchInstallBundle(entry.registrySlug);
    if (!bundle) return false;
    if (bundle.definition !== undefined) {
      entry.skill.content = bundle.definition;
      entry.skill.contentHash = calculateContentHash(bundle.definition);
    }
    entry.skill.companionFiles = bundle.companions;
    entry.companionFilesHydrationFailed = false;
    return true;
  } catch (err) {
    if (isRegistryAccessError(err)) {
      throw err;
    }
    verboseLog(`Failed to fetch registry bundle for ${entry.skill.name}: ${err instanceof Error ? err.message : 'unknown'}`);
    return false;
  }
}

function formatSkillPathHint(path?: string): string {
  const normalized = normalizeSkillPath(path);
  return normalized ? ` (${normalized})` : '';
}

function formatAddCommand(source: string, options: AddOptions, repo: boolean): string {
  const parts = ['npx', 'skillscat', 'add', source];
  if (repo) {
    parts.push('--repo');
    if (options.skill?.length) parts.push('--skill', ...options.skill);
  }
  if (options.globalAgent && options.globalAgent.length > 0) {
    parts.push('--global-agent', ...options.globalAgent);
  } else if (options.global) {
    parts.push('--global');
  }
  if (options.agent && options.agent.length > 0) {
    parts.push('--agent', ...options.agent);
  }
  return parts.map((part) => quoteShellArgument(part)).join(' ');
}

function toSkillFilePath(path?: string): string {
  const normalized = normalizeSkillPath(path);
  return normalized ? `${normalized}/SKILL.md` : 'SKILL.md';
}

function isAmbiguousSlugOrRepoInput(sourceInput: string, repoSource: RepoSource): boolean {
  return (
    repoSource.platform === 'github'
    && !repoSource.path
    && !repoSource.branch
    && repoSource.hasExplicitRef !== true
    && sourceInput.trim() === `${repoSource.owner}/${repoSource.repo}`
  );
}

function isBareRegistrySlugInput(sourceInput: string, repoSource: RepoSource): boolean {
  const normalized = sourceInput.trim();
  return (
    repoSource.platform === 'github'
    && repoSource.hasExplicitRef !== true
    && !normalized.includes('://')
    && !normalized.startsWith('git@')
    && /^[^\s/]+\/[^\s/]+(?:\/[^\s/]+)*$/.test(normalized)
  );
}

function getRegistrySlug(skill: SkillRegistryItem, fallback: string): string {
  if (skill.slug && skill.slug.includes('/')) {
    return skill.slug;
  }
  if (skill.owner && skill.repo) {
    return `${skill.owner}/${skill.repo}`;
  }
  const parsedFallback = parseSource(fallback);
  if (parsedFallback) {
    return `${parsedFallback.owner}/${parsedFallback.repo}`;
  }
  return fallback;
}

function getMissingRequestedNames(requestedSkillNames: string[], resolved: ResolvedInstallSkill[]): string[] {
  if (requestedSkillNames.length === 0) return [];

  const missing: string[] = [];
  const seenMissing = new Set<string>();

  for (const requested of requestedSkillNames) {
    const key = requested.toLowerCase();
    const found = resolved.some((entry) =>
      skillNameOrPathMatches(entry.skill.name, entry.skill.path, key)
    );
    if (found || seenMissing.has(key)) {
      continue;
    }
    seenMissing.add(key);
    missing.push(requested);
  }

  return missing;
}
