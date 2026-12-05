import { graphQLErrorLooksNotFound, githubGraphqlRequest, type GraphQLErrorItem, type GitHubGraphqlRequestOptions } from './graphql';

export interface BatchRepoInput {
  owner: string;
  name: string;
  id: string;
}

export interface BatchRepoMetadata {
  visibility?: string;
  nameWithOwner?: string;
  defaultBranchRef?: { target?: { oid: string } | null } | null;
  licenseInfo?: { spdxId?: string | null } | null;
  stargazerCount: number;
  forkCount: number;
  pushedAt: string | null;
  description?: string | null;
  repositoryTopics?: {
    nodes: Array<{ topic: { name: string } }>;
  };
}

export interface GitHubBatchRepoMetadataOptions extends GitHubGraphqlRequestOptions {
  includeExtendedMetadata?: boolean;
  includePublicHead?: boolean;
  includeLicenseHints?: boolean;
  onUnavailable?: (repo: BatchRepoInput, reason: 'nonpublic' | 'not_found') => Promise<void>;
  onChunkError?: (chunk: BatchRepoInput[], error: unknown) => void;
  continueOnChunkError?: boolean;
}

export const GRAPHQL_REPO_METADATA_BATCH_SIZE = 50;

function getRepoKey(owner: string, name: string): string {
  return `${owner.toLowerCase()}/${name.toLowerCase()}`;
}

function toGraphqlString(value: string): string {
  return JSON.stringify(value);
}

export function estimateGraphqlBatchRepoMetadataCalls(
  repos: Array<Pick<BatchRepoInput, 'owner' | 'name'>>
): number {
  const uniqueRepoKeys = new Set<string>();

  for (const repo of repos) {
    if (!repo.owner || !repo.name) continue;
    uniqueRepoKeys.add(getRepoKey(repo.owner, repo.name));
  }

  if (uniqueRepoKeys.size === 0) {
    return 0;
  }

  return Math.ceil(uniqueRepoKeys.size / GRAPHQL_REPO_METADATA_BATCH_SIZE);
}

export async function graphqlBatchRepoMetadata(
  repos: BatchRepoInput[],
  options: GitHubBatchRepoMetadataOptions
): Promise<Map<string, BatchRepoMetadata>> {
  const {
    includeExtendedMetadata = true,
    includePublicHead = false,
    includeLicenseHints = false,
    onUnavailable,
    onChunkError,
    continueOnChunkError = false,
    ...requestOptions
  } = options;
  const results = new Map<string, BatchRepoMetadata>();
  if (repos.length === 0) return results;

  const uniqueRepos = new Map<string, BatchRepoInput & { ids: string[] }>();
  for (const repo of repos) {
    if (!repo.owner || !repo.name || !repo.id) continue;

    const key = getRepoKey(repo.owner, repo.name);
    const existing = uniqueRepos.get(key);
    if (existing) {
      existing.ids.push(repo.id);
      continue;
    }

    uniqueRepos.set(key, { ...repo, ids: [repo.id] });
  }

  const uniqueRepoList = Array.from(uniqueRepos.values());

  for (let offset = 0; offset < uniqueRepoList.length; offset += GRAPHQL_REPO_METADATA_BATCH_SIZE) {
    const chunk = uniqueRepoList.slice(offset, offset + GRAPHQL_REPO_METADATA_BATCH_SIZE);

    const repoQueries = chunk.map((repo, idx) => {
      const alias = `repo${idx}`;
      return `${alias}: repository(owner: ${toGraphqlString(repo.owner)}, name: ${toGraphqlString(repo.name)}) {
        stargazerCount
        forkCount
        pushedAt
        ${onUnavailable || includePublicHead ? 'visibility' : ''}
        ${includePublicHead ? 'nameWithOwner defaultBranchRef { target { oid } }' : ''}
        ${includeLicenseHints ? 'licenseInfo { spdxId }' : ''}
        ${includeExtendedMetadata ? `description
        repositoryTopics(first: 10) {
          nodes { topic { name } }
        }` : ''}
      }`;
    }).join('\n');

    const query = `query { ${repoQueries} }`;
    let data: Record<string, BatchRepoMetadata | null>;
    let errors: GraphQLErrorItem[];
    try {
      ({ data, errors } = await githubGraphqlRequest<Record<string, BatchRepoMetadata | null>>(query, undefined, {
        ...requestOptions,
        allowPartialData: true,
      }));
    } catch (error) {
      if (!continueOnChunkError) {
        throw error;
      }
      onChunkError?.(chunk.flatMap((repo) => repo.ids.map((id) => ({ owner: repo.owner, name: repo.name, id }))), error);
      console.error('GitHub GraphQL metadata chunk failed:', error);
      continue;
    }

    for (const [idx, repo] of chunk.entries()) {
      const alias = `repo${idx}`;
      const repoData = data?.[alias];
      if (onUnavailable && (repoData?.visibility === 'PRIVATE' || repoData?.visibility === 'INTERNAL')) {
        await onUnavailable(repo, 'nonpublic');
        continue;
      }
      if (!repoData) {
        // Only per-repository NOT_FOUND errors identify a missing repository.
        // Rate limits, whole-query failures and unrelated nulls never remove data.
        if (onUnavailable && errors?.some(e => e.path?.length === 1 && e.path[0] === alias
          && graphQLErrorLooksNotFound(e))) {
          await onUnavailable(repo, 'not_found');
        }
        continue;
      }
      for (const id of repo.ids) results.set(id, repoData);
    }
  }

  return results;
}

export interface ResurrectionRepoMetadata {
  stargazerCount: number;
  pushedAt: string;
}

export async function graphqlRepoResurrectionMetadata(
  owner: string,
  name: string,
  options: GitHubGraphqlRequestOptions
): Promise<ResurrectionRepoMetadata | null> {
  const query = `
    query($owner: String!, $name: String!) {
      repository(owner: $owner, name: $name) {
        stargazerCount
        pushedAt
      }
    }
  `;

  const { data } = await githubGraphqlRequest<{
    repository: ResurrectionRepoMetadata | null;
  }>(query, { owner, name }, {
    ...options,
    allowPartialData: true,
  });

  return data.repository || null;
}
