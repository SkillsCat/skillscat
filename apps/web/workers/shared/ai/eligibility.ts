import { TIER_CONFIG } from '../types/trending';

// New skills may still be cold until tier recalculation catches up with GitHub.
export function isHotSkill(tier: string | null | undefined, stars: number): boolean {
  return tier !== 'archived' && (tier === 'hot' || stars >= TIER_CONFIG.hot.minStars);
}
