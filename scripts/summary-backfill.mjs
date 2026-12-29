#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { sanitizeSummary } from '../apps/web/src/lib/seo/summary.ts';
import { LEGACY_MARKDOWN_HASH_SQL } from '../apps/web/src/lib/server/skill/markdown-hash.ts';
import {
  getOpenRouterProviderRouting,
  isOpenRouterFreeModel,
  normalizeOpenRouterModelId,
  OPENROUTER_FREE_ROUTER_MODEL as DEFAULT_MODEL,
  OpenRouterApiError,
  readOpenRouterChat,
  shortOutputOptions,
} from '../apps/web/workers/shared/ai/openrouter.ts';
import { TIER_CONFIG } from '../apps/web/workers/shared/types/trending.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(__dirname, '..');
const WEB_DIR = resolve(ROOT_DIR, 'apps/web');

const OPENROUTER_API_URL = 'https://openrouter.ai/api/v1/chat/completions';
const SUMMARY_SKILL_MD_EXCERPT_CHARS = 2000;
const SUMMARY_MAX_OUTPUT_TOKENS = 220;
const SOURCE_REVISION = 'COALESCE(content_hash, commit_sha, CAST(indexed_at AS TEXT))';
const ELIGIBLE = `visibility = 'public' AND github_hidden_visibility IS NULL
  AND (summary IS NULL OR summary = '') AND readme IS NOT NULL AND readme != ''`;

const DEFAULTS = {
  dbName: 'skillscat-db',
  configPath: resolve(WEB_DIR, 'wrangler.preview.toml'),
  envName: null,
  local: true,
  dryRun: false,
  scanBatchSize: 100,
  applyBatchSize: 50,
  limit: 0,
  model: DEFAULT_MODEL,
  requestDelayMs: 250,
  verbose: false,
};

function printHelp() {
  console.log(`
Backfill AI-generated functional summaries for existing skills.

Reads public, visible skills whose summary is empty and whose SKILL.md text
is stored in D1. Calls OpenRouter and writes the result to skills.summary.

Cache note: skill detail HTML/API caches use short TTLs (5 min / 300 s), so
backfilled summaries appear without an explicit purge. Skills classified after
this script runs get their summary (and an explicit cache invalidation) from
the classification worker instead.

Requires OPENROUTER_API_KEY in the environment (same key the workers use).

Usage:
  node scripts/summary-backfill.mjs [options]

Options:
  --db <name>             D1 database name (default: skillscat-db)
  --config <path>         Wrangler config path (default: apps/web/wrangler.preview.toml)
  --env <name>            Wrangler environment name (example: production)
  --local                 Run against local D1 (default)
  --remote                Run against remote D1
  --dry-run               Skip writes. Still calls OpenRouter and may incur charges.
  --scan-batch <n>        Skills fetched per scan query (default: 100)
  --apply-batch <n>       Summaries written per SQL batch (default: 50)
  --limit <n>             Stop after scanning n skills
  --model <id>            OpenRouter model (default: ${DEFAULT_MODEL}). Paid models incur charges.
                          Paid models only process non-archived skills in the hot tier
                          or with at least ${TIER_CONFIG.hot.minStars} stars.
  --request-delay <ms>    Delay between AI calls (default: 250)
  --verbose               Print per-skill details
  -h, --help              Show this help

Examples:
  OPENROUTER_API_KEY=... pnpm summary:backfill -- --dry-run --limit 10
  OPENROUTER_API_KEY=... pnpm summary:backfill -- --remote --apply-batch 25
`.trim());
}

function takeArgValue(argv, index, flagName) {
  const value = argv[index + 1];
  if (!value || value.startsWith('-')) {
    throw new Error(`${flagName} requires a value`);
  }
  return value;
}

