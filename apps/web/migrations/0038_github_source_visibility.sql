ALTER TABLE `skills` ADD `github_owner_id` integer;--> statement-breakpoint
ALTER TABLE `skills` ADD `github_hidden_visibility` text;--> statement-breakpoint
CREATE INDEX `skills_unclaimed_github_owner_idx` ON `skills` (`github_owner_id`) WHERE "skills"."owner_id" IS NULL AND "skills"."source_type" = 'github';--> statement-breakpoint
CREATE INDEX `skills_hidden_github_repo_idx` ON `skills` (repo_owner COLLATE NOCASE,repo_name COLLATE NOCASE) WHERE "skills"."github_hidden_visibility" IS NOT NULL;