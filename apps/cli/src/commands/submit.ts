import { error as showError, info as showInfo, success as showSuccess, warn as showWarning, hint, quoteShellArgument, terminalText } from '../utils/core/ui';
import pc from 'picocolors';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, lstatSync } from 'node:fs';
import { join, relative, dirname, sep } from 'node:path';
import { isAuthenticated, getValidToken, getBaseUrl } from '../utils/auth/auth';
import { fetchWithTimeout } from '../utils/core/fetch';

interface SubmitOptions {
  // Reserved for future options
}

interface SubmitResponse {
  success: boolean;
  message?: string;
  error?: string;
  code?: string;
  retryAfterSeconds?: number;
  submitted?: number;
  existing?: number;
  resurrected?: number;
  existingSlug?: string;
  multipleFound?: boolean;
  skills?: Array<{ path: string; skillPath: string; depth: number }>;
}

function printSubmitMessage(message: string): void {
  for (const line of message.split('\n')) {
    console.log(pc.dim(terminalText(line)));
  }
}

const IGNORED_DISCOVERY_DIRS = new Set(['.git', 'node_modules', 'build', 'dist', '.svelte-kit', '.wrangler', '.cache']);

function normalizeGitHubUrl(value: string): string | null {
  const url = value.trim().replace(/^git\+/, '').replace(/^github:/, '')
    .replace(/^(?:ssh:\/\/git@github\.com\/|git@github\.com:|git:\/\/github\.com\/)/i, 'https://github.com/');
  const shorthand = /^[\w.-]+\/[\w.-]+$/.test(url);
  try {
    const parsed = new URL(shorthand ? 'https://github.com/' + url : url);
    if (!['https:', 'http:'].includes(parsed.protocol) || parsed.hostname !== 'github.com'
      || parsed.username || parsed.password || parsed.port) return null;
    const parts = parsed.pathname.split('/').filter(Boolean);
    if (parts.length < 2 || !parts.slice(0, 2).every((part) => /^[\w.-]+$/.test(part))) return null;
    parts[1] = parts[1].replace(/\.git$/, '');
    return 'https://github.com/' + parts.join('/');
  } catch {
    return null;
  }
}

function getOriginUrl(root: string): string | null {
  try {
    return execFileSync('git', ['config', '--local', '--get', 'remote.origin.url'], {
      cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return null;
  }
}

/**
 * Extract repository URL from package.json
 */
function getRepoUrlFromPackageJson(cwd: string): string | null {
  const packageJsonPath = join(cwd, 'package.json');

  if (!existsSync(packageJsonPath)) {
    return null;
  }

  try {
    const content = readFileSync(packageJsonPath, 'utf-8');
    const pkg = JSON.parse(content) as {
      repository?: string | { url?: string; type?: string };
      repo?: string;
    };

    // Check 'repository' field
    if (pkg.repository) {
      if (typeof pkg.repository === 'string') {
        // Could be shorthand "owner/repo" or full URL
        return pkg.repository;
      }
      if (typeof pkg.repository === 'object' && typeof pkg.repository.url === 'string') {
        return pkg.repository.url;
      }
    }

    // Check 'repo' field (alternative)
    if (pkg.repo && typeof pkg.repo === 'string') {
      return pkg.repo;
    }

    return null;
  } catch {
    return null;
  }
}

function hasSkillMd(directory: string): boolean {
  return ['SKILL.md', 'skill.md'].some((name) => lstatSync(join(directory, name), { throwIfNoEntry: false })?.isFile());
}

function findSubmissionPath(root: string, cwd: string): string | undefined {
  if (hasSkillMd(cwd)) return relative(root, cwd).split(sep).join('/');
  // At the repository root a single nested skill can be submitted directly.
  // Let the registry discover all skills when there is more than one match.
  const matches: string[] = [];
  function visit(directory: string, depth: number): void {
    if (depth > 3 || matches.length > 1) return;
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isDirectory() || IGNORED_DISCOVERY_DIRS.has(entry.name)) continue;
      const child = join(directory, entry.name);
      if (hasSkillMd(child)) matches.push(relative(root, child).split(sep).join('/'));
      visit(child, depth + 1);
      if (matches.length > 1) return;
    }
  }
  if (hasSkillMd(root)) return '';
  try {
    visit(root, 1);
  } catch {
    // An incomplete local scan cannot identify a unique skill. Submit the repository for discovery.
    return undefined;
  }
  return matches.length === 1 ? matches[0] : undefined;
}

/**
 * Find the git root directory
 */
function findGitRoot(cwd: string): string | null {
  let dir = cwd;

  while (true) {
    if (existsSync(join(dir, '.git'))) {
      return dir;
    }
    const parent = dirname(dir);
    if (parent === dir) {
      break;
    }
    dir = parent;
  }

  return null;
}

