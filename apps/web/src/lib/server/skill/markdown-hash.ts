// Before individual file hashes were used in skills.content_hash, multi-file
// GitHub records stored the bundle hash there. Only the matching 'combined'
// row for this skill can authorize its companion 'full' SKILL.md hash.
// Keep the bundle hash as the publication revision for all writes.
export const LEGACY_MARKDOWN_HASH_SQL = `CASE WHEN skills.source_type = 'github' AND length(skills.content_hash) = 64 THEN (
  SELECT md.hash_value FROM content_hashes bundle INDEXED BY content_hashes_unique_idx
  CROSS JOIN content_hashes md INDEXED BY content_hashes_unique_idx
    ON md.skill_id = bundle.skill_id AND md.hash_type = 'full'
  WHERE bundle.skill_id = skills.id AND bundle.hash_type = 'combined'
    AND bundle.hash_value = skills.content_hash
    AND length(md.hash_value) = 64 AND md.hash_value NOT GLOB '*[^a-f0-9]*'
  LIMIT 1
) END`;
