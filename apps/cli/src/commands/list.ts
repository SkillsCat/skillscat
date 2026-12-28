import pc from 'picocolors';
import { AGENTS } from '../utils/agents/agents';
import { resolveAgentIds } from '../utils/agents/select';
import { heading, hint, skillSummary, warn } from '../utils/core/ui';
import { readInstalledDirectories } from '../utils/storage/inventory';
import type { InstallationScope } from '../utils/storage/db';

interface ListOptions {
  global?: boolean;
  agent?: string[];
  all?: boolean;
  json?: boolean;
}

export async function list(options: ListOptions): Promise<void> {
  const agents = options.agent?.length ? resolveAgentIds(options.agent) : AGENTS;
  const scopes: InstallationScope[] = options.all ? ['project', 'global'] : [options.global ? 'global' : 'project'];
  const skills = scopes.flatMap((scope) => readInstalledDirectories(agents, scope));
  if (options.json) {
    console.log(JSON.stringify({
      total: skills.length,
      skills: skills.map((skill) => ({
        name: skill.name, slug: skill.tracked?.registrySlug ?? null, description: skill.description,
        visibility: skill.tracked?.visibility,
        agents: skill.agents.map((agent) => agent.id), scope: skill.scope, path: skill.path, managed: Boolean(skill.tracked),
      })),
    }));
    return;
  }
  if (skills.length === 0) {
    warn('No skills installed.');
    console.log();
    hint('Install skills with:', 'npx skillscat add <slug>');
    console.log();
    hint('Or search for skills:', 'npx skillscat search <query>');
    return;
  }

  heading(`Installed skills (${skills.length})`);
  for (const [i, skill] of skills.entries()) {
    console.log();
    skillSummary({
      index: i + 1, identifier: skill.tracked?.registrySlug || skill.name, name: skill.name,
      highlight: !skill.tracked ? 'Unmanaged' : skill.tracked.visibility === 'private' ? 'Private'
        : skill.tracked.visibility === 'unlisted' ? 'Unlisted' : undefined,
      metadata: [skill.scope, skill.agents.map((agent) => agent.name).join(', ')],
      description: skill.description,
    });
  }
  console.log();

  const tracked = skills.filter((skill) => skill.tracked);
  if (tracked.length) {
    console.log(pc.dim(`Tracked installations: ${tracked.length}`));
    for (const scope of scopes) {
      if (tracked.some((skill) => skill.scope === scope)) {
        const filter = options.agent?.length ? ' --agent ' + agents.map((agent) => agent.id).join(' ') : '';
        hint('Check for updates:', `npx skillscat update --check --${scope}${filter}`);
      }
    }
  }
}
