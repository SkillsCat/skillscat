#!/usr/bin/env node

/**
 * SkillsCat 环境初始化脚本
 *
 * 功能:
 * 1. 复制 wrangler.*.toml.example 到 wrangler.*.toml
 * 2. 创建 .dev.vars 文件并生成随机 secrets (本地模式)
 * 3. 创建 Cloudflare 资源 (D1, R2, KV, Queues)
 * 4. 更新 wrangler.toml 文件中的资源 ID
 * 5. 设置 Cloudflare secrets (生产模式)
 *
 * Usage:
 *   pnpm init:project              # 交互式初始化 (本地开发)
 *   pnpm init:project --local      # 仅本地配置 (不创建 Cloudflare 资源)
 *   pnpm init:project --production # 生产环境配置 (创建资源 + 设置 secrets)
 *   pnpm init:project --workers trending,search-precompute # 仅初始化指定 workers
 *   pnpm init:project --force      # 强制覆盖现有配置
 *   pnpm init:project --production --dry-run # 预演生产初始化，不执行写入
 *   pnpm init:project --production --bootstrap-state # 初始化后部署 state worker，注册 Durable Object class
 *   pnpm init:project --production --skip-state-bootstrap # 跳过 state worker bootstrap
 */

import { existsSync, readFileSync, writeFileSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { execSync, spawnSync } from 'child_process';
import { createInterface } from 'readline';
import { randomBytes, randomUUID } from 'crypto';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(__dirname, '..');
const WEB_DIR = resolve(ROOT_DIR, 'apps/web');
let SELECTED_ACCOUNT_ID = '';
let DRY_RUN = false;

// 生产环境 worker 名称映射
const PRODUCTION_WORKER_NAMES = {
  'wrangler.preview.toml': 'skillscat-web-production',
  'wrangler.state.toml': 'skillscat-state-production',
  'wrangler.github-events.toml': 'skillscat-github-events-production',
  'wrangler.indexing.toml': 'skillscat-indexing-production',
  'wrangler.classification.toml': 'skillscat-classification-production',
  'wrangler.security-analysis.toml': 'skillscat-security-analysis-production',
  'wrangler.metrics.toml': 'skillscat-metrics-production',
  'wrangler.trending.toml': 'skillscat-trending-production',
  'wrangler.virustotal.toml': 'skillscat-virustotal-production',
  'wrangler.search-precompute.toml': 'skillscat-search-precompute-production',
  'wrangler.tier-recalc.toml': 'skillscat-tier-recalc-production',
  'wrangler.archive.toml': 'skillscat-archive-production',
  'wrangler.resurrection.toml': 'skillscat-resurrection-production',
};

// 配置文件列表 (单文件，通过 env.production 区分生产环境)
const CONFIG_FILES = [
  'wrangler.preview.toml',
  'wrangler.state.toml',
  'wrangler.github-events.toml',
  'wrangler.indexing.toml',
  'wrangler.classification.toml',
  'wrangler.security-analysis.toml',
  'wrangler.metrics.toml',
  'wrangler.trending.toml',
  'wrangler.virustotal.toml',
  'wrangler.search-precompute.toml',
  'wrangler.tier-recalc.toml',
  'wrangler.archive.toml',
  'wrangler.resurrection.toml',
];

// 需要绑定 STATE_DO 的 worker(限流 + GitHub token 池两个高频场景)。
// 红线:仅纯低频游标/去重且不调用 GitHub token 池的 worker(classification/tier-recalc/archive 等)保持 KV。
const STATE_BINDING_REQUIRED_WORKERS = new Set([
  'preview',
  'github-events',
  'indexing',
  'trending',
  'resurrection',
  'security-analysis',
  'virustotal',
]);

const R2_REQUIRED_WORKERS = new Set([
  'preview',
  'github-events',
  'indexing',
  'classification',
  'security-analysis',
  'trending',
  'virustotal',
  'tier-recalc',
  'archive',
  'resurrection',
]);

const D1_REQUIRED_WORKERS = new Set([
  'preview',
  'github-events',
  'indexing',
  'classification',
  'security-analysis',
  'metrics',
  'trending',
  'virustotal',
  'search-precompute',
  'tier-recalc',
  'archive',
  'resurrection',
]);

const KV_REQUIRED_WORKERS = new Set([
  'preview',
  'github-events',
  'indexing',
  'classification',
  'security-analysis',
  'metrics',
  'trending',
  'virustotal',
  'tier-recalc',
  'archive',
  'resurrection',
]);

const QUEUE_REQUIRED_WORKERS = new Set([
  'preview',
  'github-events',
  'indexing',
  'classification',
  'security-analysis',
  'metrics',
  'trending',
]);

const PRIORITY_INDEXING_QUEUE = 'skillscat-indexing-priority';

const REQUIRED_SECRETS_BY_WORKER = {
  preview: ['BETTER_AUTH_SECRET', 'GITHUB_CLIENT_ID', 'GITHUB_CLIENT_SECRET', 'GITHUB_TOKEN'],
  state: [],
  'github-events': ['GITHUB_TOKEN'],
  indexing: ['GITHUB_TOKEN'],
  classification: [],
  'security-analysis': ['GITHUB_TOKEN'],
  metrics: [],
  trending: ['GITHUB_TOKEN'],
  virustotal: ['GITHUB_TOKEN'],
  'search-precompute': ['WORKER_SECRET'],
  'tier-recalc': [],
  archive: [],
  resurrection: ['GITHUB_TOKEN'],
};

const OPTIONAL_SECRETS_BY_WORKER = {
  preview: ['GITHUB_INTERACTIVE_TOKENS', 'INDEXNOW_KEY', 'ONFIRE_PRODUCT_API_KEY'],
  state: [],
  'github-events': ['X_BEARER_TOKEN'],
  indexing: ['INDEXNOW_KEY'],
  classification: ['TYPESAFE_API_KEY', 'OPENROUTER_API_KEY', 'INDEXNOW_KEY'],
  'security-analysis': ['TYPESAFE_API_KEY', 'OPENROUTER_API_KEY'],
  metrics: [],
  trending: [],
  virustotal: ['VIRUSTOTAL_API_KEY'],
  'search-precompute': [],
  'tier-recalc': [],
  archive: [],
  resurrection: [],
};

const REQUEST_RATE_LIMIT_VARS = {
  RATE_LIMIT_BURST_WINDOW_SECONDS: '120',
  RATE_LIMIT_BURST_THRESHOLD: '3',
  RATE_LIMIT_MAX_PENALTY_LEVEL: '3',
  RATE_LIMIT_PENALTY_TTL_LEVEL_1_SECONDS: '300',
  RATE_LIMIT_PENALTY_TTL_LEVEL_2_SECONDS: '900',
  RATE_LIMIT_PENALTY_TTL_LEVEL_3_SECONDS: '1800',
};

function splitGitHubTokenValue(value) {
  const raw = String(value || '').trim();
  if (!raw) return [];

  if (raw.startsWith('[')) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed
          .map((item) => typeof item === 'string' ? item.trim() : '')
          .filter(Boolean);
      }
    } catch {
      // Fall back to comma/newline splitting when the value is not valid JSON.
    }
  }

  return raw
    .split(/[\n,]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function getConfiguredGitHubTokenValue(existingVars = {}) {
  return existingVars.GITHUB_TOKENS || existingVars.GITHUB_TOKEN || '';
}

function shouldUseGitHubTokensKey(value, existingVars = {}) {
  if (existingVars.GITHUB_TOKENS) {
    return true;
  }

  return splitGitHubTokenValue(value).length > 1;
}

function normalizeGitHubTokenValueForDevVars(value) {
  const tokens = splitGitHubTokenValue(value);
  if (tokens.length === 0) {
    return String(value || '').trim();
  }
  if (tokens.length === 1) {
    return tokens[0];
  }
  return JSON.stringify(tokens);
}

// 颜色输出
const colors = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  cyan: '\x1b[36m',
  gray: '\x1b[90m',
};

function splitListArg(value) {
  return value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function getWorkerKeyFromConfigFile(configFile) {
  const match = /^wrangler\.(.+)\.toml$/.exec(configFile);
  return match ? match[1] : configFile;
}

function resolveSelectedWorkers(args) {
  const requested = [];

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--workers' || arg === '--worker') {
      const value = args[i + 1];
      if (!value) {
        throw new Error(`${arg} requires a value`);
      }
      requested.push(...splitListArg(value));
      i += 1;
      continue;
    }

    if (arg.startsWith('--workers=')) {
      requested.push(...splitListArg(arg.slice('--workers='.length)));
      continue;
    }

    if (arg.startsWith('--worker=')) {
      requested.push(...splitListArg(arg.slice('--worker='.length)));
    }
  }

  if (requested.length === 0) {
    return null;
  }

  const aliasToKey = new Map();
  for (const configFile of CONFIG_FILES) {
    const workerKey = getWorkerKeyFromConfigFile(configFile);
    const productionName = PRODUCTION_WORKER_NAMES[configFile];

    aliasToKey.set(workerKey.toLowerCase(), workerKey);
    aliasToKey.set(configFile.toLowerCase(), workerKey);
    if (productionName) {
      aliasToKey.set(productionName.toLowerCase(), workerKey);
    }
  }
  aliasToKey.set('web', 'preview');

  const selected = [];
  const unknown = [];
  const seen = new Set();

  for (const rawValue of requested) {
    const value = rawValue.trim();
    if (!value) continue;
    const resolved = aliasToKey.get(value.toLowerCase());
    if (!resolved) {
      unknown.push(value);
      continue;
    }
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    selected.push(resolved);
  }

  if (unknown.length > 0) {
    const allowed = CONFIG_FILES.map((file) => getWorkerKeyFromConfigFile(file)).join(', ');
    throw new Error(`Unknown worker(s): ${unknown.join(', ')}. Allowed values: ${allowed}`);
  }

  return selected;
}

function withStateWorkerDependency(selectedWorkerKeys) {
  if (!selectedWorkerKeys || selectedWorkerKeys.length === 0) {
    return selectedWorkerKeys;
  }

  const needsStateWorker = selectedWorkerKeys.some((key) => STATE_BINDING_REQUIRED_WORKERS.has(key));
  if (!needsStateWorker || selectedWorkerKeys.includes('state')) {
    return selectedWorkerKeys;
  }

  return ['state', ...selectedWorkerKeys];
}

function getSelectedConfigFiles(selectedWorkerKeys) {
  if (!selectedWorkerKeys || selectedWorkerKeys.length === 0) {
    return [...CONFIG_FILES];
  }

  const selectedSet = new Set(selectedWorkerKeys);
  return CONFIG_FILES.filter((configFile) => selectedSet.has(getWorkerKeyFromConfigFile(configFile)));
}

function getSelectedProductionWorkers(selectedConfigFiles, selectedWorkerKeys) {
  const workers = new Map(
    selectedConfigFiles
      .map((configFile) => {
        const workerName = PRODUCTION_WORKER_NAMES[configFile];
        if (!workerName) {
          return null;
        }

        const workerKey = getWorkerKeyFromConfigFile(configFile);
        return [workerName, {
          name: workerName,
          workerKey,
          requiredSecrets: new Set(REQUIRED_SECRETS_BY_WORKER[workerKey] || []),
          optionalSecrets: new Set(OPTIONAL_SECRETS_BY_WORKER[workerKey] || []),
        }];
      })
      .filter(Boolean)
  );

  // search-precompute calls the web worker's protected recommend refresh path,
  // so both sides must share the same WORKER_SECRET in production.
  if (!selectedWorkerKeys || selectedWorkerKeys.length === 0 || selectedWorkerKeys.includes('search-precompute')) {
    const previewWorkerName = PRODUCTION_WORKER_NAMES['wrangler.preview.toml'];
    const previewWorker = workers.get(previewWorkerName) || {
      name: previewWorkerName,
      workerKey: 'preview',
      requiredSecrets: new Set(),
      optionalSecrets: new Set(),
    };
    previewWorker.requiredSecrets.add('WORKER_SECRET');
    workers.set(previewWorkerName, previewWorker);
  }

  return Array.from(workers.values()).map((worker) => ({
    name: worker.name,
    workerKey: worker.workerKey,
    requiredSecrets: Array.from(worker.requiredSecrets),
    optionalSecrets: Array.from(worker.optionalSecrets),
  }));
}

function getRequiredResources(selectedWorkerKeys) {
  const workerKeys = selectedWorkerKeys && selectedWorkerKeys.length > 0
    ? selectedWorkerKeys
    : CONFIG_FILES.map((configFile) => getWorkerKeyFromConfigFile(configFile));

  const needsD1 = workerKeys.some((key) => D1_REQUIRED_WORKERS.has(key));
  const needsR2 = workerKeys.some((key) => R2_REQUIRED_WORKERS.has(key));
  const needsKV = workerKeys.some((key) => KV_REQUIRED_WORKERS.has(key));
  const needsQueues = workerKeys.some((key) => QUEUE_REQUIRED_WORKERS.has(key));
  const queues = needsQueues ? [
    'skillscat-indexing',
    'skillscat-classification',
    'skillscat-security-analysis',
    'skillscat-metrics',
  ] : [];
  if (workerKeys.includes('preview') || workerKeys.includes('indexing')) queues.push(PRIORITY_INDEXING_QUEUE);
  const queueNames = [...queues, ...queues.map((queue) => `${queue}-dlq`)];
  return { needsD1, needsR2, needsKV, queueNames };
}

