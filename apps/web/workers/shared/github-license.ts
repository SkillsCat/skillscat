import { fetchRawGitHubText } from '../../src/lib/server/github-client/raw-file';
import { githubFetch, getRepoApiUrl, type GitHubFetchOptions } from './utils/github';
import { observeRootLicense, type ObserveRootLicenseResult } from './repository-license';
import { decodeBase64ToUtf8 } from './utils/text';
import type { GitHubTreeItem, GitHubTreeResponse } from './types';
import {
  assessLicenseFile, assessSkillLicense, isLicenseFile, LICENSE_TEXT_LIMIT, unknownLicense,
  type LicenseAssessment,
} from '../../src/lib/server/skill/license';

interface LicenseFile {
  path: string;
  sha: string;
  license?: { spdx_id?: string } | null;
  size: number;
  encoding: string;
  content: string;
}

function inLicenseScope(path: string, skillPath: string): boolean {
  const directory = path.slice(0, Math.max(0, path.lastIndexOf('/')));
  return !directory || !skillPath || directory === skillPath
    || skillPath.startsWith(directory + '/') || directory.startsWith(skillPath + '/');
}

/** Cache by immutable revision/blob only for the current repository and worker batch. */
export class GithubLicenseReader {
  private readonly rootAssessments = new WeakMap<LicenseFile, LicenseAssessment>();
  private readonly validatedTrees = new Set<string>();
  private readonly revisionMismatchedRefs = new Set<string>();
  private readonly blockingRootNotices = new Map<string, LicenseAssessment>();
  private readonly roots = new Map<string, Promise<LicenseFile | null>>();
  private readonly trees = new Map<string, Promise<GitHubTreeResponse | null>>();
  private readonly texts = new Map<string, Promise<string | null>>();
  private readonly url: string;
  private readonly observations = new Map<string, Promise<ObserveRootLicenseResult>>();

  constructor(private readonly owner: string, private readonly repo: string, private readonly options: GitHubFetchOptions) {
    this.url = getRepoApiUrl(encodeURIComponent(owner), encodeURIComponent(repo));
  }

  private loadText(entry: GitHubTreeItem, maxSize: number, ref?: string): Promise<string | null> {
    if (!entry.sha || !entry.size || entry.size > maxSize || !/^100(644|755)$/.test(entry.mode)) {
      return Promise.resolve(null);
    }
    let text = this.texts.get(entry.sha);
    if (!text) {
      text = (async () => {
        // For full 40-char commit SHAs, read directly from raw.githubusercontent.com
        // with Git blob SHA-1 verification (0 GitHub REST API quota) before falling
        // back to /git/blobs.
        const raw = await fetchRawGitHubText(this.owner, this.repo, ref, entry.path, {
          maxBytes: maxSize,
          expectedBlobSha: entry.sha,
          fetchImpl: this.options.fetch,
          userAgent: this.options.userAgent,
        });
        if (raw !== null) return raw;
        const blob = await githubFetch<Pick<LicenseFile, 'content' | 'encoding' | 'size'>>(
          this.url + '/git/blobs/' + encodeURIComponent(entry.sha), this.options
        );
        return blob?.encoding === 'base64' && blob.size <= maxSize
          ? decodeBase64ToUtf8(blob.content) : null;
      })();
      this.texts.set(entry.sha, text);
    }
    return text;
  }

  private assessRoot(root: LicenseFile): LicenseAssessment {
    const cached = this.rootAssessments.get(root);
    if (cached) return cached;
    const result = assessLicenseFile(root.encoding === 'base64' && root.size <= LICENSE_TEXT_LIMIT
      ? decodeBase64ToUtf8(root.content) : null, root.path, root.license?.spdx_id);
    this.rootAssessments.set(root, result);
    return result;
  }

  // Only publish evidence for a freshly resolved default branch, never the
  // historical commit that a skill happens to store.
  async observeCurrentRoot(
    db: D1Database, head: string, observedAt: number, previousSource?: string | null,
    indexedTree?: GitHubTreeResponse | null
  ): Promise<{ withdrawn: number; coversPreviousGrant: boolean }> {
    const evidence = this.roots.get(head);
    if (!evidence) return { withdrawn: 0, coversPreviousGrant: false };
    const root = await evidence;
    const primary = root ? this.assessRoot(root) : null;
    const notice = this.blockingRootNotices.get(head) ?? primary;
    if (this.revisionMismatchedRefs.has(head) && notice?.status !== 'restricted') {
      return { withdrawn: 0, coversPreviousGrant: false };
    }
    if ((!notice || notice.status === 'redistributable') && !this.validatedTrees.has(head)) {
      return { withdrawn: 0, coversPreviousGrant: false };
    }
    const previousPath = previousSource?.replace(/^[^:]+:/, '');
    let removed: string | undefined;
    if (!notice && previousPath && !previousPath.includes('/') && isLicenseFile(previousPath)) {
      const tree = indexedTree ?? await this.trees.get(head);
      if (tree && !tree.truncated && !tree.tree.some(entry => entry.path === previousPath)) removed = previousPath;
    }
    const key = head + ':' + (notice?.status ?? 'absent') + ':' + (notice?.source ?? removed ?? '');
    const mayCoverPreviousGrant = Boolean(removed || (notice && notice.status !== 'redistributable'));
    const previous = this.observations.get(key);
    if (previous) {
      const prior = await previous;
      return { withdrawn: 0, coversPreviousGrant: prior.applied && mayCoverPreviousGrant };
    }
    const observation = observeRootLicense(db, this.owner, this.repo, head, notice, observedAt, removed);
    this.observations.set(key, observation);
    const result = await observation;
    return { withdrawn: result.withdrawn, coversPreviousGrant: result.applied && mayCoverPreviousGrant };
  }

