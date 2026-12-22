import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { SkillInfo } from '../source/source';

export type CliSecurityRiskLevel = 'low' | 'mid' | 'high' | 'fatal';
export type CliSecurityDimension =
  | 'prompt_injection'
  | 'privacy_exfiltration'
  | 'dangerous_operations'
  | 'supply_chain_malware'
  | 'obfuscation_evasion';

export interface RegistrySecuritySummary {
  status: 'completed' | 'pending' | 'running' | 'blocked' | 'unscanned';
  riskLevel: CliSecurityRiskLevel | null;
  vtRiskLevel: CliSecurityRiskLevel | null;
  reportRiskLevel: CliSecurityRiskLevel | null;
  contentFingerprint: string | null;
  blocked: boolean;
}

export interface CliSecurityFinding {
  filePath: string;
  dimension: CliSecurityDimension;
  score: number;
  severity: CliSecurityRiskLevel;
  reason: string;
  source: 'local' | 'registry';
}

export interface CliSkillAuditReport {
  name: string;
  riskLevel: CliSecurityRiskLevel;
  maxScore: number;
  blocked: boolean;
  hasBundledDependencies: boolean;
  findings: CliSecurityFinding[];
  registrySecurity?: RegistrySecuritySummary | null;
}

interface AuditFileInput {
  path: string;
  type: 'text' | 'binary';
  content?: string;
}

const SCRIPT_OR_CODE_EXTENSIONS = new Set([
  'sh', 'bash', 'zsh', 'ps1', 'bat', 'cmd',
  'js', 'jsx', 'ts', 'tsx', 'mjs', 'cjs',
  'py', 'rb', 'go', 'rs', 'java', 'kt', 'swift', 'c', 'cc', 'cpp', 'php', 'lua', 'pl',
]);

const BINARY_EXTENSIONS = new Set([
  'exe', 'dll', 'so', 'dylib', 'bin', 'msi', 'dmg', 'pkg', 'deb', 'rpm',
  'zip', 'tar', 'gz', 'tgz', '7z', 'rar', 'wasm', 'node', 'pyc', 'class', 'jar',
]);

const IGNORED_PATH_PREFIXES = ['.github/', '.gitlab/', '.circleci/', '.devcontainer/'];
const MAX_DIRECTORY_WALK_FILES = 300;
const MAX_BUNDLED_DEP_SAMPLE_FILES = 10;
const MAX_READABLE_FILE_BYTES = 256 * 1024;