function parsePositiveInt(raw, flagName) {
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${flagName} must be a positive integer, got: ${raw}`);
  }
  return parsed;
}

function parseNonNegativeInt(raw, flagName) {
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`${flagName} must be a non-negative integer, got: ${raw}`);
  }
  return parsed;
}

function parseArgs(argv) {
  const options = { ...DEFAULTS };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--') continue;

    switch (arg) {
      case '-h':
      case '--help':
        options.help = true;
        break;
      case '--db':
        options.dbName = takeArgValue(argv, index, arg);
        index += 1;
        break;
      case '--config':
        options.configPath = resolve(process.cwd(), takeArgValue(argv, index, arg));
        index += 1;
        break;
      case '--env':
        options.envName = takeArgValue(argv, index, arg);
        index += 1;
        break;
      case '--local':
        options.local = true;
        break;
      case '--remote':
        options.local = false;
        break;
      case '--dry-run':
        options.dryRun = true;
        break;
      case '--scan-batch':
        options.scanBatchSize = parsePositiveInt(takeArgValue(argv, index, arg), arg);
        index += 1;
        break;
      case '--apply-batch':
        options.applyBatchSize = parsePositiveInt(takeArgValue(argv, index, arg), arg);
        index += 1;
        break;
      case '--limit':
        options.limit = parsePositiveInt(takeArgValue(argv, index, arg), arg);
        index += 1;
        break;
      case '--model':
        options.model = normalizeOpenRouterModelId(takeArgValue(argv, index, arg));
        if (!options.model) throw new Error('--model requires a model ID');
        index += 1;
        break;
      case '--request-delay':
        options.requestDelayMs = parseNonNegativeInt(takeArgValue(argv, index, arg), arg);
        index += 1;
        break;
      case '--verbose':
        options.verbose = true;
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return options;
}

function parseWranglerJson(output) {
  try {
    const parsed = JSON.parse(output);
    if (Array.isArray(parsed)) {
      return parsed[0]?.results || [];
    }
  } catch {
    // Ignore parse failures and fall through to an empty result set.
  }

  return [];
}

function runD1(sql, options, asJson = false) {
  const args = [
    'wrangler',
    'd1',
    'execute',
    options.dbName,
    '-c',
    options.configPath,
    options.local ? '--local' : '--remote',
    '--command',
    sql,
  ];

  if (options.envName) {
    args.push('--env', options.envName);
  }

  if (asJson) args.push('--json');
  try {
    const output = execFileSync('npx', args, {
      cwd: ROOT_DIR,
      env: process.env,
      encoding: 'utf-8',
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return asJson ? parseWranglerJson(output) : [];
  } catch (error) {
    // Wrangler failures can echo the SQL command, including generated prose.
    throw new Error(`D1 ${asJson ? 'read' : 'write'} failed (exit ${error.status ?? 'unknown'})`);
  }
}

function escSql(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

// The standalone script writes the legacy English-only summary.
function buildSummaryPrompt(readmeExcerpt, description) {
  const trimmedDescription = String(description || '').trim();

  return `You are summarizing an AI agent skill for a public software directory.
${trimmedDescription ? `\nAuthor-provided short description: ${trimmedDescription.slice(0, 300)}\n` : ''}
SKILL.md excerpt:
---
${String(readmeExcerpt || '').slice(0, SUMMARY_SKILL_MD_EXCERPT_CHARS)}
---

Write a 2-3 sentence plain-text summary in English that objectively explains:
- what this skill does
- what problem it solves
- when an agent or developer should use it

Rules:
- Objective, factual tone only: no marketing language, no superlatives, no calls to action
- Natural prose, no keyword stuffing, no bullet points, no headings, no markdown formatting
- Do not wrap the answer in quotes
- At most 60 words

Respond with ONLY the summary text.`;
}

function eligibleSkill(model) {
  if (isOpenRouterFreeModel(model)) return ELIGIBLE;
  return `${ELIGIBLE} AND tier <> 'archived' AND (tier = 'hot' OR stars >= ${TIER_CONFIG.hot.minStars})`;
}

function currentSkill(skill, model) {
  return `id = ${escSql(skill.id)} AND ${eligibleSkill(model)}
    AND ${SOURCE_REVISION} = ${escSql(skill.revision)}`;
}

async function callOpenRouter(skill, options, apiKey) {
  const headers = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${apiKey}`,
    'HTTP-Referer': 'https://skills.cat',
    'X-Title': 'SkillsCat Summary Backfill',
  };

  for (let attempt = 0; attempt < 2; attempt += 1) {
    // A scan or retry may be stale. Read the prompt source only at dispatch.
    const verifyHash = /^[0-9a-f]{64}$/i.test(skill.revision);
    const [source] = runD1(`
      SELECT substr(description, 1, 300) AS description,
        ${verifyHash ? 'readme' : `substr(readme, 1, ${SUMMARY_SKILL_MD_EXCERPT_CHARS})`} AS readme,
        ${LEGACY_MARKDOWN_HASH_SQL} AS markdown_hash
      FROM skills WHERE ${currentSkill(skill, options.model)} LIMIT 1
    `, options, true);
    if (!source) return null;
    const expected = source.markdown_hash ?? skill.revision;
    if (verifyHash && createHash('sha256').update(source.readme).digest('hex') !== expected.toLowerCase()) return null;

    const body = JSON.stringify({
      model: options.model,
      messages: [{ role: 'user', content: buildSummaryPrompt(source.readme, source.description) }],
      ...getOpenRouterProviderRouting(options.model),
      ...shortOutputOptions(options.model),
      temperature: 0.3,
      max_tokens: SUMMARY_MAX_OUTPUT_TOKENS,
    });
    const response = await fetch(OPENROUTER_API_URL, { method: 'POST', headers, body, signal: AbortSignal.timeout(15_000) });
    try {
      const { content } = await readOpenRouterChat(response, options.model);
      return sanitizeSummary(content);
    } catch (error) {
      if (!(error instanceof OpenRouterApiError) || error.status !== 429 || attempt > 0) throw error;
      const waitMs = error.retryAfterMs || 60_000;
      console.warn(`[summary-backfill] rate limited, waiting ${Math.round(waitMs / 1000)}s before one retry`);
      await sleep(waitMs);
    }
  }

  return null;
}

