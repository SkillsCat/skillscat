import type { Actions, PageServerLoad } from './$types';
import { getGithubIndexDefault, githubManagementActions } from '$lib/server/skill/github-management';
import { parsePrivateSkillQuery } from '$lib/server/auth/private-skills';
import { error } from '@sveltejs/kit';
import {
  DEFAULT_USER_SKILLS_LIMIT,
  loadUserSkillsPage,
  parseUserSkillsPage,
  parseUserSkillsView,
} from '$lib/server/user-skill-list';

export const load: PageServerLoad = async ({ locals, platform, url }) => {
  const session = await locals.auth?.();
  if (!session?.user) {
    throw error(401, 'Authentication required');
  }

  const db = platform?.env?.DB;
  if (!db) {
    throw error(500, 'Database not available');
  }

  const view = parseUserSkillsView(url.searchParams.get('view'));
  const query = view === 'private' ? parsePrivateSkillQuery(url.searchParams.get('q')) : '';
  const params = new URLSearchParams();
  if (view !== 'owned') params.set('view', view);
  if (query) params.set('q', query);
  const [result, indexDefault] = await Promise.all([
    loadUserSkillsPage(db, session.user.id, {
      page: parseUserSkillsPage(url.searchParams.get('page')),
      limit: DEFAULT_USER_SKILLS_LIMIT,
      view,
      query,
    }),
    view === 'owned' ? getGithubIndexDefault(db, session.user.id) : null,
  ]);

  return {
    ...result,
    indexDefault,
    query,
    pagination: {
      ...result.pagination,
      baseUrl: params.size ? `/user/skills?${params}` : '/user/skills',
    },
  };
};

export const actions: Actions = githubManagementActions;
