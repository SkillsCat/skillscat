CREATE TABLE `github_visibility_preferences` (
	`github_owner_id` integer NOT NULL,
	`repository` text NOT NULL,
	`skill_path` text NOT NULL,
	`visibility` text NOT NULL,
	PRIMARY KEY(`github_owner_id`, `repository`, `skill_path`)
);
--> statement-breakpoint
ALTER TABLE `github_index_exclusions` ADD `reason` text DEFAULT 'reviewed' NOT NULL;--> statement-breakpoint
CREATE INDEX `organizations_verified_github_idx` ON `organizations` (`github_org_id`) WHERE "organizations"."verified_at" IS NOT NULL;