import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(__dirname, '../../..');

const DEFAULT_TOKEN = 'sk_test_local_token';
const DEFAULT_USER_ID = 'user_cli_test';
const DEFAULT_USER_NAME = 'testuser';
const DEFAULT_USER_EMAIL = 'test@skillscat.local';

function runCommand(command: string, args: string[], cwd: string): void {
  const pnpmEntry = command === 'pnpm' ? process.env.npm_execpath : undefined;
  const useNode = pnpmEntry && /\.[cm]?js$/.test(pnpmEntry);
  const result = spawnSync(useNode ? process.execPath : command, useNode ? [pnpmEntry, ...args] : args, {
    cwd,
    stdio: 'inherit',
  });

  if (result.status !== 0) {
    throw new Error(`Command failed: ${command} ${args.join(' ')}`);
  }
}

export default async function globalSetup(): Promise<() => Promise<void>> {
  process.env.SKILLSCAT_TEST_TOKEN = process.env.SKILLSCAT_TEST_TOKEN || DEFAULT_TOKEN;
  process.env.SKILLSCAT_TEST_USER_ID = process.env.SKILLSCAT_TEST_USER_ID || DEFAULT_USER_ID;
  process.env.SKILLSCAT_TEST_USER_NAME = process.env.SKILLSCAT_TEST_USER_NAME || DEFAULT_USER_NAME;
  process.env.SKILLSCAT_TEST_USER_EMAIL = process.env.SKILLSCAT_TEST_USER_EMAIL || DEFAULT_USER_EMAIL;
  const requestedUrl = process.env.SKILLSCAT_TEST_REGISTRY_URL;
  const requestedPort = requestedUrl ? new URL(requestedUrl).port : '0';
  const ownsPersistDirectory = !process.env.SKILLSCAT_TEST_PERSIST_TO;
  const persistTo = process.env.SKILLSCAT_TEST_PERSIST_TO
    || mkdtempSync(join(tmpdir(), 'skillscat-preview-'));
  process.env.SKILLSCAT_TEST_PERSIST_TO = persistTo;

  try {
    runCommand('pnpm', ['--filter', '@skillscat/web', 'build'], ROOT_DIR);
    runCommand('pnpm', [
      '--filter', '@skillscat/web', 'exec', 'wrangler',
      'd1', 'migrations', 'apply', 'skillscat-db', '--local',
      '-c', 'wrangler.preview.toml', '--persist-to', persistTo,
    ], ROOT_DIR);
    runCommand('node', ['scripts/seed-test-account.mjs'], ROOT_DIR);
  } catch (err) {
    if (ownsPersistDirectory) rmSync(persistTo, { recursive: true, force: true });
    throw err;
  }

  // Only the web API and its state Durable Object serve CLI requests. Background
  // consumers would process test uploads and require unrelated provider credentials.
  const webDir = join(ROOT_DIR, 'apps/web');
  const webRequire = createRequire(join(webDir, 'package.json'));
  const wranglerManifest = webRequire.resolve('wrangler/package.json');
  const wranglerBin = resolve(dirname(wranglerManifest), webRequire(wranglerManifest).bin.wrangler);
  const preview = spawn(process.execPath, [
    wranglerBin, 'dev', '--local', '-c', 'wrangler.preview.toml', '-c', 'wrangler.state.toml',
    '--ip', '127.0.0.1', '--port', requestedPort || '0', '--persist-to', persistTo,
  ], { cwd: webDir, stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  const closed = new Promise<void>((resolveClose) => preview.once('close', () => resolveClose()));
  async function stopPreview(): Promise<void> {
    preview.kill();
    await closed;
    if (ownsPersistDirectory) rmSync(persistTo, { recursive: true, force: true });
  }

  try {
    // Trust the address announced by this child, never an unrelated listener on the same port.
    const port = await new Promise<number>((ready, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out starting CLI preview')), 90_000);
      preview.on('message', (message) => {
        if (typeof message !== 'string') return;
        const event = JSON.parse(message);
        if (event.event === 'DEV_SERVER_READY' && Number.isInteger(event.port)) {
          clearTimeout(timer);
          ready(event.port);
        }
      });
      preview.once('error', (err) => { clearTimeout(timer); reject(err); });
      preview.once('close', (code) => { clearTimeout(timer); reject(new Error(`CLI preview exited (${code})`)); });
    });
    process.env.SKILLSCAT_TEST_REGISTRY_URL = `http://127.0.0.1:${port}/registry`;
  } catch (err) {
    await stopPreview();
    throw err;
  }
  return stopPreview;
}
