import { firstPublishedSql, seoFreshnessSql } from '../seo/freshness';
import { sqliteTable, text, integer, real, primaryKey, index, uniqueIndex } from 'drizzle-orm/sqlite-core';
import { sql, relations } from 'drizzle-orm';
import { buildRecentActivitySortSql, buildTopRatedSortScoreSql } from '../ranking';
import { BLOCKED_SECURITY_SQL } from '../security/discovery';

const TOP_RATED_SORT_SCORE_SQL = buildTopRatedSortScoreSql('stars', 'download_count_90d', 'trending_score');
const TOP_RATED_RECENT_ACTIVITY_SQL = buildRecentActivitySortSql('last_commit_at', 'updated_at');

// ========== Better Auth Tables ==========
export const user = sqliteTable('user', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  email: text('email').notNull().unique(),
  emailVerified: integer('email_verified', { mode: 'boolean' }).notNull(),
  image: text('image'),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull(),
}, (table) => [
  index('user_name_idx').on(table.name),
  index('user_verified_email_idx').on(sql.raw('LOWER(email)')).where(sql`${table.emailVerified} = 1`),
]);

export const session = sqliteTable('session', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull().references(() => user.id, { onDelete: 'cascade' }),
  token: text('token').notNull().unique(),
  expiresAt: integer('expires_at', { mode: 'timestamp' }).notNull(),
  ipAddress: text('ip_address'),
  userAgent: text('user_agent'),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull(),
}, (table) => [
  index('session_user_idx').on(table.userId),
]);

export const account = sqliteTable('account', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull().references(() => user.id, { onDelete: 'cascade' }),
  // Required by better-auth >= 1.7: OAuth identities are keyed by (issuer, accountId).
  issuer: text('issuer'),
  accountId: text('account_id').notNull(),
  providerId: text('provider_id').notNull(),
  accessToken: text('access_token'),
  refreshToken: text('refresh_token'),
  accessTokenExpiresAt: integer('access_token_expires_at', { mode: 'timestamp' }),
  refreshTokenExpiresAt: integer('refresh_token_expires_at', { mode: 'timestamp' }),
  scope: text('scope'),
  idToken: text('id_token'),
  password: text('password'),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull(),
}, (table) => [
  index('account_user_idx').on(table.userId),
  index('account_provider_account_idx').on(table.providerId, table.accountId),
  uniqueIndex('account_issuer_account_idx').on(table.issuer, table.accountId),
]);

// Relations required by better-auth >= 1.7 adapter joins (findAccountOwnerByKey,
// findUserByEmail with includeAccounts). The adapter pluralizes join keys, so the
// `one` side is exposed as `users` / `accounts`.
export const userRelations = relations(user, ({ many }) => ({
  accounts: many(account),
  sessions: many(session),
}));

export const sessionRelations = relations(session, ({ one }) => ({
  users: one(user, { fields: [session.userId], references: [user.id] }),
}));

export const accountRelations = relations(account, ({ one }) => ({
  users: one(user, { fields: [account.userId], references: [user.id] }),
}));

export const verification = sqliteTable('verification', {
  id: text('id').primaryKey(),
  identifier: text('identifier').notNull(),
  value: text('value').notNull(),
  expiresAt: integer('expires_at', { mode: 'timestamp' }).notNull(),
  createdAt: integer('created_at', { mode: 'timestamp' }),
  updatedAt: integer('updated_at', { mode: 'timestamp' }),
});

// ========== Organizations ==========
export const organizations = sqliteTable('organizations', {
  id: text('id').primaryKey(),
  name: text('name').notNull().unique(),
  slug: text('slug').notNull().unique(),
  displayName: text('display_name'),
  description: text('description'),
  avatarUrl: text('avatar_url'),
  visibility: text('visibility', { enum: ['public', 'private'] }).notNull().default('public'),
  githubOrgId: integer('github_org_id'),
  verifiedAt: integer('verified_at', { mode: 'timestamp_ms' }),
  ownerId: text('owner_id').notNull(),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull().default(sql`(unixepoch() * 1000)`),
  updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull().default(sql`(unixepoch() * 1000)`)
}, (table) => [
  index('organizations_verified_github_idx').on(table.githubOrgId).where(sql`${table.verifiedAt} IS NOT NULL`),
  index('organizations_slug_idx').on(table.slug),
  index('organizations_slug_nocase_idx').on(sql.raw('slug COLLATE NOCASE')),
  index('organizations_owner_idx').on(table.ownerId),
  index('organizations_updated_idx').on(table.updatedAt)
]);

// ========== Organization Members ==========
export const orgMembers = sqliteTable('org_members', {
  orgId: text('org_id').notNull().references(() => organizations.id, { onDelete: 'cascade' }),
  userId: text('user_id').notNull(),
  role: text('role').notNull().default('member'), // 'owner', 'member'
  invitedBy: text('invited_by'),
  joinedAt: integer('joined_at', { mode: 'timestamp_ms' }).notNull().default(sql`(unixepoch() * 1000)`)
}, (table) => [
  primaryKey({ columns: [table.orgId, table.userId] }),
  index('org_members_user_idx').on(table.userId)
]);

// Reviewed takedowns survive rediscovery. Upstream exclusions may be lifted after fresh public verification.
export const githubIndexExclusions = sqliteTable('github_index_exclusions', {
  repository: text('repository').primaryKey(),
  reason: text('reason').notNull().default('reviewed'),
});

export const githubVisibilityPreferences = sqliteTable('github_visibility_preferences', {
  githubOwnerId: integer('github_owner_id').notNull(),
  // An empty repository is the owner's default for newly indexed skills.
  repository: text('repository').notNull(),
  skillPath: text('skill_path').notNull(),
  visibility: text('visibility', { enum: ['public', 'private', 'unlisted'] }).notNull(),
}, (table) => [
  primaryKey({ columns: [table.githubOwnerId, table.repository, table.skillPath] }),
]);

const CATEGORY_CLASSIFICATION_RANK_SQL = `CASE
        WHEN classification_method = 'direct' THEN 0
        WHEN classification_method = 'ai' THEN 1
        WHEN classification_method = 'keyword' THEN 2
        ELSE 3
      END ASC`;

