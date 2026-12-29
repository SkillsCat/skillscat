import { fetchRawGitHubText } from '../../src/lib/server/github-client/raw-file';
import { githubFetch, getRepoApiUrl, type GitHubFetchOptions } from './utils/github';
import { observeRootLicense, type ObserveRootLicenseResult } from './repository-license';
import { decodeBase64ToUtf8 } from './utils/text';
import type { GitHubTreeItem, GitHubTreeResponse } from './types';
import {
  assessLicenseFile, assessSkillLicense, isLicenseFile, LICENSE_TEXT_LIMIT, RESTRICTIVE_FILENAME_PATTERN, unavailableLicense, unknownLicense,
  type LicenseAssessment,
} from '../../src/lib/server/skill/license';

const DEFAULT_MAX_DISCOVERED_SKILLS_PER_REPO = 100;
const EMPTY_INDEXED_BLOBS: readonly IndexedTreeBlob[] = [];
const REGULAR_BLOB_MODE = /^100(644|755)$/;

export interface IndexedTreeBlob {
  readonly item: GitHubTreeItem;
  readonly normPath: string;
  readonly order: number;
}

export interface RepositoryTreeIndex {
  readonly skillMdByDir: ReadonlyMap<string, GitHubTreeItem>;
  readonly exactSkillMdByDir: ReadonlyMap<string, GitHubTreeItem>;
  readonly licenseBlobsByDir: ReadonlyMap<string, GitHubTreeItem[]>;
  readonly licenseBlobs: readonly GitHubTreeItem[];
  readonly rootEntriesByPath: ReadonlyMap<string, GitHubTreeItem>;
  readonly discoveredSkillPaths: readonly string[];
  readonly blobs: readonly IndexedTreeBlob[];
  getBlobsForSkillPath(skillPath: string | null | undefined): readonly IndexedTreeBlob[];
  findBlobByExactPath(exactPath: string): GitHubTreeItem | undefined;
}

function normalizeTreeItemPath(rawPath: string): string {
  if (!rawPath) return '';
  if (rawPath.charCodeAt(0) !== 47 /* '/' */ && !rawPath.includes('//')) {
    return rawPath;
  }
  return rawPath.replace(/^\/+/, '').replace(/\/{2,}/g, '/');
}

function normalizeSkillScopePrefix(skillPath: string | null | undefined): string {
  if (!skillPath) return '';
  if (
    skillPath.charCodeAt(0) !== 47 /* '/' */
    && skillPath.charCodeAt(skillPath.length - 1) !== 47 /* '/' */
    && !skillPath.includes('//')
  ) {
    return skillPath;
  }
  return skillPath.replace(/^\/+|\/+$/g, '').replace(/\/{2,}/g, '/');
}

function countPathDepth(dir: string): number {
  if (!dir) return 0;
  let depth = 1;
  for (let i = 0; i < dir.length; i++) {
    if (dir.charCodeAt(i) === 47 /* '/' */) depth++;
  }
  return depth;
}

function lowerBoundByNormPath(arr: readonly IndexedTreeBlob[], target: string): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid].normPath < target) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