function getSecretRequirements(selectedWorkerKeys) {
  const workerKeys = selectedWorkerKeys && selectedWorkerKeys.length > 0
    ? selectedWorkerKeys
    : CONFIG_FILES.map((configFile) => getWorkerKeyFromConfigFile(configFile));

  const required = new Set();
  const optional = new Set();

  for (const workerKey of workerKeys) {
    for (const key of (REQUIRED_SECRETS_BY_WORKER[workerKey] || [])) {
      required.add(key);
    }
    for (const key of (OPTIONAL_SECRETS_BY_WORKER[workerKey] || [])) {
      optional.add(key);
    }
  }

  return {
    required: Array.from(required),
    optional: Array.from(optional),
  };
}

function logStep(step, message) {
  console.log(`\n${colors.cyan}[${step}]${colors.reset} ${colors.bold}${message}${colors.reset}`);
}

function logSuccess(message) {
  console.log(`  ${colors.green}✓${colors.reset} ${message}`);
}

function logWarning(message) {
  console.log(`  ${colors.yellow}⚠${colors.reset} ${message}`);
}

function logError(message) {
  console.log(`  ${colors.red}✗${colors.reset} ${message}`);
}

function logInfo(message) {
  console.log(`  ${colors.gray}${message}${colors.reset}`);
}

function logDryRun(message) {
  logInfo(`[dry-run] ${message}`);
}

function getWranglerEnv(extra = {}) {
  const base = { ...process.env, ...extra };
  if (SELECTED_ACCOUNT_ID) {
    base.CLOUDFLARE_ACCOUNT_ID = SELECTED_ACCOUNT_ID;
  }
  return base;
}

/**
 * 生成随机 secret
 */
function generateSecret(length = 32) {
  return randomBytes(length).toString('base64url').slice(0, length);
}

function generateIndexNowKey() {
  return randomUUID();
}

function isConfiguredValue(value) {
  const normalized = String(value || '').trim();
  if (!normalized) return false;
  if (normalized.startsWith('<') || normalized.startsWith('your-')) return false;
  if (normalized === 'https://your-domain.com') return false;
  return true;
}

/**
 * 读取现有的 .dev.vars 文件
 */
function readExistingDevVars() {
  const devVarsPath = resolve(WEB_DIR, '.dev.vars');
  if (!existsSync(devVarsPath)) return {};

  const content = readFileSync(devVarsPath, 'utf-8');
  const vars = {};
  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIndex = trimmed.indexOf('=');
    if (eqIndex > 0) {
      const key = trimmed.slice(0, eqIndex).trim();
      const value = trimmed.slice(eqIndex + 1).trim();
      // Only keep values that are not placeholders
      if (isConfiguredValue(value)) {
        vars[key] = value;
      }
    }
  }
  return vars;
}

