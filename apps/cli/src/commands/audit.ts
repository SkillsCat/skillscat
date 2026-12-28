import { AGENTS, type Agent } from '../utils/agents/agents';
import { resolveAgentIds } from '../utils/agents/select';
import { getRegistryUrl } from '../utils/config/config';
import { fetchSkillSecurity } from '../utils/api/registry';
import { countLabel, dataTable, error, hint, info, quoteShellArgument, success, terminalText, warn } from '../utils/core/ui';
import {
  auditSkillDirectory,
  hasBlockingSecurityRisk,
  riskLevelRank,
  type CliSkillAuditReport,
} from '../utils/security/audit';
import { readInstalledDirectories, type InstalledDirectory } from '../utils/storage/inventory';

export interface AuditOptions {
  project?: boolean;
  global?: boolean;
  all?: boolean;
  agent?: string[];
  offline?: boolean;
  json?: boolean;
}

export interface AuditEntryResult {
  name: string;
  slug: string | null;
  scope: 'project' | 'global';
  path: string;
  agents: string[];
  managed: boolean;
  report: CliSkillAuditReport;
}

function formatRiskBadge(report: CliSkillAuditReport): string {
  if (report.blocked || report.riskLevel === 'fatal') return 'CRITICAL';
  if (report.riskLevel === 'high') return 'HIGH';
  if (report.riskLevel === 'mid') return 'MEDIUM';
  return 'LOW';
}

export async function audit(options: AuditOptions = {}): Promise<void> {
  const targetAgents: Agent[] = options.agent?.length ? resolveAgentIds(options.agent) : AGENTS;
  const scanProject = options.all || options.project || (!options.global && !options.project);
  const scanGlobal = options.all || options.global || (!options.global && !options.project);

  const directories: InstalledDirectory[] = [];
  if (scanProject) {
    directories.push(...readInstalledDirectories(targetAgents, 'project'));
  }
  if (scanGlobal) {
    directories.push(...readInstalledDirectories(targetAgents, 'global'));
  }

  // Deduplicate exact directory paths in case cwd === homedir.
  const deduped = Array.from(new Map(directories.map((dir) => [dir.path, dir])).values());

  if (deduped.length === 0) {
    if (options.json) {
      console.log(JSON.stringify({ total: 0, flagged: 0, results: [] }, null, 2));
      return;
    }
    info('No installed skills found in the selected agent directories.');
    return;
  }

  const registryUrl = getRegistryUrl();
  let differentRegistry = 0;
  const results: AuditEntryResult[] = [];
  for (const dir of deduped) {
    const slug = dir.tracked?.registrySlug ?? null;
    const mismatch = dir.tracked?.registryUrl && dir.tracked.registryUrl !== registryUrl;
    if (mismatch && !options.offline) differentRegistry++;
    const registrySecurity = !options.offline && !mismatch && slug
      ? await fetchSkillSecurity(slug)
      : null;
    const report = auditSkillDirectory(dir.path, dir.name, registrySecurity);
    results.push({
      name: dir.name,
      slug,
      scope: dir.scope,
      path: dir.path,
      agents: dir.agents.map((agent) => agent.id),
      managed: Boolean(dir.tracked),
      report,
    });
  }

  results.sort((left, right) => (
    riskLevelRank(right.report.riskLevel) - riskLevelRank(left.report.riskLevel)
    || right.report.maxScore - left.report.maxScore
    || left.name.localeCompare(right.name)
  ));

  const flagged = results.filter((entry) => hasBlockingSecurityRisk(entry.report));

  if (options.json) {
    console.log(JSON.stringify({
      total: results.length,
      flagged: flagged.length,
      results: results.map((entry) => ({
        name: entry.name,
        slug: entry.slug,
        scope: entry.scope,
        path: entry.path,
        agents: entry.agents,
        managed: entry.managed,
        riskLevel: entry.report.riskLevel,
        blocked: entry.report.blocked,
        maxScore: entry.report.maxScore,
        hasBundledDependencies: entry.report.hasBundledDependencies,
        findings: entry.report.findings,
        registryStatus: entry.report.registrySecurity?.status ?? null,
      })),
    }, null, 2));
    // Let stdout drain before exiting, even when the report is larger than the pipe buffer.
    if (flagged.length > 0) process.exitCode = 1;
    return;
  }

  if (differentRegistry) warn(`${countLabel(differentRegistry, 'installation')} ${differentRegistry === 1 ? 'uses' : 'use'} another registry. Only local files were checked for those skills.`);
  dataTable(
    `Audited ${countLabel(results.length, 'installed skill')}:`,
    ['Skill', 'Scope', 'Risk', 'Source', 'Top Finding'],
    results.map((entry) => {
      const top = entry.report.findings[0];
      return [
        entry.name,
        entry.scope,
        formatRiskBadge(entry.report),
        entry.slug || (entry.managed ? 'tracked' : 'unmanaged'),
        top ? `${top.filePath}: ${top.reason}` : 'No issues detected',
      ];
    })
  );

  if (flagged.length === 0) {
    success(`No high or critical risks found in ${countLabel(results.length, 'installed skill')}.`);
    return;
  }

  error(`Found ${countLabel(flagged.length, 'skill')} with high or critical security findings:`);
  for (const entry of flagged) {
    warn(`${entry.name} (${entry.path})`);
    for (const finding of entry.report.findings.slice(0, 5)) {
      console.log(terminalText(`  - [${finding.severity.toUpperCase()}] ${finding.filePath} (${finding.dimension}): ${finding.reason}`));
    }
  }
  const first = flagged[0];
  const args = ['npx', 'skillscat', 'remove'];
  if (first.scope === 'global') args.push('--global');
  if (first.agents.length === 1) args.push('--agent', first.agents[0]);
  args.push('--', first.slug || first.name);
  hint('Review removal of the first flagged skill', args.map((arg) => quoteShellArgument(arg)).join(' '));
  process.exit(1);
}