// ========== Skills ==========
export const skills = sqliteTable('skills', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  slug: text('slug').notNull(),
  description: text('description'),
  firstPublishedAt: integer('first_published_at'),
  contentUpdatedAt: integer('content_updated_at'),
  summary: text('summary'), // AI-generated functional summary shown above README on the detail page
  githubUrl: text('github_url'), // Not unique - multi-skill repos share the same URL
  repoOwner: text('repo_owner'),
  repoName: text('repo_name'),
  skillPath: text('skill_path'),
  stars: integer('stars').default(0),
  forks: integer('forks').default(0),
  starSnapshots: text('star_snapshots'), // JSON: [{d, s}]
  trendingScore: real('trending_score').default(0),
  fileStructure: text('file_structure'), // JSON
  commitSha: text('commit_sha'), // 存储最新索引的 commit SHA
  readme: text('readme'),
  lastCommitAt: integer('last_commit_at'),
  skillMdFirstCommitAt: integer('skill_md_first_commit_at'),
  repoCreatedAt: integer('repo_created_at'),
  // New fields for private skills
  visibility: text('visibility').notNull().default('public'), // 'public', 'private', 'unlisted'
  ownerId: text('owner_id'), // Better Auth user ID
  orgId: text('org_id').references(() => organizations.id, { onDelete: 'set null' }),
  githubOwnerId: integer('github_owner_id'),
  githubHiddenVisibility: text('github_hidden_visibility'),
  sourceType: text('source_type').notNull().default('github'), // 'github', 'upload'
  contentHash: text('content_hash'), // SHA-256 hash for duplicate detection
  licenseStatus: text('license_status').notNull().default('pending'),
  licenseLabel: text('license_label'),
  licenseSource: text('license_source'),
  licenseCheckedAt: integer('license_checked_at'),
  licenseCheckedHead: text('license_checked_head'),
  licenseCheckedCommit: text('license_checked_commit'),
  licenseNextCheckAt: integer('license_next_check_at').default(0),
  qualityStatus: text('quality_status').notNull().default('pending'),
  qualityReason: text('quality_reason'),
  qualityVersion: integer('quality_version').notNull().default(0),
  qualityNextReviewAt: integer('quality_next_review_at').notNull().default(0),
  sourceId: text('source_id'),
  currentSnapshotId: text('current_snapshot_id'),
  currentVersionId: text('current_version_id'),
  originSkillId: text('origin_skill_id'),
  originSlug: text('origin_slug'),
  originRepoOwner: text('origin_repo_owner'),
  originRepoName: text('origin_repo_name'),
  originSkillPath: text('origin_skill_path'),
  originCommitSha: text('origin_commit_sha'),
  originRelationType: text('origin_relation_type'),
  verifiedRepoUrl: text('verified_repo_url'), // For private-to-public conversion
  // Cost optimization: tiered update system
  tier: text('tier').notNull().default('cold'), // 'hot', 'warm', 'cool', 'cold', 'archived'
  lastAccessedAt: integer('last_accessed_at', { mode: 'timestamp_ms' }),
  accessCount7d: integer('access_count_7d').notNull().default(0),
  accessCount30d: integer('access_count_30d').notNull().default(0),
  nextUpdateAt: integer('next_update_at', { mode: 'timestamp_ms' }),
  downloadCount7d: integer('download_count_7d').notNull().default(0),
  downloadCount30d: integer('download_count_30d').notNull().default(0),
  downloadCount90d: integer('download_count_90d').notNull().default(0),
  classificationMethod: text('classification_method'), // 'ai', 'keyword', 'skipped'
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull().default(sql`(unixepoch() * 1000)`),
  updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull().default(sql`(unixepoch() * 1000)`),
  indexedAt: integer('indexed_at', { mode: 'timestamp_ms' }).notNull().default(sql`(unixepoch() * 1000)`)
}, (table) => [
  uniqueIndex('skills_slug_unique').on(table.slug),
  index('skills_trending_idx').on(table.trendingScore),
  index('skills_stars_idx').on(table.stars),
  index('skills_indexed_idx').on(table.indexedAt),
  index('skills_quality_review_idx').on(table.qualityStatus, table.qualityNextReviewAt, table.id)
    .where(sql`${table.visibility} = 'public'`),
  index('skills_discovery_recent_idx').on(sql.raw(`${firstPublishedSql()} DESC`), table.id)
    .where(sql`${table.visibility} = 'public' AND ${table.qualityStatus} = 'eligible'`),
  index('skills_discovery_trending_idx').on(sql.raw('trending_score DESC'), table.id)
    .where(sql`${table.visibility} = 'public' AND ${table.qualityStatus} = 'eligible'`),
  index('skills_discovery_top_idx').on(
    sql.raw(`${TOP_RATED_SORT_SCORE_SQL} DESC`), sql.raw('stars DESC'),
    sql.raw('download_count_90d DESC'), sql.raw('download_count_30d DESC'),
    sql.raw('trending_score DESC'), sql.raw(`${TOP_RATED_RECENT_ACTIVITY_SQL} DESC`)
  ).where(sql`${table.visibility} = 'public' AND ${table.qualityStatus} = 'eligible'`),
  index('skills_licensed_recent_idx').on(sql.raw(`${firstPublishedSql()} DESC`), table.id)
    .where(sql`${table.visibility} = 'public' AND ${table.qualityStatus} = 'eligible' AND ${table.licenseStatus} = 'redistributable'`),
  index('skills_licensed_trending_idx').on(sql.raw('trending_score DESC'), table.id)
    .where(sql`${table.visibility} = 'public' AND ${table.qualityStatus} = 'eligible' AND ${table.licenseStatus} = 'redistributable'`),
  index('skills_licensed_top_idx').on(
    sql.raw(`${TOP_RATED_SORT_SCORE_SQL} DESC`), sql.raw('stars DESC'),
    sql.raw('download_count_90d DESC'), sql.raw('download_count_30d DESC'),
    sql.raw('trending_score DESC'), sql.raw(`${TOP_RATED_RECENT_ACTIVITY_SQL} DESC`)
  ).where(sql`${table.visibility} = 'public' AND ${table.qualityStatus} = 'eligible' AND ${table.licenseStatus} = 'redistributable'`),
  index('skills_catalog_recent_idx').on(sql.raw(`${firstPublishedSql()} DESC`), table.id, table.licenseStatus, table.qualityStatus, table.visibility)
    .where(sql`${table.visibility} = 'public' AND ${table.qualityStatus} = 'eligible' AND ${table.licenseStatus} NOT IN ('restricted', 'unavailable')`),
  index('skills_catalog_trending_idx').on(sql.raw('trending_score DESC'), table.id, table.licenseStatus, table.qualityStatus, table.visibility)
    .where(sql`${table.visibility} = 'public' AND ${table.qualityStatus} = 'eligible' AND ${table.licenseStatus} NOT IN ('restricted', 'unavailable')`),
  index('skills_catalog_top_idx').on(
    sql.raw(`${TOP_RATED_SORT_SCORE_SQL} DESC`), sql.raw('stars DESC'),
    sql.raw('download_count_90d DESC'), sql.raw('download_count_30d DESC'),
    sql.raw('trending_score DESC'), sql.raw(`${TOP_RATED_RECENT_ACTIVITY_SQL} DESC`)
  ).where(sql`${table.visibility} = 'public' AND ${table.qualityStatus} = 'eligible' AND ${table.licenseStatus} NOT IN ('restricted', 'unavailable')`),
  index('skills_license_review_idx').on(table.licenseNextCheckAt, table.repoOwner, table.repoName, table.id)
    .where(sql`${table.licenseNextCheckAt} IS NOT NULL`),
  index('skills_licensed_public_rank_idx').on(sql.raw('trending_score DESC'), table.id)
    .where(sql`${table.visibility} = 'public' AND ${table.licenseStatus} = 'redistributable'`),
  index('skills_catalog_public_rank_idx').on(sql.raw('trending_score DESC'), table.id, table.licenseStatus, table.visibility)
    .where(sql`${table.visibility} = 'public' AND ${table.licenseStatus} NOT IN ('restricted', 'unavailable')`),
  index('skills_public_first_published_idx').on(sql.raw(`${firstPublishedSql()} DESC`), table.id).where(sql`${table.visibility} = 'public'`),
  index('skills_public_seo_freshness_idx').on(sql.raw(`${seoFreshnessSql()} DESC`), table.slug).where(sql`${table.visibility} = 'public'`),
  index('skills_public_content_updated_idx').on(table.contentUpdatedAt, table.slug).where(sql`${table.visibility} = 'public'`),
  index('skills_visibility_idx').on(table.visibility),
  index('skills_visibility_id_idx').on(table.visibility, table.id),
  index('skills_visibility_name_idx').on(table.visibility, table.name),
  index('skills_visibility_lower_name_idx').on(table.visibility, sql.raw('LOWER(name)')),
  index('skills_visibility_repo_owner_idx').on(table.visibility, table.repoOwner),
  index('skills_visibility_lower_repo_owner_idx').on(table.visibility, sql.raw('LOWER(repo_owner)')),
  index('skills_visibility_repo_name_idx').on(table.visibility, table.repoName),
  index('skills_visibility_lower_repo_name_idx').on(table.visibility, sql.raw('LOWER(repo_name)')),
  index('skills_visibility_slug_idx').on(table.visibility, table.slug),
  index('skills_visibility_lower_slug_idx').on(table.visibility, sql.raw('LOWER(slug)')),
  index('skills_visibility_org_idx').on(table.visibility, table.orgId),
  index('skills_visibility_trending_desc_idx').on(table.visibility, table.trendingScore),
  index('skills_public_trending_id_idx')
    .on(sql.raw('trending_score DESC'), table.id)
    .where(sql`${table.visibility} = 'public'`),
  index('skills_public_category_rank_idx')
    .on(
      sql.raw(CATEGORY_CLASSIFICATION_RANK_SQL),
      sql.raw('trending_score DESC'),
      table.id
    )
    .where(sql`${table.visibility} = 'public'`),
  index('skills_licensed_category_rank_idx').on(sql.raw(CATEGORY_CLASSIFICATION_RANK_SQL), sql.raw('trending_score DESC'), table.id)
    .where(sql`${table.visibility} = 'public' AND ${table.licenseStatus} = 'redistributable'`),
  index('skills_catalog_category_rank_idx').on(sql.raw(CATEGORY_CLASSIFICATION_RANK_SQL), sql.raw('trending_score DESC'), table.id, table.licenseStatus, table.visibility)
    .where(sql`${table.visibility} = 'public' AND ${table.licenseStatus} NOT IN ('restricted', 'unavailable')`),
  index('skills_visibility_stars_desc_idx').on(table.visibility, table.stars),
  index('skills_repo_visibility_trending_idx').on(table.repoOwner, table.visibility, table.trendingScore),
  index('skills_visibility_recent_expr_idx').on(
    table.visibility,
    sql`CASE WHEN last_commit_at IS NULL THEN indexed_at ELSE last_commit_at END DESC`
  ),
  index('skills_unclaimed_github_owner_idx').on(table.githubOwnerId).where(sql`${table.ownerId} IS NULL AND ${table.sourceType} = 'github'`),
  index('skills_hidden_github_repo_idx').on(sql.raw('repo_owner COLLATE NOCASE'), sql.raw('repo_name COLLATE NOCASE'))
    .where(sql`${table.githubHiddenVisibility} IS NOT NULL`),
  index('skills_owner_idx').on(table.ownerId),
  index('skills_owner_created_idx').on(table.ownerId, table.createdAt),
  index('skills_owner_visibility_stars_idx').on(table.ownerId, table.visibility, table.stars),
  index('skills_org_stars_created_idx').on(table.orgId, table.stars, table.createdAt),
  index('skills_org_visibility_stars_created_idx').on(table.orgId, table.visibility, table.stars, table.createdAt),
  index('skills_content_hash_idx').on(table.contentHash),
  index('skills_source_idx').on(table.sourceId),
  index('skills_current_snapshot_idx').on(table.currentSnapshotId),
  index('skills_current_version_idx').on(table.currentVersionId),
  index('skills_origin_skill_idx').on(table.originSkillId),
  index('skills_origin_slug_idx').on(table.originSlug),
  // Cost optimization indexes
  index('skills_tier_idx').on(table.tier),
  index('skills_next_update_idx').on(table.nextUpdateAt),
  index('skills_nonzero_download_counts_idx')
    .on(table.id)
    .where(sql`${table.downloadCount7d} != 0 OR ${table.downloadCount30d} != 0 OR ${table.downloadCount90d} != 0`),
  index('skills_nonzero_access_counts_idx')
    .on(table.id)
    .where(sql`${table.accessCount7d} != 0 OR ${table.accessCount30d} != 0`),
  index('skills_public_tier_due_idx')
    .on(table.tier, table.nextUpdateAt)
    .where(sql`${table.visibility} = 'public'`),
  index('skills_top_public_rank_expr_idx')
    .on(
      sql.raw(`${TOP_RATED_SORT_SCORE_SQL} DESC`),
      sql.raw(`stars DESC`),
      sql.raw(`download_count_90d DESC`),
      sql.raw(`download_count_30d DESC`),
      sql.raw(`trending_score DESC`),
      sql.raw(`${TOP_RATED_RECENT_ACTIVITY_SQL} DESC`)
    )
    .where(sql.raw(`visibility = 'public'`)),
  index('skills_public_openclaw_updated_slug_idx')
    .on(
      sql.raw('CASE WHEN last_commit_at IS NULL THEN updated_at ELSE last_commit_at END DESC'),
      table.slug
    )
    .where(sql`${table.visibility} = 'public'`),
  index('skills_public_repo_owner_sitemap_freshness_idx')
    .on(
      table.repoOwner,
      sql.raw('CASE WHEN last_commit_at IS NULL THEN updated_at ELSE last_commit_at END DESC')
    )
    .where(sql`${table.visibility} = 'public' AND ${table.repoOwner} IS NOT NULL`),
  index('skills_public_org_sitemap_freshness_idx')
    .on(
      table.orgId,
      sql.raw('CASE WHEN last_commit_at IS NULL THEN updated_at ELSE last_commit_at END DESC')
    )
    .where(sql`${table.visibility} = 'public' AND ${table.orgId} IS NOT NULL`),
  index('skills_public_openclaw_trending_rank_idx')
    .on(
      sql.raw('trending_score DESC'),
      sql.raw('download_count_30d DESC'),
      sql.raw('CASE WHEN last_commit_at IS NULL THEN updated_at ELSE last_commit_at END DESC'),
      table.slug
    )
    .where(sql`${table.visibility} = 'public'`),
  index('skills_public_openclaw_stars_rank_idx')
    .on(
      sql.raw('stars DESC'),
      sql.raw('download_count_90d DESC'),
      sql.raw('download_count_30d DESC'),
      sql.raw('CASE WHEN last_commit_at IS NULL THEN updated_at ELSE last_commit_at END DESC'),
      table.slug
    )
    .where(sql`${table.visibility} = 'public'`),
  index('skills_public_openclaw_downloads_rank_idx')
    .on(
      sql.raw('download_count_90d DESC'),
      sql.raw('download_count_30d DESC'),
      sql.raw('stars DESC'),
      sql.raw('CASE WHEN last_commit_at IS NULL THEN updated_at ELSE last_commit_at END DESC'),
      table.slug
    )
    .where(sql`${table.visibility} = 'public'`),
  index('skills_public_openclaw_installs_current_rank_idx')
    .on(
      sql.raw('download_count_30d DESC'),
      sql.raw('download_count_90d DESC'),
      sql.raw('stars DESC'),
      sql.raw('CASE WHEN last_commit_at IS NULL THEN updated_at ELSE last_commit_at END DESC'),
      table.slug
    )
    .where(sql`${table.visibility} = 'public'`),
  index('skills_licensed_openclaw_updated_slug_idx')
    .on(
      sql.raw('CASE WHEN last_commit_at IS NULL THEN updated_at ELSE last_commit_at END DESC'),
      table.slug
    )
    .where(sql`${table.visibility} = 'public' AND ${table.licenseStatus} = 'redistributable'`),
  index('skills_licensed_openclaw_trending_rank_idx')
    .on(
      sql.raw('trending_score DESC'),
      sql.raw('download_count_30d DESC'),
      sql.raw('CASE WHEN last_commit_at IS NULL THEN updated_at ELSE last_commit_at END DESC'),
      table.slug
    )
    .where(sql`${table.visibility} = 'public' AND ${table.licenseStatus} = 'redistributable'`),
  index('skills_licensed_openclaw_stars_rank_idx')
    .on(
      sql.raw('stars DESC'),
      sql.raw('download_count_90d DESC'),
      sql.raw('download_count_30d DESC'),
      sql.raw('CASE WHEN last_commit_at IS NULL THEN updated_at ELSE last_commit_at END DESC'),
      table.slug
    )
    .where(sql`${table.visibility} = 'public' AND ${table.licenseStatus} = 'redistributable'`),
  index('skills_licensed_openclaw_downloads_rank_idx')
    .on(
      sql.raw('download_count_90d DESC'),
      sql.raw('download_count_30d DESC'),
      sql.raw('stars DESC'),
      sql.raw('CASE WHEN last_commit_at IS NULL THEN updated_at ELSE last_commit_at END DESC'),
      table.slug
    )
    .where(sql`${table.visibility} = 'public' AND ${table.licenseStatus} = 'redistributable'`),
  index('skills_licensed_openclaw_installs_current_rank_idx')
    .on(
      sql.raw('download_count_30d DESC'),
      sql.raw('download_count_90d DESC'),
      sql.raw('stars DESC'),
      sql.raw('CASE WHEN last_commit_at IS NULL THEN updated_at ELSE last_commit_at END DESC'),
      table.slug
    )
    .where(sql`${table.visibility} = 'public' AND ${table.licenseStatus} = 'redistributable'`),
  index('skills_catalog_openclaw_updated_slug_idx')
    .on(
      sql.raw('CASE WHEN last_commit_at IS NULL THEN updated_at ELSE last_commit_at END DESC'),
      table.slug
    )
    .where(sql`${table.visibility} = 'public' AND ${table.licenseStatus} NOT IN ('restricted', 'unavailable')`),
  index('skills_catalog_openclaw_trending_rank_idx')
    .on(
      sql.raw('trending_score DESC'),
      sql.raw('download_count_30d DESC'),
      sql.raw('CASE WHEN last_commit_at IS NULL THEN updated_at ELSE last_commit_at END DESC'),
      table.slug
    )
    .where(sql`${table.visibility} = 'public' AND ${table.licenseStatus} NOT IN ('restricted', 'unavailable')`),
  index('skills_catalog_openclaw_stars_rank_idx')
    .on(
      sql.raw('stars DESC'),
      sql.raw('download_count_90d DESC'),
      sql.raw('download_count_30d DESC'),
      sql.raw('CASE WHEN last_commit_at IS NULL THEN updated_at ELSE last_commit_at END DESC'),
      table.slug
    )
    .where(sql`${table.visibility} = 'public' AND ${table.licenseStatus} NOT IN ('restricted', 'unavailable')`),
  index('skills_catalog_openclaw_downloads_rank_idx')
    .on(
      sql.raw('download_count_90d DESC'),
      sql.raw('download_count_30d DESC'),
      sql.raw('stars DESC'),
      sql.raw('CASE WHEN last_commit_at IS NULL THEN updated_at ELSE last_commit_at END DESC'),
      table.slug
    )
    .where(sql`${table.visibility} = 'public' AND ${table.licenseStatus} NOT IN ('restricted', 'unavailable')`),
  index('skills_catalog_openclaw_installs_current_rank_idx')
    .on(
      sql.raw('download_count_30d DESC'),
      sql.raw('download_count_90d DESC'),
      sql.raw('stars DESC'),
      sql.raw('CASE WHEN last_commit_at IS NULL THEN updated_at ELSE last_commit_at END DESC'),
      table.slug
    )
    .where(sql`${table.visibility} = 'public' AND ${table.licenseStatus} NOT IN ('restricted', 'unavailable')`),
  index('skills_public_non_archived_indexed_idx')
    .on(sql.raw('indexed_at DESC'), table.id)
    .where(sql`${table.visibility} = 'public' AND ${table.tier} != 'archived'`),
  index('skills_public_archive_candidates_idx')
    .on(
      table.tier,
      table.stars,
      sql.raw('CASE WHEN last_accessed_at IS NULL THEN 0 ELSE last_accessed_at END'),
      sql.raw('CASE WHEN last_commit_at IS NULL THEN 0 ELSE last_commit_at END')
    )
    .where(sql`${table.visibility} = 'public'`),
  index('skills_security_source_updated_idx')
    .on(sql.raw('updated_at DESC'), table.id)
    .where(sql`COALESCE(${table.fileStructure}, '') != '' OR COALESCE(${table.readme}, '') != ''`),
  index('skills_security_reindex_backfill_idx')
    .on(sql.raw('updated_at DESC'), table.id)
    .where(
      sql`${table.sourceType} = 'github'
        AND ${table.repoOwner} IS NOT NULL
        AND ${table.repoName} IS NOT NULL
        AND COALESCE(${table.fileStructure}, '') = ''
        AND COALESCE(${table.readme}, '') = ''`
    ),
  index('skills_github_repo_metrics_idx').on(
    sql.raw('repo_owner COLLATE NOCASE'), sql.raw('repo_name COLLATE NOCASE'), table.stars, table.forks
  ).where(sql`${table.sourceType} = 'github'`),
  // Unique constraint for multi-skill repos (same repo can have multiple skills with different paths)
  uniqueIndex('skills_repo_path_unique').on(
    table.repoOwner,
    table.repoName,
    sql`COALESCE(${table.skillPath}, '')`
  )
]);

