CREATE TABLE `license_discovery_state` (
	`id` integer PRIMARY KEY NOT NULL,
	`revision` integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE `category_public_stats` ADD `license_reviewed` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX `category_license_review_idx` ON `category_public_stats` (`category_slug`) WHERE "category_public_stats"."license_reviewed" = 0;--> statement-breakpoint
ALTER TABLE `skills` ADD `license_status` text DEFAULT 'pending' NOT NULL;--> statement-breakpoint
ALTER TABLE `skills` ADD `license_label` text;--> statement-breakpoint
ALTER TABLE `skills` ADD `license_source` text;--> statement-breakpoint
ALTER TABLE `skills` ADD `license_checked_at` integer;--> statement-breakpoint
ALTER TABLE `skills` ADD `license_next_check_at` integer DEFAULT 0;--> statement-breakpoint
CREATE INDEX `skills_licensed_recent_idx` ON `skills` (CASE WHEN first_published_at IS NOT NULL THEN first_published_at WHEN created_at IS NOT NULL THEN created_at ELSE indexed_at END DESC,`id`) WHERE "skills"."visibility" = 'public' AND "skills"."quality_status" = 'eligible' AND "skills"."license_status" = 'redistributable';--> statement-breakpoint
CREATE INDEX `skills_licensed_trending_idx` ON `skills` (trending_score DESC,`id`) WHERE "skills"."visibility" = 'public' AND "skills"."quality_status" = 'eligible' AND "skills"."license_status" = 'redistributable';--> statement-breakpoint
CREATE INDEX `skills_licensed_top_idx` ON `skills` ((((CASE
    WHEN (CASE WHEN (CASE WHEN stars IS NULL THEN 0 ELSE stars END) < 0 THEN 0 ELSE (CASE WHEN stars IS NULL THEN 0 ELSE stars END) END) <= 1000 THEN CAST((CASE WHEN (CASE WHEN stars IS NULL THEN 0 ELSE stars END) < 0 THEN 0 ELSE (CASE WHEN stars IS NULL THEN 0 ELSE stars END) END) AS REAL)
    ELSE
      1000.0
      + (1000.0 * (LOG(1.0 + (((CASE WHEN (CASE WHEN stars IS NULL THEN 0 ELSE stars END) < 0 THEN 0 ELSE (CASE WHEN stars IS NULL THEN 0 ELSE stars END) END) - 1000.0) / 1000.0)) * 2.302585092994046))
    END)) * ((0.96
    + (1.0 - 0.96) * (CASE
    WHEN LOG(((CASE WHEN (CASE WHEN download_count_90d IS NULL THEN 0 ELSE download_count_90d END) < 0 THEN 0 ELSE (CASE WHEN download_count_90d IS NULL THEN 0 ELSE download_count_90d END) END)) + 1) <= 0 OR LOG(((2
    + (LOG(((CASE WHEN (CASE WHEN stars IS NULL THEN 0 ELSE stars END) < 0 THEN 0 ELSE (CASE WHEN stars IS NULL THEN 0 ELSE stars END) END)) + 1) / LOG(2.0)) * 6)) + 1) <= 0 THEN 0
    WHEN ((LOG(((CASE WHEN (CASE WHEN download_count_90d IS NULL THEN 0 ELSE download_count_90d END) < 0 THEN 0 ELSE (CASE WHEN download_count_90d IS NULL THEN 0 ELSE download_count_90d END) END)) + 1) / LOG(2.0)) / (LOG(((2
    + (LOG(((CASE WHEN (CASE WHEN stars IS NULL THEN 0 ELSE stars END) < 0 THEN 0 ELSE (CASE WHEN stars IS NULL THEN 0 ELSE stars END) END)) + 1) / LOG(2.0)) * 6)) + 1) / LOG(2.0))) < 1.0 THEN ((LOG(((CASE WHEN (CASE WHEN download_count_90d IS NULL THEN 0 ELSE download_count_90d END) < 0 THEN 0 ELSE (CASE WHEN download_count_90d IS NULL THEN 0 ELSE download_count_90d END) END)) + 1) / LOG(2.0)) / (LOG(((2
    + (LOG(((CASE WHEN (CASE WHEN stars IS NULL THEN 0 ELSE stars END) < 0 THEN 0 ELSE (CASE WHEN stars IS NULL THEN 0 ELSE stars END) END)) + 1) / LOG(2.0)) * 6)) + 1) / LOG(2.0)))
    ELSE 1.0
  END))) * ((0.78
    + (1.0 - 0.78) * (CASE
    WHEN (30
    + (LOG(((CASE WHEN (CASE WHEN stars IS NULL THEN 0 ELSE stars END) < 0 THEN 0 ELSE (CASE WHEN stars IS NULL THEN 0 ELSE stars END) END)) + 1) / LOG(2.0)) * 6) <= 0 THEN 1.0
    WHEN (((CASE WHEN (CASE WHEN trending_score IS NULL THEN 0 ELSE trending_score END) < 0 THEN 0 ELSE (CASE WHEN trending_score IS NULL THEN 0 ELSE trending_score END) END)) / ((30
    + (LOG(((CASE WHEN (CASE WHEN stars IS NULL THEN 0 ELSE stars END) < 0 THEN 0 ELSE (CASE WHEN stars IS NULL THEN 0 ELSE stars END) END)) + 1) / LOG(2.0)) * 6))) < 1.0 THEN (((CASE WHEN (CASE WHEN trending_score IS NULL THEN 0 ELSE trending_score END) < 0 THEN 0 ELSE (CASE WHEN trending_score IS NULL THEN 0 ELSE trending_score END) END)) / ((30
    + (LOG(((CASE WHEN (CASE WHEN stars IS NULL THEN 0 ELSE stars END) < 0 THEN 0 ELSE (CASE WHEN stars IS NULL THEN 0 ELSE stars END) END)) + 1) / LOG(2.0)) * 6)))
    ELSE 1.0
  END))) + ((CASE
    WHEN ((LOG(((CASE WHEN (CASE WHEN download_count_90d IS NULL THEN 0 ELSE download_count_90d END) < 0 THEN 0 ELSE (CASE WHEN download_count_90d IS NULL THEN 0 ELSE download_count_90d END) END)) + 1) / LOG(2.0)) * 3) < 24 THEN ((LOG(((CASE WHEN (CASE WHEN download_count_90d IS NULL THEN 0 ELSE download_count_90d END) < 0 THEN 0 ELSE (CASE WHEN download_count_90d IS NULL THEN 0 ELSE download_count_90d END) END)) + 1) / LOG(2.0)) * 3)
    ELSE 24
  END))) DESC,stars DESC,download_count_90d DESC,download_count_30d DESC,trending_score DESC,CASE WHEN last_commit_at IS NULL THEN updated_at ELSE last_commit_at END DESC) WHERE "skills"."visibility" = 'public' AND "skills"."quality_status" = 'eligible' AND "skills"."license_status" = 'redistributable';--> statement-breakpoint
CREATE INDEX `skills_license_review_idx` ON `skills` (`license_next_check_at`,`repo_owner`,`repo_name`,`id`) WHERE "skills"."license_next_check_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `skills_licensed_public_rank_idx` ON `skills` (trending_score DESC,`id`) WHERE "skills"."visibility" = 'public' AND "skills"."license_status" = 'redistributable';