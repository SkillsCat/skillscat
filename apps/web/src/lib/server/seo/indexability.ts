/** SQL counterpart of `isSeoIndexableSkill`; keep sitemap and aggregate counts aligned. */
export function buildSeoIndexableSkillWhere(alias = 's'): string {
  return `
    ${alias}.visibility = 'public'
    AND ${alias}.quality_status <> 'low_quality'
    AND COALESCE(${alias}.tier, 'cold') <> 'archived'
    AND COALESCE(${alias}.origin_relation_type, '') <> 'historical_copy_of'
    AND (
      TRIM(COALESCE(${alias}.description, '')) <> ''
      OR TRIM(COALESCE(${alias}.readme, '')) <> ''
    )
  `;
}
