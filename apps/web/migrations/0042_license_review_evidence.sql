CREATE TABLE `github_license_blocks` (
	`repository` text PRIMARY KEY NOT NULL,
	`head` text NOT NULL,
	`blocked` integer NOT NULL,
	`observed_at` integer NOT NULL
);
--> statement-breakpoint
DROP INDEX `category_license_review_idx`;--> statement-breakpoint
ALTER TABLE `category_public_stats` ADD `license_sync_token` text;--> statement-breakpoint
CREATE INDEX `category_license_review_age_idx` ON `category_public_stats` (`updated_at`,`category_slug`) WHERE "category_public_stats"."license_reviewed" = 0;--> statement-breakpoint
ALTER TABLE `skills` ADD `license_checked_head` text;--> statement-breakpoint
ALTER TABLE `skills` ADD `license_checked_commit` text;--> statement-breakpoint
CREATE INDEX `skills_licensed_category_rank_idx` ON `skills` (CASE
        WHEN classification_method = 'direct' THEN 0
        WHEN classification_method = 'ai' THEN 1
        WHEN classification_method = 'keyword' THEN 2
        ELSE 3
      END ASC,trending_score DESC,`id`) WHERE "skills"."visibility" = 'public' AND "skills"."license_status" = 'redistributable';