import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { assertNotAgentBase, getAgentBasePath, getAgentsByIds, getSkillPath, type Agent } from '../utils/agents/agents';
import { resolveAgentIds } from '../utils/agents/select';
import { getRegistryUrl } from '../utils/config/config';
import { confirm } from '../utils/core/prompts';
import { getInstalledSkills, getUpdateStrategy, installationSourceKey, recordInstallation, type InstalledSkill } from '../utils/storage/db';
import { fetchSkill as fetchGitSkill, fetchSkillCompanionFilesWithOptions } from '../utils/source/git';
import {
  fetchSkill as fetchRegistrySkill,
  fetchInstallBundle,
  RegistryBundleError,
  RegistryRequestError,
} from '../utils/api/registry';
import { companionFilesAreUpToDate, writeSkillBundle } from '../utils/storage/skill-files';
import { countLabel, success, error, warn, info, spinner, hint, dataTable, quoteShellArgument, cancelled, displayPath } from '../utils/core/ui';
import { cacheSkill, calculateContentHash } from '../utils/storage/cache';
import { verboseLog } from '../utils/core/verbose';
import type { SkillCompanionFile, SkillInfo } from '../utils/source/source';
import { loadLocalSkill } from '../utils/source/local';
import {
  auditSkillBundle,
  hasBlockingSecurityRisk,
  type RegistrySecuritySummary,
} from '../utils/security/audit';

interface UpdateOptions {
  agent?: string[];
  check?: boolean;
  global?: boolean;
  project?: boolean;
  allowUnsafe?: boolean;
  yes?: boolean;
}

function getRegistrySlug(skill: InstalledSkill): string | null {
  if (skill.registrySlug && skill.registrySlug.includes('/')) {
    return skill.registrySlug;
  }
  if (skill.source?.owner && skill.source?.repo) {
    return `${skill.source.owner}/${skill.source.repo}`;
  }
  return null;
}

async function fetchUpdatedCompanionFiles(
  strategy: 'git' | 'registry',
  skill: InstalledSkill,
  skillPath: string,
  registrySlug?: string
): Promise<{ definition?: string; files: SkillCompanionFile[] | null; failed: boolean }> {
  try {
    if (strategy === 'registry') {
      if (!registrySlug) return { files: null, failed: true };
      const bundle = await fetchInstallBundle(registrySlug, skill);
      return { definition: bundle?.definition, files: bundle?.companions ?? null, failed: !bundle };
    }

    if (!skill.source) return { files: null, failed: true };
    return {
      files: await fetchSkillCompanionFilesWithOptions(skill.source, skillPath),
      failed: false,
    };
  } catch (err) {
    if (err instanceof RegistryBundleError) throw err;
    if (
      strategy === 'registry'
      && err instanceof RegistryRequestError
      && (err.status === 401 || err.status === 403)
    ) {
      throw err;
    }
    verboseLog(`Failed to refresh companion files for ${skill.name}: ${err instanceof Error ? err.message : 'unknown'}`);
    return { files: null, failed: true };
  }
}

function hasCompanionFileChanges(
  skill: InstalledSkill,
  content: string,
  files: SkillCompanionFile[] | null,
  hydrationFailed: boolean,
  agents: Agent[]
): boolean {
  if (hydrationFailed || files === null) return false;

  const candidate: SkillInfo = {
    name: skill.name,
    description: skill.description,
    path: skill.path,
    content,
    companionFiles: files,
  };

  return skill.agents
    .map((id) => agents.find((agent) => agent.id === id))
    .filter((agent): agent is Agent => agent !== undefined)
    .some((agent) => {
      const skillDir = getSkillPath(agent, skill.name, skill.global, skill.installRoot);
      return !companionFilesAreUpToDate(skillDir, candidate);
    });
}