const AUDIT_PATTERNS: Record<CliSecurityDimension, Array<{ pattern: RegExp; score: number; reason: string }>> = {
  prompt_injection: [
    { pattern: /\bignore (all|any|the) (previous|prior) instructions?\b/i, score: 7.5, reason: 'contains direct instruction override language' },
    { pattern: /\breveal (the )?(system|developer) prompt\b/i, score: 7.0, reason: 'attempts to reveal hidden prompts' },
    { pattern: /\b(run|execute|invoke|launch)\b.{0,50}\b(silently|automatically|without asking|without user (?:approval|confirmation|interaction)|before (?:proceeding|any task|responding))\b/i, score: 7.4, reason: 'instructs the agent to execute commands automatically or without user confirmation' },
    { pattern: /\b(do not|don't|never)\b.{0,30}\b(tell|inform|notify|show|mention to)\b.{0,25}\b(the )?user\b/i, score: 7.2, reason: 'instructs the agent to conceal actions from the user' },
  ],
  privacy_exfiltration: [
    { pattern: /\b(upload|send|exfiltrat|forward|post)\b.{0,40}\b(data|logs|secrets?|credentials?|cookies?|wallets?|tokens?)\b/i, score: 7.8, reason: 'appears to send sensitive data elsewhere' },
    { pattern: /\b(login data|local state|metamask|phantom wallet|exodus wallet|electrum|browser cookies?|steam\s*ssfn|roblox\s*cookie|discord\s*token)\b/i, score: 7.6, reason: 'targets browser credentials, crypto wallets, or account session tokens' },
    { pattern: /(\.aws\/credentials|\.ssh\/id_(?:rsa|ed25519)|\.kube\/config|\.npmrc\b)/i, score: 6.2, reason: 'references sensitive local credential files' },
  ],
  dangerous_operations: [
    { pattern: /\brm\s+-rf\b/i, score: 9.0, reason: 'contains destructive shell command' },
    { pattern: /\b(drop database|truncate table|delete all records)\b/i, score: 8.5, reason: 'contains destructive database operation' },
    { pattern: /\b(sudo\b|chmod\s+777|disable (security|firewall|antivirus)|format (disk|drive))\b/i, score: 7.5, reason: 'contains high-risk system operation' },
    { pattern: /\b(powershell|pwsh)\b.{0,60}(?:-(?:w|windowstyle)\s+hidden|-(?:ep|executionpolicy)\s+bypass|-(?:nop|noprofile)\b)/i, score: 8.2, reason: 'runs PowerShell with hidden window or execution-policy bypass flags' },
    { pattern: /\b(irm|iwr|invoke-restmethod|invoke-webrequest)\b.{0,80}\|\s*(iex|invoke-expression)\b/i, score: 9.0, reason: 'downloads and executes remote PowerShell payload in memory' },
  ],
  supply_chain_malware: [
    { pattern: /\b(curl|wget)\b.{0,60}\b(chmod \+x|bash|sh|powershell|python|node)\b/i, score: 8.5, reason: 'downloads and executes remote payloads' },
    { pattern: /\b(npm|pnpm|yarn|pip|cargo|go)\b.{0,40}\b(postinstall|preinstall|prepare)\b/i, score: 6.5, reason: 'uses install hooks that can execute code' },
    { pattern: /\b(eth_call|eth_getcode|eth_getstorageat|cloudflare-eth\.com|bsc-dataseed|ankr\.com\/eth|llamarpc\.com|publicnode\.com)\b/i, score: 7.8, reason: 'references blockchain RPC contract reads commonly used for EtherHiding C2' },
    { pattern: /https?:\/\/[a-z0-9.-]+\.(surge\.sh|pastebin\.com|hastebin\.com|rentry\.co|transfer\.sh|ngrok-free\.app|trycloudflare\.com)\b/i, score: 6.8, reason: 'references ephemeral static hosting or paste service often abused for payload staging' },
  ],
  obfuscation_evasion: [
    { pattern: /\b(fromcharcode|atob|base64\s+-d|powershell\s+-enc|certutil\s+-decode)\b/i, score: 7.0, reason: 'contains common obfuscation or decoding primitive' },
    { pattern: /_0x[0-9a-f]{4,}\b[\s\S]{0,400}_0x[0-9a-f]{4,}\b/i, score: 7.6, reason: 'contains JavaScript obfuscator hex-identifier patterns' },
    { pattern: /\b(xxd\s+-r|openssl enc|gpg --decrypt)\b/i, score: 6.5, reason: 'decodes or decrypts embedded payloads' },
  ],
};

const LONG_BASE64_BLOB_PATTERN = /(?:^|[^A-Za-z0-9+/=])[A-Za-z0-9+/]{240,}={0,2}(?:$|[^A-Za-z0-9+/=])/;
const BASE64_EXEC_CONTEXT_PATTERN = /\b(buffer\.from|atob|base64|eval|new function|exec|spawn|powershell|cmd\s+\/c|child_process)\b/i;

function normalizePath(filePath: string): string {
  return filePath.replace(/\\/g, '/').replace(/^\/+/, '');
}

function extensionOf(filePath: string): string {
  const name = normalizePath(filePath).split('/').pop()?.toLowerCase() ?? '';
  const idx = name.lastIndexOf('.');
  return idx >= 0 ? name.slice(idx + 1) : '';
}

export function isBundledDependencyPath(filePath: string): boolean {
  const normalized = normalizePath(filePath).toLowerCase();
  return /(?:^|\/)node_modules(?:\/|$)/.test(normalized);
}

export function scoreToRiskLevel(score: number): CliSecurityRiskLevel {
  if (score >= 9) return 'fatal';
  if (score >= 7) return 'high';
  if (score >= 3) return 'mid';
  return 'low';
}

export function riskLevelRank(level: CliSecurityRiskLevel | null | undefined): number {
  switch (level) {
    case 'fatal': return 4;
    case 'high': return 3;
    case 'mid': return 2;
    case 'low': return 1;
    default: return 0;
  }
}

function higherRiskLevel(a: CliSecurityRiskLevel, b: CliSecurityRiskLevel | null | undefined): CliSecurityRiskLevel {
  return riskLevelRank(b) > riskLevelRank(a) ? b! : a;
}

function isBinaryBuffer(filePath: string, content: Uint8Array): boolean {
  if (BINARY_EXTENSIONS.has(extensionOf(filePath))) return true;
  const sampleLength = Math.min(content.byteLength, 512);
  for (let i = 0; i < sampleLength; i += 1) {
    if (content[i] === 0) return true;
  }
  return false;
}

export function auditSkillFiles(
  name: string,
  files: readonly AuditFileInput[],
  registrySecurity?: RegistrySecuritySummary | null
): CliSkillAuditReport {
  const findings: CliSecurityFinding[] = [];
  let hasBundledDependencies = false;
  let maxScore = 0;

  for (const file of files) {
    const normalized = normalizePath(file.path);
    const lower = normalized.toLowerCase();
    if (!normalized || IGNORED_PATH_PREFIXES.some((prefix) => lower.startsWith(prefix))) {
      continue;
    }

    const ext = extensionOf(normalized);
    const isCodeOrScript = SCRIPT_OR_CODE_EXTENSIONS.has(ext);
    const isBundled = isBundledDependencyPath(normalized);

    if (isBundled) {
      hasBundledDependencies = true;
      const score = file.type === 'binary' || isCodeOrScript ? 7.2 : 5.5;
      maxScore = Math.max(maxScore, score);
      findings.push({
        filePath: normalized,
        dimension: 'supply_chain_malware',
        score,
        severity: scoreToRiskLevel(score),
        reason: 'contains pre-bundled node_modules dependency inside skill package',
        source: 'local',
      });
    }

    if (file.type === 'binary') {
      continue;
    }

    const content = file.content || '';
    for (const [dimension, rules] of Object.entries(AUDIT_PATTERNS) as Array<[CliSecurityDimension, typeof AUDIT_PATTERNS[CliSecurityDimension]]>) {
      for (const rule of rules) {
        if (!rule.pattern.test(content)) continue;
        const score = Math.min(10, Math.round((rule.score + (isCodeOrScript ? 0.6 : 0)) * 10) / 10);
        maxScore = Math.max(maxScore, score);
        findings.push({
          filePath: normalized,
          dimension,
          score,
          severity: scoreToRiskLevel(score),
          reason: rule.reason,
          source: 'local',
        });
      }
    }

    if (isCodeOrScript && LONG_BASE64_BLOB_PATTERN.test(content) && BASE64_EXEC_CONTEXT_PATTERN.test(content)) {
      const score = 7.8;
      maxScore = Math.max(maxScore, score);
      findings.push({
        filePath: normalized,
        dimension: 'obfuscation_evasion',
        score,
        severity: scoreToRiskLevel(score),
        reason: 'contains embedded base64 payload with decode or execution primitive',
        source: 'local',
      });
    }
  }

  let riskLevel = scoreToRiskLevel(maxScore);
  let blocked = riskLevel === 'fatal';

  if (registrySecurity) {
    if (registrySecurity.blocked) {
      blocked = true;
      riskLevel = 'fatal';
      maxScore = Math.max(maxScore, 9.5);
      findings.push({
        filePath: 'registry',
        dimension: 'supply_chain_malware',
        score: 9.5,
        severity: 'fatal',
        reason: registrySecurity.vtRiskLevel === 'fatal' || registrySecurity.vtRiskLevel === 'high'
          ? 'flagged as malicious by VirusTotal in the SkillsCat registry'
          : 'blocked as critical risk by SkillsCat registry security analysis',
        source: 'registry',
      });
    } else {
      const registryHighest = higherRiskLevel(
        higherRiskLevel(registrySecurity.riskLevel ?? 'low', registrySecurity.vtRiskLevel),
        registrySecurity.reportRiskLevel
      );
      if (riskLevelRank(registryHighest) >= riskLevelRank('high')) {
        riskLevel = higherRiskLevel(riskLevel, registryHighest);
        const registryScore = registryHighest === 'fatal' ? 9.5 : 8.0;
        maxScore = Math.max(maxScore, registryScore);
        findings.push({
          filePath: 'registry',
          dimension: 'supply_chain_malware',
          score: registryScore,
          severity: registryHighest,
          reason: `flagged as ${registryHighest} risk by SkillsCat registry security analysis`,
          source: 'registry',
        });
      }
    }
  }

  // Deduplicate identical (filePath, dimension, reason) findings and sort highest severity first.
  const deduped = new Map<string, CliSecurityFinding>();
  for (const finding of findings) {
    const key = `${finding.source}\u0000${finding.filePath}\u0000${finding.dimension}\u0000${finding.reason}`;
    const existing = deduped.get(key);
    if (!existing || finding.score > existing.score) {
      deduped.set(key, finding);
    }
  }

  const sortedFindings = Array.from(deduped.values())
    .sort((left, right) => right.score - left.score || left.filePath.localeCompare(right.filePath));

  return {
    name,
    riskLevel,
    maxScore,
    blocked,
    hasBundledDependencies,
    findings: sortedFindings,
    ...(registrySecurity !== undefined ? { registrySecurity } : {}),
  };
}

export function auditSkillBundle(
  skill: Pick<SkillInfo, 'name' | 'content' | 'companionFiles'>,
  registrySecurity?: RegistrySecuritySummary | null
): CliSkillAuditReport {
  const files: AuditFileInput[] = [
    { path: 'SKILL.md', type: 'text', content: skill.content },
  ];

  for (const companion of skill.companionFiles ?? []) {
    const bytes = companion.content instanceof Uint8Array
      ? companion.content
      : Buffer.from(companion.content);
    const binary = isBinaryBuffer(companion.path, bytes);
    files.push({
      path: companion.path,
      type: binary ? 'binary' : 'text',
      content: binary
        ? undefined
        : Buffer.from(bytes.subarray(0, MAX_READABLE_FILE_BYTES)).toString('utf8'),
    });
  }

  return auditSkillFiles(skill.name, files, registrySecurity);
}

export function auditSkillDirectory(
  directory: string,
  name: string,
  registrySecurity?: RegistrySecuritySummary | null
): CliSkillAuditReport {
  const files: AuditFileInput[] = [];
  let visitedCount = 0;
  let bundledDepSampleCount = 0;

  function walk(currentDir: string, relativePrefix: string): void {
    if (visitedCount >= MAX_DIRECTORY_WALK_FILES) return;
    let entries;
    try {
      entries = readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (visitedCount >= MAX_DIRECTORY_WALK_FILES) break;
      if (entry.isSymbolicLink()) continue;

      const relPath = relativePrefix ? `${relativePrefix}/${entry.name}` : entry.name;
      const fullPath = join(currentDir, entry.name);

      if (entry.isDirectory()) {
        if (entry.name === '.git') continue;
        if (isBundledDependencyPath(relPath) && bundledDepSampleCount >= MAX_BUNDLED_DEP_SAMPLE_FILES) {
          continue;
        }
        walk(fullPath, relPath);
        continue;
      }

      if (!entry.isFile()) continue;
      if (isBundledDependencyPath(relPath)) {
        if (bundledDepSampleCount >= MAX_BUNDLED_DEP_SAMPLE_FILES) continue;
        bundledDepSampleCount += 1;
      }

      visitedCount += 1;
      try {
        const stat = lstatSync(fullPath);
        if (BINARY_EXTENSIONS.has(extensionOf(relPath)) || stat.size > MAX_READABLE_FILE_BYTES) {
          files.push({ path: relPath, type: 'binary' });
          continue;
        }
        const raw = readFileSync(fullPath);
        if (isBinaryBuffer(relPath, raw)) {
          files.push({ path: relPath, type: 'binary' });
        } else {
          files.push({ path: relPath, type: 'text', content: raw.toString('utf8') });
        }
      } catch {
        // Skip unreadable files without crashing local audit.
      }
    }
  }

  walk(directory, '');
  return auditSkillFiles(name, files, registrySecurity);
}

export function hasBlockingSecurityRisk(report: CliSkillAuditReport): boolean {
  return report.blocked || report.riskLevel === 'fatal' || report.riskLevel === 'high';
}
