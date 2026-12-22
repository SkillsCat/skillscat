import { AGENTS, type Agent } from '../utils/agents/agents';
import { resolveAgentIds } from '../utils/agents/select';
import { fetchSkillSecurity } from '../utils/api/registry';
import { dataTable, error, hint, info, success, warn } from '../utils/core/ui';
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

  const results: AuditEntryResult[] = [];
  for (const dir of deduped) {
    const slug = dir.tracked?.registrySlug ?? null;
    const registrySecurity = !options.offline && slug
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
    if (flagged.length > 0) {
      process.exit(1);
    }
    return;
  }

  dataTable(
    `Audited ${results.length} installed skill(s):`,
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
    success(`All ${results.length} installed skill(s) passed security audit.`);
    return;
  }

  error(`Found ${flagged.length} skill(s) with high or critical security findings:`);
  for (const entry of flagged) {
    warn(`${entry.name} (${entry.path})`);
    for (const finding of entry.report.findings.slice(0, 5)) {
      console.log(`  - [${finding.severity.toUpperCase()}] ${finding.filePath} (${finding.dimension}): ${finding.reason}`);
    }
  }
  hint('Remove a compromised tracked skill:', `npx skillscat remove ${flagged[0].slug || flagged[0].name}`);
  process.exit(1);
}
