CREATE INDEX `skills_catalog_recent_idx` ON `skills` (CASE WHEN first_published_at IS NOT NULL THEN first_published_at WHEN created_at IS NOT NULL THEN created_at ELSE indexed_at END DESC,`id`,`license_status`,`quality_status`,`visibility`) WHERE "skills"."visibility" = 'public' AND "skills"."quality_status" = 'eligible' AND "skills"."license_status" NOT IN ('restricted', 'unavailable');--> statement-breakpoint
CREATE INDEX `skills_catalog_trending_idx` ON `skills` (trending_score DESC,`id`,`license_status`,`quality_status`,`visibility`) WHERE "skills"."visibility" = 'public' AND "skills"."quality_status" = 'eligible' AND "skills"."license_status" NOT IN ('restricted', 'unavailable');--> statement-breakpoint
CREATE INDEX `skills_catalog_top_idx` ON `skills` ((((CASE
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
  END))) DESC,stars DESC,download_count_90d DESC,download_count_30d DESC,trending_score DESC,CASE WHEN last_commit_at IS NULL THEN updated_at ELSE last_commit_at END DESC) WHERE "skills"."visibility" = 'public' AND "skills"."quality_status" = 'eligible' AND "skills"."license_status" NOT IN ('restricted', 'unavailable');--> statement-breakpoint
CREATE INDEX `skills_catalog_public_rank_idx` ON `skills` (trending_score DESC,`id`,`license_status`,`visibility`) WHERE "skills"."visibility" = 'public' AND "skills"."license_status" NOT IN ('restricted', 'unavailable');--> statement-breakpoint
CREATE INDEX `skills_catalog_category_rank_idx` ON `skills` (CASE
        WHEN classification_method = 'direct' THEN 0
        WHEN classification_method = 'ai' THEN 1
        WHEN classification_method = 'keyword' THEN 2
        ELSE 3
      END ASC,trending_score DESC,`id`,`license_status`,`visibility`) WHERE "skills"."visibility" = 'public' AND "skills"."license_status" NOT IN ('restricted', 'unavailable');--> statement-breakpoint
CREATE INDEX `skills_catalog_openclaw_updated_slug_idx` ON `skills` (CASE WHEN last_commit_at IS NULL THEN updated_at ELSE last_commit_at END DESC,`slug`) WHERE "skills"."visibility" = 'public' AND "skills"."license_status" NOT IN ('restricted', 'unavailable');--> statement-breakpoint
CREATE INDEX `skills_catalog_openclaw_trending_rank_idx` ON `skills` (trending_score DESC,download_count_30d DESC,CASE WHEN last_commit_at IS NULL THEN updated_at ELSE last_commit_at END DESC,`slug`) WHERE "skills"."visibility" = 'public' AND "skills"."license_status" NOT IN ('restricted', 'unavailable');--> statement-breakpoint
CREATE INDEX `skills_catalog_openclaw_stars_rank_idx` ON `skills` (stars DESC,download_count_90d DESC,download_count_30d DESC,CASE WHEN last_commit_at IS NULL THEN updated_at ELSE last_commit_at END DESC,`slug`) WHERE "skills"."visibility" = 'public' AND "skills"."license_status" NOT IN ('restricted', 'unavailable');--> statement-breakpoint
CREATE INDEX `skills_catalog_openclaw_downloads_rank_idx` ON `skills` (download_count_90d DESC,download_count_30d DESC,stars DESC,CASE WHEN last_commit_at IS NULL THEN updated_at ELSE last_commit_at END DESC,`slug`) WHERE "skills"."visibility" = 'public' AND "skills"."license_status" NOT IN ('restricted', 'unavailable');--> statement-breakpoint
CREATE INDEX `skills_catalog_openclaw_installs_current_rank_idx` ON `skills` (download_count_30d DESC,download_count_90d DESC,stars DESC,CASE WHEN last_commit_at IS NULL THEN updated_at ELSE last_commit_at END DESC,`slug`) WHERE "skills"."visibility" = 'public' AND "skills"."license_status" NOT IN ('restricted', 'unavailable');