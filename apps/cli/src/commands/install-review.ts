import { dirname } from 'node:path';
import pc from 'picocolors';
import { getAgentBasePath, getSkillPath, type Agent } from '../utils/agents/agents';
import { confirm } from '../utils/core/prompts';
import { countLabel, box, cancelled, dataTable, displayPath, error, heading, hint, PromptInputClosedError, quoteShellArgument, terminalText, warn } from '../utils/core/ui';
import { auditSkillBundle, hasBlockingSecurityRisk, type CliSkillAuditReport, type RegistrySecuritySummary } from '../utils/security/audit';
import type { SkillInfo } from '../utils/source/source';
import type { AddOptions } from './add';

interface InstallEntry {
  skill: SkillInfo;
  registrySlug?: string;
  security?: RegistrySecuritySummary | null;
}

export function assertSeparateDestinations(paths: ReadonlyMap<string, unknown>): void {
  for (const path of paths.keys()) {
    let parent = dirname(path);
    while (parent !== dirname(parent)) {
      if (paths.has(parent)) {
        throw new Error('Selected agent installation destinations overlap. Install to these agents separately.');
      }
      parent = dirname(parent);
    }
  }
}

export function showInstallPlan(
  entries: { name: string; source: string; visibility?: string }[],
  agents: Agent[],
  global: boolean,
  force?: boolean,
): void {
  const scope = global ? 'Global' : 'Project';
  heading(`${scope} installation  ·  ${entries.length} ${entries.length === 1 ? 'skill' : 'skills'}  ·  ${agents.length} ${agents.length === 1 ? 'agent' : 'agents'}`);
  for (const entry of entries) {
    const access = entry.visibility && entry.visibility !== 'public' ? pc.yellow(` [${terminalText(entry.visibility)}]`) : '';
    console.log(`  ${pc.bold(terminalText(entry.name))}${access}  ${pc.dim(terminalText(entry.source))}`);
  }
  console.log();
  const destinations = new Map<string, string[]>();
  for (const agent of agents) {
    const path = entries.length === 1 ? getSkillPath(agent, entries[0].name, global) : getAgentBasePath(agent, global);
    const names = destinations.get(path) ?? [];
    names.push(agent.name);
    destinations.set(path, names);
  }
  for (const [path, names] of destinations) {
    console.log(`  ${pc.cyan(names.join(', '))}  ${terminalText(displayPath(path, global))}`);
  }
  if (force) warn('Existing skill files at these destinations will be replaced.');
  console.log();
}

function formatAllowUnsafeCommand(
  source: string,
  options: AddOptions,
  repo: boolean,
  entries: InstallEntry[] = []
): string {
  const singlePublishedSlug = entries.length === 1 && entries[0]?.registrySlug ? entries[0].registrySlug : null;
  const target = singlePublishedSlug ?? source;
  const parts = ['npx', 'skillscat', 'add', target];
  if (options.private) parts.push('--private');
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

export async function confirmSecurityRisks(
  entries: InstallEntry[],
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

  warn(`Security risk detected for ${countLabel(blocking.length, 'skill')}:`);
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
