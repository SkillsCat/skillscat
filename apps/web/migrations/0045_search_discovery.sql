CREATE INDEX `skill_permissions_email_idx` ON `skill_permissions` (LOWER(grantee_id),`skill_id`) WHERE "skill_permissions"."grantee_type" = 'email';--> statement-breakpoint
CREATE INDEX `skill_search_state_pending_document_idx` ON `skill_search_state` (`next_update_at`,`skill_id`) WHERE "skill_search_state"."dirty" = 1 AND "skill_search_state"."precomputed_at" IS NULL;--> statement-breakpoint
CREATE INDEX `skill_security_state_blocked_idx` ON `skill_security_state` (`skill_id`) WHERE current_risk_level = 'fatal'
  OR report_risk_level = 'fatal'
  OR CASE WHEN json_valid(vt_last_stats) THEN
    json_type(vt_last_stats, '$.malicious') IN ('integer', 'real')
    AND json_extract(vt_last_stats, '$.malicious') > 0
  ELSE 0 END;--> statement-breakpoint
CREATE INDEX `user_verified_email_idx` ON `user` (LOWER(email)) WHERE "user"."email_verified" = 1;