// Shared daily discovery allowance and per-channel yield accounting.
export const discoveryDailyStats = sqliteTable('discovery_daily_stats', {
  day: text('day').notNull(), source: text('source').notNull(),
  queued: integer('queued').notNull().default(0), completed: integer('completed').notNull().default(0),
  indexed: integer('indexed').notNull().default(0), failed: integer('failed').notNull().default(0),
}, (table) => [primaryKey({ columns: [table.day, table.source] })]);

// Validated, content-versioned introductions and retry state.
export const skillLocalizations = sqliteTable('skill_localizations', {
  skillId: text('skill_id').notNull().references(() => skills.id, { onDelete: 'cascade' }),
  locale: text('locale').notNull(),
  summary: text('summary'),
  sourceHash: text('source_hash').notNull(),
  generationVersion: text('generation_version').notNull(),
  updatedAt: integer('updated_at').notNull(),
  nextAttemptAt: integer('next_attempt_at').notNull().default(0),
  failCount: integer('fail_count').notNull().default(0),
}, (table) => [
  primaryKey({ columns: [table.skillId, table.locale] }),
  index('skill_localizations_locale_updated_idx').on(table.locale, table.updatedAt, table.skillId),
]);

// Skills that a user submitted and that were subsequently persisted in the
// public registry. The composite key keeps the submitted list duplicate-free.
// Note: indexed_at stores skills.created_at (when the skill was first
// persisted in the registry), not when this submission row was recorded.
export const skillSubmissions = sqliteTable('skill_submissions', {
  userId: text('user_id').notNull().references(() => user.id, { onDelete: 'cascade' }),
  skillId: text('skill_id').notNull().references(() => skills.id, { onDelete: 'cascade' }),
  submittedAt: integer('submitted_at', { mode: 'timestamp_ms' }).notNull(),
  indexedAt: integer('indexed_at', { mode: 'timestamp_ms' }).notNull(),
}, (table) => [
  primaryKey({ columns: [table.userId, table.skillId] }),
  index('skill_submissions_user_indexed_idx').on(table.userId, table.indexedAt, table.skillId),
  index('skill_submissions_skill_idx').on(table.skillId),
]);

