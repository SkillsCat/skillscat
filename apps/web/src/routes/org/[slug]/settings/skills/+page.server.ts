import { getGithubIndexDefault, githubManagementActions } from '$lib/server/skill/github-management';
import type { Actions, PageServerLoad } from './$types';
import { error, redirect } from '@sveltejs/kit';
import { readOrgSkills } from '$lib/server/org/skills';
import { parseUserSkillsPage } from '$lib/server/user-skill-list';

const ITEMS_PER_PAGE = 20;

export const load: PageServerLoad = async ({ locals, platform, parent, url }) => {
  const session = await locals.auth?.();
  if (!session?.user) throw error(401, 'Authentication required');
  const db = platform?.env?.DB;
  if (!db) throw error(500, 'Database not available');

  // The layout verifies the current session and organization in one indexed query.
  const { settingsOrg, orgRole } = await parent();
  if (orgRole !== 'owner') throw error(403, 'Only the organization owner can view settings');

  const currentPage = parseUserSkillsPage(url.searchParams.get('page'));
  const [page, indexDefault] = await Promise.all([
    readOrgSkills(db, settingsOrg, {
      member: true, page: currentPage, limit: ITEMS_PER_PAGE, query: url.searchParams.get('q'),
    }),
    settingsOrg.visibility === 'private' ? null : getGithubIndexDefault(db, session.user.id, settingsOrg.slug),
  ]);

  const baseUrl = `/org/${settingsOrg.slug}/settings/skills`
    + (page.query ? `?${new URLSearchParams({ q: page.query })}` : '');
  if (currentPage > 1 && currentPage > page.totalPages) throw redirect(302, baseUrl);

  return {
    indexDefault,
    org: { userRole: orgRole },
    query: page.query,
    skills: page.skills.map(s => ({ ...s, description: s.description ?? '' })),
    totalItems: page.total,
    totalPages: page.totalPages,
    currentPage,
    itemsPerPage: ITEMS_PER_PAGE,
    baseUrl,
  };
};

export const actions: Actions = githubManagementActions;