export function buildRepositoryTreeIndex(
  tree: GitHubTreeResponse,
  maxDiscoveredSkills: number = DEFAULT_MAX_DISCOVERED_SKILLS_PER_REPO
): RepositoryTreeIndex {
  const skillMdByDir = new Map<string, GitHubTreeItem>();
  const exactSkillMdByDir = new Map<string, GitHubTreeItem>();
  const licenseBlobsByDir = new Map<string, GitHubTreeItem[]>();
  const licenseBlobs: GitHubTreeItem[] = [];
  const rootEntriesByPath = new Map<string, GitHubTreeItem>();
  const discoveredSet = new Set<string>();
  const blobs: IndexedTreeBlob[] = [];

  const items = tree.tree;
  let alreadySortedByNormPath = true;
  let prevNormPath: string | null = null;

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const rawPath = item.path;
    const rawSlash = rawPath.lastIndexOf('/');

    if (rawSlash === -1) {
      const existingRoot = rootEntriesByPath.get(rawPath);
      if (!existingRoot || !REGULAR_BLOB_MODE.test(existingRoot.mode)) {
        rootEntriesByPath.set(rawPath, item);
      }
    }

    if (item.type !== 'blob') continue;

    const normPath = normalizeTreeItemPath(rawPath);
    const normSlash = normPath === rawPath ? rawSlash : normPath.lastIndexOf('/');

    if (prevNormPath !== null && normPath < prevNormPath) {
      alreadySortedByNormPath = false;
    }
    prevNormPath = normPath;

    blobs.push({
      item,
      normPath,
      order: blobs.length,
    });

    const baseStart = normSlash + 1;
    const baseLen = normPath.length - baseStart;

    if (baseLen === 8) {
      const c0 = normPath.charCodeAt(baseStart) | 32;
      if (c0 === 115 /* 's' */ && normPath.slice(baseStart).toLowerCase() === 'skill.md') {
        const normDir = normSlash === -1 ? '' : normPath.slice(0, normSlash);
        if (!skillMdByDir.has(normDir)) {
          skillMdByDir.set(normDir, item);
        }
        if (discoveredSet.size < maxDiscoveredSkills) {
          discoveredSet.add(normDir);
        }
        if (rawPath.length - (rawSlash + 1) === 8) {
          const rawDir = rawSlash === -1 ? '' : rawPath.slice(0, rawSlash);
          if (!exactSkillMdByDir.has(rawDir)) {
            exactSkillMdByDir.set(rawDir, item);
          }
        }
      }
    }

    const rawBaseStart = rawSlash + 1;
    const rawBaseLen = rawPath.length - rawBaseStart;
    if (rawBaseLen >= 7) {
      const firstLower = rawPath.charCodeAt(rawBaseStart) | 32;
      if ((firstLower === 108 /* 'l' */ || firstLower === 99 /* 'c' */) && isLicenseFile(rawPath)) {
        const rawDir = rawSlash === -1 ? '' : rawPath.slice(0, rawSlash);
        licenseBlobs.push(item);
        let dirList = licenseBlobsByDir.get(rawDir);
        if (!dirList) {
          dirList = [];
          licenseBlobsByDir.set(rawDir, dirList);
        }
        dirList.push(item);
      }
    }
  }

  const discoveredSkillPaths = [...discoveredSet].sort((left, right) => {
    const depthDiff = countPathDepth(left) - countPathDepth(right);
    if (depthDiff !== 0) return depthDiff;
    return left.localeCompare(right);
  });

  let sortedBlobs: readonly IndexedTreeBlob[] | null = alreadySortedByNormPath ? blobs : null;
  const ensureSortedBlobs = (): readonly IndexedTreeBlob[] => {
    if (!sortedBlobs) {
      sortedBlobs = [...blobs].sort((a, b) => (
        a.normPath < b.normPath ? -1 : a.normPath > b.normPath ? 1 : a.order - b.order
      ));
    }
    return sortedBlobs;
  };

  return {
    skillMdByDir,
    exactSkillMdByDir,
    licenseBlobsByDir,
    licenseBlobs,
    rootEntriesByPath,
    discoveredSkillPaths,
    blobs,
    getBlobsForSkillPath(skillPath: string | null | undefined): readonly IndexedTreeBlob[] {
      const normalizedScope = normalizeSkillScopePrefix(skillPath);
      if (!normalizedScope) {
        return blobs;
      }
      const ordered = ensureSortedBlobs();
      // '/' is ASCII 47 and '0' is ASCII 48, so [scope + '/', scope + '0') matches
      // every string starting with `${normalizedScope}/` in UTF-16 code-unit order.
      const startKey = `${normalizedScope}/`;
      const endKey = `${normalizedScope}0`;
      const startIdx = lowerBoundByNormPath(ordered, startKey);
      const endIdx = lowerBoundByNormPath(ordered, endKey);
      if (startIdx >= endIdx) {
        return EMPTY_INDEXED_BLOBS;
      }
      const matched = ordered.slice(startIdx, endIdx);
      if (!alreadySortedByNormPath && matched.length > 1) {
        matched.sort((a, b) => a.order - b.order);
      }
      return matched;
    },
    findBlobByExactPath(exactPath: string): GitHubTreeItem | undefined {
      if (!exactPath.includes('/')) {
        const rootEntry = rootEntriesByPath.get(exactPath);
        return rootEntry?.type === 'blob' ? rootEntry : undefined;
      }
      const targetNorm = normalizeTreeItemPath(exactPath);
      const ordered = ensureSortedBlobs();
      let idx = lowerBoundByNormPath(ordered, targetNorm);
      while (idx < ordered.length && ordered[idx].normPath === targetNorm) {
        if (ordered[idx].item.path === exactPath) {
          return ordered[idx].item;
        }
        idx++;
      }
      return undefined;
    },
  };
}

