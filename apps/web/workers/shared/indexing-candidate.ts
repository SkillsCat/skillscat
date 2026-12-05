export function buildProcessedCandidateKey(
  owner: string,
  repo: string,
  skillPath: string | null | undefined,
  headSha: string
): string {
  return `indexing:processed:${owner.toLowerCase()}/${repo.toLowerCase()}:${(skillPath || '').toLowerCase()}:${headSha.toLowerCase()}`;
}