export const skillSources = sqliteTable('skill_sources', {
  id: text('id').primaryKey(),
  repoOwner: text('repo_owner').notNull(),
  repoName: text('repo_name').notNull(),
  skillPath: text('skill_path').notNull().default(''),
  visibleSkillId: text('visible_skill_id'),
  currentSnapshotId: text('current_snapshot_id'),
  currentCommitSha: text('current_commit_sha'),
  latestVersionId: text('latest_version_id'),
  lineageRootSnapshotId: text('lineage_root_snapshot_id'),
  historyState: text('history_state').notNull().default('pending'),
  historyCursor: text('history_cursor'),
  nextHistoryBackfillAt: integer('next_history_backfill_at', { mode: 'timestamp_ms' }),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull().default(sql`(unixepoch() * 1000)`),
  updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull().default(sql`(unixepoch() * 1000)`)
}, (table) => [
  uniqueIndex('skill_sources_repo_path_unique').on(table.repoOwner, table.repoName, table.skillPath),
  index('skill_sources_visible_skill_idx').on(table.visibleSkillId),
  index('skill_sources_current_snapshot_idx').on(table.currentSnapshotId),
  index('skill_sources_latest_version_idx').on(table.latestVersionId),
  index('skill_sources_lineage_root_snapshot_idx').on(table.lineageRootSnapshotId),
  index('skill_sources_history_backfill_idx').on(table.nextHistoryBackfillAt, table.id)
]);

