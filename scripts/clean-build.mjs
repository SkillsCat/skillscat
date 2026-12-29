import { existsSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: { 'dry-run': { type: 'boolean' } } });
const dryRun = values['dry-run'];
const root = realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const cloudflare = 'apps/web/.svelte-kit/cloudflare';
const serviceWorker = 'apps/web/static/sw.js';
const outputs = [
  cloudflare,
  'apps/web/.svelte-kit/cloudflare-tmp',
  'apps/web/.svelte-kit/output',
  serviceWorker,
  'apps/cli/dist',
  ...['', 'apps/web/', 'apps/cli/'].flatMap((prefix) => [
    `${prefix}node_modules/.vite`,
    `${prefix}node_modules/.vite-temp`,
  ]),
];

// Deploys can include assets from older versions for pages still in the cache.
function hasRetainedAssets(bundle) {
  const assets = join(bundle, '_app/immutable');
  if (!existsSync(assets)) return false;
  const client = join(root, 'apps/web/.svelte-kit/output/client/_app/immutable');
  if (realpathSync(assets) !== assets) return true;
  return readdirSync(assets, { recursive: true, withFileTypes: true }).some((entry) =>
    entry.isSymbolicLink() || !existsSync(join(client, relative(assets, entry.parentPath), entry.name))
  );
}

// Check the bundle against the client output before removing either directory.
const targets = outputs.filter((relative) => {
  const path = join(root, relative);
  if (!existsSync(path)) return false;
  if (realpathSync(path) !== path) {
    console.warn(`Skipped linked path ${relative}`);
    return false;
  }
  const stat = statSync(path);
  if (relative === serviceWorker ? !stat.isFile() : !stat.isDirectory()) {
    console.warn(`Skipped unexpected file type at ${relative}`);
    return false;
  }
  if (relative === cloudflare && hasRetainedAssets(path)) {
    console.warn(`Kept ${relative} because it contains additional release assets.`);
    return false;
  }
  return true;
});

for (const relative of targets) {
  if (!dryRun) rmSync(join(root, relative), { recursive: relative !== serviceWorker, force: true, maxRetries: 3 });
  console.log(`${dryRun ? 'Would remove' : 'Removed'} ${relative}`);
}
if (!targets.length) console.log('No build outputs to clean.');
