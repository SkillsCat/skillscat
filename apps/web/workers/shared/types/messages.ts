export interface IndexingMessage {
  type: 'check_skill';
  repoOwner: string;
  repoName: string;
  eventId?: string;
  eventType?: string;
  createdAt?: string;
  headSha?: string;
  gitRef?: string;
  skillPath?: string;
  skillFilePath?: string;
  submittedBy?: string;
  submittedAt?: string;
  submissionUserId?: string;
  forceReindex?: boolean;
  /** Owner-requested sync of already linked public paths. An empty skillPath targets only the root. */
  refreshOwnerId?: number;
  refreshAfterPath?: string;
  /** The signed-in user requesting this refresh, never a token or session identifier. */
  refreshActorId?: string;
  refreshOrgId?: string;
  refreshWithGithub?: boolean;
  queuedAsPending?: boolean;
  /** Internal counter for bounded self-requeue backoff before native Queue retries take over. */
  rateLimitDeferrals?: number;
  discoveryPathOffset?: number;
  discoverySource?: 'github-repo-search' | 'github-events' | 'github-code-search' | 'github-repo-search-html' | 'x-search' | 'github-topics' | 'awesome-lists' | 'bluesky-search';
  discoveryFingerprint?: string;
}

export interface ClassificationMessage {
  type: 'classify';
  skillId: string;
  skillSlug?: string;
  repoOwner: string;
  repoName: string;
  skillMdPath: string;
  /** Pins any queued hints to the indexed SKILL.md revision. */
  sourceHash?: string;
  frontmatterCategories?: string[];
}

export interface SecurityAnalysisMessage {
  type: 'analyze_security';
  skillId: string;
  trigger: 'content_update' | 'report' | 'trending_head' | 'manual';
  requestedTier?: 'free' | 'premium' | 'auto';
  forceRefresh?: boolean;
}