export const skillSnapshots = sqliteTable('skill_snapshots', {
  id: text('id').primaryKey(),
  bundleExactFingerprint: text('bundle_exact_fingerprint').notNull().unique(),
  bundleSemanticFingerprint: text('bundle_semantic_fingerprint'),
  skillMdBlobSha: text('skill_md_blob_sha'),
  skillMdNormalizedSha256: text('skill_md_normalized_sha256'),
  canonicalSourceId: text('canonical_source_id'),
  canonicalSkillId: text('canonical_skill_id'),
  canonicalSlug: text('canonical_slug'),
  canonicalRepoOwner: text('canonical_repo_owner'),
  canonicalRepoName: text('canonical_repo_name'),
  canonicalSkillPath: text('canonical_skill_path'),
  canonicalVersionId: text('canonical_version_id'),
  canonicalCommitSha: text('canonical_commit_sha'),
  canonicalCommitAt: integer('canonical_commit_at', { mode: 'timestamp_ms' }),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull().default(sql`(unixepoch() * 1000)`),
  updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull().default(sql`(unixepoch() * 1000)`)
}, (table) => [
  index('skill_snapshots_semantic_fingerprint_idx').on(table.bundleSemanticFingerprint),
  index('skill_snapshots_blob_sha_idx').on(table.skillMdBlobSha),
  index('skill_snapshots_canonical_source_idx').on(table.canonicalSourceId),
  index('skill_snapshots_canonical_skill_idx').on(table.canonicalSkillId),
  index('skill_snapshots_canonical_commit_idx').on(table.canonicalCommitAt)
]);

export const skillVersions = sqliteTable('skill_versions', {
  id: text('id').primaryKey(),
  sourceId: text('source_id').notNull(),
  snapshotId: text('snapshot_id').notNull(),
  previousVersionId: text('previous_version_id'),
  commitSha: text('commit_sha').notNull(),
  commitAt: integer('commit_at', { mode: 'timestamp_ms' }),
  versionStartedAt: integer('version_started_at', { mode: 'timestamp_ms' }),
  indexedAt: integer('indexed_at', { mode: 'timestamp_ms' }).notNull().default(sql`(unixepoch() * 1000)`),
  relationType: text('relation_type').notNull().default('canonical'),
  isProvisional: integer('is_provisional', { mode: 'boolean' }).notNull().default(true),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull().default(sql`(unixepoch() * 1000)`)
}, (table) => [
  uniqueIndex('skill_versions_source_commit_unique').on(table.sourceId, table.commitSha),
  index('skill_versions_source_idx').on(table.sourceId, table.createdAt),
  index('skill_versions_snapshot_idx').on(table.snapshotId, table.versionStartedAt),
  index('skill_versions_previous_idx').on(table.previousVersionId)
]);

// ========== Recommend Precompute State (one row per skill) ==========
export const skillRecommendState = sqliteTable('skill_recommend_state', {
  skillId: text('skill_id').notNull().references(() => skills.id, { onDelete: 'cascade' }),
  dirty: integer('dirty').notNull().default(1),
  nextUpdateAt: integer('next_update_at', { mode: 'timestamp_ms' }),
  precomputedAt: integer('precomputed_at', { mode: 'timestamp_ms' }),
  algoVersion: text('algo_version'),
  failCount: integer('fail_count').notNull().default(0),
  lastErrorAt: integer('last_error_at', { mode: 'timestamp_ms' }),
  lastFallbackAt: integer('last_fallback_at', { mode: 'timestamp_ms' }),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull().default(sql`(unixepoch() * 1000)`),
  updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull().default(sql`(unixepoch() * 1000)`)
}, (table) => [
  primaryKey({ columns: [table.skillId] }),
  index('skill_recommend_state_dirty_due_idx').on(table.dirty, table.nextUpdateAt, table.skillId),
  index('skill_recommend_state_due_idx').on(table.nextUpdateAt, table.skillId),
  index('skill_recommend_state_algo_dirty_idx').on(table.algoVersion, table.dirty),
  index('skill_recommend_state_precomputed_null_idx')
    .on(table.skillId)
    .where(sql`${table.precomputedAt} IS NULL`),
  index('skill_recommend_state_next_update_null_idx')
    .on(table.skillId)
    .where(sql`${table.nextUpdateAt} IS NULL`),
  index('skill_recommend_state_algo_null_idx')
    .on(table.skillId)
    .where(sql`${table.algoVersion} IS NULL`)
]);

// ========== Search Precompute State (one row per skill) ==========
export const skillSearchState = sqliteTable('skill_search_state', {
  skillId: text('skill_id').notNull().references(() => skills.id, { onDelete: 'cascade' }),
  dirty: integer('dirty').notNull().default(1),
  nextUpdateAt: integer('next_update_at', { mode: 'timestamp_ms' }),
  precomputedAt: integer('precomputed_at', { mode: 'timestamp_ms' }),
  algoVersion: text('algo_version'),
  score: real('score'),
  failCount: integer('fail_count').notNull().default(0),
  lastErrorAt: integer('last_error_at', { mode: 'timestamp_ms' }),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull().default(sql`(unixepoch() * 1000)`),
  updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull().default(sql`(unixepoch() * 1000)`)
}, (table) => [
  primaryKey({ columns: [table.skillId] }),
  index('skill_search_state_dirty_due_idx').on(table.dirty, table.nextUpdateAt, table.skillId),
  index('skill_search_state_pending_document_idx').on(table.nextUpdateAt, table.skillId)
    .where(sql`${table.dirty} = 1 AND ${table.precomputedAt} IS NULL`),
  index('skill_search_state_due_idx').on(table.nextUpdateAt, table.skillId),
  index('skill_search_state_algo_dirty_idx').on(table.algoVersion, table.dirty),
  index('skill_search_state_score_idx').on(table.score),
  index('skill_search_state_precomputed_null_idx')
    .on(table.skillId)
    .where(sql`${table.precomputedAt} IS NULL`),
  index('skill_search_state_next_update_null_idx')
    .on(table.skillId)
    .where(sql`${table.nextUpdateAt} IS NULL`),
  index('skill_search_state_algo_null_idx')
    .on(table.skillId)
    .where(sql`${table.algoVersion} IS NULL`)
]);

// ========== Search Terms Index (one row per skill-term) ==========
export const skillSearchTerms = sqliteTable('skill_search_terms', {
  skillId: text('skill_id').notNull().references(() => skills.id, { onDelete: 'cascade' }),
  term: text('term').notNull(),
  source: text('source').notNull().default('token'),
  weight: real('weight').notNull().default(1),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull().default(sql`(unixepoch() * 1000)`),
  updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull().default(sql`(unixepoch() * 1000)`)
}, (table) => [
  primaryKey({ columns: [table.skillId, table.term] }),
  index('skill_search_terms_term_idx').on(table.term),
  index('skill_search_terms_skill_idx').on(table.skillId),
  index('skill_search_terms_term_weight_idx').on(table.term, table.weight)
]);

// ========== Search Suggestion Prefix Index (one row per skill-prefix) ==========
export const skillSearchPrefixes = sqliteTable('skill_search_prefixes', {
  skillId: text('skill_id').notNull().references(() => skills.id, { onDelete: 'cascade' }),
  prefix: text('prefix').notNull(),
  source: text('source').notNull().default('token'),
  weight: real('weight').notNull().default(1),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull().default(sql`(unixepoch() * 1000)`),
  updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull().default(sql`(unixepoch() * 1000)`)
}, (table) => [
  primaryKey({ columns: [table.skillId, table.prefix] }),
  index('skill_search_prefixes_prefix_idx').on(table.prefix),
  index('skill_search_prefixes_prefix_weight_skill_idx').on(table.prefix, sql.raw('weight DESC'), table.skillId),
  index('skill_search_prefixes_skill_idx').on(table.skillId)
]);

