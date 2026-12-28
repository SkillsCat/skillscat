const MAX_QUERY_TOKENS = 8;
const MIN_QUERY_TOKEN_LENGTH = 2;
const TOKEN_SPLIT_REGEX = /[^\p{L}\p{N}]+/u;

// A path already has an indexed literal prefix. Splitting owner/skills/name
// would also fetch every document with a term starting in "skills" or "skill".
// Keep short abbreviations such as CI/CD and UI/UX searchable as words.
export function isSkillPathQuery(query: string): boolean {
  return /^[\p{L}\p{N}_.-]+\/[\p{L}\p{N}_./~-]*$/u.test(query) && !/^\p{L}{1,2}\/\p{L}{1,2}$/u.test(query);
}

export function splitQueryTokens(normalizedQuery: string): string[] {
  const tokens = new Set<string>();
  for (const token of normalizedQuery.split(TOKEN_SPLIT_REGEX)) {
    if (token.length < MIN_QUERY_TOKEN_LENGTH) continue;
    tokens.add(token);
    if (tokens.size >= MAX_QUERY_TOKENS) break;
  }
  return Array.from(tokens);
}
