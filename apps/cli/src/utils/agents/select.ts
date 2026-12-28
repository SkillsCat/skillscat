import { AGENTS, detectPreferredAgents, getAgentsByIds, getInvalidAgentIds, type Agent } from './agents';
import { selectMany } from '../core/prompts';
import { dataTable, error } from '../core/ui';

export function resolveAgentIds(ids: string[]): Agent[] {
  const invalid = getInvalidAgentIds(ids);
  if (invalid.length) {
    error(`Invalid agent${invalid.length === 1 ? '' : 's'}: ${invalid.join(', ')}`);
    dataTable('Available agents:', ['ID', 'Agent', 'Aliases'],
      AGENTS.map((agent) => [agent.id, agent.name, agent.aliases?.join(', ') || '(none)']));
    process.exit(1);
  }
  return getAgentsByIds(ids);
}

export async function chooseInstallAgents(global: boolean, interactive: boolean): Promise<Agent[]> {
  const preferred = detectPreferredAgents(global);
  if (!interactive) return preferred;
  const ids = new Set(preferred.map((agent) => agent.id));
  const answer = await selectMany({
    name: 'agents', message: `Choose ${global ? 'global' : 'project'} agents`,
    choices: [...preferred, ...AGENTS.filter((agent) => !ids.has(agent.id))].map((agent) => ({
      name: `${agent.name}  ${global ? agent.globalPath : agent.projectPath}`, value: agent.id, checked: ids.has(agent.id),
    })),
  });
  return getAgentsByIds(answer);
}