// ========== Skill Security State (one row per skill) ==========
export const skillSecurityState = sqliteTable('skill_security_state', {
  skillId: text('skill_id').notNull().references(() => skills.id, { onDelete: 'cascade' }),
  contentFingerprint: text('content_fingerprint'),
  dirty: integer('dirty').notNull().default(1),
  nextUpdateAt: integer('next_update_at', { mode: 'timestamp_ms' }),
  status: text('status').notNull().default('pending'),
  lastAnalyzedAt: integer('last_analyzed_at', { mode: 'timestamp_ms' }),
  currentTotalScore: real('current_total_score'),
  currentRiskLevel: text('current_risk_level'),
  currentFreeScanId: text('current_free_scan_id'),
  currentPremiumScanId: text('current_premium_scan_id'),
  openSecurityReportCount: integer('open_security_report_count').notNull().default(0),
  reportRiskLevel: text('report_risk_level').notNull().default('low'),
  premiumDueReason: text('premium_due_reason'),
  premiumRequestedAt: integer('premium_requested_at', { mode: 'timestamp_ms' }),
  premiumRequestedFingerprint: text('premium_requested_fingerprint'),
  premiumLastAnalyzedFingerprint: text('premium_last_analyzed_fingerprint'),
  vtEligibility: text('vt_eligibility').notNull().default('unknown'),
  vtPriority: integer('vt_priority').notNull().default(0),
  vtBundleSha256: text('vt_bundle_sha256'),
  vtBundleSize: integer('vt_bundle_size'),
  vtStatus: text('vt_status').notNull().default('pending'),
  vtAnalysisId: text('vt_analysis_id'),
  vtLastStats: text('vt_last_stats'),
  vtNextAttemptAt: integer('vt_next_attempt_at', { mode: 'timestamp_ms' }),
  vtLastAttemptAt: integer('vt_last_attempt_at', { mode: 'timestamp_ms' }),
  vtLastSubmittedAt: integer('vt_last_submitted_at', { mode: 'timestamp_ms' }),
  vtLastCompletedAt: integer('vt_last_completed_at', { mode: 'timestamp_ms' }),
  failCount: integer('fail_count').notNull().default(0),
  lastError: text('last_error'),
  lastErrorAt: integer('last_error_at', { mode: 'timestamp_ms' }),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull().default(sql`(unixepoch() * 1000)`),
  updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull().default(sql`(unixepoch() * 1000)`)
}, (table) => [
  primaryKey({ columns: [table.skillId] }),
  index('skill_security_state_dirty_due_idx').on(table.dirty, table.nextUpdateAt),
  index('skill_security_state_blocked_idx').on(table.skillId).where(sql.raw(BLOCKED_SECURITY_SQL)),
  index('skill_security_state_status_due_idx').on(table.status, table.nextUpdateAt),
  index('skill_security_state_report_level_idx').on(table.reportRiskLevel, table.openSecurityReportCount),
  index('skill_security_state_premium_due_idx').on(table.premiumDueReason, table.premiumRequestedAt),
  index('skill_security_state_vt_due_idx').on(table.vtStatus, table.vtNextAttemptAt),
  index('skill_security_state_vt_priority_idx').on(table.vtPriority, table.vtNextAttemptAt),
  index('skill_security_state_vt_queue_due_idx').on(
    sql.raw('CASE WHEN vt_next_attempt_at IS NULL THEN 0 ELSE vt_next_attempt_at END'),
    sql.raw('vt_priority DESC'),
    sql.raw('open_security_report_count DESC'),
    table.updatedAt,
    table.skillId,
  ).where(sql`${table.vtEligibility} = 'eligible' AND ${table.vtStatus} IN ('pending_lookup', 'pending_upload', 'pending_analysis_poll')`),
  index('skill_security_state_vt_queue_priority_idx').on(
    sql.raw('vt_priority DESC'), sql.raw('open_security_report_count DESC'),
    table.updatedAt, table.skillId, table.vtNextAttemptAt,
  ).where(sql`${table.vtEligibility} = 'eligible' AND ${table.vtStatus} IN ('pending_lookup', 'pending_upload', 'pending_analysis_poll')`),
  index('skill_security_state_vt_sha_idx').on(table.vtBundleSha256)
]);

// ========== Skill Security Scans ==========
export const skillSecurityScans = sqliteTable('skill_security_scans', {
  id: text('id').primaryKey(),
  skillId: text('skill_id').notNull().references(() => skills.id, { onDelete: 'cascade' }),
  contentFingerprint: text('content_fingerprint').notNull(),
  analysisTier: text('analysis_tier').notNull(),
  status: text('status').notNull().default('completed'),
  provider: text('provider'),
  model: text('model'),
  totalScore: real('total_score'),
  riskLevel: text('risk_level'),
  summary: text('summary'),
  findings: text('findings'),
  rounds: integer('rounds').notNull().default(0),
  promptTokens: integer('prompt_tokens'),
  completionTokens: integer('completion_tokens'),
  totalTokens: integer('total_tokens'),
  estimatedCostUsd: real('estimated_cost_usd'),
  analyzedAt: integer('analyzed_at', { mode: 'timestamp_ms' }).notNull().default(sql`(unixepoch() * 1000)`),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull().default(sql`(unixepoch() * 1000)`),
  updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull().default(sql`(unixepoch() * 1000)`)
}, (table) => [
  uniqueIndex('skill_security_scans_unique_idx').on(table.skillId, table.contentFingerprint, table.analysisTier),
  index('skill_security_scans_skill_tier_idx').on(table.skillId, table.analysisTier, table.analyzedAt),
  index('skill_security_scans_level_idx').on(table.riskLevel, table.totalScore)
]);

// ========== Skill Security Scan Dimensions ==========
export const skillSecurityScanDimensions = sqliteTable('skill_security_scan_dimensions', {
  id: text('id').primaryKey(),
  scanId: text('scan_id').notNull().references(() => skillSecurityScans.id, { onDelete: 'cascade' }),
  dimension: text('dimension').notNull(),
  score: real('score').notNull(),
  reason: text('reason'),
  findingCount: integer('finding_count').notNull().default(0),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull().default(sql`(unixepoch() * 1000)`)
}, (table) => [
  uniqueIndex('skill_security_scan_dimensions_unique_idx').on(table.scanId, table.dimension),
  index('skill_security_scan_dimensions_dimension_idx').on(table.dimension, table.score)
]);

// ========== Skill Security File Scores ==========
export const skillSecurityFileScores = sqliteTable('skill_security_file_scores', {
  id: text('id').primaryKey(),
  scanId: text('scan_id').notNull().references(() => skillSecurityScans.id, { onDelete: 'cascade' }),
  filePath: text('file_path').notNull(),
  fileKind: text('file_kind').notNull(),
  source: text('source').notNull().default('heuristic'),
  dimension: text('dimension').notNull(),
  score: real('score').notNull(),
  reason: text('reason'),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull().default(sql`(unixepoch() * 1000)`)
}, (table) => [
  uniqueIndex('skill_security_file_scores_unique_idx').on(table.scanId, table.filePath, table.dimension, table.source),
  index('skill_security_file_scores_scan_file_idx').on(table.scanId, table.filePath),
  index('skill_security_file_scores_dimension_idx').on(table.dimension, table.score)
]);

// ========== Skill Reports ==========
export const skillReports = sqliteTable('skill_reports', {
  id: text('id').primaryKey(),
  skillId: text('skill_id').notNull().references(() => skills.id, { onDelete: 'cascade' }),
  reporterUserId: text('reporter_user_id').notNull().references(() => user.id, { onDelete: 'cascade' }),
  reason: text('reason').notNull(),
  details: text('details'),
  source: text('source').notNull().default('cli'),
  status: text('status').notNull().default('open'),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull().default(sql`(unixepoch() * 1000)`),
  updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull().default(sql`(unixepoch() * 1000)`),
  resolvedAt: integer('resolved_at', { mode: 'timestamp_ms' })
}, (table) => [
  uniqueIndex('skill_reports_open_unique_idx')
    .on(table.skillId, table.reporterUserId, table.reason)
    .where(sql`${table.status} = 'open'`),
  index('skill_reports_skill_reason_status_idx').on(table.skillId, table.reason, table.status, table.createdAt),
  index('skill_reports_reporter_idx').on(table.reporterUserId, table.reason, table.createdAt)
]);

