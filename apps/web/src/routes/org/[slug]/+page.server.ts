import { D1_RETRY_AFTER_SECONDS, isD1ReadUnavailable } from '$lib/server/db/shared/overload';
import type { PageServerLoad } from './$types';
import {
  ORG_PAGE_SKILLS_LIMIT,
  resolveOrgPagePayload,
  type OrgPageErrorKind,
  type OrgPageMember,
  type OrgPageOrg,
  type OrgPageSkill,
} from '$lib/server/org/page';
import { isRedirect, redirect } from '@sveltejs/kit';

export const load: PageServerLoad = async ({ params, platform, setHeaders, locals, url }) => {
  // The page embeds a mutable public skill list. Keep the server-side snapshot
  // cache, but never let a generic edge cache outlive a visibility mutation.
  // Note: setHeaders throws when Cache-Control is set twice, so this must be
  // the only place this load sets it.
  setHeaders({
    'Cache-Control': 'no-store',
    'CDN-Cache-Control': 'no-store',
    Vary: 'Cookie',
  });

  const rawPage = url.searchParams.get('page');
  const page = rawPage && /^[1-9]\d{0,4}$/.test(rawPage) ? Number(rawPage) : 1;
  const slug = params.slug;
  if (slug && slug !== slug.toLowerCase()) {
    const query = new URLSearchParams();
    if (page > 1) query.set('page', String(page));
    if (url.searchParams.get('tab') === 'members') query.set('tab', 'members');
    throw redirect(308, `/org/${encodeURIComponent(slug.toLowerCase())}${query.size ? `?${query}` : ''}`);
  }
  const fallback = {
    slug,
    page,
    pageSize: ORG_PAGE_SKILLS_LIMIT,
    org: null as OrgPageOrg | null,
    members: [] as OrgPageMember[],
    skills: [] as OrgPageSkill[],
    error: 'Failed to load organization',
    errorKind: 'temporary_failure' as OrgPageErrorKind,
  };

  try {
    // Resolve the payload in-process instead of issuing an internal HTTP
    // subrequest to /api/orgs/[slug]/page. The API route calls the same
    // resolver, so the page and the API share one code path.
    const resolved = await resolveOrgPagePayload(
      {
        db: platform?.env?.DB,
        locals,
        skillPage: page,
        waitUntil: platform?.context?.waitUntil?.bind(platform.context),
      },
      slug
    );

    if (resolved.status !== 200) {
      if (resolved.status === 404) {
        setHeaders({ 'X-Skillscat-Status-Override': '404' });
      } else {
        setHeaders({
          'X-Skillscat-Status-Override': resolved.status === 503 ? '503' : '500',
          ...(resolved.status === 503 && { 'Retry-After': String(D1_RETRY_AFTER_SECONDS) }),
        });
      }
    }

    const data = resolved.data;
    if (page > 1 && data.org && (page - 1) * ORG_PAGE_SKILLS_LIMIT >= data.org.skillCount) {
      // Another member may have removed the last item on this page.
      throw redirect(302, url.searchParams.get('tab') === 'members' ? `${url.pathname}?tab=members` : url.pathname);
    }
    return {
      slug,
      page,
      pageSize: ORG_PAGE_SKILLS_LIMIT,
      org: data.org ?? null,
      members: data.members ?? [],
      skills: data.skills ?? [],
      error: data.error ?? null,
      errorKind: data.errorKind ?? null,
      unavailable: resolved.status === 503,
    };
  } catch (err) {
    if (isRedirect(err)) throw err;
    const unavailable = isD1ReadUnavailable(err);
    setHeaders({
      'X-Skillscat-Status-Override': unavailable ? '503' : '500',
      ...(unavailable && { 'Retry-After': String(D1_RETRY_AFTER_SECONDS) }),
    });
    return { ...fallback, unavailable };
  }
};