function unquoteTomlValue(value) {
  const trimmed = String(value || '').trim();
  const quoted = /^["'](.*)["']$/.exec(trimmed);
  if (!quoted) return trimmed;
  return quoted[1].replace(/\\"/g, '"');
}

function readTomlVarValue(configFile, blockHeader, key) {
  const configPath = resolve(WEB_DIR, configFile);
  if (!existsSync(configPath)) return '';

  const lines = readFileSync(configPath, 'utf-8').split('\n');
  let inBlock = false;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    if (trimmed === blockHeader) {
      inBlock = true;
      continue;
    }

    if (inBlock && trimmed.startsWith('[') && trimmed.endsWith(']')) {
      return '';
    }

    if (!inBlock) continue;

    const match = new RegExp(`^${key}\\s*=\\s*(.+)$`).exec(trimmed);
    if (match) {
      return unquoteTomlValue(match[1]);
    }
  }

  return '';
}

function getExistingProductionAppUrl() {
  const publicAppUrl = readTomlVarValue(
    'wrangler.preview.toml',
    '[env.production.vars]',
    'PUBLIC_APP_URL',
  );
  if (isConfiguredValue(publicAppUrl)) {
    return publicAppUrl;
  }

  const precomputeOrigin = readTomlVarValue(
    'wrangler.search-precompute.toml',
    '[env.production.vars]',
    'APP_ORIGIN',
  );
  if (isConfiguredValue(precomputeOrigin)) {
    return precomputeOrigin;
  }

  return '';
}

/**
 * 创建 readline 接口
 */
function createReadline() {
  return createInterface({
    input: process.stdin,
    output: process.stdout,
  });
}

/**
 * 询问用户问题
 */
async function ask(rl, question, defaultValue = '') {
  return new Promise((resolve) => {
    const prompt = defaultValue
      ? `${question} ${colors.gray}(${defaultValue})${colors.reset}: `
      : `${question}: `;
    rl.question(prompt, (answer) => {
      resolve(answer.trim() || defaultValue);
    });
  });
}

/**
 * 询问是/否问题
 */
async function askYesNo(rl, question, defaultYes = true) {
  const hint = defaultYes ? 'Y/n' : 'y/N';
  const answer = await ask(rl, `${question} (${hint})`);
  if (!answer) return defaultYes;
  return answer.toLowerCase().startsWith('y');
}

/**
 * 检查 wrangler CLI 是否可用
 */
function checkWranglerCLI() {
  try {
    execSync('npx wrangler --version', { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}

/**
 * 检查是否已登录 Cloudflare
 */
function checkCloudflareAuth() {
  try {
    execSync('npx wrangler whoami', { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}

function listCloudflareAccounts() {
  const result = runWrangler('whoami', { silent: true, stdio: 'pipe' });
  if (!result.success) {
    return { success: false, error: result.error };
  }

  const accounts = [];
  for (const line of result.output.split('\n')) {
    const match = line.match(/^\s*│\s*(.*?)\s*│\s*([a-f0-9]{32})\s*│\s*$/i);
    if (!match) continue;
    accounts.push({
      name: match[1].trim(),
      id: match[2].trim(),
    });
  }

  if (accounts.length === 0) {
    return { success: false, error: 'No Cloudflare accounts found in wrangler whoami output' };
  }

  return { success: true, accounts };
}

async function selectCloudflareAccount(rl) {
  const result = listCloudflareAccounts();
  if (!result.success) {
    return { success: false, error: result.error };
  }

  const { accounts } = result;

  if (accounts.length === 1) {
    return { success: true, accountId: accounts[0].id, accountName: accounts[0].name };
  }

  console.log('\nAvailable Cloudflare accounts:');
  accounts.forEach((account, index) => {
    console.log(`  ${index + 1}. ${account.name} (${account.id})`);
  });

  const answer = await ask(
    rl,
    'Select Cloudflare account (number or Account ID)',
    '1'
  );

  const byIndex = Number(answer);
  if (Number.isInteger(byIndex) && byIndex >= 1 && byIndex <= accounts.length) {
    const account = accounts[byIndex - 1];
    return { success: true, accountId: account.id, accountName: account.name };
  }

  const byId = accounts.find((account) => account.id === answer.trim());
  if (byId) {
    return { success: true, accountId: byId.id, accountName: byId.name };
  }

  return {
    success: false,
    error: `Invalid account selection: ${answer}. Please rerun and choose a valid account.`,
  };
}

/**
 * 执行 wrangler 命令并返回输出
 */
function runWrangler(args, options = {}) {
  try {
    const { env: commandEnv, silent = false, ...rest } = options;
    const mergedEnv = getWranglerEnv(commandEnv || {});
    const result = execSync(`npx wrangler ${args}`, {
      cwd: ROOT_DIR,
      encoding: 'utf-8',
      stdio: silent ? 'pipe' : 'inherit',
      env: mergedEnv,
      ...rest,
    });
    return { success: true, output: result };
  } catch (error) {
    return { success: false, error: error.message };
  }
}

/**
 * 复制 wrangler 配置文件 (从 example 复制)
 * @param {string[]} configFiles - 目标配置文件列表
 * @param {boolean} force - 强制覆盖
 */
function copyWranglerConfigs(configFiles, force = false) {
  const copied = [];
  const skipped = [];

  for (const config of configFiles) {
    const examplePath = resolve(WEB_DIR, `${config}.example`);
    const targetPath = resolve(WEB_DIR, config);

    if (!existsSync(examplePath)) {
      logWarning(`Example file not found: ${config}.example`);
      continue;
    }

    if (existsSync(targetPath) && !force) {
      skipped.push(config);
      continue;
    }

    // 读取 example 文件
    let content = readFileSync(examplePath, 'utf-8');

    // 顶层配置用于本地预览: 将本地 placeholder 固定替换为 local
    content = content.replace(/<your-database-id>/g, 'local');
    content = content.replace(/<your-kv-namespace-id>/g, 'local');

    if (DRY_RUN) {
      logDryRun(`Would create ${config} from ${config}.example`);
    } else {
      writeFileSync(targetPath, content);
    }
    copied.push(config);
  }

  return { copied, skipped };
}

const PRODUCTION_ENV_SNIPPETS = {
  'wrangler.preview.toml': `
[env.production]
name = "skillscat-web-production"

[env.production.assets]
binding = "ASSETS"
directory = ".svelte-kit/cloudflare"

[[env.production.d1_databases]]
binding = "DB"
database_name = "skillscat-db"
database_id = "<your-production-database-id>"

[[env.production.r2_buckets]]
binding = "R2"
bucket_name = "skillscat-storage"

[[env.production.kv_namespaces]]
binding = "KV"
id = "<your-production-kv-namespace-id>"

[[env.production.durable_objects.bindings]]
name = "STATE_DO"
class_name = "SkillscatStateDurableObject"
script_name = "skillscat-state-production"

[[env.production.queues.producers]]
binding = "INDEXING_QUEUE"
queue = "skillscat-indexing"

[[env.production.queues.producers]]
binding = "CLASSIFICATION_QUEUE"
queue = "skillscat-classification"

[[env.production.queues.producers]]
binding = "SECURITY_ANALYSIS_QUEUE"
queue = "skillscat-security-analysis"

[[env.production.queues.producers]]
binding = "METRICS_QUEUE"
queue = "skillscat-metrics"

[env.production.vars]
PUBLIC_APP_URL = "https://your-domain.com"
# Set this to your Cloudflare Access team-domain/OIDC issuer when Access
# protects the deployed app (for example, https://<your-team-name>.cloudflareaccess.com).
# CLOUDFLARE_ACCESS_ISSUER = "https://<your-team-name>.cloudflareaccess.com"
CACHE_VERSION = "v2"
# Optional OnFire customer support portal origin (HTTPS origin only) and embedded support form.
# ONFIRE_PORTAL_ORIGIN = "https://support.example.com"
# ONFIRE_SUPPORT_TYPE_ID = "<your-onfire-support-ticket-type-id>"
# ONFIRE_TURNSTILE_SITE_KEY = "<your-cloudflare-turnstile-site-key>"
GITHUB_HTML_SUBMIT_FALLBACK_ENABLED = "1"
SITEMAP_REFRESH_MIN_INTERVAL_SECONDS = "3600"
RECOMMEND_ALGO_VERSION = "v2"
INDEXNOW_ENABLED = "1"
RATE_LIMIT_BURST_WINDOW_SECONDS = "120"
RATE_LIMIT_BURST_THRESHOLD = "3"
RATE_LIMIT_MAX_PENALTY_LEVEL = "3"
RATE_LIMIT_PENALTY_TTL_LEVEL_1_SECONDS = "300"
RATE_LIMIT_PENALTY_TTL_LEVEL_2_SECONDS = "900"
RATE_LIMIT_PENALTY_TTL_LEVEL_3_SECONDS = "1800"
`.trim(),
  'wrangler.state.toml': `
[env.production]
name = "skillscat-state-production"

[[env.production.durable_objects.bindings]]
name = "STATE_DO"
class_name = "SkillscatStateDurableObject"
`.trim(),
  'wrangler.github-events.toml': `
[env.production]
name = "skillscat-github-events-production"

[env.production.triggers]
crons = ["*/5 * * * *"]

[[env.production.d1_databases]]
binding = "DB"
database_name = "skillscat-db"
database_id = "<your-production-database-id>"

[[env.production.kv_namespaces]]
binding = "KV"
id = "<your-production-kv-namespace-id>"

[[env.production.durable_objects.bindings]]
name = "STATE_DO"
class_name = "SkillscatStateDurableObject"
script_name = "skillscat-state-production"

[[env.production.r2_buckets]]
binding = "R2"
bucket_name = "skillscat-storage"

[[env.production.queues.producers]]
binding = "INDEXING_QUEUE"
queue = "skillscat-indexing"

[env.production.vars]
GITHUB_EVENTS_PER_PAGE = "100"
GITHUB_EVENTS_PAGES = "3"
GITHUB_EVENTS_KNOWN_REPOS_ONLY = "1"
GITHUB_EVENTS_MAX_QUEUED_REPOS = "40"
GITHUB_EVENTS_MIN_REST_REMAINING = "1000"
GITHUB_EVENTS_REST_RESERVE = "300"
GITHUB_SEARCH_DISCOVERY_ENABLED = "1"
GITHUB_SEARCH_DISCOVERY_QUERY = "filename:SKILL.md"
GITHUB_SEARCH_DISCOVERY_PAGES = "6"
GITHUB_SEARCH_DISCOVERY_PER_PAGE = "100"
GITHUB_SEARCH_DISCOVERY_INTERVAL_SECONDS = "600"
GITHUB_SEARCH_BACKFILL_ENABLED = "1"
GITHUB_SEARCH_BACKFILL_INTERVAL_SECONDS = "1800"
GITHUB_SEARCH_BACKFILL_START_DATE = "2025-01-01"
GITHUB_SEARCH_BACKFILL_MIN_REMAINING = "5"
GITHUB_SEARCH_BACKFILL_RESERVE = "5"
GITHUB_SEARCH_BACKFILL_MAX_PAGES = "6"
GITHUB_REPO_QUEUE_DEDUP_TTL_SECONDS = "86400"
GITHUB_EVENT_QUEUE_DEDUP_TTL_SECONDS = "300"
GITHUB_HTML_SEARCH_DISCOVERY_ENABLED = "1"
GITHUB_HTML_SEARCH_DISCOVERY_INTERVAL_SECONDS = "900"
GITHUB_HTML_SEARCH_QUERIES = "SKILL.md in:readme,agent skills in:readme,.claude/skills in:readme"
GITHUB_HTML_SEARCH_PAGES = "3"
GITHUB_HTML_SEARCH_MAX_CANDIDATES = "200"
DISCOVERY_MAX_QUEUED_PER_RUN = "90"
DISCOVERY_MAX_QUEUED_PER_DAY = "1500"
DISCOVERY_MAX_PENDING = "250"
X_SEARCH_ENABLED = "0"
X_SEARCH_QUERY = '("SKILL.md" OR "agent skill") (github.com OR github) -is:retweet has:links'
X_SEARCH_MAX_RESULTS = "50"
X_SEARCH_MAX_TWEETS = "200"
X_SEARCH_INTERVAL_SECONDS = "900"
X_SEARCH_MAX_QUEUED_REPOS = "50"
X_SEARCH_MAX_REQUESTS_PER_DAY = "1"
X_SEARCH_MAX_REQUESTS_PER_MONTH = "30"
GITHUB_TOPICS_ENABLED = "1"
GITHUB_TOPICS_LIST = "claude-code-skill,claude-skills,agent-skills"
GITHUB_TOPICS_PAGES_PER_TOPIC = "2"
GITHUB_TOPICS_INTERVAL_SECONDS = "3600"
GITHUB_TOPICS_MAX_QUEUED_REPOS = "50"
AWESOME_LISTS_ENABLED = "1"
AWESOME_LIST_URLS = "https://raw.githubusercontent.com/hesreallyhim/awesome-claude-code/main/README.md"
AWESOME_LISTS_INTERVAL_SECONDS = "86400"
AWESOME_LISTS_MAX_QUEUED_REPOS = "50"
AWESOME_LISTS_MAX_LISTS = "5"
BSKY_SEARCH_ENABLED = "0"
BSKY_SEARCH_QUERY = '"SKILL.md" github'
BSKY_SEARCH_INTERVAL_SECONDS = "900"
BSKY_SEARCH_MAX_RESULTS = "50"
BSKY_SEARCH_MAX_QUEUED_REPOS = "50"
GITHUB_SEARCH_DISCOVERY_MIN_REMAINING = "2"
GITHUB_SEARCH_DISCOVERY_RESERVE = "2"
GITHUB_DISCOVERY_CRON_INTERVAL_SECONDS = "300"
GITHUB_DISCOVERY_LOCK_TTL_SECONDS = "240"
`.trim(),
  'wrangler.indexing.toml': `
[env.production]
name = "skillscat-indexing-production"

[[env.production.queues.consumers]]
queue = "skillscat-indexing"
max_batch_size = 10
max_batch_timeout = 30
max_retries = 3
max_concurrency = 2
dead_letter_queue = "skillscat-indexing-dlq"

[[env.production.d1_databases]]
binding = "DB"
database_name = "skillscat-db"
database_id = "<your-production-database-id>"

[[env.production.r2_buckets]]
binding = "R2"
bucket_name = "skillscat-storage"

[[env.production.kv_namespaces]]
binding = "KV"
id = "<your-production-kv-namespace-id>"

[[env.production.durable_objects.bindings]]
name = "STATE_DO"
class_name = "SkillscatStateDurableObject"
script_name = "skillscat-state-production"

[[env.production.queues.producers]]
binding = "INDEXING_QUEUE"
queue = "skillscat-indexing"

[[env.production.queues.producers]]
binding = "CLASSIFICATION_QUEUE"
queue = "skillscat-classification"

[[env.production.queues.producers]]
binding = "SECURITY_ANALYSIS_QUEUE"
queue = "skillscat-security-analysis"

[env.production.vars]
GITHUB_API_VERSION = "2022-11-28"
DISCOVERY_MAX_QUEUED_PER_DAY = "1500"
GITHUB_HTML_INDEXING_FALLBACK_ENABLED = "1"
GITHUB_INDEXING_REST_RESERVE = "500"
GITHUB_INDEXING_ESTIMATED_REQUESTS_PER_MESSAGE = "60"
GITHUB_INDEXING_RATE_LIMIT_MAX_AGE_SECONDS = "600"
INDEXNOW_ENABLED = "1"
`.trim(),
  'wrangler.classification.toml': `
[env.production]
name = "skillscat-classification-production"

[[env.production.queues.consumers]]
queue = "skillscat-classification"
max_batch_size = 5
max_concurrency = 2
max_batch_timeout = 60
max_retries = 3
dead_letter_queue = "skillscat-classification-dlq"

[[env.production.d1_databases]]
binding = "DB"
database_name = "skillscat-db"
database_id = "<your-production-database-id>"

[[env.production.r2_buckets]]
binding = "R2"
bucket_name = "skillscat-storage"

[[env.production.kv_namespaces]]
binding = "KV"
id = "<your-production-kv-namespace-id>"

[env.production.vars]
AI_MODEL = "openrouter/free"
TYPESAFE_MODEL = "jev-1.13.0"
FREE_MODELS = "google/gemma-4-31b-it:free"
INDEXNOW_ENABLED = "1"
`.trim(),
  'wrangler.security-analysis.toml': `
[env.production]
name = "skillscat-security-analysis-production"

[env.production.triggers]
crons = ["30 * * * *"]

[[env.production.queues.consumers]]
queue = "skillscat-security-analysis"
max_batch_size = 5
max_batch_timeout = 60
max_retries = 3
dead_letter_queue = "skillscat-security-analysis-dlq"

[[env.production.queues.producers]]
binding = "INDEXING_QUEUE"
queue = "skillscat-indexing"

[[env.production.d1_databases]]
binding = "DB"
database_name = "skillscat-db"
database_id = "<your-production-database-id>"

[[env.production.r2_buckets]]
binding = "R2"
bucket_name = "skillscat-storage"

[[env.production.kv_namespaces]]
binding = "KV"
id = "<your-production-kv-namespace-id>"

[[env.production.durable_objects.bindings]]
name = "STATE_DO"
class_name = "SkillscatStateDurableObject"
script_name = "skillscat-state-production"

[env.production.vars]
# SECURITY_DECISION_MODEL = "perplexity/pplx-decider-v1.3:free"
SECURITY_FREE_MODEL = "openrouter/free"
TYPESAFE_MODEL = "jev-1.13.0"
SECURITY_PREMIUM_MODEL = "deepseek/deepseek-v4.1-flash-1214"
SECURITY_MAX_AI_FILES = "8"
SECURITY_MAX_AI_TEXT_BYTES = "48000"
SECURITY_STABILITY_ROUNDS = "2"
SECURITY_HEURISTIC_THRESHOLD = "4.5"
`.trim(),
  'wrangler.metrics.toml': `
[env.production]
name = "skillscat-metrics-production"

[[env.production.queues.consumers]]
queue = "skillscat-metrics"
max_batch_size = 100
max_batch_timeout = 60
max_retries = 3
dead_letter_queue = "skillscat-metrics-dlq"

[[env.production.d1_databases]]
binding = "DB"
database_name = "skillscat-db"
database_id = "<your-production-database-id>"

[[env.production.kv_namespaces]]
binding = "KV"
id = "<your-production-kv-namespace-id>"
`.trim(),
  'wrangler.trending.toml': `
[env.production]
name = "skillscat-trending-production"

[env.production.triggers]
crons = ["0 * * * *"]

[[env.production.d1_databases]]
binding = "DB"
database_name = "skillscat-db"
database_id = "<your-production-database-id>"

[[env.production.r2_buckets]]
binding = "R2"
bucket_name = "skillscat-storage"

[[env.production.kv_namespaces]]
binding = "KV"
id = "<your-production-kv-namespace-id>"

[[env.production.durable_objects.bindings]]
name = "STATE_DO"
class_name = "SkillscatStateDurableObject"
script_name = "skillscat-state-production"

[[env.production.queues.producers]]
binding = "INDEXING_QUEUE"
queue = "skillscat-indexing"

[[env.production.queues.producers]]
binding = "CLASSIFICATION_QUEUE"
queue = "skillscat-classification"

[[env.production.queues.producers]]
binding = "SECURITY_ANALYSIS_QUEUE"
queue = "skillscat-security-analysis"

[env.production.vars]
TRENDING_DECAY_HOURS = "72"
TRENDING_STAR_WEIGHT = "1.0"
TRENDING_FORK_WEIGHT = "2.0"
TRENDING_VIEW_WEIGHT = "0.1"
TRENDING_MAX_SKILLS_PER_RUN = "800"
TRENDING_CONTENT_REFRESH_MAX_REPOS = "60"
CACHE_VERSION = "v2"
SECURITY_PREMIUM_TOP_N = "50"
`.trim(),
  'wrangler.virustotal.toml': `
[env.production]
name = "skillscat-virustotal-production"

[env.production.triggers]
crons = ["*/5 * * * *"]

[[env.production.d1_databases]]
binding = "DB"
database_name = "skillscat-db"
database_id = "<your-production-database-id>"

[[env.production.r2_buckets]]
binding = "R2"
bucket_name = "skillscat-storage"

[[env.production.kv_namespaces]]
binding = "KV"
id = "<your-production-kv-namespace-id>"

[[env.production.durable_objects.bindings]]
name = "STATE_DO"
class_name = "SkillscatStateDurableObject"
script_name = "skillscat-state-production"

[env.production.vars]
VT_ENABLED = "1"
VT_DAILY_REQUEST_BUDGET = "300"
VT_MINUTE_REQUEST_BUDGET = "4"
VT_UPLOAD_MAX_BYTES = "33554432"
`.trim(),
'wrangler.search-precompute.toml': `
[env.production]
name = "skillscat-search-precompute-production"

[env.production.triggers]
crons = ["15 * * * *"]

[[env.production.d1_databases]]
binding = "DB"
database_name = "skillscat-db"
database_id = "<your-production-database-id>"

[[env.production.r2_buckets]]
binding = "R2"
bucket_name = "skillscat-storage"

[env.production.vars]
APP_ORIGIN = "https://your-domain.com"
SITEMAP_REFRESH_ENABLED = "1"
SITEMAP_FULL_REFRESH_HOUR_UTC = "3"
SITEMAP_PREWARM_MAX_PATHS = "24"
SITEMAP_PREWARM_TIME_BUDGET_MS = "8000"
RECOMMEND_PRECOMPUTE_ENABLED = "1"
RECOMMEND_PRECOMPUTE_MAX_PER_RUN = "500"
RECOMMEND_PRECOMPUTE_TIME_BUDGET_MS = "25000"
RECOMMEND_PRECOMPUTE_REQUEST_TIMEOUT_MS = "2500"
RECOMMEND_MISSING_STATE_SCAN_LIMIT = "500"
RECOMMEND_ALGO_VERSION = "v2"
SEARCH_PRECOMPUTE_ENABLED = "1"
SEARCH_PRECOMPUTE_MAX_PER_RUN = "500"
SEARCH_PRECOMPUTE_TIME_BUDGET_MS = "60000"
SEARCH_PRECOMPUTE_ALGO_VERSION = "v1"
`.trim(),
  'wrangler.tier-recalc.toml': `
[env.production]
name = "skillscat-tier-recalc-production"

[env.production.triggers]
crons = ["0 3 * * *"]

[[env.production.d1_databases]]
binding = "DB"
database_name = "skillscat-db"
database_id = "<your-production-database-id>"

[[env.production.r2_buckets]]
binding = "R2"
bucket_name = "skillscat-storage"

[[env.production.kv_namespaces]]
binding = "KV"
id = "<your-production-kv-namespace-id>"
`.trim(),
  'wrangler.archive.toml': `
[env.production]
name = "skillscat-archive-production"

[env.production.triggers]
crons = ["0 4 1 * *"]

[[env.production.d1_databases]]
binding = "DB"
database_name = "skillscat-db"
database_id = "<your-production-database-id>"

[[env.production.r2_buckets]]
binding = "R2"
bucket_name = "skillscat-storage"

[[env.production.kv_namespaces]]
binding = "KV"
id = "<your-production-kv-namespace-id>"
`.trim(),
  'wrangler.resurrection.toml': `
[env.production]
name = "skillscat-resurrection-production"

[env.production.triggers]
crons = ["0 5 1 * *"]

[[env.production.d1_databases]]
binding = "DB"
database_name = "skillscat-db"
database_id = "<your-production-database-id>"

[[env.production.r2_buckets]]
binding = "R2"
bucket_name = "skillscat-storage"

[[env.production.kv_namespaces]]
binding = "KV"
id = "<your-production-kv-namespace-id>"

[[env.production.durable_objects.bindings]]
name = "STATE_DO"
class_name = "SkillscatStateDurableObject"
script_name = "skillscat-state-production"
`.trim(),
};

function ensureProductionEnvSection(configFile) {
  const configPath = resolve(WEB_DIR, configFile);
  if (!existsSync(configPath)) {
    return { exists: false, added: false };
  }

  const snippet = PRODUCTION_ENV_SNIPPETS[configFile];
  if (!snippet) {
    return { exists: true, added: false };
  }

  const content = readFileSync(configPath, 'utf-8');
  if (content.includes('[env.production]')) {
    return { exists: true, added: false };
  }

  if (DRY_RUN) {
    logDryRun(`Would append [env.production] to ${configFile}`);
    return { exists: true, added: true };
  }

  const next = `${content.trim()}\n\n${snippet}\n`;
  writeFileSync(configPath, next);
  return { exists: true, added: true };
}

// Existing checkouts keep their local TOML. Add only missing queue tables,
// including when the production section has just been generated above.
function ensurePriorityQueueBindings(configFile) {
  if (configFile !== 'wrangler.preview.toml' && configFile !== 'wrangler.indexing.toml') return;
  const path = resolve(WEB_DIR, configFile);
  if (!existsSync(path)) return;
  const content = readFileSync(path, 'utf8');
  const tables = content.split(/(?=^[ \t]*\[)/m).map((part) => part.trim());
  const queueName = (table) => table.match(/^\s*queue\s*=\s*["']([^"']+)["']/m)?.[1];
  const additions = [];
  for (const prefix of ['', 'env.production.']) {
    if (prefix && !content.includes('[env.production]')) continue;
    const producers = `[[${prefix}queues.producers]]`;
    const consumers = `[[${prefix}queues.consumers]]`;
    const bindings = tables.filter((table) => table.startsWith(producers)
      && /^\s*binding\s*=\s*["']PRIORITY_INDEXING_QUEUE["']/m.test(table));
    // The worker dispatches on the literal batch.queue before loading a user's grant.
    if (bindings.some((table) => queueName(table) !== PRIORITY_INDEXING_QUEUE)) {
      throw new Error(`${configFile} ${producers}: PRIORITY_INDEXING_QUEUE must target "${PRIORITY_INDEXING_QUEUE}"`);
    }
    if (!bindings.length) {
      additions.push(`${producers}\nbinding = "PRIORITY_INDEXING_QUEUE"\nqueue = "${PRIORITY_INDEXING_QUEUE}"`);
    }
    if (configFile !== 'wrangler.indexing.toml') continue;
    if (!tables.some((table) => table.startsWith(consumers) && queueName(table) === PRIORITY_INDEXING_QUEUE)) {
      additions.push(`${consumers}
queue = "${PRIORITY_INDEXING_QUEUE}"
max_batch_size = 10
max_batch_timeout = 1
max_retries = 3
max_concurrency = 1
dead_letter_queue = "${PRIORITY_INDEXING_QUEUE}-dlq"`);
    }
  }
  if (!additions.length) return;
  if (DRY_RUN) {
    logDryRun(`Would add priority indexing queue bindings to ${configFile}`);
    return;
  }
  writeFileSync(path, `${content.trimEnd()}\n\n${additions.join('\n\n')}\n`);
  logSuccess(`Added priority indexing queue bindings to ${configFile}`);
}

function ensureProductionWorkerName(configFile) {
  const expectedName = PRODUCTION_WORKER_NAMES[configFile];
  if (!expectedName) return { exists: false, updated: false };

  const configPath = resolve(WEB_DIR, configFile);
  if (!existsSync(configPath)) {
    return { exists: false, updated: false };
  }

  const lines = readFileSync(configPath, 'utf-8').split('\n');
  let inProduction = false;
  let productionStart = -1;
  let nameLineIndex = -1;

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (trimmed === '[env.production]') {
      inProduction = true;
      productionStart = i;
      continue;
    }

    if (inProduction && /^\[/.test(trimmed)) {
      break;
    }

    if (inProduction && /^name\s*=/.test(trimmed)) {
      nameLineIndex = i;
      break;
    }
  }

  if (productionStart === -1) {
    return { exists: true, updated: false };
  }

  if (nameLineIndex !== -1) {
    const current = lines[nameLineIndex].trim();
    if (current === `name = "${expectedName}"`) {
      return { exists: true, updated: false };
    }

    if (DRY_RUN) {
      logDryRun(`Would set env.production name in ${configFile} -> ${expectedName}`);
      return { exists: true, updated: true };
    }

    lines[nameLineIndex] = `name = "${expectedName}"`;
    writeFileSync(configPath, `${lines.join('\n')}\n`);
    return { exists: true, updated: true };
  }

  if (DRY_RUN) {
    logDryRun(`Would insert env.production name in ${configFile} -> ${expectedName}`);
    return { exists: true, updated: true };
  }

  lines.splice(productionStart + 1, 0, `name = "${expectedName}"`);
  writeFileSync(configPath, `${lines.join('\n')}\n`);
  return { exists: true, updated: true };
}

function ensureWorkerRuntimeSettings(configFile) {
  const configPath = resolve(WEB_DIR, configFile);
  if (!existsSync(configPath)) {
    return { exists: false, updated: false };
  }

  const originalContent = readFileSync(configPath, 'utf-8');
  let lines = originalContent.split('\n');

  let activeSection = '';
  lines = lines.filter((line) => {
    const trimmed = line.trim();
    if (trimmed.startsWith('[')) {
      activeSection = trimmed;
    }
    if (
      /^script_name\s*=\s*"skillscat-state(?:-production)?"$/.test(trimmed)
      && !/durable_objects\.bindings\]\]$/.test(activeSection)
    ) {
      return false;
    }
    return !/^workers_dev\s*=/.test(trimmed) && !/^preview_urls\s*=/.test(trimmed);
  });

  const withoutObservability = [];
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (trimmed === '[observability]') {
      i += 1;
      while (i < lines.length) {
        const current = lines[i].trim();
        if (current.startsWith('[')) {
          i -= 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    withoutObservability.push(lines[i]);
  }
  lines = withoutObservability;

  let anchorIndex = lines.findIndex((line) => /^\s*account_id\s*=/.test(line));
  if (anchorIndex === -1) {
    anchorIndex = lines.findIndex((line) => /^\s*compatibility_flags\s*=/.test(line));
  }
  if (anchorIndex === -1) {
    anchorIndex = lines.findIndex((line) => /^\s*compatibility_date\s*=/.test(line));
  }
  if (anchorIndex === -1) {
    anchorIndex = lines.findIndex((line) => /^\s*main\s*=/.test(line));
  }
  if (anchorIndex === -1) {
    anchorIndex = lines.findIndex((line) => /^\s*name\s*=/.test(line));
  }

  let insertAt = anchorIndex >= 0 ? anchorIndex + 1 : 0;
  if (insertAt === 0) {
    const firstSection = lines.findIndex((line) => line.trim().startsWith('['));
    insertAt = firstSection >= 0 ? firstSection : lines.length;
  }

  lines.splice(
    insertAt,
    0,
    '',
    'workers_dev = false',
    'preview_urls = false',
    '',
    '[observability]',
    'enabled = true',
    'head_sampling_rate = 1'
  );

  const nextContent = `${lines.join('\n').replace(/\n+$/g, '')}\n`;
  if (nextContent === originalContent) {
    return { exists: true, updated: false };
  }

  if (DRY_RUN) {
    logDryRun(`Would enforce workers_dev/preview_urls/observability in ${configFile}`);
    return { exists: true, updated: true };
  }

  writeFileSync(configPath, nextContent);
  return { exists: true, updated: true };
}

function setProductionPublicAppUrl(url) {
  const configPath = resolve(WEB_DIR, 'wrangler.preview.toml');
  if (!existsSync(configPath)) return { exists: false, updated: false };

  const lines = readFileSync(configPath, 'utf-8').split('\n');
  const escaped = url.replace(/"/g, '\\"');
  const expectedLine = `PUBLIC_APP_URL = "${escaped}"`;
  let inVarsBlock = false;
  let varsBlockStart = -1;
  let found = false;
  let updated = false;

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();

    if (trimmed === '[env.production.vars]') {
      inVarsBlock = true;
      varsBlockStart = i;
      continue;
    }

    if (inVarsBlock) {
      if (/^PUBLIC_APP_URL\s*=/.test(trimmed)) {
        found = true;
        if (lines[i] !== expectedLine) {
          lines[i] = expectedLine;
          updated = true;
        }
        break;
      }

      if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
        lines.splice(i, 0, expectedLine);
        found = true;
        updated = true;
        break;
      }
    }
  }

  if (!found && varsBlockStart >= 0) {
    lines.splice(varsBlockStart + 1, 0, expectedLine);
    found = true;
    updated = true;
  }

  if (!found) {
    lines.push('', '[env.production.vars]', expectedLine);
    updated = true;
  }

  if (!updated) return { exists: true, updated: false };

  if (DRY_RUN) {
    logDryRun(`Would set env.production PUBLIC_APP_URL in wrangler.preview.toml -> ${url}`);
    return { exists: true, updated };
  }

  writeFileSync(configPath, `${lines.join('\n').trim()}\n`);
  return { exists: true, updated };
}

function upsertTomlVarsEntries(configFile, blockHeader, entries) {
  const configPath = resolve(WEB_DIR, configFile);
  if (!existsSync(configPath)) return { exists: false, updated: false };

  const lines = readFileSync(configPath, 'utf-8').split('\n');
  const escapedEntries = Object.entries(entries).map(([key, value]) => [key, String(value).replace(/"/g, '\\"')]);

  let blockStart = -1;
  let blockEnd = lines.length;
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (trimmed === blockHeader) {
      blockStart = i;
      blockEnd = lines.length;
      for (let j = i + 1; j < lines.length; j += 1) {
        const nextTrimmed = lines[j].trim();
        if (nextTrimmed.startsWith('[') && nextTrimmed.endsWith(']')) {
          blockEnd = j;
          break;
        }
      }
      break;
    }
  }

  let updated = false;

  if (blockStart === -1) {
    lines.push('', blockHeader);
    for (const [key, escaped] of escapedEntries) {
      lines.push(`${key} = "${escaped}"`);
    }
    updated = true;
  } else {
    for (const [key, escaped] of escapedEntries) {
      const pattern = new RegExp(`^${key}\\s*=`);
      let keyLineIndex = -1;
      for (let i = blockStart + 1; i < blockEnd; i += 1) {
        if (pattern.test(lines[i].trim())) {
          keyLineIndex = i;
          break;
        }
      }

      const expectedLine = `${key} = "${escaped}"`;
      if (keyLineIndex !== -1) {
        if (lines[keyLineIndex] !== expectedLine) {
          lines[keyLineIndex] = expectedLine;
          updated = true;
        }
      } else {
        lines.splice(blockEnd, 0, expectedLine);
        blockEnd += 1;
        updated = true;
      }
    }
  }

  if (!updated) return { exists: true, updated: false };

  if (DRY_RUN) {
    logDryRun(`Would update ${blockHeader} vars in ${configFile}`);
    return { exists: true, updated: true };
  }

  writeFileSync(configPath, `${lines.join('\n').trim()}\n`);
  return { exists: true, updated: true };
}

function ensurePrecomputeWorkerEnvVars({
  productionAppUrl,
  includeProductionVars = true,
  includePreview = true,
  includeSearchPrecompute = true,
} = {}) {
  const results = [];

  if (includePreview) {
    results.push(
      upsertTomlVarsEntries('wrangler.preview.toml', '[vars]', {
        SITEMAP_REFRESH_MIN_INTERVAL_SECONDS: '3600',
        RECOMMEND_ALGO_VERSION: 'v2',
      }),
    );

    if (includeProductionVars) {
      results.push(
        upsertTomlVarsEntries('wrangler.preview.toml', '[env.production.vars]', {
          CACHE_VERSION: 'v2',
          SITEMAP_REFRESH_MIN_INTERVAL_SECONDS: '3600',
          RECOMMEND_ALGO_VERSION: 'v2',
        }),
      );
    }
  }

  if (includeSearchPrecompute) {
    results.push(
      upsertTomlVarsEntries('wrangler.search-precompute.toml', '[vars]', {
        APP_ORIGIN: 'http://localhost:3000',
        SITEMAP_REFRESH_ENABLED: '1',
        SITEMAP_FULL_REFRESH_HOUR_UTC: '3',
        SITEMAP_PREWARM_MAX_PATHS: '24',
        SITEMAP_PREWARM_TIME_BUDGET_MS: '8000',
        RECOMMEND_PRECOMPUTE_ENABLED: '1',
        RECOMMEND_PRECOMPUTE_MAX_PER_RUN: '500',
        RECOMMEND_PRECOMPUTE_TIME_BUDGET_MS: '25000',
        RECOMMEND_PRECOMPUTE_REQUEST_TIMEOUT_MS: '2500',
        RECOMMEND_MISSING_STATE_SCAN_LIMIT: '500',
        RECOMMEND_ALGO_VERSION: 'v2',
        SEARCH_PRECOMPUTE_ENABLED: '1',
        SEARCH_PRECOMPUTE_MAX_PER_RUN: '500',
        SEARCH_PRECOMPUTE_TIME_BUDGET_MS: '60000',
        SEARCH_PRECOMPUTE_ALGO_VERSION: 'v1',
      }),
    );
  }

  if (includeProductionVars && includeSearchPrecompute) {
    const precomputeProductionVars = {
      APP_ORIGIN: productionAppUrl || 'https://your-domain.com',
      SITEMAP_REFRESH_ENABLED: '1',
      SITEMAP_FULL_REFRESH_HOUR_UTC: '3',
      SITEMAP_PREWARM_MAX_PATHS: '24',
      SITEMAP_PREWARM_TIME_BUDGET_MS: '8000',
      RECOMMEND_PRECOMPUTE_ENABLED: '1',
      RECOMMEND_PRECOMPUTE_MAX_PER_RUN: '500',
      RECOMMEND_PRECOMPUTE_TIME_BUDGET_MS: '25000',
      RECOMMEND_PRECOMPUTE_REQUEST_TIMEOUT_MS: '2500',
      RECOMMEND_MISSING_STATE_SCAN_LIMIT: '500',
      RECOMMEND_ALGO_VERSION: 'v2',
      SEARCH_PRECOMPUTE_ENABLED: '1',
      SEARCH_PRECOMPUTE_MAX_PER_RUN: '500',
      SEARCH_PRECOMPUTE_TIME_BUDGET_MS: '60000',
      SEARCH_PRECOMPUTE_ALGO_VERSION: 'v1',
    };

    results.push(
      upsertTomlVarsEntries('wrangler.search-precompute.toml', '[env.production.vars]', precomputeProductionVars),
    );
  }

  return results;
}

function ensureRequestRateLimitEnvVars({
  includeProductionVars = true,
  includePreview = true,
} = {}) {
  const results = [];

  if (includePreview) {
    results.push(
      upsertTomlVarsEntries('wrangler.preview.toml', '[vars]', REQUEST_RATE_LIMIT_VARS),
    );

    if (includeProductionVars) {
      results.push(
        upsertTomlVarsEntries('wrangler.preview.toml', '[env.production.vars]', REQUEST_RATE_LIMIT_VARS),
      );
    }
  }

  return results;
}

function ensureIndexNowEnvVars({
  includeProductionVars = true,
  includePreview = true,
  includeIndexing = true,
  includeClassification = true,
} = {}) {
  const results = [];

  if (includePreview) {
    results.push(
      upsertTomlVarsEntries('wrangler.preview.toml', '[vars]', {
        INDEXNOW_ENABLED: '0',
      }),
    );

    if (includeProductionVars) {
      results.push(
        upsertTomlVarsEntries('wrangler.preview.toml', '[env.production.vars]', {
          INDEXNOW_ENABLED: '1',
        }),
      );
    }
  }

  if (includeIndexing) {
    results.push(
      upsertTomlVarsEntries('wrangler.indexing.toml', '[vars]', {
        INDEXNOW_ENABLED: '0',
      }),
    );

    if (includeProductionVars) {
      results.push(
        upsertTomlVarsEntries('wrangler.indexing.toml', '[env.production.vars]', {
          INDEXNOW_ENABLED: '1',
        }),
      );
    }
  }

  if (includeClassification) {
    results.push(
      upsertTomlVarsEntries('wrangler.classification.toml', '[vars]', {
        INDEXNOW_ENABLED: '0',
      }),
    );

    if (includeProductionVars) {
      results.push(
        upsertTomlVarsEntries('wrangler.classification.toml', '[env.production.vars]', {
          INDEXNOW_ENABLED: '1',
        }),
      );
    }
  }

  return results;
}

/**
 * 创建 .dev.vars 文件
 */
function createDevVars(vars, force = false) {
  const devVarsPath = resolve(WEB_DIR, '.dev.vars');

  if (existsSync(devVarsPath) && !force) {
    return { created: false, path: devVarsPath };
  }

  const content = Object.entries(vars)
    .map(([key, value]) => `${key}=${value}`)
    .join('\n');

  if (DRY_RUN) {
    logDryRun(`Would write ${devVarsPath}`);
    return { created: true, path: devVarsPath };
  }

  writeFileSync(devVarsPath, content + '\n');
  return { created: true, path: devVarsPath };
}

/**
 * 更新 wrangler.toml 中 D1 / KV 资源 ID
 * @param {string} configFile
 * @param {{ databaseId?: string, kvId?: string }} resourceIds
 * @param {{ replaceLocal?: boolean, replaceAny?: boolean, targetScope?: 'any' | 'top' | 'production' }} options
 */
function updateWranglerConfig(configFile, resourceIds, options = {}) {
  const { replaceLocal = false, replaceAny = false, targetScope = 'any' } = options;
  const configPath = resolve(WEB_DIR, configFile);

  if (!existsSync(configPath)) {
    return { exists: false, updated: false };
  }

  const lines = readFileSync(configPath, 'utf-8').split('\n');
  let currentBlock = '';
  let currentScope = 'top';
  let updated = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    // 跟踪当前 TOML block，避免误替换其他字段中的 id
    if (/^\[\[(?:env\.production\.)?d1_databases\]\]$/.test(trimmed)) {
      currentBlock = 'd1';
      currentScope = trimmed.includes('env.production.') ? 'production' : 'top';
      continue;
    }
    if (/^\[\[(?:env\.production\.)?kv_namespaces\]\]$/.test(trimmed)) {
      currentBlock = 'kv';
      currentScope = trimmed.includes('env.production.') ? 'production' : 'top';
      continue;
    }
    if (trimmed.startsWith('[[') || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
      currentBlock = '';
      currentScope = 'top';
    }

    const inTargetScope = targetScope === 'any' || targetScope === currentScope;
    if (!inTargetScope) {
      continue;
    }

    if (currentBlock === 'd1' && resourceIds.databaseId) {
      const match = line.match(/^(\s*database_id\s*=\s*")([^"]*)(".*)$/);
      if (match) {
        const currentValue = match[2];
        if (
          replaceAny ||
          currentValue === '<your-database-id>' ||
          currentValue === '<your-production-database-id>' ||
          (replaceLocal && currentValue === 'local')
        ) {
          lines[i] = `${match[1]}${resourceIds.databaseId}${match[3]}`;
          updated = true;
        }
      }
    }

    if (currentBlock === 'kv' && resourceIds.kvId) {
      const match = line.match(/^(\s*id\s*=\s*")([^"]*)(".*)$/);
      if (match) {
        const currentValue = match[2];
        if (
          replaceAny ||
          currentValue === '<your-kv-namespace-id>' ||
          currentValue === '<your-production-kv-namespace-id>' ||
          (replaceLocal && currentValue === 'local')
        ) {
          lines[i] = `${match[1]}${resourceIds.kvId}${match[3]}`;
          updated = true;
        }
      }
    }
  }

  if (updated) {
    if (DRY_RUN) {
      logDryRun(`Would update resource IDs in ${configFile}`);
    } else {
      writeFileSync(configPath, lines.join('\n'));
    }
  }
  return { exists: true, updated };
}

function updateWranglerAccountId(configFile, accountId) {
  const configPath = resolve(WEB_DIR, configFile);
  if (!existsSync(configPath)) {
    return { exists: false, updated: false };
  }

  const lines = readFileSync(configPath, 'utf-8').split('\n');
  let updated = false;
  let hasAccountLine = false;

  for (let i = 0; i < lines.length; i += 1) {
    if (/^\s*account_id\s*=/.test(lines[i])) {
      lines[i] = `account_id = "${accountId}"`;
      hasAccountLine = true;
      updated = true;
      break;
    }
  }

  if (!hasAccountLine) {
    let insertAt = lines.findIndex((line) => /^\s*compatibility_flags\s*=/.test(line));
    if (insertAt === -1) {
      insertAt = lines.findIndex((line) => /^\s*compatibility_date\s*=/.test(line));
    }

    if (insertAt === -1) {
      lines.unshift(`account_id = "${accountId}"`);
    } else {
      lines.splice(insertAt + 1, 0, `account_id = "${accountId}"`);
    }
    updated = true;
  }

  if (updated) {
    if (DRY_RUN) {
      logDryRun(`Would update account_id in ${configFile} -> ${accountId}`);
    } else {
      writeFileSync(configPath, `${lines.join('\n').trim()}\n`);
    }
  }

  return { exists: true, updated };
}

/**
 * 安全解析 JSON
 */
function safeParseJSON(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function findD1Database(name) {
  const result = runWrangler('d1 list --json', { silent: true, stdio: 'pipe' });
  if (!result.success) {
    return { success: false, error: result.error };
  }

  const databases = safeParseJSON(result.output);
  if (!Array.isArray(databases)) {
    return { success: false, error: 'Failed to parse d1 list --json output' };
  }

  const db = databases.find((item) => item?.name === name);
  return {
    success: true,
    exists: Boolean(db),
    id: db?.uuid ?? db?.id ?? null,
  };
}

function findKVNamespace(title) {
  const result = runWrangler('kv namespace list', { silent: true, stdio: 'pipe' });
  if (!result.success) {
    return { success: false, error: result.error };
  }

  const parsed = safeParseJSON(result.output);
  if (Array.isArray(parsed)) {
    const found = parsed.find((item) => item?.title === title);
    return { success: true, exists: Boolean(found), id: found?.id ?? null };
  }

  for (const line of result.output.split('\n')) {
    if (!line.includes(title)) continue;
    const idMatch = line.match(/([a-f0-9]{32}|[a-f0-9-]{36})/i);
    if (idMatch) {
      return { success: true, exists: true, id: idMatch[1] };
    }
  }

  return { success: true, exists: false, id: null };
}

function checkR2BucketExists(name) {
  const result = runWrangler('r2 bucket list', { silent: true, stdio: 'pipe' });
  if (!result.success) {
    return { success: false, error: result.error };
  }

  const exists = result.output
    .split('\n')
    .some((line) => line.trim() && line.includes(name));

  return { success: true, exists };
}

function checkQueueExists(name) {
  // A paginated list and substring matching confuse indexing with its priority
  // queue or DLQ. Ask Wrangler for the exact resource, preserving auth errors.
  const result = runWrangler(`queues info ${name}`, { silent: true, stdio: 'pipe' });
  if (!result.success) {
    if (result.error.includes(`Queue "${name}" does not exist`)) return { success: true, exists: false };
    return { success: false, error: result.error };
  }
  return { success: true, exists: true };
}

/**
 * 创建 Cloudflare D1 数据库 (存在则复用)
 */
async function createD1Database(name) {
  const existing = findD1Database(name);
  if (existing.success && existing.exists) {
    logInfo(`D1 database exists, reusing: ${name}`);
    return { success: true, id: existing.id, created: false };
  }
  if (!existing.success) {
    return { success: false, error: `Unable to check existing D1 databases: ${existing.error}` };
  }

  if (DRY_RUN) {
    logDryRun(`Would create D1 database: ${name}`);
    return { success: true, id: '<dry-run-database-id>', created: true };
  }

  logInfo(`Creating D1 database: ${name}`);
  const result = runWrangler(`d1 create ${name}`, { silent: true, stdio: 'pipe' });
  if (!result.success) {
    return { success: false, error: result.error };
  }

  let id = result.output?.match(/database_id\s*=\s*"([^"]+)"/)?.[1] ?? null;
  if (!id) {
    const refreshed = findD1Database(name);
    if (refreshed.success && refreshed.exists) {
      id = refreshed.id;
    }
  }

  if (!id) {
    return { success: false, error: `Created D1 database ${name} but failed to resolve database id` };
  }

  return { success: true, id, created: true };
}

/**
 * 创建 Cloudflare R2 bucket (存在则复用)
 */
async function createR2Bucket(name) {
  const existing = checkR2BucketExists(name);
  if (existing.success && existing.exists) {
    logInfo(`R2 bucket exists, reusing: ${name}`);
    return { success: true, name, created: false };
  }
  if (!existing.success) {
    return { success: false, error: `Unable to check existing R2 buckets: ${existing.error}` };
  }

  if (DRY_RUN) {
    logDryRun(`Would create R2 bucket: ${name}`);
    return { success: true, name, created: true };
  }

  logInfo(`Creating R2 bucket: ${name}`);
  const result = runWrangler(`r2 bucket create ${name}`, { silent: true, stdio: 'pipe' });
  if (!result.success) {
    return { success: false, error: result.error };
  }

  return { success: true, name, created: true };
}

/**
 * 创建 Cloudflare KV namespace (存在则复用)
 */
async function createKVNamespace(title) {
  const existing = findKVNamespace(title);
  if (existing.success && existing.exists) {
    logInfo(`KV namespace exists, reusing: ${title}`);
    return { success: true, id: existing.id, created: false };
  }
  if (!existing.success) {
    return { success: false, error: `Unable to check existing KV namespaces: ${existing.error}` };
  }

  if (DRY_RUN) {
    logDryRun(`Would create KV namespace: ${title}`);
    return { success: true, id: '<dry-run-kv-namespace-id>', created: true };
  }

  logInfo(`Creating KV namespace: ${title}`);
  const result = runWrangler(`kv namespace create "${title}"`, { silent: true, stdio: 'pipe' });
  if (!result.success) {
    return { success: false, error: result.error };
  }

  let id = result.output?.match(/id\s*=\s*"([^"]+)"/)?.[1] ?? null;
  if (!id) {
    const refreshed = findKVNamespace(title);
    if (refreshed.success && refreshed.exists) {
      id = refreshed.id;
    }
  }

  if (!id) {
    return { success: false, error: `Created KV namespace ${title} but failed to resolve namespace id` };
  }

  return { success: true, id, created: true };
}

/**
 * 创建 Cloudflare Queue (存在则复用)
 */
async function createQueue(name) {
  const existing = checkQueueExists(name);
  if (existing.success && existing.exists) {
    logInfo(`Queue exists, reusing: ${name}`);
    return { success: true, name, created: false };
  }
  if (!existing.success) {
    return { success: false, error: `Unable to check existing queues: ${existing.error}` };
  }

  if (DRY_RUN) {
    logDryRun(`Would create Queue: ${name}`);
    return { success: true, name, created: true };
  }

  logInfo(`Creating Queue: ${name}`);
  const result = runWrangler(`queues create ${name}`, { silent: true, stdio: 'pipe' });
  if (!result.success) {
    return { success: false, error: result.error };
  }

  return { success: true, name, created: true };
}

function parseSecretListOutput(output) {
  const parsed = safeParseJSON(output);
  if (!Array.isArray(parsed)) {
    return new Set();
  }

  return new Set(
    parsed
      .map((item) => item?.name || item?.key || item?.secret_name)
      .filter(Boolean),
  );
}

function listWorkerSecretNames(workerName, env = 'production') {
  const args = ['wrangler', 'secret', 'list', '--name', workerName, '--format', 'json'];
  if (env && !workerName.endsWith(`-${env}`)) {
    args.push('--env', env);
  }
  const result = spawnSync('npx', args, {
    cwd: WEB_DIR,
    encoding: 'utf-8',
    env: getWranglerEnv(),
  });

  const outputText = [result.stderr, result.stdout]
    .filter(Boolean)
    .join('\n')
    .trim();

  if (result.status === 0) {
    return { success: true, names: parseSecretListOutput(result.stdout || '[]') };
  }

  if (/does not exist|not found|code:\s*10007/i.test(outputText)) {
    return { success: true, names: new Set() };
  }

  return {
    success: false,
    error: outputText || `Exit code: ${result.status ?? 'unknown'}`,
  };
}

function readExistingProductionSecretNames(workers) {
  const result = new Map();

  for (const worker of workers) {
    const secrets = listWorkerSecretNames(worker.name, 'production');
    if (secrets.success) {
      result.set(worker.name, secrets.names);
      if (secrets.names.size > 0) {
        logInfo(`Existing secrets for ${worker.name}: ${Array.from(secrets.names).sort().join(', ')}`);
      }
      continue;
    }

    logWarning(`Could not list existing secrets for ${worker.name}: ${secrets.error}`);
    result.set(worker.name, null);
  }

  return result;
}

function workerHasSecret(secretNamesByWorker, workerName, secretName) {
  const names = secretNamesByWorker.get(workerName);
  if (names === null) return true;
  return Boolean(names?.has(secretName));
}

function anySelectedWorkerHasSecret(workers, secretNamesByWorker, secretName) {
  return workers.some((worker) => workerHasSecret(secretNamesByWorker, worker.name, secretName));
}

function workerNeedsSecretValue(worker, secretNamesByWorker, secretName) {
  const names = secretNamesByWorker.get(worker.name);
  if (names === null) return false;

  return (
    (worker.requiredSecrets.includes(secretName) || worker.optionalSecrets.includes(secretName))
    && !names?.has(secretName)
  );
}

function anySelectedWorkerNeedsSecretValue(workers, secretNamesByWorker, secretName) {
  return workers.some((worker) => workerNeedsSecretValue(worker, secretNamesByWorker, secretName));
}

/**
 * 设置 Cloudflare secret (生产环境)
 */
async function setSecret(workerName, secretName, secretValue, env = 'production') {
  const usesEnvFlag = Boolean(env && !workerName.endsWith(`-${env}`));
  if (DRY_RUN) {
    logDryRun(`Would set secret ${secretName} for ${workerName}${usesEnvFlag ? ` (env: ${env})` : ''}`);
    return { success: true };
  }

  logInfo(`Setting secret ${secretName} for ${workerName}`);
  const args = ['wrangler', 'secret', 'put', secretName, '--name', workerName];
  if (usesEnvFlag) {
    args.push('--env', env);
  }

  const result = spawnSync('npx', args, {
    cwd: WEB_DIR,
    encoding: 'utf-8',
    input: `${secretValue}\n`,
    env: getWranglerEnv(),
  });

  if (result.status === 0) {
    return { success: true };
  }

  const errorMessage = [result.stderr, result.stdout]
    .filter(Boolean)
    .join('\n')
    .trim() || `Exit code: ${result.status ?? 'unknown'}`;

  return { success: false, error: errorMessage };
}

function bootstrapStateWorker() {
  const args = ['exec', 'wrangler', 'deploy', '-c', 'wrangler.state.toml', '--env', 'production'];
  const display = `pnpm ${args.join(' ')}`;

  if (DRY_RUN) {
    logDryRun(`Would bootstrap Durable Object state worker: ${display}`);
    return { success: true };
  }

  logInfo(`Bootstrapping Durable Object state worker: ${display}`);
  const result = spawnSync('pnpm', args, {
    cwd: WEB_DIR,
    stdio: 'inherit',
    env: getWranglerEnv(),
  });

  if (result.status === 0) {
    return { success: true };
  }

  return {
    success: false,
    error: `Exit code: ${result.status ?? 'unknown'}`,
  };
}

async function maybeBootstrapStateWorker(rl, {
  needsStateBootstrap,
  skipStateBootstrap,
  bootstrapState,
}) {
  if (!needsStateBootstrap) {
    return false;
  }

  if (skipStateBootstrap) {
    logInfo('Skipped Durable Object state worker bootstrap (--skip-state-bootstrap)');
    logInfo('Before deploying web directly, run: pnpm deploy:worker:state');
    return true;
  }

  const shouldBootstrapState = DRY_RUN
    ? true
    : bootstrapState || await askYesNo(
      rl,
      'Bootstrap Durable Object state worker now? Required before deploying web/DO consumers',
    );

  if (shouldBootstrapState) {
    const stateBootstrapResult = bootstrapStateWorker();
    if (!stateBootstrapResult.success) {
      logError(`Failed to bootstrap Durable Object state worker: ${stateBootstrapResult.error}`);
      process.exit(1);
    }
    logSuccess('Durable Object state worker bootstrapped');
  } else {
    logInfo('Skipped Durable Object state worker bootstrap');
    logInfo('Before deploying web directly, run: pnpm deploy:worker:state');
  }

  return true;
}

/**
 * 主函数
 */
async function main() {
  const args = process.argv.slice(2);
  const localOnly = args.includes('--local');
  const isProduction = args.includes('--production');
  const force = args.includes('--force');
  const dryRun = args.includes('--dry-run');
  const bootstrapState = args.includes('--bootstrap-state');
  const skipStateBootstrap = args.includes('--skip-state-bootstrap');
  const selectedWorkerKeys = withStateWorkerDependency(resolveSelectedWorkers(args));
  const hasWorkerSelection = Array.isArray(selectedWorkerKeys) && selectedWorkerKeys.length > 0;
  const selectedConfigFiles = getSelectedConfigFiles(selectedWorkerKeys);
  const selectedProductionWorkers = getSelectedProductionWorkers(selectedConfigFiles, selectedWorkerKeys);
  const requiredResources = getRequiredResources(selectedWorkerKeys);
  const secretRequirements = getSecretRequirements(selectedWorkerKeys);
  const requiredSecretKeys = new Set(secretRequirements.required);
  const optionalSecretKeys = new Set(secretRequirements.optional);
  const needsSecretSetup = requiredSecretKeys.size > 0 || optionalSecretKeys.size > 0;
  const needsBetterAuthSecret = requiredSecretKeys.has('BETTER_AUTH_SECRET');
  const needsWorkerSecret = requiredSecretKeys.has('WORKER_SECRET');
  const needsGitHubClientId = requiredSecretKeys.has('GITHUB_CLIENT_ID');
  const needsGitHubClientSecret = requiredSecretKeys.has('GITHUB_CLIENT_SECRET');
  const needsGitHubToken = requiredSecretKeys.has('GITHUB_TOKEN');
  const needsOpenRouter = optionalSecretKeys.has('OPENROUTER_API_KEY');
  const needsTypeSafe = optionalSecretKeys.has('TYPESAFE_API_KEY');
  const needsVirusTotal = optionalSecretKeys.has('VIRUSTOTAL_API_KEY');
  const needsIndexNowKey = optionalSecretKeys.has('INDEXNOW_KEY');
  const includePreviewWorker = !hasWorkerSelection || selectedWorkerKeys.includes('preview');
  const includeIndexingWorker = !hasWorkerSelection || selectedWorkerKeys.includes('indexing');
  const includeClassificationWorker = !hasWorkerSelection || selectedWorkerKeys.includes('classification');
  const includeSearchPrecomputeWorker = !hasWorkerSelection || selectedWorkerKeys.includes('search-precompute');
  const needsProductionAppUrl = includePreviewWorker
    || includeSearchPrecomputeWorker
    || (needsIndexNowKey && includeIndexingWorker);
  const needsEnvInput = needsGitHubClientId
    || needsGitHubClientSecret
    || needsGitHubToken
    || needsOpenRouter
    || needsTypeSafe
    || needsVirusTotal
    || (isProduction && needsProductionAppUrl);
  const needsStateBootstrap = isProduction && (
    !hasWorkerSelection
    || selectedWorkerKeys.includes('state')
    || selectedWorkerKeys.some((key) => STATE_BINDING_REQUIRED_WORKERS.has(key))
  );
  DRY_RUN = dryRun;

  const modeTitle = isProduction ? '线上环境初始化' : '本地开发环境初始化';
  const modeLabel = dryRun ? `${modeTitle} (Dry Run)` : modeTitle;

  console.log(`
${colors.cyan}╔════════════════════════════════════════════════════════════╗
║                                                            ║
║   ${colors.bold}SkillsCat ${modeLabel}${colors.cyan}                    ║
║                                                            ║
╚════════════════════════════════════════════════════════════╝${colors.reset}
`);

  const rl = createReadline();

  try {
    if (DRY_RUN) {
      logDryRun('Running in preview mode. No create/write/secret operations will be executed.');
    }
    if (hasWorkerSelection) {
      logInfo(`Worker scope: ${selectedWorkerKeys.join(', ')}`);
    }

    // 生产模式: 先检查 Cloudflare 认证
    if (isProduction) {
      logStep('1/6', '检查 Cloudflare 认证');

      if (!checkWranglerCLI()) {
        logError('Wrangler CLI not found');
        logInfo('Please install wrangler: npm install -g wrangler');
        process.exit(1);
      }
      logSuccess('Wrangler CLI found');

      if (!checkCloudflareAuth()) {
        logWarning('Not logged in to Cloudflare');
        const shouldLogin = await askYesNo(rl, 'Do you want to login now?');
        if (shouldLogin) {
          console.log('\nOpening browser for Cloudflare login...\n');
          execSync('npx wrangler login', { stdio: 'inherit' });
        } else {
          logError('Cloudflare authentication required for production setup');
          process.exit(1);
        }
      }
      logSuccess('Cloudflare authenticated');

      logStep('2/6', '选择 Cloudflare Account');
      const accountResult = await selectCloudflareAccount(rl);
      if (!accountResult.success) {
        logError(`Failed to resolve Cloudflare account: ${accountResult.error}`);
        process.exit(1);
      }
      SELECTED_ACCOUNT_ID = accountResult.accountId;
      logSuccess(`Cloudflare Account: ${accountResult.accountName} (${accountResult.accountId})`);
    }

    // Step: 创建 Cloudflare 资源 (生产模式必须，本地模式可选)
    const resourceIds = {};

    if (isProduction) {
      logStep('3/6', '创建 Cloudflare 资源');
      const resourceErrors = [];
      logInfo('Will ensure required resources (check first, create only if missing):');
      if (requiredResources.needsD1) {
        logInfo('- D1: skillscat-db');
      }
      if (requiredResources.needsR2) {
        logInfo('- R2: skillscat-storage');
      }
      if (requiredResources.needsKV) {
        logInfo('- KV: skillscat-kv');
      }
      if (requiredResources.queueNames.length) {
        logInfo(`- Queues: ${requiredResources.queueNames.join(', ')}`);
      }

      if (requiredResources.needsD1) {
        const d1Result = await createD1Database('skillscat-db');
        if (d1Result.success && d1Result.id) {
          resourceIds.databaseId = d1Result.id;
          logSuccess(`D1 Database: ${d1Result.id}`);
        } else {
          const error = `Failed to create D1 database: ${d1Result.error || 'database id missing'}`;
          resourceErrors.push(error);
          logError(error);
        }
      }

      if (requiredResources.needsR2) {
        const r2Result = await createR2Bucket('skillscat-storage');
        if (r2Result.success) {
          logSuccess('R2 Bucket: skillscat-storage');
        } else {
          const error = `Failed to create R2 bucket: ${r2Result.error}`;
          resourceErrors.push(error);
          logError(error);
        }
      }

      if (requiredResources.needsKV) {
        const kvResult = await createKVNamespace('skillscat-kv');
        if (kvResult.success && kvResult.id) {
          resourceIds.kvId = kvResult.id;
          logSuccess(`KV Namespace: ${kvResult.id}`);
        } else {
          const error = `Failed to create KV namespace: ${kvResult.error || 'namespace id missing'}`;
          resourceErrors.push(error);
          logError(error);
        }
      }

      for (const queue of requiredResources.queueNames) {
        const queueResult = await createQueue(queue);
        if (queueResult.success) {
          logSuccess(`Queue: ${queue}`);
        } else {
          const error = `Failed to create queue ${queue}: ${queueResult.error}`;
          resourceErrors.push(error);
          logError(error);
        }
      }

      if (resourceErrors.length > 0) {
        logError('Production initialization aborted due to Cloudflare resource errors');
        process.exit(1);
      }
    }

    // Step: 复制 wrangler 配置文件
    logStep(isProduction ? '4/6' : '1/5', '复制 Wrangler 配置文件');

    const { copied, skipped } = copyWranglerConfigs(selectedConfigFiles, force);

    for (const file of copied) {
      logSuccess(`Created ${file}`);
    }
    for (const file of skipped) {
      logWarning(`Skipped ${file} (already exists, use --force to overwrite)`);
    }

    logInfo('Enforcing worker runtime settings (workers_dev=false, preview_urls=false, observability.enabled=true)...');
    for (const configFile of selectedConfigFiles) {
      const result = ensureWorkerRuntimeSettings(configFile);
      if (!result.exists) {
        logWarning(`Config file not found: ${configFile}`);
      } else if (result.updated) {
        logSuccess(`Updated runtime settings in ${configFile}`);
      }
    }

    const localPrecomputeEnvUpdates = ensurePrecomputeWorkerEnvVars({
      includeProductionVars: false,
      includePreview: includePreviewWorker,
      includeSearchPrecompute: includeSearchPrecomputeWorker,
    });
    const localPrecomputeVarsUpdated = localPrecomputeEnvUpdates.some((result) => result.exists && result.updated);
    if (localPrecomputeVarsUpdated) {
      logSuccess('Updated local wrangler vars for search/recommend precompute defaults');
    }

    const localIndexNowEnvUpdates = ensureIndexNowEnvVars({
      includeProductionVars: false,
      includePreview: includePreviewWorker,
      includeIndexing: includeIndexingWorker,
      includeClassification: includeClassificationWorker,
    });
    const localIndexNowVarsUpdated = localIndexNowEnvUpdates.some((result) => result.exists && result.updated);
    if (localIndexNowVarsUpdated) {
      logSuccess('Updated local wrangler vars for IndexNow defaults');
    }

    const localRateLimitEnvUpdates = ensureRequestRateLimitEnvVars({
      includeProductionVars: false,
      includePreview: includePreviewWorker,
    });
    const localRateLimitVarsUpdated = localRateLimitEnvUpdates.some((result) => result.exists && result.updated);
    if (localRateLimitVarsUpdated) {
      logSuccess('Updated local wrangler vars for request rate limit defaults');
    }

    if (isProduction) {
      logInfo('Ensuring [env.production] exists in all wrangler config files...');
      for (const configFile of selectedConfigFiles) {
        const result = ensureProductionEnvSection(configFile);
        if (!result.exists) {
          logWarning(`Config file not found: ${configFile}`);
        } else if (result.added) {
          logSuccess(`Added env.production to ${configFile}`);
        }
      }

      logInfo('Ensuring env.production worker names use *-production...');
      for (const configFile of selectedConfigFiles) {
        const result = ensureProductionWorkerName(configFile);
        if (!result.exists) {
          logWarning(`Config file not found: ${configFile}`);
        } else if (result.updated) {
          logSuccess(`Updated env.production name in ${configFile}`);
        }
      }

      if (SELECTED_ACCOUNT_ID) {
        logInfo('Writing account_id to wrangler config files...');
        for (const configFile of selectedConfigFiles) {
          const result = updateWranglerAccountId(configFile, SELECTED_ACCOUNT_ID);
          if (result.exists && result.updated) {
            logSuccess(`Updated account_id in ${configFile}`);
          }
        }
      }
    }

    for (const configFile of selectedConfigFiles) ensurePriorityQueueBindings(configFile);

    // 生产模式: 更新 env.production 中的资源 ID
    if (isProduction && (resourceIds.databaseId || resourceIds.kvId)) {
      logInfo('Updating wrangler config files with resource IDs...');

      for (const configFile of selectedConfigFiles) {
        const result = updateWranglerConfig(configFile, resourceIds, {
          replaceAny: true,
          targetScope: 'production',
        });
        if (!result.exists) {
          logWarning(`Config file not found: ${configFile}`);
        } else if (result.updated) {
          logSuccess(`Updated ${configFile}`);
        } else {
          logWarning(`No resource IDs updated in ${configFile}`);
        }
      }
    }

    const existingVars = readExistingDevVars();
    const existingProductionAppUrl = isProduction ? getExistingProductionAppUrl() : '';
    let existingProductionSecretNames = new Map();

    if (isProduction && needsSecretSetup && selectedProductionWorkers.length > 0) {
      logInfo('Checking existing Cloudflare Worker secrets so init only fills missing values...');
      existingProductionSecretNames = readExistingProductionSecretNames(selectedProductionWorkers);
    }

    const needsBetterAuthSecretValue = needsBetterAuthSecret
      && !existingVars.BETTER_AUTH_SECRET
      && (!isProduction || anySelectedWorkerNeedsSecretValue(
        selectedProductionWorkers,
        existingProductionSecretNames,
        'BETTER_AUTH_SECRET',
      ));
    const needsWorkerSecretValue = needsWorkerSecret
      && !existingVars.WORKER_SECRET
      && (!isProduction || anySelectedWorkerNeedsSecretValue(
        selectedProductionWorkers,
        existingProductionSecretNames,
        'WORKER_SECRET',
      ));

    // Step: 生成 secrets（按需）
    let betterAuthSecret = '';
    let workerSecret = '';
    if (needsBetterAuthSecretValue || needsWorkerSecretValue) {
      logStep(isProduction ? '5/6' : '2/5', '生成随机 Secrets');
      if (needsBetterAuthSecretValue) {
        betterAuthSecret = generateSecret(32);
        logSuccess('Generated BETTER_AUTH_SECRET');
      }
      if (needsWorkerSecretValue) {
        workerSecret = generateSecret(32);
        logSuccess('Generated WORKER_SECRET');
      }
    } else {
      logStep(isProduction ? '5/6' : '2/5', '生成随机 Secrets');
      logInfo('Skipped (configured secrets already exist or selected workers do not require generated secrets)');
    }

    // Step: 环境变量与 secrets（按需）
    logStep(isProduction ? '5/6' : '3/5', '配置环境变量');

    let githubClientId = '';
    let githubClientSecret = '';
    let githubToken = '';
    let openrouterApiKey = '';
    let typesafeApiKey = '';
    let virusTotalApiKey = '';
    let indexNowKey = '';
    let productionAppUrl = '';
    let stateBootstrapHandled = false;

    if (!needsEnvInput && !needsSecretSetup) {
      logInfo('Skipped (selected workers do not require env vars or secrets)');
    } else {
      const lines = [];
      if (needsGitHubClientId || needsGitHubClientSecret) {
        lines.push('- GitHub OAuth: https://github.com/settings/developers');
        lines.push(`  Authorization callback URL: ${(isProduction && needsProductionAppUrl) ? (existingProductionAppUrl || 'https://your-domain.com') : 'http://localhost:5173'}/api/auth/callback/github`);
      }
      if (needsGitHubToken) {
        lines.push('- GitHub Token(s): https://github.com/settings/tokens (需要 public_repo 权限；支持单个 GITHUB_TOKEN 或逗号分隔 / JSON 数组格式的 GITHUB_TOKENS)');
      }
      if (needsOpenRouter) {
        lines.push('- OpenRouter: https://openrouter.ai/keys (可选，用于 AI 分类/安全分析)');
      }
      if (needsTypeSafe) {
        lines.push('- TypeSafe: https://console.typesafe.ai (可选，Jev 分类/常规安全打标)');
      }
      if (needsVirusTotal) {
        lines.push('- VirusTotal: https://www.virustotal.com/gui/join-us (可选，public API 需要 API Key)');
      }
      if (lines.length > 0) {
        console.log(`\n${colors.gray}以下变量需要手动配置:\n${lines.join('\n')}${colors.reset}\n`);
      }

      if (needsIndexNowKey) {
        const indexNowExistsInCloudflare = isProduction
          && anySelectedWorkerHasSecret(selectedProductionWorkers, existingProductionSecretNames, 'INDEXNOW_KEY');
        const indexNowMissingInCloudflare = isProduction
          && anySelectedWorkerNeedsSecretValue(selectedProductionWorkers, existingProductionSecretNames, 'INDEXNOW_KEY');

        if (existingVars.INDEXNOW_KEY) {
          indexNowKey = existingVars.INDEXNOW_KEY;
          logInfo('Using existing INDEXNOW_KEY from .dev.vars');
        } else if (indexNowExistsInCloudflare && !indexNowMissingInCloudflare) {
          logInfo('Preserving existing Cloudflare INDEXNOW_KEY secrets');
        } else if (indexNowExistsInCloudflare && indexNowMissingInCloudflare) {
          if (DRY_RUN) {
            logDryRun('Existing INDEXNOW_KEY is already configured on at least one worker; missing workers will not be assigned a generated replacement.');
          } else {
            indexNowKey = await ask(
              rl,
              'Existing INDEXNOW_KEY value for workers missing it (leave empty to skip)',
              '',
            );
            if (!indexNowKey) {
              logWarning('Some workers are missing INDEXNOW_KEY; skipped to avoid replacing the existing configured key.');
            }
          }
        } else {
          indexNowKey = generateIndexNowKey();
          logSuccess('Generated INDEXNOW_KEY');
        }
      }

      if (DRY_RUN) {
        logDryRun('Skipping interactive env/secrets prompts; using existing values or placeholders.');
        if (needsGitHubClientId) {
          githubClientId = existingVars.GITHUB_CLIENT_ID || '<dry-run-github-client-id>';
        }
        if (needsGitHubClientSecret) {
          githubClientSecret = existingVars.GITHUB_CLIENT_SECRET || '<dry-run-github-client-secret>';
        }
        if (needsGitHubToken) {
          githubToken = getConfiguredGitHubTokenValue(existingVars) || '<dry-run-github-token>';
        }
        if (needsOpenRouter) {
          openrouterApiKey = existingVars.OPENROUTER_API_KEY || '';
        }
        if (needsTypeSafe) {
          typesafeApiKey = existingVars.TYPESAFE_API_KEY || '';
        }
        if (needsVirusTotal) {
          virusTotalApiKey = existingVars.VIRUSTOTAL_API_KEY || '';
        }
        productionAppUrl = (isProduction && needsProductionAppUrl)
          ? (existingProductionAppUrl || 'https://your-domain.com')
          : '';
        if (isProduction && needsProductionAppUrl && existingProductionAppUrl) {
          logInfo(`Using existing env.production PUBLIC_APP_URL -> ${productionAppUrl}`);
        }
      } else {
        if (needsGitHubClientId) {
          githubClientId = existingVars.GITHUB_CLIENT_ID || await ask(rl, 'GitHub Client ID', '');
        }
        if (needsGitHubClientSecret) {
          githubClientSecret = existingVars.GITHUB_CLIENT_SECRET || await ask(rl, 'GitHub Client Secret', '');
        }
        if (needsGitHubToken) {
          githubToken = getConfiguredGitHubTokenValue(existingVars)
            || await ask(rl, 'GitHub Personal Access Token(s) (single token, comma-separated, or JSON array)', '');
        }
        if (needsOpenRouter) {
          openrouterApiKey = existingVars.OPENROUTER_API_KEY || await ask(rl, 'OpenRouter API Key (可选，DeepSeek 模型)', '');
        }
        if (needsTypeSafe) {
          typesafeApiKey = existingVars.TYPESAFE_API_KEY || await ask(rl, 'TypeSafe API Key (可选，Jev 打标模型)', '');
        }
        if (needsVirusTotal) {
          virusTotalApiKey = existingVars.VIRUSTOTAL_API_KEY || await ask(rl, 'VirusTotal API Key (可选，public API)', '');
        }
        if (isProduction && needsProductionAppUrl) {
          if (existingProductionAppUrl) {
            productionAppUrl = existingProductionAppUrl;
            logInfo(`Using existing env.production PUBLIC_APP_URL -> ${productionAppUrl}`);
          } else {
            productionAppUrl = await ask(rl, 'Production PUBLIC_APP_URL', 'https://your-domain.com');
          }
        }
      }

      if (isProduction) {
        if (includePreviewWorker && needsProductionAppUrl) {
          const appUrlUpdate = setProductionPublicAppUrl(productionAppUrl);
          if (appUrlUpdate.exists && appUrlUpdate.updated) {
            logSuccess(`Updated env.production PUBLIC_APP_URL -> ${productionAppUrl}`);
          }
        }

        const previewEnvUpdates = ensurePrecomputeWorkerEnvVars({
          productionAppUrl,
          includePreview: includePreviewWorker,
          includeSearchPrecompute: false,
        });
        const precomputeWorkerEnvUpdates = ensurePrecomputeWorkerEnvVars({
          productionAppUrl,
          includePreview: false,
          includeSearchPrecompute: includeSearchPrecomputeWorker,
        });
        const indexNowEnvUpdates = ensureIndexNowEnvVars({
          productionAppUrl,
          includePreview: includePreviewWorker,
          includeIndexing: includeIndexingWorker,
          includeClassification: includeClassificationWorker,
        });
        const rateLimitEnvUpdates = ensureRequestRateLimitEnvVars({
          includePreview: includePreviewWorker,
        });
        const previewRecommendVarsUpdated = previewEnvUpdates.some((result) => result.exists && result.updated);
        const precomputeWorkerVarsUpdated = precomputeWorkerEnvUpdates.some((result) => result.exists && result.updated);
        const indexNowVarsUpdated = indexNowEnvUpdates.some((result) => result.exists && result.updated);
        const rateLimitVarsUpdated = rateLimitEnvUpdates.some((result) => result.exists && result.updated);
        if (previewRecommendVarsUpdated) {
          logSuccess('Updated preview worker recommend env vars');
        }
        if (precomputeWorkerVarsUpdated) {
          logSuccess('Updated search-precompute worker env vars');
        }
        if (indexNowVarsUpdated) {
          logSuccess('Updated preview/indexing IndexNow env vars');
        }
        if (rateLimitVarsUpdated) {
          logSuccess('Updated preview worker request rate limit env vars');
        }

        if (needsSecretSetup && selectedProductionWorkers.length > 0) {
          const shouldSetSecrets = DRY_RUN
            ? true
            : await askYesNo(rl, 'Set secrets to Cloudflare Workers now?');

          if (shouldSetSecrets) {
            if (DRY_RUN) {
              logDryRun(`Simulating Cloudflare secret writes to ${selectedProductionWorkers.length} worker(s).`);
            }

            const secretErrors = [];
            for (const worker of selectedProductionWorkers) {
              logInfo(`Setting secrets for ${worker.name}...`);
              const workerRequiredSecrets = new Set(worker.requiredSecrets);
              const workerOptionalSecrets = new Set(worker.optionalSecrets);
              const existingWorkerSecrets = existingProductionSecretNames.get(worker.name);
              if (existingWorkerSecrets === null) {
                logWarning(`Skipped secret writes for ${worker.name}; existing secrets could not be listed safely`);
                continue;
              }
              const knownWorkerSecrets = existingWorkerSecrets || new Set();
              const secrets = {};

              if (workerRequiredSecrets.has('BETTER_AUTH_SECRET')) {
                secrets.BETTER_AUTH_SECRET = existingVars.BETTER_AUTH_SECRET || betterAuthSecret;
              }
              if (workerRequiredSecrets.has('WORKER_SECRET')) {
                secrets.WORKER_SECRET = existingVars.WORKER_SECRET || workerSecret;
              }
              if (workerRequiredSecrets.has('GITHUB_CLIENT_ID') && githubClientId) {
                secrets.GITHUB_CLIENT_ID = githubClientId;
              }
              if (workerRequiredSecrets.has('GITHUB_CLIENT_SECRET') && githubClientSecret) {
                secrets.GITHUB_CLIENT_SECRET = githubClientSecret;
              }
              if (workerRequiredSecrets.has('GITHUB_TOKEN') && githubToken) {
                secrets[shouldUseGitHubTokensKey(githubToken, existingVars) ? 'GITHUB_TOKENS' : 'GITHUB_TOKEN'] = githubToken;
              }
              if (workerOptionalSecrets.has('OPENROUTER_API_KEY') && openrouterApiKey) {
                secrets.OPENROUTER_API_KEY = openrouterApiKey;
              }
              if (workerOptionalSecrets.has('TYPESAFE_API_KEY') && typesafeApiKey) {
                secrets.TYPESAFE_API_KEY = typesafeApiKey;
              }
              if (workerOptionalSecrets.has('VIRUSTOTAL_API_KEY') && virusTotalApiKey) {
                secrets.VIRUSTOTAL_API_KEY = virusTotalApiKey;
              }
              if (workerOptionalSecrets.has('ONFIRE_PRODUCT_API_KEY') && existingVars.ONFIRE_PRODUCT_API_KEY) {
                secrets.ONFIRE_PRODUCT_API_KEY = existingVars.ONFIRE_PRODUCT_API_KEY;
              }
              if (workerOptionalSecrets.has('INDEXNOW_KEY') && indexNowKey) {
                secrets.INDEXNOW_KEY = indexNowKey;
              }

              for (const [name, value] of Object.entries(secrets)) {
                if (knownWorkerSecrets.has(name)) {
                  logInfo(`Preserving existing ${name} for ${worker.name}`);
                  continue;
                }
                if (!value) {
                  logWarning(`Skipped ${name} for ${worker.name}; no value available and existing secret was not found`);
                  continue;
                }
                const result = await setSecret(worker.name, name, value, 'production');
                if (!result.success) {
                  const error = `Failed to set ${name} for ${worker.name}: ${result.error}`;
                  secretErrors.push(error);
                  logError(error);
                }
              }
            }

            if (secretErrors.length > 0) {
              logError('Production initialization aborted due to secret configuration errors');
              process.exit(1);
            }

            logSuccess('Secrets configured');
          } else {
            logInfo('Skipped secrets configuration');
            logInfo('You can set secrets later using: npx wrangler secret put <SECRET_NAME> --name <PRODUCTION_WORKER_NAME>');
          }
        } else {
          logInfo('Skipped secrets configuration (selected workers do not require secrets)');
        }

        stateBootstrapHandled = await maybeBootstrapStateWorker(rl, {
          needsStateBootstrap,
          skipStateBootstrap,
          bootstrapState,
        });
      } else if (needsSecretSetup) {
        const devVars = {};
        // Keep opt-in support settings when regenerating local configuration.
        for (const key of ['ONFIRE_PORTAL_ORIGIN', 'ONFIRE_PRODUCT_API_KEY', 'ONFIRE_SUPPORT_TYPE_ID', 'ONFIRE_TURNSTILE_SITE_KEY']) {
          if (existingVars[key]) devVars[key] = existingVars[key];
        }
        if (needsBetterAuthSecret) {
          devVars.BETTER_AUTH_SECRET = existingVars.BETTER_AUTH_SECRET || betterAuthSecret;
        }
        if (needsWorkerSecret) {
          devVars.WORKER_SECRET = existingVars.WORKER_SECRET || workerSecret;
        }
        if (needsGitHubClientId) {
          devVars.GITHUB_CLIENT_ID = githubClientId || 'your-github-client-id';
        }
        if (needsGitHubClientSecret) {
          devVars.GITHUB_CLIENT_SECRET = githubClientSecret || 'your-github-client-secret';
        }
        if (needsGitHubToken) {
          devVars[shouldUseGitHubTokensKey(githubToken, existingVars) ? 'GITHUB_TOKENS' : 'GITHUB_TOKEN'] = normalizeGitHubTokenValueForDevVars(githubToken || 'your-github-token');
        }
        if (needsOpenRouter) {
          devVars.OPENROUTER_API_KEY = openrouterApiKey || '';
        }
        if (needsTypeSafe) {
          devVars.TYPESAFE_API_KEY = typesafeApiKey || '';
        }
        if (needsVirusTotal) {
          devVars.VIRUSTOTAL_API_KEY = virusTotalApiKey || '';
        }
        if (needsIndexNowKey) {
          devVars.INDEXNOW_KEY = indexNowKey || '';
        }

        const devVarsResult = createDevVars(devVars, force);
        if (devVarsResult.created) {
          logSuccess('.dev.vars updated for selected workers');
        } else {
          logWarning('.dev.vars already exists (use --force to overwrite)');
        }
      } else {
        logInfo('Skipped .dev.vars update (selected workers do not require secrets)');
      }
    }

    if (isProduction && needsStateBootstrap && !stateBootstrapHandled) {
      await maybeBootstrapStateWorker(rl, {
        needsStateBootstrap,
        skipStateBootstrap,
        bootstrapState,
      });
    }

    // 本地模式: 可选创建 Cloudflare 资源
    if (!isProduction && !localOnly) {
      logStep('4/5', '创建 Cloudflare 资源 (可选)');

      if (DRY_RUN) {
        logDryRun('Skipping optional Cloudflare resource creation flow in local mode.');
      } else {
        // 检查 wrangler CLI
        if (!checkWranglerCLI()) {
          logWarning('Wrangler CLI not found, skipping Cloudflare resource creation');
          logInfo('Run "npx wrangler login" to authenticate');
        } else if (!checkCloudflareAuth()) {
          logWarning('Not logged in to Cloudflare');
          const shouldLogin = await askYesNo(rl, 'Do you want to login now?');
          if (shouldLogin) {
            console.log('\nOpening browser for Cloudflare login...\n');
            execSync('npx wrangler login', { stdio: 'inherit' });
          } else {
            logInfo('Skipping Cloudflare resource creation');
          }
        }

        if (checkCloudflareAuth()) {
          const shouldCreate = await askYesNo(rl, 'Create Cloudflare resources (D1, R2, KV, Queues)?');

          if (shouldCreate) {
            if (requiredResources.needsD1) {
              const d1Result = await createD1Database('skillscat-db');
              if (d1Result.success && d1Result.id) {
                resourceIds.databaseId = d1Result.id;
                logSuccess(`D1 Database created: ${d1Result.id}`);
              } else {
                logError(`Failed to create D1 database: ${d1Result.error}`);
              }
            }

            if (requiredResources.needsR2) {
              const r2Result = await createR2Bucket('skillscat-storage');
              if (r2Result.success) {
                logSuccess('R2 Bucket created: skillscat-storage');
              } else {
                logError(`Failed to create R2 bucket: ${r2Result.error}`);
              }
            }

            if (requiredResources.needsKV) {
              const kvResult = await createKVNamespace('skillscat-kv');
              if (kvResult.success && kvResult.id) {
                resourceIds.kvId = kvResult.id;
                logSuccess(`KV Namespace created: ${kvResult.id}`);
              } else {
                logError(`Failed to create KV namespace: ${kvResult.error}`);
              }
            }

            for (const queue of requiredResources.queueNames) {
              const queueResult = await createQueue(queue);
              if (queueResult.success) {
                logSuccess(`Queue: ${queue}`);
              } else {
                logError(`Failed to create queue ${queue}: ${queueResult.error}`);
              }
            }

            // 更新 wrangler 配置文件
            if (resourceIds.databaseId || resourceIds.kvId) {
              logInfo('Updating wrangler config files...');

              for (const configFile of selectedConfigFiles) {
                const result = updateWranglerConfig(configFile, resourceIds, {
                  replaceLocal: true,
                  targetScope: 'top',
                });
                if (result.exists && result.updated) {
                  logSuccess(`Updated ${configFile}`);
                }
              }
            }
          } else {
            logInfo('Skipped Cloudflare resource creation');
          }
        }
      }
    } else if (localOnly) {
      logStep('4/5', '创建 Cloudflare 资源');
      logInfo('Skipped (--local mode)');
    }

    // Step: 完成
    logStep(isProduction ? '6/6' : '5/5', '初始化完成');

    if (isProduction) {
      console.log(`
${colors.green}╔════════════════════════════════════════════════════════════╗
║                                                            ║
║   ${colors.bold}线上环境初始化完成!${colors.green}                                  ║
║                                                            ║
╚════════════════════════════════════════════════════════════╝${colors.reset}

${colors.bold}资源 ID:${colors.reset}
  Database ID: ${colors.cyan}${resourceIds.databaseId || 'N/A'}${colors.reset}
  KV ID: ${colors.cyan}${resourceIds.kvId || 'N/A'}${colors.reset}

${colors.bold}下一步:${colors.reset}

1. 检查 ${colors.cyan}apps/web/wrangler.*.toml${colors.reset} 文件中的配置
2. 运行 ${colors.cyan}pnpm db:migrate:prod${colors.reset} 执行数据库迁移
3. 运行 ${colors.cyan}pnpm deploy:all --no-bump --no-tag --yes${colors.reset} 部署 workers + web
   ${colors.gray}脚本会先部署 state worker，确保 Durable Object binding owner 已存在${colors.reset}
4. 如只部署主服务，运行 ${colors.cyan}pnpm run deploy -- --no-bump --no-tag --yes${colors.reset}

${colors.gray}本地开发环境配置请运行: pnpm init:project${colors.reset}
${colors.gray}更多信息请查看 CLAUDE.md${colors.reset}
`);
    } else {
      console.log(`
${colors.green}╔════════════════════════════════════════════════════════════╗
║                                                            ║
║   ${colors.bold}本地开发环境初始化完成!${colors.green}                              ║
║                                                            ║
╚════════════════════════════════════════════════════════════╝${colors.reset}

${colors.bold}下一步:${colors.reset}

1. 检查并完善 ${colors.cyan}apps/web/.dev.vars${colors.reset} 中的配置
2. 检查 ${colors.cyan}apps/web/wrangler.*.toml${colors.reset} 文件中的资源 ID
3. 运行 ${colors.cyan}pnpm install${colors.reset} 安装依赖
4. 运行 ${colors.cyan}pnpm dev${colors.reset} 启动开发服务器

${colors.gray}线上环境配置请运行: pnpm init:project --production${colors.reset}
${colors.gray}更多信息请查看 CLAUDE.md${colors.reset}
`);
    }
  } finally {
    rl.close();
  }
}

main().catch((error) => {
  console.error(`${colors.red}Error:${colors.reset}`, error.message);
  process.exit(1);
});
