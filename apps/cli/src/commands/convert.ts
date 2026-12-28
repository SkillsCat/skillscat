import { basename, join, resolve, sep } from 'node:path';
import { cpSync, existsSync, readdirSync, realpathSync } from 'node:fs';
import pc from 'picocolors';
import { assertSafeInstallationDirectory, replaceSkillDirectory } from '../utils/storage/skill-files';
import { copyInstallationAgent } from '../utils/storage/db';
import { countLabel, error, info, success, warn } from '../utils/core/ui';
import { assertNotAgentBase, FALLBACK_AGENT_ID, getAgentBasePath, getAgentById } from '../utils/agents/agents';

interface ConvertOptions {
  from?: string;
  global?: boolean;
  force?: boolean;
}

function getSkillDirectories(basePath: string): string[] {
  if (!existsSync(basePath)) {
    return [];
  }

  return readdirSync(basePath, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(basePath, entry.name))
    .filter((skillDir) => existsSync(join(skillDir, 'SKILL.md')));
}

export async function convert(targetAgentId: string, options: ConvertOptions): Promise<void> {
  const isGlobal = options.global ?? false;
  const sourceAgent = getAgentById(options.from ?? FALLBACK_AGENT_ID);
  const targetAgent = getAgentById(targetAgentId);

  if (!sourceAgent) {
    error(`Invalid source agent: ${options.from ?? FALLBACK_AGENT_ID}`);
    process.exit(1);
  }

  if (!targetAgent) {
    error(`Invalid target agent: ${targetAgentId}`);
    process.exit(1);
  }

  const sourceBase = getAgentBasePath(sourceAgent, isGlobal);
  const targetBase = getAgentBasePath(targetAgent, isGlobal);

  if (sourceBase === targetBase) {
    error('Source and target directories are the same.');
    process.exit(1);
  }

  const sourceSkills = getSkillDirectories(sourceBase);
  if (sourceSkills.length === 0) {
    warn(`No skills found in ${sourceAgent.name}.`);
    console.log(pc.dim(`Checked: ${sourceBase}`));
    return;
  }

  let copied = 0;
  let skipped = 0;
  let copyFailures = 0;
  const copiedSkillDirs: string[] = [];

  for (const sourceSkillDir of sourceSkills) {
    const skillName = basename(sourceSkillDir);
    const targetSkillDir = join(targetBase, skillName);

    try {
      if (existsSync(targetSkillDir) && !options.force) {
        skipped++;
        continue;
      }
      assertNotAgentBase(targetSkillDir, isGlobal);
      assertSafeInstallationDirectory(targetSkillDir);
      const source = realpathSync(sourceSkillDir);
      const target = resolve(targetSkillDir);
      if (source === target || target.startsWith(source + sep) || source.startsWith(target + sep)) {
        throw new Error('Source and target skill directories overlap.');
      }
      replaceSkillDirectory(targetSkillDir, (next) => {
        cpSync(sourceSkillDir, next, { recursive: true, verbatimSymlinks: true });
      });
      copied += 1;
      copiedSkillDirs.push(sourceSkillDir);
    } catch (copyError) {
      copyFailures += 1;
      error(`Failed to copy ${skillName}: ${copyError instanceof Error ? copyError.message : 'Unknown error'}`);
    }
  }

  if (copied === 0) {
    if (copyFailures > 0) {
      process.exit(1);
    }
    warn(`${countLabel(sourceSkills.length, 'skill')} already ${sourceSkills.length === 1 ? 'exists' : 'exist'} in ${targetAgent.name}.`);
    console.log(pc.dim('Use `--force` to overwrite the target copy.'));
    return;
  }

  const trackedUpdates = copyInstallationAgent(sourceAgent.id, targetAgent.id, {
    global: isGlobal,
    installRoot: isGlobal ? undefined : process.cwd(),
    sourceSkillDirs: copiedSkillDirs,
  });

  console.log();
  success(`Copied ${countLabel(copied, 'skill')} from ${sourceAgent.name} to ${targetAgent.name}.`);
  console.log(pc.dim(`${sourceBase} → ${targetBase}`));

  if (skipped > 0) {
    info(`Skipped ${countLabel(skipped, 'existing skill')}. Use --force to overwrite them.`);
  }

  if (trackedUpdates > 0) {
    console.log(pc.dim(`Updated ${countLabel(trackedUpdates, 'tracked installation')} so future updates also target ${targetAgent.name}.`));
  }

  if (copyFailures > 0) {
    warn(`${countLabel(copyFailures, 'skill')} could not be copied.`);
    process.exit(1);
  }
}
