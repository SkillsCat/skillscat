import { withDiscoveryAvailability } from '$lib/server/db/shared/discovery-load';
import { localizeCategory } from '$lib/i18n/categories';
import { error } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import { CATEGORIES } from '$lib/constants';
import type { SkillCardData } from '$lib/types';
import {
  resolveRegistrySearch,
  type RegistrySkillItem,
} from '$lib/server/registry/search';
import { buildSearchPath, parseSearchPageSize } from '$lib/search-pagination';
import { setPublicPageCache } from '$lib/server/cache/page';

const MAX_SEARCH_PAGE = 100;

interface PaginationData {
  currentPage: number;
  totalPages: number;
  totalItems: number;
  itemsPerPage: number;
  baseUrl: string;
}

function parsePage(raw: string | null): number {
  const parsed = Number.parseInt(raw || '1', 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return 1;
  return parsed;
}

function toSkillCardData(skill: RegistrySkillItem): SkillCardData {
  return {
    id: skill.id,
    name: skill.name,
    slug: skill.slug,
    description: skill.description || null,
    repoOwner: skill.owner,
    repoName: skill.repo,
    stars: skill.stars,
    forks: 0,
    trendingScore: 0,
    updatedAt: skill.updatedAt,
    authorAvatar: skill.authorAvatar,
    categories: skill.categories,
  };
}

export const load: PageServerLoad = withDiscoveryAvailability(async ({
  url,
  platform,
  setHeaders,
  locals,
  request,
}) => {
  setPublicPageCache({
    setHeaders,
    request,
    isAuthenticated: Boolean(locals.user),
    sMaxAge: 60,
    staleWhileRevalidate: 300,
  });

  const query = url.searchParams.get('q')?.trim() ?? '';
  const page = parsePage(url.searchParams.get('page'));
  const pageSize = parseSearchPageSize(url.searchParams.get('pageSize'));

  if (page > MAX_SEARCH_PAGE) {
    throw error(404, 'Page not found');
  }

  if (!query) {
    if (page > 1) {
      throw error(404, 'Page not found');
    }

    return {
      query: '',
      skills: [],
      matchedCategories: [],
      pagination: null,
    };
  }

  const lowerQuery = query.toLowerCase();
  const matchedCategories = CATEGORIES.filter(
    (category) => {
      const localized = localizeCategory(category, locals.locale ?? 'en');
      return category.name.toLowerCase().includes(lowerQuery)
        || category.description.toLowerCase().includes(lowerQuery)
        || localized.name.toLowerCase().includes(lowerQuery)
        || localized.description.toLowerCase().includes(lowerQuery)
        || category.keywords.some((keyword) => keyword.includes(lowerQuery));
    }
  );

  const resolved = await resolveRegistrySearch(
    {
      db: platform?.env?.DB,
      request,
      locals,
      waitUntil: platform?.context?.waitUntil?.bind(platform.context),
    },
    {
      query,
      category: '',
      limit: pageSize,
      offset: (page - 1) * pageSize,
      includePrivate: false,
    }
  );

  const totalItems = resolved.data.total;
  const totalPages = Math.min(MAX_SEARCH_PAGE, Math.max(1, Math.ceil(totalItems / pageSize)));

  if (page > totalPages) {
    throw error(404, 'Page not found');
  }

  const pagination: PaginationData = {
    currentPage: page,
    totalPages,
    totalItems,
    itemsPerPage: pageSize,
    baseUrl: buildSearchPath(query, 1, pageSize),
  };

  return {
    query,
    skills: resolved.data.skills.map(toSkillCardData),
    matchedCategories,
    pagination,
  };
});
