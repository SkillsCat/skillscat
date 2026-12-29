import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestProject } from 'vitest/node';

declare module 'vitest' {
  interface ProvidedContext {
    cliTestRoot: string;
  }
}

export default function setupTestHomes(project: TestProject) {
  if (process.env.SKILLSCAT_TEST_HOME) return;

  // The parent also cleans up files that fail during collection or skip all tests.
  const root = mkdtempSync(join(tmpdir(), 'skillscat-cli-'));
  project.provide('cliTestRoot', root);
  return () => rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
