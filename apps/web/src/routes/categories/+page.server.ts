import { withDiscoveryAvailability } from '$lib/server/db/shared/discovery-load';
import { getLicenseDiscoveryRevision } from '$lib/server/cache/license-discovery';
import type { PageServerLoad } from './$types';
import { CATEGORIES } from '$lib/constants/categories';
import { getDynamicCategories } from '$lib/server/db/business/stats';
import { getCached } from '$lib/server/cache';
import { CATEGORIES_PAGE_CACHE_KEY } from '$lib/server/cache/keys';
import { setPublicPageCache } from '$lib/server/cache/page';

export const load: PageServerLoad = withDiscoveryAvailability(async ({ platform, setHeaders, locals, request }) => {
  setPublicPageCache({
    setHeaders,
    request,
    isAuthenticated: Boolean(locals.user),
    sMaxAge: 3600,
    staleWhileRevalidate: 21600,
    varyByLanguageHeader: false,
  });

  const db = platform?.env?.DB;
  // The directory renders labels and links only. Reading category counts
  // here would rebuild pending snapshots on the visitor's request.
  const { data } = await getCached(
    CATEGORIES_PAGE_CACHE_KEY,
    async () => ({
      categories: CATEGORIES,
      dynamicCategories: await getDynamicCategories(db),
    }),
    3600,
    {
      revision: await getLicenseDiscoveryRevision(db, request),
      waitUntil: platform?.context?.waitUntil?.bind(platform.context),
      staleWhileRevalidate: 21600,
    }
  );

  return data;
});