const repositoryTreeIndexCache = new WeakMap<GitHubTreeResponse, RepositoryTreeIndex>();

export function getOrBuildRepositoryTreeIndex(tree: GitHubTreeResponse): RepositoryTreeIndex {
  let cached = repositoryTreeIndexCache.get(tree);
  if (!cached) {
    cached = buildRepositoryTreeIndex(tree);
    repositoryTreeIndexCache.set(tree, cached);
  }
  return cached;
}

interface LicenseFile {
  path: string;
  sha: string;
  license?: { spdx_id?: string } | null;
  size: number;
  encoding: string;
  content: string;
}

const ENTERPRISE_SUBDIR_PREFIX = /^(?:ee|enterprise|commercial|proprietary)\//i;

function inLicenseScope(
  path: string,
  skillPath: string,
  exactSkillMdByDir?: ReadonlyMap<string, GitHubTreeItem>
): boolean {
  const lastSlash = path.lastIndexOf('/');
  const directory = lastSlash === -1 ? '' : path.slice(0, lastSlash);
  if (!directory) return true;
  if (!skillPath) {
    if (ENTERPRISE_SUBDIR_PREFIX.test(path)) return false;
    // Do not let a nested sibling skill's private/custom license file poison a root SKILL.md.
    if (exactSkillMdByDir && exactSkillMdByDir.size > 1) {
      let cursor = directory;
      while (cursor) {
        if (exactSkillMdByDir.has(cursor)) return false;
        const slash = cursor.lastIndexOf('/');
        cursor = slash === -1 ? '' : cursor.slice(0, slash);
      }
    }
    return true;
  }
  return directory === skillPath
    || skillPath.startsWith(directory + '/')
    || directory.startsWith(skillPath + '/');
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
    if (!entry.sha || !entry.size || entry.size > maxSize || !REGULAR_BLOB_MODE.test(entry.mode)) {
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
    indexedTree?: GitHubTreeResponse | null,
    indexedTreeIndex?: RepositoryTreeIndex | null
  ): Promise<{ withdrawn: number; coversPreviousGrant: boolean }> {
    const evidence = this.roots.get(head);
    if (!evidence) return { withdrawn: 0, coversPreviousGrant: false };
    const root = await evidence;
    const primary = root ? this.assessRoot(root) : null;
    // If the tree was validated and review() deliberately refrained from setting
    // blockingRootNotices (e.g. LICENSE-MIT coexisting with LICENSE-ENTERPRISE),
    // do not treat a supplementary primary response as a repo-wide block.
    const effectivePrimary = primary?.status === 'restricted'
      && this.validatedTrees.has(head)
      && !this.blockingRootNotices.has(head)
      ? unknownLicense(primary.source)
      : primary;
    const notice = this.blockingRootNotices.get(head) ?? effectivePrimary;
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
      if (tree && !tree.truncated) {
        const treeIndex = (indexedTree && tree === indexedTree ? indexedTreeIndex : null)
          ?? getOrBuildRepositoryTreeIndex(tree);
        if (!treeIndex.rootEntriesByPath.has(previousPath)) removed = previousPath;
      }
    }
    const key = head + ':' + (notice?.status ?? 'absent') + ':' + (notice?.source ?? removed ?? '');
    const mayCoverPreviousGrant = Boolean(removed || notice?.status === 'restricted');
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
    indexed?: {
      tree: GitHubTreeResponse | null;
      treeIndex?: RepositoryTreeIndex | null;
      markdown: string;
      contents: ReadonlyMap<string, string>;
    }
  ): Promise<LicenseAssessment> {
    let rootPromise = this.roots.get(ref);
    if (!rootPromise) {
      rootPromise = githubFetch<LicenseFile>(this.url + '/license?ref=' + encodeURIComponent(ref), this.options);
      this.roots.set(ref, rootPromise);
    }
    const root = await rootPromise;
    const rootDecision = root ? this.assessRoot(root) : null;
    // Keep the 1-request fast withdrawal when the primary LICENSE/COPYING itself is
    // restricted, while inspecting the tree for supplementary files like LICENSE-ENTERPRISE
    // that may coexist with LICENSE-MIT in open-core repositories.
    if (rootDecision?.status === 'restricted' && (!root || !RESTRICTIVE_FILENAME_PATTERN.test(root.path))) {
      return rootDecision;
    }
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
    const treeIndex = (indexed?.tree === tree ? indexed.treeIndex : null) ?? getOrBuildRepositoryTreeIndex(tree);
    if (root) {
      const rootEntry = !root.path.includes('/')
        ? treeIndex.rootEntriesByPath.get(root.path)
        : treeIndex.findBlobByExactPath(root.path);
      if (!rootEntry || rootEntry.sha !== root.sha || !REGULAR_BLOB_MODE.test(rootEntry.mode)) {
        this.revisionMismatchedRefs.add(ref);
        return unknownLicense('license_revision_mismatch');
      }
    }
    this.validatedTrees.add(ref);
    const md = treeIndex.exactSkillMdByDir.get(skillPath);
    if (!md || !REGULAR_BLOB_MODE.test(md.mode)) return unavailableLicense('missing_skill');
    const markdown = indexed?.markdown ?? await this.loadText(md, 512 * 1024, ref);
    if (!markdown) return unknownLicense(md.path);

    const notices: LicenseAssessment[] = [];
    const scoped: GitHubTreeItem[] = [];
    for (let i = 0; i < treeIndex.licenseBlobs.length; i++) {
      const entry = treeIndex.licenseBlobs[i];
      if (entry.path !== root?.path && inLicenseScope(entry.path, skillPath, treeIndex.exactSkillMdByDir)) {
        scoped.push(entry);
        if (scoped.length > 4) {
          // Additional distinct notices over budget require review. Never silently drop the tail.
          return unknownLicense('multiple_license_files');
        }
      }
    }
    let firstRestrictedRoot: LicenseAssessment | null = rootDecision?.status === 'restricted' ? rootDecision : null;
    let hasNonSupplementaryRestrictedRoot = Boolean(
      rootDecision?.status === 'restricted' && (!root || !RESTRICTIVE_FILENAME_PATTERN.test(root.path))
    );
    let hasRedistributableRoot = rootDecision?.status === 'redistributable';
    for (const entry of scoped) {
      if (!REGULAR_BLOB_MODE.test(entry.mode) || (entry.size ?? Infinity) > LICENSE_TEXT_LIMIT) return unknownLicense(entry.path);
      if (rootDecision && entry.sha === root?.sha) {
        notices.push({ ...rootDecision, source: entry.path });
        continue;
      }
      const insideSkill = !skillPath || entry.path.startsWith(skillPath + '/');
      const relative = skillPath ? entry.path.slice(skillPath.length + 1) : entry.path;
      const content = (insideSkill ? indexed?.contents.get(relative) : undefined) ?? await this.loadText(entry, LICENSE_TEXT_LIMIT, ref);
      const notice = assessLicenseFile(content, entry.path);
      notices.push(notice);
      if (!entry.path.includes('/')) {
        if (notice.status === 'redistributable') {
          hasRedistributableRoot = true;
        } else if (notice.status === 'restricted') {
          firstRestrictedRoot ??= notice;
          if (!RESTRICTIVE_FILENAME_PATTERN.test(entry.path)) {
            hasNonSupplementaryRestrictedRoot = true;
          }
        }
      }
    }
    // Block the entire repository only when no verified open-source root license
    // coexists with a supplementary open-core file (e.g. LICENSE + LICENSE-ENTERPRISE).
    if (firstRestrictedRoot && (hasNonSupplementaryRestrictedRoot || !hasRedistributableRoot)) {
      this.blockingRootNotices.set(ref, firstRestrictedRoot);
    }
    const inherited = notices.find(notice => {
      const slashIndex = notice.source.lastIndexOf('/');
      const directory = slashIndex === -1 ? '' : notice.source.slice(0, slashIndex);
      return !directory || directory === skillPath || skillPath.startsWith(directory + '/');
    });
    return assessSkillLicense(markdown, notices, rootDecision ?? inherited, skillPath);
  }

  async hasDiscoverableSkills(ref: string): Promise<boolean> {
    const tree = await this.trees.get(ref);
    if (!tree) return false;
    return getOrBuildRepositoryTreeIndex(tree).discoveredSkillPaths.length > 0;
  }
}