function buildBatchSkillSql(lastRowId, scanLimit, model) {
  return `
    SELECT
      rowid AS rowid,
      id,
      ${SOURCE_REVISION} AS revision
    FROM skills
    WHERE ${eligibleSkill(model)}
      AND rowid > ${lastRowId}
    ORDER BY rowid
    LIMIT ${scanLimit};
  `;
}

function buildApplySql(entries, model) {
  return entries
    .map((entry) => (
      `UPDATE skills SET summary = ${escSql(entry.summary)} WHERE ${currentSkill(entry, model)};`
    ))
    .join('\n');
}

function flushPending(pending, options) {
  if (pending.length === 0 || options.dryRun) {
    return;
  }

  runD1(buildApplySql(pending, options.model), options, false);
}

export async function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  if (options.help) {
    printHelp();
    return;
  }

  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) {
    throw new Error('OPENROUTER_API_KEY is required (use the same key as the workers)');
  }

  console.log(
    `[summary-backfill] mode=${options.local ? 'local' : 'remote'} dryRun=${options.dryRun} db=${options.dbName} model=${options.model}`
  );

  let lastRowId = 0;
  let scanned = 0;
  let generated = 0;
  let failed = 0;
  const pending = [];

  while (true) {
    if (options.limit > 0 && scanned >= options.limit) {
      break;
    }

    const scanLimit = options.limit > 0
      ? Math.min(options.scanBatchSize, options.limit - scanned)
      : options.scanBatchSize;

    const skills = runD1(buildBatchSkillSql(lastRowId, scanLimit, options.model), options, true);
    if (!skills || skills.length === 0) {
      break;
    }

    for (const skill of skills) {
      scanned += 1;
      lastRowId = Math.max(lastRowId, Number(skill.rowid) || 0);

      try {
        const summary = await callOpenRouter(skill, options, apiKey);

        if (!summary) {
          failed += 1;
          if (options.verbose) {
            console.warn(`[summary-backfill] row ${skill.rowid} changed or returned no usable summary`);
          }
        } else {
          generated += 1;
          if (!options.dryRun) pending.push({ id: skill.id, revision: skill.revision, summary });
          if (options.verbose) console.log(`[summary-backfill] generated summary for row ${skill.rowid}`);
        }
      } catch (error) {
        failed += 1;
        console.warn(`[summary-backfill] failed for row ${skill.rowid}: ${error.message}`);
        if (error instanceof OpenRouterApiError && error.status === 429) {
          flushPending(pending, options);
          throw new Error('Model is still rate limited. Resume backfill after the cooldown.');
        }
      }

      if (pending.length >= options.applyBatchSize) {
        flushPending(pending, options);
        pending.length = 0;
      }

      if (options.requestDelayMs > 0) {
        await sleep(options.requestDelayMs);
      }
    }
  }

  flushPending(pending, options);

  console.log(`[summary-backfill] scanned=${scanned}`);
  console.log(`[summary-backfill] generated=${generated}`);
  console.log(`[summary-backfill] failed=${failed}`);

  console.log(options.dryRun ? 'Dry run complete.' : 'Summary backfill complete.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error('[summary-backfill] failed:', error);
    process.exitCode = 1;
  });
}
