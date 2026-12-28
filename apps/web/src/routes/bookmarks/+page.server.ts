import { error, redirect } from '@sveltejs/kit';
import { D1_RETRY_AFTER_SECONDS } from '$lib/server/db/shared/overload';
import { parseUserSkillsPage } from '$lib/server/user-skill-list';
import type { FavoriteSkillCardData } from '$lib/types';
import type { PageServerLoad } from './$types';

const ITEMS_PER_PAGE = 50;

export const load: PageServerLoad = async ({ locals, fetch, url, setHeaders }) => {
  const session = await locals.auth?.();
  if (!session?.user) return { isAuthenticated: false as const };

  // Read a fresh, permission-filtered page even after a membership change.
  const currentPage = parseUserSkillsPage(url.searchParams.get('page'));
  const offset = (currentPage - 1) * ITEMS_PER_PAGE;
  const response = await fetch(`/api/favorites?limit=${ITEMS_PER_PAGE}&offset=${offset}`);
  if (response.status === 401) return { isAuthenticated: false as const };
  if (response.status === 503) {
    setHeaders({ 'Retry-After': String(D1_RETRY_AFTER_SECONDS) });
    error(503, 'Service Unavailable');
  }
  if (!response.ok) error(response.status >= 400 ? response.status : 500);

  const { favorites, total } = await response.json() as {
    favorites: FavoriteSkillCardData[];
    total: number;
  };
  const totalPages = Math.ceil(total / ITEMS_PER_PAGE);
  if (currentPage > 1 && currentPage > totalPages) redirect(302, url.pathname);

  return {
    isAuthenticated: true as const,
    favorites,
    pagination: { currentPage, totalPages, totalItems: total, itemsPerPage: ITEMS_PER_PAGE },
  };
};
