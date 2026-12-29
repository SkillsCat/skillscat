import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'skillscat-clean-check-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const script = join(root, 'scripts/clean-build.mjs');
  mkdirSync(dirname(script));
  copyFileSync(new URL('../../../scripts/clean-build.mjs', import.meta.url), script);
  const run = (...args: string[]) => spawnSync(process.execPath, [script, ...args], {
    cwd: dirname(script), encoding: 'utf8',
  });
  function file(path: string) {
    const target = join(root, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, 'fixture');
    return target;
  }
  return { root, file, run };
}

it('previews and removes only generated outputs, even from a different working directory', () => {
  const { file, run } = fixture();
  const outputs = [
    'apps/cli/dist/index.js', 'apps/web/static/sw.js', 'apps/web/node_modules/.vite/deps/bundle.js',
    'apps/web/.svelte-kit/cloudflare/_app/immutable/app.js',
    'apps/web/.svelte-kit/output/client/_app/immutable/app.js',
  ].map(file);
  const keep = [
    'apps/web/.dev.vars', 'apps/web/.wrangler/state/db.sqlite', 'apps/web/.wrangler/web-release-assets/v1/app.js',
    'apps/web/.svelte-kit/types/page.d.ts', 'apps/web/static/icon.png', 'node_modules/lib/index.js', 'tmp/review/report.md',
  ].map(file);
  expect(run('--dry-run').stdout).toContain('Would remove apps/cli/dist');
  expect(run('--unknown').status).not.toBe(0);
  expect(outputs.every((path) => existsSync(path))).toBe(true);
  expect(run().status).toBe(0);
  expect(outputs.some((path) => existsSync(path))).toBe(false);
  expect(keep.every((path) => existsSync(path))).toBe(true);
  expect(run().stdout).toContain('No build outputs');
});

it('preserves extra release assets, linked directories and unexpected file types', () => {
  const { root, file, run } = fixture();
  const older = file('apps/web/.svelte-kit/cloudflare/_app/immutable/previous.js');
  const current = file('apps/web/.svelte-kit/output/client/_app/immutable/app.js');
  const linked = file('other/.vite/keep.js');
  const unexpected = file('apps/web/static/sw.js/keep.js');
  symlinkSync(join(root, 'other'), join(root, 'node_modules'), 'junction');
  expect(run().status).toBe(0);
  expect(existsSync(older)).toBe(true);
  expect(existsSync(linked)).toBe(true);
  expect(existsSync(unexpected)).toBe(true);
  expect(existsSync(current)).toBe(false);
});