// ========== Authors ==========
export const authors = sqliteTable('authors', {
  id: text('id').primaryKey(),
  githubId: integer('github_id').notNull().unique(),
  username: text('username').notNull(),
  displayName: text('display_name'),
  avatarUrl: text('avatar_url'),
  bio: text('bio'),
  type: text('type'), // 'User' or 'Organization' (from GitHub API)
  userId: text('user_id'), // Better Auth user ID (linked after signup)
  skillsCount: integer('skills_count').default(0),
  totalStars: integer('total_stars').default(0),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull().default(sql`(unixepoch() * 1000)`),
  updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull().default(sql`(unixepoch() * 1000)`)
}, (table) => [
  index('authors_username_idx').on(table.username),
  index('authors_linked_username_idx').on(sql.raw('username COLLATE NOCASE')).where(sql`${table.userId} IS NOT NULL`),
  index('authors_user_id_idx').on(table.userId),
  index('authors_sitemap_updated_partial_idx')
    .on(table.updatedAt)
    .where(sql`${table.username} IS NOT NULL AND ${table.skillsCount} > 0`)
]);

// ========== Skill Permissions ==========
export const skillPermissions = sqliteTable('skill_permissions', {
  id: text('id').primaryKey(),
  skillId: text('skill_id').notNull().references(() => skills.id, { onDelete: 'cascade' }),
  granteeType: text('grantee_type').notNull(), // 'user', 'email'
  granteeId: text('grantee_id').notNull(), // user_id or email
  permission: text('permission').notNull().default('read'), // 'read', 'write'
  grantedBy: text('granted_by').notNull(),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull().default(sql`(unixepoch() * 1000)`),
  expiresAt: integer('expires_at', { mode: 'timestamp_ms' })
}, (table) => [
  uniqueIndex('skill_permissions_unique_idx').on(table.skillId, table.granteeType, table.granteeId),
  index('skill_permissions_skill_idx').on(table.skillId),
  index('skill_permissions_grantee_idx').on(table.granteeType, table.granteeId),
  index('skill_permissions_email_idx').on(sql.raw('LOWER(grantee_id)'), table.skillId)
    .where(sql`${table.granteeType} = 'email'`)
]);

// ========== API Tokens ==========
export const apiTokens = sqliteTable('api_tokens', {
  id: text('id').primaryKey(),
  userId: text('user_id'), // Null for org-only tokens
  orgId: text('org_id').references(() => organizations.id, { onDelete: 'cascade' }), // Null for user-only tokens
  name: text('name').notNull(),
  tokenHash: text('token_hash').notNull().unique(),
  tokenPrefix: text('token_prefix').notNull(), // First 8 chars for identification
  scopes: text('scopes').notNull().default('["read"]'), // JSON array
  lastUsedAt: integer('last_used_at', { mode: 'timestamp_ms' }),
  expiresAt: integer('expires_at', { mode: 'timestamp_ms' }),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull().default(sql`(unixepoch() * 1000)`),
  revokedAt: integer('revoked_at', { mode: 'timestamp_ms' })
}, (table) => [
  index('api_tokens_user_idx').on(table.userId),
  index('api_tokens_org_idx').on(table.orgId)
]);

// ========== Content Hashes (Anti-Abuse) ==========
export const contentHashes = sqliteTable('content_hashes', {
  id: text('id').primaryKey(),
  skillId: text('skill_id').notNull().references(() => skills.id, { onDelete: 'cascade' }),
  hashType: text('hash_type').notNull(), // 'full', 'normalized', 'bundle_manifest'
  hashValue: text('hash_value').notNull(),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull().default(sql`(unixepoch() * 1000)`)
}, (table) => [
  uniqueIndex('content_hashes_unique_idx').on(table.skillId, table.hashType),
  index('content_hashes_lookup_idx').on(table.hashType, table.hashValue)
]);

// ========== Skill Categories (many-to-many) ==========
export const skillCategories = sqliteTable('skill_categories', {
  skillId: text('skill_id').notNull().references(() => skills.id, { onDelete: 'cascade' }),
  categorySlug: text('category_slug').notNull() // References CATEGORIES constant or categories table
}, (table) => [
  primaryKey({ columns: [table.skillId, table.categorySlug] }),
  index('skill_categories_category_idx').on(table.categorySlug),
  index('skill_categories_category_skill_idx').on(table.categorySlug, table.skillId)
]);

// ========== Categories (for AI-suggested dynamic categories) ==========
export const categories = sqliteTable('categories', {
  id: text('id').primaryKey(),
  slug: text('slug').notNull().unique(),
  name: text('name').notNull(),
  description: text('description'),
  type: text('type').notNull().default('predefined'), // 'predefined' | 'ai-suggested'
  parentSection: text('parent_section'), // For predefined: section id (e.g., 'development', 'lifestyle')
  suggestedBySkillId: text('suggested_by_skill_id').references(() => skills.id, { onDelete: 'set null' }),
  skillCount: integer('skill_count').notNull().default(0),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull().default(sql`(unixepoch() * 1000)`),
  updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull().default(sql`(unixepoch() * 1000)`)
}, (table) => [
  index('categories_type_idx').on(table.type),
  index('categories_ai_suggested_skill_count_idx')
    .on(sql.raw('skill_count DESC'), table.slug)
    .where(sql`${table.type} = 'ai-suggested' AND ${table.skillCount} > 0`)
]);

// Shared by Worker isolates and edge locations when caching public discovery.
export const licenseDiscoveryState = sqliteTable('license_discovery_state', {
  id: integer('id').primaryKey(),
  revision: integer('revision').notNull(),
});

// Kept only for repositories where we have observed a blocking root notice.
export const githubLicenseBlocks = sqliteTable('github_license_blocks', {
  repository: text('repository').primaryKey(),
  head: text('head').notNull(),
  blocked: integer('blocked').notNull(),
  observedAt: integer('observed_at').notNull(),
});

// ========== Public Category Stats ==========
export const categoryPublicStats = sqliteTable('category_public_stats', {
  categorySlug: text('category_slug').primaryKey(),
  licenseReviewed: integer('license_reviewed').notNull().default(0),
  licenseSyncToken: text('license_sync_token'),
  refreshRequestedAt: integer('refresh_requested_at', { mode: 'timestamp_ms' }),
  publicSkillCount: integer('public_skill_count').notNull().default(0),
  topSkillIdsJson: text('top_skill_ids_json'),
  topRankedSkillIdsJson: text('top_ranked_skill_ids_json'),
  maxFreshnessTs: integer('max_freshness_ts', { mode: 'timestamp_ms' }),
  updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull().default(sql`(unixepoch() * 1000)`)
}, table => [
  index('category_refresh_requested_idx').on(table.refreshRequestedAt, table.categorySlug).where(sql`${table.refreshRequestedAt} IS NOT NULL`),
  index('category_license_review_age_idx').on(table.updatedAt, table.categorySlug).where(sql`${table.licenseReviewed} = 0`),
]);

// ========== Skill Tags (from SKILL.md frontmatter) ==========
export const skillTags = sqliteTable('skill_tags', {
  skillId: text('skill_id').notNull().references(() => skills.id, { onDelete: 'cascade' }),
  tag: text('tag').notNull(), // Normalized lowercase tag from frontmatter
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull().default(sql`(unixepoch() * 1000)`)
}, (table) => [
  primaryKey({ columns: [table.skillId, table.tag] }),
  index('skill_tags_tag_idx').on(table.tag),
  index('skill_tags_tag_skill_idx').on(table.tag, table.skillId)
]);

// ========== Favorites ==========
export const favorites = sqliteTable('favorites', {
  userId: text('user_id').notNull(),
  skillId: text('skill_id').notNull().references(() => skills.id, { onDelete: 'cascade' }),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull().default(sql`(unixepoch() * 1000)`)
}, (table) => [
  primaryKey({ columns: [table.userId, table.skillId] }),
  index('favorites_user_created_idx').on(table.userId, table.createdAt)
]);

// ========== User Actions ==========
export const userActions = sqliteTable('user_actions', {
  id: text('id').primaryKey(),
  userId: text('user_id'),
  skillId: text('skill_id').references(() => skills.id, { onDelete: 'set null' }),
  actionType: text('action_type').notNull(), // 'install', 'copy_command', 'download'
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull().default(sql`(unixepoch() * 1000)`)
}, (table) => [
  index('user_actions_skill_idx').on(table.skillId),
  index('user_actions_user_idx').on(table.userId),
  index('user_actions_action_created_idx').on(table.actionType, table.createdAt),
  index('user_actions_action_skill_created_idx').on(table.actionType, table.skillId, table.createdAt)
]);