function hasSelectedAgentContentChanges(
  skill: InstalledSkill,
  latestContent: string,
  agents: Agent[]
): boolean {
  const latestLocalHash = calculateContentHash(latestContent);

  return skill.agents
    .map((id) => agents.find((agent) => agent.id === id))
    .filter((agent): agent is Agent => agent !== undefined)
    .some((agent) => {
      const skillFile = join(
        getSkillPath(agent, skill.name, skill.global, skill.installRoot),
        'SKILL.md'
      );
      try {
        return calculateContentHash(readFileSync(skillFile, 'utf-8')) !== latestLocalHash;
      } catch {
        return true;
      }
    });
}

export async function update(skillName: string | undefined, options: UpdateOptions): Promise<void> {
  const requestedAgents = options.agent?.length ? resolveAgentIds(options.agent) : undefined;
  const scope = options.global ? 'global' : options.project ? 'project' : undefined;
  const installedSkills = getInstalledSkills({ scope });
  // A legacy project record without a resolved root must never create a copy in an unrelated workspace.
  const located = installedSkills.filter((skill) => skill.global || skill.installRoot);
  if (located.length < installedSkills.length) {
    warn('Some legacy installations have no known project directory. Run update from their original projects.');
  }
  function selectedAgents(skill: InstalledSkill): Agent[] {
    const tracked = getAgentsByIds(skill.agents);
    if (!requestedAgents) return tracked;
    const bases = new Set(requestedAgents.map((agent) => getAgentBasePath(agent, skill.global, skill.installRoot)));
    return tracked.filter((agent) => bases.has(getAgentBasePath(agent, skill.global, skill.installRoot)));
  }

  function showTargets(title: string, skills: InstalledSkill[]): void {
    const rows: string[][] = [];
    for (const skill of skills) {
      const destinations = new Map<string, string[]>();
      for (const agent of selectedAgents(skill)) {
        const path = getSkillPath(agent, skill.name, skill.global, skill.installRoot);
        const names = destinations.get(path) ?? [];
        names.push(agent.name);
        destinations.set(path, names);
      }
      for (const [path, agents] of destinations) {
        rows.push([skill.registrySlug || skill.name, agents.join(', '), displayPath(path, skill.global)]);
      }
    }
    dataTable(title, ['Skill', 'Agent', 'Destination'], rows);
  }

  let skillsToCheck = located.filter((skill) => selectedAgents(skill).length > 0);
  if (skillName) {
    const identifier = skillName.toLowerCase();
    const bySlug = skillsToCheck.filter((skill) => skill.registrySlug === skillName);
    const matches = bySlug.length ? bySlug : skillsToCheck.filter((skill) => skill.name.toLowerCase() === identifier);
    if (!matches.length) {
      error(`Skill "${skillName}" not found in the selected tracked installations.`);
      if (skillsToCheck.length) dataTable('Available tracked skills', ['Skill', 'Slug'],
        skillsToCheck.map((skill) => [skill.name, skill.registrySlug || '—']));
      process.exit(1);
    }
    if (!options.check && new Set(matches.map(installationSourceKey)).size > 1) {
      showTargets('Matching installations', matches);
      error('This name matches different sources. Specify an exact slug or narrow the selection with --agent, --project or --global.');
      process.exit(1);
    }
    skillsToCheck = matches;
  }

  if (!skillsToCheck.length) {
    warn(requestedAgents ? 'No tracked skill installations match the selected agents.' : 'No tracked skill installations found.');
    hint('Install skills to track them:', 'npx skillscat add <slug>');
    return;
  }

  console.log();
  info(`Checking ${countLabel(skillsToCheck.length, 'skill')} for updates...`);
  console.log();

  const updates: {
    skill: InstalledSkill;
    newContent: string;
    newSha?: string;
    newContentHash: string;
    companionFiles?: SkillCompanionFile[] | null;
    companionFilesHydrationFailed: boolean;
    security?: RegistrySecuritySummary | null;
    cacheOwner?: string;
    cacheRepo?: string;
    cacheSource: 'github' | 'registry';
  }[] = [];
  let checkFailures = 0;

  // Check each skill for updates
  for (const skill of skillsToCheck) {
    const agents = selectedAgents(skill);
    const checkSpinner = spinner(`Checking ${skill.name} (${skill.global ? 'global' : skill.installRoot})`, { transient: true });

    try {
      const strategy = getUpdateStrategy(skill);

      if (strategy === 'local') {
        if (!skill.localPath) throw new Error('Missing local source directory');
        const latest = loadLocalSkill(skill.localPath);
        if (latest.name !== skill.name) throw new Error('Local skill name changed; reinstall it with `skillscat install <path>`');
        const hasUpdate = hasSelectedAgentContentChanges(skill, latest.content, agents)
          || hasCompanionFileChanges(skill, latest.content, latest.companionFiles ?? [], false, agents);
        checkSpinner.stop(true);
        if (hasUpdate) {
          updates.push({ skill, newContent: latest.content, newContentHash: calculateContentHash(latest.content),
            companionFiles: latest.companionFiles, companionFilesHydrationFailed: false, cacheSource: 'github' });
          info(`${skill.name}: Update available from local source`);
        } else {
          info(`${skill.name}: Up to date`);
        }
        continue;
      }

      if (strategy === 'registry') {
        const slug = getRegistrySlug(skill);
        if (!slug) {
          checkSpinner.stop(false);
          warn(`${skill.name}: Missing registry slug; cannot check updates`);
          checkFailures += 1;
          continue;
        }

        if (skill.registryUrl && skill.registryUrl !== getRegistryUrl()) {
          throw new Error('This skill was installed from a different registry. Restore its original registry or reinstall it explicitly.');
        }
        const latestSkill = await fetchRegistrySkill(slug, { privateOnly: skill.visibility === 'private' });
        if (!latestSkill || !latestSkill.content) {
          checkSpinner.stop(false);
          warn(`${skill.name}: Skill no longer exists in registry`);
          checkFailures += 1;
          continue;
        }

        if (latestSkill.slug !== slug || (skill.registryId && skill.registryId !== latestSkill.id)
          || (skill.visibility && skill.visibility !== latestSkill.visibility)) {
          throw new Error('The registry identity or visibility changed. Review the slug and reinstall explicitly.');
        }
        const candidate = {
          ...skill,
          registryId: latestSkill.id,
          registryUrl: latestSkill.registryUrl,
          visibility: latestSkill.visibility,
        };
        const companionResult = await fetchUpdatedCompanionFiles('registry', candidate, skill.path, slug);
        // Older public registries can expose only the definition. A private
        // install or a versioned bundle must never be replaced by that fallback.
        if (companionResult.failed && (candidate.visibility === 'private'
          || candidate.visibility === 'unlisted' || candidate.registryId)) {
          throw new Error('The complete registry bundle is unavailable. Local files were left unchanged.');
        }
        const latestContent = companionResult.definition ?? latestSkill.content;
        const latestHash = companionResult.definition === undefined && latestSkill.contentHash
          ? latestSkill.contentHash
          : calculateContentHash(latestContent);
        if (companionResult.failed) {
          checkFailures += 1;
          warn(`${skill.name}: Companion files could not be checked; update remains incomplete.`);
        }
        const hasContentUpdate = options.agent && options.agent.length > 0
          ? hasSelectedAgentContentChanges(skill, latestContent, agents)
          : (skill.contentHash ? latestHash !== skill.contentHash : true);
        const hasUpdate = hasContentUpdate
          || hasCompanionFileChanges(
            skill,
            latestContent,
            companionResult.files,
            companionResult.failed,
            agents
          );

        if (!hasUpdate) {
          checkSpinner.stop(!companionResult.failed);
          if (!companionResult.failed) info(`${skill.name}: Up to date`);
          continue;
        }

        checkSpinner.stop(true);
        updates.push({
          skill: candidate,
          newContent: latestContent,
          newContentHash: latestHash,
          companionFiles: companionResult.files,
          companionFilesHydrationFailed: companionResult.failed,
          security: latestSkill.security ?? null,
          cacheOwner: latestSkill.visibility === 'public' ? skill.source?.owner || latestSkill.owner : undefined,
          cacheRepo: skill.source?.repo || latestSkill.repo,
          cacheSource: 'registry',
        });
        info(`${skill.name}: Update available`);
        continue;
      }

      if (!skill.source) {
        checkSpinner.stop(false);
        warn(`${skill.name}: Missing source repository; cannot check updates`);
        checkFailures += 1;
        continue;
      }

      const latestSkill = await fetchGitSkill({ ...skill.source, path: skill.path }, skill.name);

      if (!latestSkill) {
        checkSpinner.stop(false);
        warn(`${skill.name}: Skill no longer exists in source repository`);
        checkFailures += 1;
        continue;
      }

      // Compare by contentHash first, then by SHA
      const latestHash = latestSkill.contentHash || calculateContentHash(latestSkill.content);
      const companionResult = await fetchUpdatedCompanionFiles('git', skill, skill.path);
      if (companionResult.failed) {
        checkFailures += 1;
        warn(`${skill.name}: Companion files could not be checked; update remains incomplete.`);
      }
      const hasContentUpdate = options.agent && options.agent.length > 0
        ? hasSelectedAgentContentChanges(skill, latestSkill.content, agents)
        : skill.contentHash
          ? latestHash !== skill.contentHash
          : (latestSkill.sha && skill.sha ? latestSkill.sha !== skill.sha : true);
      const hasUpdate = hasContentUpdate || hasCompanionFileChanges(
        skill,
        latestSkill.content,
        companionResult.files,
        companionResult.failed,
        agents
      );

      if (!hasUpdate) {
        checkSpinner.stop(!companionResult.failed);
        if (!companionResult.failed) info(`${skill.name}: Up to date`);
        continue;
      }

      checkSpinner.stop(true);
      updates.push({
        skill,
        newContent: latestSkill.content,
        newSha: latestSkill.sha,
        newContentHash: latestHash,
        companionFiles: companionResult.files,
        companionFilesHydrationFailed: companionResult.failed,
        cacheOwner: skill.source.owner,
        cacheRepo: skill.source.repo,
        cacheSource: 'github',
      });

      info(`${skill.name}: Update available`);
    } catch (err) {
      checkSpinner.stop(false);
      error(`${skill.name}: Failed to check (${err instanceof Error ? err.message : 'Unknown error'})`);
      checkFailures += 1;
    }
  }

  if (updates.length === 0) {
    if (checkFailures > 0) {
      warn(`${countLabel(checkFailures, 'skill')} could not be checked.`);
      process.exit(1);
    } else {
      success('All skills are up to date!');
    }
    return;
  }

  function updateCommand(target?: string, allowUnsafe = false): string {
    const args = ['npx', 'skillscat', 'update'];
    if (options.global) args.push('--global');
    if (options.project) args.push('--project');
    if (allowUnsafe) args.push('--allow-unsafe');
    if (options.agent?.length) args.push('--agent', ...options.agent);
    if (target) {
      if (options.agent?.length || target.startsWith('-')) args.push('--');
      args.push(target);
    }
    return args.map((arg) => quoteShellArgument(arg)).join(' ');
  }

  // Check only mode
  if (options.check) {
    info(`${countLabel(updates.length, 'update')} available.`);
    if (checkFailures > 0) {
      warn(`${countLabel(checkFailures, 'skill')} could not be checked completely.`);
    }
    hint('Install available updates', updateCommand(skillName));
    if (checkFailures > 0) {
      process.exit(1);
    }
    return;
  }

  // Review the actual writable set. --yes skips the prompt only.
  let blockedUpdates = 0;
  const ready = updates.filter(({ skill, newContent, companionFiles, security }) => {
    const auditReport = auditSkillBundle({
      name: skill.name,
      content: newContent,
      companionFiles: companionFiles ?? undefined,
    }, security);
    if (hasBlockingSecurityRisk(auditReport) && !options.allowUnsafe) {
      const top = auditReport.findings[0];
      warn(
        `Blocked update for ${skill.name} (${auditReport.riskLevel.toUpperCase()} security risk`
        + `${top ? `: ${top.filePath} — ${top.reason}` : ''}).`
      );
      hint('Review the upstream diff before overriding', updateCommand(skill.registrySlug || skill.name, true));
      blockedUpdates++;
      return false;
    }

    return true;
  });
  if (!ready.length) {
    error(`Blocked ${countLabel(blockedUpdates, 'update')} due to security risks.`);
    process.exit(1);
  }

  if (process.stdin.isTTY && process.stdout.isTTY && !options.yes) {
    showTargets('Review updates', ready.map(({ skill }) => skill));
    if (!await confirm('Replace installed files, including local changes?')) {
      cancelled('Update cancelled. No files were changed.');
      if (checkFailures || blockedUpdates) process.exitCode = 1;
      return;
    }
  }

  info(`Installing ${countLabel(ready.length, 'update')}...`);
  let updatedSkills = 0;
  let partialUpdates = 0;
  let writeFailures = 0;
  for (const {
    skill,
    newContent,
    newSha,
    newContentHash,
    companionFiles,
    companionFilesHydrationFailed,
    cacheOwner,
    cacheRepo,
    cacheSource,
  } of ready) {
    const skillAgents = selectedAgents(skill);
    let successfulWrites = 0;
    for (const agent of skillAgents) {
      const skillDir = getSkillPath(agent, skill.name, skill.global, skill.installRoot);
      try {
        assertNotAgentBase(skillDir, skill.global, skill.installRoot);
        writeSkillBundle(skillDir, {
          name: skill.name, description: skill.description, path: skill.path,
          content: newContent, companionFiles: companionFiles ?? undefined,
        }, {
          keepCompanions: companionFilesHydrationFailed || companionFiles == null,
          replaceReadOnly: skill.updateStrategy === 'local',
        });
        successfulWrites++;

        // Cache the updated content
        if (cacheOwner && cacheRepo) {
          cacheSkill(
            cacheOwner,
            cacheRepo,
            newContent,
            cacheSource,
            skill.path !== 'SKILL.md' ? skill.path.replace(/\/SKILL\.md$/, '') : undefined,
            newSha
          );
          verboseLog(`Cached updated skill: ${skill.name}`);
        }
      } catch (err) {
        error(`Failed to update ${skill.name} for ${agent.name}: ${err instanceof Error ? err.message : String(err)}`);
        writeFailures += 1;
      }
    }

    // Only advance the tracked hash when every tracked target was updated.
    // A partial write must remain retryable on the next invocation.
    const updatedAllTrackedAgents = skillAgents.length === skill.agents.length
      && successfulWrites === skillAgents.length
      && skillAgents.length > 0
      && !companionFilesHydrationFailed;
    if (updatedAllTrackedAgents) {
      recordInstallation({
        ...skill,
        sha: newSha,
        contentHash: newContentHash,
        installedAt: Date.now()
      });
    }
    if (successfulWrites === skillAgents.length && !companionFilesHydrationFailed) {
      updatedSkills++;
    } else if (successfulWrites > 0) {
      partialUpdates++;
    }
  }

  console.log();
  if (updatedSkills === 0 && partialUpdates === 0) {
    error(`Failed to install ${countLabel(ready.length, 'update')}.`);
    process.exit(1);
  }

  if (updatedSkills) success(`Updated ${countLabel(updatedSkills, 'skill')}.`);
  if (partialUpdates) warn(`Partial updates for ${countLabel(partialUpdates, 'skill')}. Rerun update to retry.`);
  if (blockedUpdates > 0) {
    warn(`Blocked ${countLabel(blockedUpdates, 'update')} due to security risks.`);
  }
  if (writeFailures > 0) {
    warn(`${countLabel(writeFailures, 'agent installation')} could not be updated.`);
  }
  if (checkFailures > 0) {
    warn(`${countLabel(checkFailures, 'skill')} could not be checked completely.`);
  }
  if (blockedUpdates > 0 || writeFailures > 0 || checkFailures > 0) {
    process.exit(1);
  }
}