export async function submit(urlArg?: string, _options?: SubmitOptions): Promise<void> {
  // Step 1: Check authentication
  if (!isAuthenticated()) {
    showError('Authentication required.');
    console.log(pc.dim('Run `skillscat login` first.'));
    process.exit(1);
  }

  // Step 2: Determine the URL and skill path to submit
  let normalizedUrl: string | null;
  let skillPath: string | undefined;
  if (urlArg !== undefined) {
    normalizedUrl = normalizeGitHubUrl(urlArg);
  } else {
    const cwd = process.cwd();
    const root = findGitRoot(cwd);
    normalizedUrl = normalizeGitHubUrl(getRepoUrlFromPackageJson(root || cwd) || '');
    if (!normalizedUrl && root) normalizedUrl = normalizeGitHubUrl(getOriginUrl(root) || '');
    if (!normalizedUrl) {
      showError('Could not determine the GitHub repository from package.json or the origin remote.');
      hint('Provide the repository explicitly:', 'skillscat submit <github-url>');
      process.exit(1);
    }
    if (root) {
      skillPath = findSubmissionPath(root, cwd);
      if (skillPath) showInfo(`Found SKILL.md at: ${skillPath}/SKILL.md`);
    }
  }

  if (!normalizedUrl) {
    showError('Invalid GitHub URL. Use owner/repo or a GitHub repository URL.');
    process.exit(1);
  }

  // Step 4: Get valid token (with auto-refresh)
  const token = await getValidToken();
  if (!token) {
    showError('Session expired. Please log in again.');
    console.log(pc.dim('Run `skillscat login` to authenticate.'));
    process.exit(1);
  }

  // Step 5: Submit to API
  const displayUrl = skillPath ? `${normalizedUrl} (path: ${skillPath})` : normalizedUrl;
  showInfo(`Submitting: ${displayUrl}`);

  try {
    const baseUrl = getBaseUrl();
    const response = await fetchWithTimeout(`${baseUrl}/api/submit`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json',
        'Origin': baseUrl,
      },
      body: JSON.stringify({
        url: normalizedUrl,
        skillPath: skillPath,
      }),
    });

    const result = await response.json().catch(() => ({})) as SubmitResponse;

    // Handle different response statuses
    if (response.status === 401) {
      showError('Authentication failed.');
      console.log(pc.dim('Your session may have expired. Run `skillscat login` to re-authenticate.'));
      process.exit(1);
    }

    if (response.status === 409 && result.existingSlug) {
      showWarning('This skill already exists in the registry.');
      console.log();
      hint('View it at:', `${baseUrl}/skills/${result.existingSlug}`);
      hint('Install with:', `npx skillscat add ${quoteShellArgument(result.existingSlug)}`);
      process.exit(1);
    }

    if (response.status === 404) {
      showError('Repository not found.');
      console.log(pc.dim('Please check the URL and ensure the repository is public.'));
      process.exit(1);
    }

    if (response.status === 400) {
      const submitError = result.error || result.message || 'Invalid request';
      showError(`Submission failed: ${submitError}`);
      if (result.code === 'no_skill_md_found') {
        console.log();
        console.log(pc.dim('Make sure your repository has a SKILL.md file in the repository root or a supported subdirectory, including dot folders.'));
        console.log(pc.dim('Learn more: https://skills.cat/docs/cli#publish-and-submit'));
      }
      if (result.code === 'fork_no_unique_commits') {
        console.log();
        console.log(pc.dim('Please submit the original repository, or add your own commits to the fork first.'));
      }
      if (result.code === 'fork_behind_upstream') {
        console.log();
        console.log(pc.dim('Please sync your fork with upstream before submitting it.'));
      }
      process.exit(1);
    }

    if (!response.ok || !result.success) {
      showError(`Submission failed: ${result.error || result.message || `Unexpected response (HTTP ${response.status})`}`);
      if (result.code === 'github_rate_limited' && result.retryAfterSeconds) {
        console.log(pc.dim(`Try again in about ${result.retryAfterSeconds} seconds.`));
      }
      process.exit(1);
    }

    // Success!
    const submittedCount = result.submitted ?? 0;
    const existingCount = result.existing ?? 0;

    console.log();
    if (existingCount > 0 && submittedCount === 0) {
      showSuccess('No new submission needed.');
    } else {
      showSuccess('Skill submitted successfully!');
    }
    printSubmitMessage(result.message || 'It will appear in the catalog once processed.');

    if (result.existingSlug) {
      console.log();
      hint('View it at:', `${baseUrl}/skills/${result.existingSlug}`);
      hint('Install with:', `npx skillscat add ${quoteShellArgument(result.existingSlug)}`);
    }
  } catch (error) {
    showError('Failed to connect to SkillsCat.');
    if (error instanceof Error) {
      console.error(pc.dim(error.message));
    }
    process.exit(1);
  }
}