  async review(
    ref: string, skillPath: string,
    indexed?: { tree: GitHubTreeResponse | null; markdown: string; contents: ReadonlyMap<string, string> }
  ): Promise<LicenseAssessment> {
    let rootPromise = this.roots.get(ref);
    if (!rootPromise) {
      rootPromise = githubFetch<LicenseFile>(this.url + '/license?ref=' + encodeURIComponent(ref), this.options);
      this.roots.set(ref, rootPromise);
    }
    const root = await rootPromise;
    const rootDecision = root ? this.assessRoot(root) : null;
    if (rootDecision?.status === 'restricted') return rootDecision;
    const knownBlock = this.blockingRootNotices.get(ref);
    if (knownBlock) return knownBlock;

    // A root grant covers a skill only if we could inspect the complete tree for
    // more specific notices. The indexing fallback can have only SKILL.md.
    let tree = indexed?.tree;
    if (!indexed) {
      let pending = this.trees.get(ref);
      if (!pending) {
        pending = githubFetch<GitHubTreeResponse>(
          this.url + '/git/trees/' + encodeURIComponent(ref) + '?recursive=1', this.options);
        if (this.trees.size >= 2) this.trees.delete(this.trees.keys().next().value!);
      } else {
        this.trees.delete(ref);
      }
      // Retain the repeatedly used default head alongside the latest historical tree.
      this.trees.set(ref, pending);
      tree = await pending;
    }
    if (!tree || tree.truncated) return unknownLicense('incomplete_tree');
    if (root && !tree.tree.some(entry => entry.path === root.path && entry.sha === root.sha && /^100(644|755)$/.test(entry.mode))) {
      this.revisionMismatchedRefs.add(ref);
      return unknownLicense('license_revision_mismatch');
    }
    this.validatedTrees.add(ref);
    const mdPath = skillPath ? skillPath + '/SKILL.md' : 'SKILL.md';
    const md = tree.tree.find(entry => entry.type === 'blob' && entry.path.toLowerCase() === mdPath.toLowerCase()
      && entry.path.slice(0, entry.path.lastIndexOf('/') + 1) === mdPath.slice(0, mdPath.lastIndexOf('/') + 1));
    if (!md || !/^100(644|755)$/.test(md.mode)) return unknownLicense('missing_skill');
    const markdown = indexed?.markdown ?? await this.loadText(md, 512 * 1024, ref);
    if (!markdown) return unknownLicense(md.path);

    const notices: LicenseAssessment[] = [];
    const scoped = tree.tree.filter(entry => entry.type === 'blob' && entry.path !== root?.path
      && isLicenseFile(entry.path) && inLicenseScope(entry.path, skillPath));
    // Additional distinct notices over budget require review. Never silently drop the tail.
    if (scoped.length > 4) return unknownLicense('multiple_license_files');
    for (const entry of scoped) {
      if (!/^100(644|755)$/.test(entry.mode) || (entry.size ?? Infinity) > LICENSE_TEXT_LIMIT) return unknownLicense(entry.path);
      if (rootDecision && entry.sha === root?.sha) {
        notices.push({ ...rootDecision, source: entry.path });
        continue;
      }
      const insideSkill = !skillPath || entry.path.startsWith(skillPath + '/');
      const relative = skillPath ? entry.path.slice(skillPath.length + 1) : entry.path;
      const content = (insideSkill ? indexed?.contents.get(relative) : undefined) ?? await this.loadText(entry, LICENSE_TEXT_LIMIT, ref);
      const notice = assessLicenseFile(content, entry.path);
      notices.push(notice);
      // GitHub's license endpoint may recognize just one of several root
      // notices, or return 404 for a custom license visible in the Git tree.
      if (!entry.path.includes('/') && notice.status !== 'redistributable'
        && this.blockingRootNotices.get(ref)?.status !== 'restricted') this.blockingRootNotices.set(ref, notice);
    }
    const inherited = notices.find(notice => {
      const directory = notice.source.split('/').slice(0, -1).join('/');
      return !directory || directory === skillPath || skillPath.startsWith(directory + '/');
    });
    return assessSkillLicense(markdown, notices, rootDecision ?? inherited, skillPath);
  }
}
