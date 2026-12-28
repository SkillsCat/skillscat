import { D1_RETRY_AFTER_SECONDS, isD1ReadUnavailable } from '$lib/server/db/shared/overload';
import { getLicenseDiscoveryRevision } from '$lib/server/cache/license-discovery';
import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { CATEGORIES, type CategoryWithCount } from '$lib/constants/categories';
import type { ApiResponse } from '$lib/types';
import { getCached } from '$lib/server/cache';
import { CATEGORIES_API_CACHE_KEY } from '$lib/server/cache/keys';
import { getCategoryStats, getDynamicCategories } from '$lib/server/db/business/stats';

interface DynamicCategory {
  slug: string;
  name: string;
  description: string | null;
  type: string;
  skillCount: number;
}

interface CategoriesResponse {
  categories: CategoryWithCount[];
  dynamicCategories: DynamicCategory[];
}

export const GET: RequestHandler = async ({ platform, request }) => {
  try {
    const db = platform?.env?.DB;
    const env = {
      DB: db,
      R2: platform?.env?.R2,
    };

    const { data, hit } = await getCached(
      CATEGORIES_API_CACHE_KEY,
      async () => {
        const categoryCounts = await getCategoryStats(env);
        const dynamicCategories = await getDynamicCategories(db) as DynamicCategory[];

        const categories: CategoryWithCount[] = CATEGORIES.map((cat) => ({
          ...cat,
          skillCount: categoryCounts[cat.slug] || 0
        }));

        return { categories, dynamicCategories };
      },
      3600, { revision: await getLicenseDiscoveryRevision(db, request), waitUntil: platform?.context?.waitUntil?.bind(platform.context) }
    );

    return json({
      success: true,
      data
    } satisfies ApiResponse<CategoriesResponse>, {
      headers: {
        'Cache-Control': 'private, no-cache',
        'X-Cache': hit ? 'HIT' : 'MISS'
      }
    });
  } catch (error) {
    console.error('Error fetching categories:', error);
    return json({
      success: false,
      error: 'Failed to fetch categories'
    } satisfies ApiResponse<never>, isD1ReadUnavailable(error) ? {
      status: 503,
      headers: {
        'Retry-After': String(D1_RETRY_AFTER_SECONDS),
        'Cache-Control': 'no-store',
        'CDN-Cache-Control': 'no-store',
        'X-Cache': 'BYPASS',
      },
    } : { status: 500 });
  }
};