// ========== Daily Skill Metrics ==========
export const skillDailyMetrics = sqliteTable('skill_daily_metrics', {
  skillId: text('skill_id').notNull().references(() => skills.id, { onDelete: 'cascade' }),
  metricDate: text('metric_date').notNull(), // UTC date in YYYY-MM-DD
  accessCount: integer('access_count').notNull().default(0),
  downloadCount: integer('download_count').notNull().default(0),
  installCount: integer('install_count').notNull().default(0),
  lastAccessedAt: integer('last_accessed_at', { mode: 'timestamp_ms' }),
  updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull().default(sql`(unixepoch() * 1000)`)
}, (table) => [
  primaryKey({ columns: [table.skillId, table.metricDate] }),
  index('skill_daily_metrics_date_idx').on(table.metricDate),
  index('skill_daily_metrics_skill_date_idx').on(table.skillId, table.metricDate)
]);

// ========== Device Codes (CLI Device Authorization Flow) ==========
export const deviceCodes = sqliteTable('device_codes', {
  id: text('id').primaryKey(),
  deviceCode: text('device_code').notNull().unique(),  // 64-char random, CLI polls with this
  userCode: text('user_code').notNull().unique(),      // 8-char XXXX-XXXX, user enters this
  userId: text('user_id'),                             // Filled after authorization
  scopes: text('scopes').notNull().default('["read","write","publish"]'),
  clientInfo: text('client_info'),                     // JSON: { os, hostname, version }
  status: text('status').notNull().default('pending'), // pending/authorized/denied/expired/used
  expiresAt: integer('expires_at', { mode: 'timestamp_ms' }).notNull(),
  authorizedAt: integer('authorized_at', { mode: 'timestamp_ms' }),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull().default(sql`(unixepoch() * 1000)`)
}, (table) => [
  index('device_codes_status_idx').on(table.status)
]);

// ========== Notifications ==========
export const notifications = sqliteTable('notifications', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull().references(() => user.id, { onDelete: 'cascade' }),
  type: text('type').notNull(), // 'org_invite', 'skill_shared', etc.
  title: text('title').notNull(),
  message: text('message'),
  metadata: text('metadata'), // JSON: { orgId, orgSlug, orgName, inviterId, inviterName, role }
  read: integer('read', { mode: 'boolean' }).notNull().default(false),
  processed: integer('processed', { mode: 'boolean' }).notNull().default(false),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull().default(sql`(unixepoch() * 1000)`),
  processedAt: integer('processed_at', { mode: 'timestamp_ms' }),
}, (table) => [
  index('notifications_user_idx').on(table.userId),
  index('notifications_user_read_idx').on(table.userId, table.read),
  index('notifications_pending_org_idx').on(
    sql.raw("CASE WHEN json_valid(metadata) THEN metadata ->> '$.orgId' END"),
    table.createdAt, table.id
  ).where(sql`${table.type} = 'org_invite' AND ${table.processed} = 0`),
]);

// ========== Refresh Tokens ==========
export const refreshTokens = sqliteTable('refresh_tokens', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull(),
  tokenHash: text('token_hash').notNull().unique(),
  tokenPrefix: text('token_prefix').notNull(),         // First 8 chars for identification
  accessTokenId: text('access_token_id'),              // Associated access token
  expiresAt: integer('expires_at', { mode: 'timestamp_ms' }).notNull(),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull().default(sql`(unixepoch() * 1000)`),
  revokedAt: integer('revoked_at', { mode: 'timestamp_ms' })
}, (table) => [
  index('refresh_tokens_user_idx').on(table.userId)
]);

// ========== CLI Auth Sessions (OAuth-style callback flow) ==========
export const cliAuthSessions = sqliteTable('cli_auth_sessions', {
  id: text('id').primaryKey(),
  callbackUrl: text('callback_url').notNull(),
  state: text('state').notNull(),
  authCode: text('auth_code'),
  userId: text('user_id'),
  scopes: text('scopes').notNull().default('["read","write","publish"]'),
  clientInfo: text('client_info'),
  // PKCE (Proof Key for Code Exchange) fields
  codeChallenge: text('code_challenge'),
  codeChallengeMethod: text('code_challenge_method'), // 'S256' or 'plain'
  status: text('status').notNull().default('pending'), // pending/authorized/denied/expired/used
  expiresAt: integer('expires_at', { mode: 'timestamp_ms' }).notNull(),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull().default(sql`(unixepoch() * 1000)`)
}, (table) => [
  index('cli_auth_sessions_status_idx').on(table.status)
]);

// ========== Types Export ==========
// Better Auth types
export type AuthUser = typeof user.$inferSelect;
export type AuthSession = typeof session.$inferSelect;
export type AuthAccount = typeof account.$inferSelect;
export type AuthVerification = typeof verification.$inferSelect;
// Application types
export type Organization = typeof organizations.$inferSelect;
export type NewOrganization = typeof organizations.$inferInsert;
export type OrgMember = typeof orgMembers.$inferSelect;
export type NewOrgMember = typeof orgMembers.$inferInsert;
export type Skill = typeof skills.$inferSelect;
export type NewSkill = typeof skills.$inferInsert;
export type SkillSubmission = typeof skillSubmissions.$inferSelect;
export type NewSkillSubmission = typeof skillSubmissions.$inferInsert;
export type SkillSource = typeof skillSources.$inferSelect;
export type NewSkillSource = typeof skillSources.$inferInsert;
export type SkillSnapshot = typeof skillSnapshots.$inferSelect;
export type NewSkillSnapshot = typeof skillSnapshots.$inferInsert;
export type SkillVersion = typeof skillVersions.$inferSelect;
export type NewSkillVersion = typeof skillVersions.$inferInsert;
export type SkillSecurityState = typeof skillSecurityState.$inferSelect;
export type NewSkillSecurityState = typeof skillSecurityState.$inferInsert;
export type SkillSecurityScan = typeof skillSecurityScans.$inferSelect;
export type NewSkillSecurityScan = typeof skillSecurityScans.$inferInsert;
export type SkillSecurityScanDimension = typeof skillSecurityScanDimensions.$inferSelect;
export type NewSkillSecurityScanDimension = typeof skillSecurityScanDimensions.$inferInsert;
export type SkillSecurityFileScore = typeof skillSecurityFileScores.$inferSelect;
export type NewSkillSecurityFileScore = typeof skillSecurityFileScores.$inferInsert;
export type SkillReport = typeof skillReports.$inferSelect;
export type NewSkillReport = typeof skillReports.$inferInsert;
export type Author = typeof authors.$inferSelect;
export type NewAuthor = typeof authors.$inferInsert;
export type SkillPermission = typeof skillPermissions.$inferSelect;
export type NewSkillPermission = typeof skillPermissions.$inferInsert;
export type ApiToken = typeof apiTokens.$inferSelect;
export type NewApiToken = typeof apiTokens.$inferInsert;
export type ContentHash = typeof contentHashes.$inferSelect;
export type NewContentHash = typeof contentHashes.$inferInsert;
export type SkillCategory = typeof skillCategories.$inferSelect;
export type SkillTag = typeof skillTags.$inferSelect;
export type NewSkillTag = typeof skillTags.$inferInsert;
export type CategoryRecord = typeof categories.$inferSelect;
export type NewCategoryRecord = typeof categories.$inferInsert;
export type Favorite = typeof favorites.$inferSelect;
export type UserAction = typeof userActions.$inferSelect;
export type SkillDailyMetric = typeof skillDailyMetrics.$inferSelect;
export type DeviceCode = typeof deviceCodes.$inferSelect;
export type NewDeviceCode = typeof deviceCodes.$inferInsert;
export type RefreshToken = typeof refreshTokens.$inferSelect;
export type NewRefreshToken = typeof refreshTokens.$inferInsert;
export type CliAuthSession = typeof cliAuthSessions.$inferSelect;
export type NewCliAuthSession = typeof cliAuthSessions.$inferInsert;
export type Notification = typeof notifications.$inferSelect;
export type NewNotification = typeof notifications.$inferInsert;
