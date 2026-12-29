import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { unstable_readConfig as readConfig } from 'wrangler';

const priority = 'skillscat-indexing-priority';

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'skillscat-queue-init-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const web = join(root, 'apps/web');
  mkdirSync(web, { recursive: true });
  mkdirSync(join(root, 'scripts'));
  const script = join(root, 'scripts/init.mjs');
  copyFileSync(new URL('../../../scripts/init.mjs', import.meta.url), script);
  for (const name of ['state', 'preview', 'indexing']) {
    const file = `wrangler.${name}.toml.example`;
    copyFileSync(new URL('../' + file, import.meta.url), join(web, file));
  }
  const run = (...args: string[]) => spawnSync(process.execPath, [script, '--workers=preview,indexing', ...args], {
    cwd: root, env: { PATH: root, HOME: root }, encoding: 'utf8', timeout: 5000,
  });
  return { root, web, run };
}

it('keeps manual refresh traffic separate in fresh and existing local and production configs', () => {
  const { web, run } = fixture();
  writeFileSync(join(web, '.dev.vars'), 'GITHUB_CLIENT_ID=fixture\nGITHUB_CLIENT_SECRET=fixture\nGITHUB_TOKEN=fixture\n');
  for (const step of ['fresh', 'upgrade', 'repeat']) {
    if (step === 'upgrade') {
      for (const worker of ['indexing', 'preview']) {
        const path = join(web, 'wrangler.' + worker + '.toml');
        const blocks = readFileSync(path, 'utf8').split(/(?=^\[)/m);
        const legacy = blocks.filter(block => !block.includes(priority)).join('');
        writeFileSync(path, legacy.replaceAll('max_batch_timeout = 30', 'max_batch_timeout = 23'));
      }
    }
    const result = run('--local');
    expect(result.status, result.stderr).toBe(0);
    for (const env of [undefined, 'production']) {
      for (const worker of ['indexing', 'preview']) {
        const config = join(web, 'wrangler.' + worker + '.toml');
        const { queues } = readConfig({ config, env }, { hideWarnings: true });
        expect(queues.producers?.filter(p => p.queue === priority)).toEqual([
          { binding: 'PRIORITY_INDEXING_QUEUE', queue: priority },
        ]);
        expect(queues.producers).toContainEqual({ binding: 'INDEXING_QUEUE', queue: 'skillscat-indexing' });
        if (worker === 'indexing') {
          expect(queues.consumers).toHaveLength(2);
          expect(queues.consumers).toContainEqual({
            queue: priority, max_batch_size: 10, max_batch_timeout: 1, max_retries: 3,
            max_concurrency: 1, dead_letter_queue: priority + '-dlq',
          });
          expect(queues.consumers).toContainEqual(expect.objectContaining({
            queue: 'skillscat-indexing', max_batch_timeout: step === 'fresh' ? 30 : 23,
          }));
        } else {
          expect(queues.consumers ?? []).toEqual([]);
        }
      }
    }
  }
});

it.each(['preview', 'indexing'])('rejects a mismatched production priority binding in %s', (worker) => {
  const { web, run } = fixture();
  const path = join(web, `wrangler.${worker}.toml`);
  const config = readFileSync(path + '.example', 'utf8').replace(
    /([\s\S]*binding = "PRIORITY_INDEXING_QUEUE"\s+queue = ")skillscat-indexing-priority"/,
    '$1skillscat-indexing"'
  );
  writeFileSync(path, config);
  const result = run('--local');
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(`[[env.production.queues.producers]]: PRIORITY_INDEXING_QUEUE must target "${priority}"`);
});

it.skipIf(process.platform === 'win32')('plans both consumers and can clean up before the priority queue exists', () => {
  const { root, web } = fixture();
  const script = join(root, 'scripts/deploy-workers.mjs');
  copyFileSync(new URL('../../../scripts/deploy-workers.mjs', import.meta.url), script);
  const path = join(web, 'wrangler.indexing.toml');
  copyFileSync(path + '.example', path);
  const run = (...args: string[]) => spawnSync(process.execPath, [script, '--worker', 'indexing', ...args], {
    cwd: root, env: { PATH: root, HOME: root }, encoding: 'utf8', timeout: 5000,
  });
  writeFileSync(join(root, 'pnpm'), `#!/bin/sh
case "$*" in
  "exec wrangler deployments list --name skillscat-indexing --json") exit 0;;
  "exec wrangler delete skillscat-indexing --force")
    [ -f detached ] && exit 0
    echo 'code: 10064' >&2; exit 1;;
  "exec wrangler queues info skillscat-indexing") echo 'Consumers: worker:skillscat-indexing';;
  "exec wrangler queues info skillscat-indexing-priority") echo 'Queue "skillscat-indexing-priority" does not exist.' >&2; exit 1;;
  "exec wrangler queues info "*) echo 'Consumers: none';;
  "exec wrangler queues consumer remove skillscat-indexing skillscat-indexing") : > detached;;
  *) exit 2;;
esac
`, { mode: 0o755 });
  const plan = run('--dry-run');
  expect(plan.status, plan.stderr).toBe(0);
  expect(plan.stdout).toContain(`consumer bindings: skillscat-indexing, ${priority}`);
  const cleanup = run('--cleanup-only', '--yes');
  expect(cleanup.status, cleanup.stderr).toBe(0);
  expect(cleanup.stdout).toContain('Deleted worker after queue detach: skillscat-indexing');
});

it.skipIf(process.platform === 'win32')('plans both priority queues independently of existing indexing and DLQ resources', () => {
  const { root, run } = fixture();
  writeFileSync(join(root, 'npx'), `#!/bin/sh
case "$*" in
  "wrangler --version") echo '4.0.0';;
  "wrangler whoami") echo '│ example │ 00000000000000000000000000000000 │';;
  "wrangler d1 list --json"|"wrangler kv namespace list"|"wrangler secret list"*) echo '[]';;
  "wrangler r2 bucket list") exit 0;;
  "wrangler queues info skillscat-indexing-priority"*) echo "Queue \\"$4\\" does not exist." >&2; exit 1;;
  "wrangler queues info "*) echo "Queue Name: $4";;
  *) exit 2;;
esac
`, { mode: 0o755 });
  const result = run('--production', '--dry-run', '--skip-state-bootstrap');
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(result.stdout.match(/Would create Queue: [\w-]+/g)).toEqual([
    'Would create Queue: ' + priority, 'Would create Queue: ' + priority + '-dlq',
  ]);
});
