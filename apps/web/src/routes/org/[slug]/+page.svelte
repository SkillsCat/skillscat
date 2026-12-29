<script lang="ts">
  import { tick } from 'svelte';
  import { dialogTrigger } from '$lib/components/ui/Modal.svelte';
  import { goto, invalidateAll, replaceState } from '$app/navigation';
  import { page } from '$app/state';
  import { getAuthSession, resolveSessionUser, type SessionUserSnapshot } from '$lib/auth-session';
  import SEO from '$lib/components/common/SEO.svelte';
  import Avatar from '$lib/components/common/Avatar.svelte';
  import Button from '$lib/components/ui/Button.svelte';
  import ConfirmDialog from '$lib/components/ui/ConfirmDialog.svelte';
  import Pagination from '$lib/components/ui/Pagination.svelte';
  import Tabs from '$lib/components/ui/Tabs.svelte';
  import ErrorState from '$lib/components/feedback/ErrorState.svelte';
  import { useI18n } from '$lib/i18n/runtime';
  import { getOrgVisibilityCopy } from '$lib/i18n/org-visibility';
  import { getProfilesCopy } from '$lib/i18n/profiles';
  import { getUiCopy } from '$lib/i18n/ui';
  import { buildSkillPath } from '$lib/skill-path';
  import { cleanSkillCardDescription } from '$lib/text/skill-card-description';
  import { buildOgImageUrl } from '$lib/seo/og';
  import { SITE_URL } from '$lib/seo/constants';
  import { isSeoIndexableSkill } from '$lib/seo/indexability';

  interface Org {
    id: string;
    name: string;
    slug: string;
    displayName: string;
    description: string;
    avatarUrl: string;
    visibility: 'public' | 'private';
    verified: boolean;
    createdAt?: number;
    updatedAt?: number;
    memberCount: number;
    skillCount: number;
    seoPublicSkillCount?: number;
    userRole: string | null;
  }

  interface Member {
    userId: string;
    name: string;
    image: string;
    role: string;
    githubUsername?: string | null;
  }

  interface Skill {
    id: string;
    name: string;
    slug: string;
    description: string;
    visibility: "public" | "private" | "unlisted";
    stars: number;
    updatedAt?: number;
    tier?: string | null;
    indexedAt?: number | null;
    downloadCount90d?: number | null;
    accessCount30d?: number | null;
  }

  type OrgPageErrorKind = "not_found" | "temporary_failure";

  interface Props {
    data: {
      slug: string;
      page: number;
      pageSize: number;
      currentUser: SessionUserSnapshot | null;
      org: Org | null;
      members: Member[];
      skills: Skill[];
      error: string | null;
      errorKind: OrgPageErrorKind | null;
      unavailable?: boolean;
    };
  }

  let { data }: Props = $props();
  const i18n = useI18n();
  const messages = $derived(i18n.messages());
  const copy = $derived(getProfilesCopy(i18n.locale()));
  const privacy = $derived(getOrgVisibilityCopy(i18n.locale()));
  const ui = $derived(getUiCopy(i18n.locale()));

  const session = getAuthSession();
  const accountChanged = $derived(Boolean(data.org?.userRole) &&
    (!data.currentUser || resolveSessionUser($session, data.currentUser)?.id !== data.currentUser.id));
  $effect(() => {
    if (accountChanged && !$session.isPending) void goto('/', { replaceState: true });
  });
  let leaveError = $state('');
  let loading = $state(false);
  let profile = $state<HTMLDivElement>();
  let showLeaveConfirm = $state(false);
  let leaving = $state(false);
  let activeSlug = $state('');
  let activePage = $state(1);
  const activeTab = $derived(
    page.state.orgTab ?? (page.url.searchParams.get('tab') === 'members' ? 'members' : 'skills')
  );

  function selectTab(event: SubmitEvent) {
    if (!(event.submitter instanceof HTMLButtonElement)) return;
    event.preventDefault();
    const tab = event.submitter.value === 'members' ? 'members' : 'skills';
    if (tab === activeTab) return;

    // Both panels arrive together. Keep this view bookmarkable without
    // reloading the root layout and the organization on each switch.
    const url = new URL(page.url);
    if (tab === 'members') url.searchParams.set('tab', tab);
    else url.searchParams.delete('tab');
    replaceState(url, { ...page.state, orgTab: tab });
  }

  const MAX_SEO_TITLE_LENGTH = 68;
  const MAX_SEO_DESCRIPTION_LENGTH = 160;
  const ORG_ITEMLIST_LIMIT = 12;

  function normalizeSeoKeyword(value: string): string {
    return value.trim().toLowerCase().replace(/\s+/g, ' ');
  }

  function trimSeoText(value: string, maxLength: number): string {
    const normalized = value.replace(/\s+/g, ' ').trim();
    if (normalized.length <= maxLength) return normalized;
    const sliced = normalized.slice(0, maxLength - 1);
    const cut = sliced.lastIndexOf(' ');
    return `${(cut > Math.floor(maxLength * 0.6) ? sliced.slice(0, cut) : sliced).trim()}…`;
  }

  function cleanSeoText(value: string | null | undefined): string | null {
    if (!value) return null;
    const text = value.replace(/\s+/g, ' ').replace(/[`*_#]/g, '').trim();
    if (!text) return null;
    return /[.!?]$/.test(text) ? text : `${text}.`;
  }

  function extractSeoTokens(value: string | null | undefined): string[] {
    if (!value) return [];
    const tokens = value.toLowerCase().match(/[a-z0-9][a-z0-9+#.-]*/g) || [];
    const stopWords = new Set([
      'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from', 'in', 'is', 'it',
      'of', 'on', 'or', 'that', 'the', 'this', 'to', 'with', 'we', 'our', 'you', 'your'
    ]);
    const seen = new Set<string>();
    const result: string[] = [];
    for (const token of tokens) {
      if (token.length < 3) continue;
      if (/^\d+$/.test(token)) continue;
      if (stopWords.has(token)) continue;
      if (seen.has(token)) continue;
      seen.add(token);
      result.push(token);
      if (result.length >= 4) break;
    }
    return result;
  }

  const org = $derived(data.org);
  const members = $derived(data.members);
  const skills = $derived(data.skills);
  const error = $derived(data.error);
  const errorKind = $derived(data.errorKind);
  const isTemporaryFailure = $derived(errorKind === 'temporary_failure');
  const slug = $derived(data.slug);
  const isOwner = $derived(
    org?.userRole === "owner",
  );
  const isMember = $derived(org?.userRole === 'member');
  const orgName = $derived(org?.displayName || slug);
  const profilePath = $derived(`/org/${encodeURIComponent(slug)}`);
  const canonicalUrl = $derived(`${SITE_URL}${profilePath}${data.page > 1 ? `?page=${data.page}` : ''}`);
  const publicSkillsForSeo = $derived(skills.filter((skill) => skill.visibility === 'public'));
  const orgPublicSkillCountForSeo = $derived(
    org?.seoPublicSkillCount
      ?? publicSkillsForSeo.filter((skill) => isSeoIndexableSkill(skill)).length
  );
  const orgSeoUpdatedAt = $derived((() => {
    const latestSkillUpdate = publicSkillsForSeo.reduce((max, skill) => Math.max(max, skill.updatedAt || 0), 0);
    return latestSkillUpdate || org?.updatedAt || org?.createdAt || 0;
  })());
  const orgTopSkillNames = $derived(
    publicSkillsForSeo
      .slice()
      .sort((a, b) => (b.stars || 0) - (a.stars || 0))
      .slice(0, 3)
      .map((skill) => skill.name)
  );
  const ogImageUrl = $derived(
    org
      ? buildOgImageUrl({
          type: 'org',
          slug,
          version: orgSeoUpdatedAt || org?.skillCount || 0,
        })
      : buildOgImageUrl({ type: 'page', slug: isTemporaryFailure ? '500' : '404' })
  );
  const pageTitle = $derived(
    org
      ? trimSeoText(
          i18n.t(copy.org.seoTitle, {
            name: orgName,
            countPart: org.skillCount ? ` (${org.skillCount})` : '',
          }),
          MAX_SEO_TITLE_LENGTH
        )
      : (isTemporaryFailure ? copy.org.seoTemporaryUnavailableTitle : copy.org.seoNotFoundTitle)
  );
  const orgDescription = $derived(
    (() => {
      const orgBio = cleanSeoText(org?.description);
      const publicCount = publicSkillsForSeo.length || (org?.skillCount ?? 0);
      const fallback = i18n.t(copy.org.seoFallbackDescription, { count: publicCount, name: orgName });
      return trimSeoText(orgBio || fallback, MAX_SEO_DESCRIPTION_LENGTH);
    })()
  );
  const pageDescription = $derived(
    isTemporaryFailure ? copy.org.seoTemporaryUnavailableDescription : copy.org.seoNotFoundDescription
  );
  const errorTitle = $derived(
    isTemporaryFailure ? copy.org.temporaryUnavailableTitle : copy.org.notFoundTitle
  );
  const errorMessage = $derived(
    isTemporaryFailure ? copy.org.temporaryUnavailableMessage : copy.org.notFoundMessage
  );
  const errorCode = $derived(isTemporaryFailure ? (data.unavailable ? 503 : 500) : 404);
  const orgSeoKeywords = $derived((() => {
    const keywords: string[] = [];
    const seen = new Set<string>();
    const push = (value: string | null | undefined) => {
      if (!value) return;
      const normalized = normalizeSeoKeyword(value);
      if (!normalized || seen.has(normalized)) return;
      seen.add(normalized);
      keywords.push(value.trim());
    };

    push(orgName);
    push(`@${slug}`);
    push(`${orgName} organization skills`);
    push(`${orgName} ai agent skills`);
    push(`${slug} team skills`);
    push('organization ai agent skills');
    push('team ai automation skills');
    for (const skillName of orgTopSkillNames) {
      push(skillName);
      push(`${skillName} skill`);
    }
    for (const token of extractSeoTokens(org?.description)) {
      push(token);
      push(`${token} organization`);
    }
    push('skillscat org');
    push('skillscat');

    return keywords.slice(0, 20);
  })());
  const orgSkillItemList = $derived(
    publicSkillsForSeo
      .slice(0, ORG_ITEMLIST_LIMIT)
      .map((skill, index) => ({
        '@type': 'ListItem',
        position: index + 1,
        url: `${SITE_URL}${buildSkillPath(skill.slug)}`,
        name: skill.name,
      }))
  );
  const orgStructuredData = $derived(
    org
      ? [
          {
            '@context': 'https://schema.org',
            '@type': 'ProfilePage',
            name: pageTitle,
            description: orgDescription,
            url: canonicalUrl,
            keywords: orgSeoKeywords.join(', '),
            mainEntity: {
              '@type': 'Organization',
              name: orgName,
              url: canonicalUrl,
              logo: org.avatarUrl || undefined,
              description: org.description || undefined,
            },
          },
          {
              '@context': 'https://schema.org',
            '@type': 'BreadcrumbList',
            itemListElement: [
              { '@type': 'ListItem', position: 1, name: copy.org.breadcrumbHome, item: SITE_URL },
              { '@type': 'ListItem', position: 2, name: copy.org.breadcrumbOrganizations, item: `${SITE_URL}/trending` },
              { '@type': 'ListItem', position: 3, name: orgName, item: canonicalUrl },
            ],
          },
          ...(orgSkillItemList.length > 0
            ? [{
                '@context': 'https://schema.org',
                  '@type': 'ItemList',
                  name: i18n.t(copy.org.itemListName, { name: orgName }),
                  url: canonicalUrl,
                  itemListElement: orgSkillItemList,
              }]
            : [])
        ]
      : null
  );

  $effect(() => {
    if (activeSlug === data.slug && activePage === data.page) return;
    activeSlug = data.slug;
    activePage = data.page;
    showLeaveConfirm = false;
    leaveError = '';
  });

  async function loadOrg() {
    if (loading) return;
    const requestedSlug = slug;
    loading = true;
    try {
      await invalidateAll();
    } catch {
      // Keep the existing error and retry action if the network is still down.
    } finally {
      loading = false;
      await tick();
      // The old retry button was unmounted. Don't steal focus if the user
      // moved elsewhere while the page loaded.
      if (requestedSlug === slug && profile?.isConnected && document.activeElement === document.body) {
        profile.querySelector<HTMLElement>(error ? '.error-actions a' : '.org-header h1')?.focus();
      }
    }
  }

  async function leaveOrganization() {
    if (!org || leaving) return;

    leaving = true;
    leaveError = '';
    try {
      const response = await fetch(`/api/orgs/${slug}/members`, {
        signal: AbortSignal.timeout(20_000),
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      if (!response.ok) {
        leaveError = response.status === 401 ? privacy.signInAgain
          : [403, 404].includes(response.status) ? privacy.noAccess : copy.org.leaveFailed;
        return;
      }

      await goto(i18n.href('/user/organizations'), { invalidateAll: true, replaceState: true });
    } catch {
      leaveError = copy.org.leaveFailed;
    } finally {
      leaving = false;
    }
  }
</script>

{#if org?.visibility === 'private'}
  <SEO
    title={privacy.privateOrganization}
    description={privacy.privateHint}
    noindex
    robots="noindex, nofollow, noarchive"
    structuredData={null}
  />
{:else if org}
  <SEO
    title={pageTitle}
    description={orgDescription}
    url={canonicalUrl}
    image={ogImageUrl}
    imageAlt={i18n.t(copy.org.imageAlt, { name: orgName })}
    type="profile"
    keywords={orgSeoKeywords}
    noindex={orgPublicSkillCountForSeo === 0}
    robots={orgPublicSkillCountForSeo === 0 ? 'noindex, follow, noarchive' : ''}
    structuredData={orgPublicSkillCountForSeo === 0 ? null : orgStructuredData}
  />
{:else}
  <SEO
    title={pageTitle}
    description={pageDescription}
    image={ogImageUrl}
    imageAlt={isTemporaryFailure ? copy.org.temporaryUnavailableImageAlt : copy.org.notFoundImageAlt}
    noindex
    structuredData={null}
  />
{/if}

{#if !accountChanged}
<div class="org-page" bind:this={profile} aria-busy={loading}>
  {#if loading}
    <div class="loading-state">
      <div class="loading-spinner"></div>
      <p>{copy.org.loading}</p>
    </div>
  {:else if error}
    <ErrorState
      code={errorCode}
      title={errorTitle}
      message={errorMessage}
      primaryActionText={isTemporaryFailure ? messages.common.tryAgain : messages.common.browseSkills}
      primaryActionClick={isTemporaryFailure ? (event) => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        void loadOrg();
      } : undefined}
      primaryActionHref={isTemporaryFailure ? page.url.pathname + page.url.search : '/trending'}
      primaryActionReload={isTemporaryFailure}
      secondaryActionText={messages.common.goBack}
      secondaryActionClick={() => history.back()}
    />
  {:else if org}
    <header class="org-header">
      {#if org.userRole}
        <a class="org-back" href={i18n.href('/user/organizations')}>
          <svg width="16" height="16" fill="none" viewBox="0 0 24 24" aria-hidden="true" stroke="currentColor" stroke-width="2"><path d="m15 18-6-6 6-6" /></svg>
          {privacy.myOrganizations}
        </a>
      {/if}
      <div class="header-left">
        <Avatar
          src={org.avatarUrl}
          alt={org.displayName || org.name}
          fallback={org.displayName || org.name}
          size="lg"
          shadow
          loading="eager"
          fetchpriority="high"
        />
        <div class="header-info">
          <div class="header-title-row">
            <h1 tabindex="-1">{org.displayName || org.name}</h1>
            {#if org.visibility === 'private'}
              <span class="privacy-label">
                <span class="full-label">{privacy.privateOrganization}</span>
                <span class="short-label">{ui.visibility.private}</span>
              </span>
            {:else if org.verified}
              <span class="verified-badge" title={copy.org.verifiedTitle}>
                <svg class="w-5 h-5" fill="currentColor" viewBox="0 0 24 24">
                  <path d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z" />
                </svg>
              </span>
            {/if}
          </div>
          <p class="org-slug">@{org.slug}</p>
          {#if org.description}
            <p class="org-description">{org.description}</p>
          {/if}
          <div class="org-stats">
            <span>{i18n.t(copy.org.memberCount, { count: org.memberCount, suffix: org.memberCount !== 1 ? 's' : '' })}</span>
            <span class="separator">·</span>
            <span>{i18n.t(copy.org.skillCount, { count: org.skillCount, suffix: org.skillCount !== 1 ? 's' : '' })}</span>
          </div>
        </div>
      </div>
      {#if isOwner}
        <div class="header-actions">
            <Button variant="cute" size="sm" href={i18n.href(`${profilePath}/settings`)}>
              <svg
                class="w-4 h-4"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                stroke-width="2"
              >
                <path
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z"
                />
                <path
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  d="M15 12a3 3 0 11-6 0 3 3 0 016 0z"
                />
              </svg>
              {copy.org.settings}
            </Button>
        </div>
      {/if}
    </header>

    <!-- Tab Navigation -->
    {#snippet skillsTabIcon()}
      <svg
        class="w-4 h-4"
        fill="none"
        viewBox="0 0 24 24"
        stroke="currentColor"
        stroke-width="2"
        aria-hidden="true"
      >
        <path
          stroke-linecap="round"
          stroke-linejoin="round"
          d="M9.663 17h4.673M12 3v1m6.364 1.636l-.707.707M21 12h-1M4 12H3m3.343-5.657l-.707-.707m2.828 9.9a5 5 0 117.072 0l-.548.547A3.374 3.374 0 0014 18.469V19a2 2 0 11-4 0v-.531c0-.895-.356-1.754-.988-2.386l-.548-.547z"
        />
      </svg>
    {/snippet}
    {#snippet membersTabIcon()}
      <svg
        class="w-4 h-4"
        fill="none"
        viewBox="0 0 24 24"
        stroke="currentColor"
        stroke-width="2"
        aria-hidden="true"
      >
        <path
          stroke-linecap="round"
          stroke-linejoin="round"
          d="M17 20h5v-2a3 3 0 00-5.356-1.857M17 20H7m10 0v-2c0-.656-.126-1.283-.356-1.857M7 20H2v-2a3 3 0 015.356-1.857M7 20v-2c0-.656.126-1.283.356-1.857m0 0a5.002 5.002 0 019.288 0M15 7a3 3 0 11-6 0 3 3 0 016 0zm6 3a2 2 0 11-4 0 2 2 0 014 0zM7 10a2 2 0 11-4 0 2 2 0 014 0z"
        />
      </svg>
    {/snippet}
    <!-- A native GET handles clicks before the router attaches. -->
    <form class="tabs-row" method="get" action={i18n.href(profilePath)} onsubmit={selectTab}>
      {#if data.page > 1}
        <input type="hidden" name="page" value={data.page} />
      {/if}
      <Tabs
        ariaLabel={copy.org.tabsLabel}
        items={[
          {
            label: copy.org.skillsTab,
            icon: skillsTabIcon,
            active: activeTab === "skills",
            count: org.skillCount,
            submit: { name: 'tab', value: 'skills' },
          },
          {
            label: copy.org.membersTab,
            icon: membersTabIcon,
            active: activeTab === "members",
            count: org.memberCount,
            submit: { name: 'tab', value: 'members' },
          },
        ]}
      />
    </form>

    <!-- Tab Content -->
    <div class="tab-content">
      {#if activeTab === "skills"}
        <!-- Skills Tab -->
        {#if skills.length > 0}
          <div class="skills-grid">
            {#each skills as skill (skill.id)}
              {@const displayDescription = cleanSkillCardDescription(skill.description)}
              <a href={i18n.href(buildSkillPath(skill.slug))} class="skill-card">
                <h3>{skill.name}</h3>
                {#if displayDescription}
                  <p>{displayDescription}</p>
                {/if}
                <div class="skill-meta">
                  {#if skill.visibility === 'public'}
                    <span class="stars">
                    <svg
                      class="w-4 h-4"
                      fill="currentColor"
                      viewBox="0 0 24 24"
                    >
                      <path
                        d="M12 .587l3.668 7.568 8.332 1.151-6.064 5.828 1.48 8.279-7.416-3.967-7.417 3.967 1.481-8.279-6.064-5.828 8.332-1.151z"
                      />
                    </svg>
                    {skill.stars}
                    </span>
                  {:else}
                    <span class="skill-audience">{ui.visibility[skill.visibility]}</span>
                  {/if}
                </div>
              </a>
            {/each}
          </div>
          {#if org.skillCount > data.pageSize}
            <Pagination
              currentPage={data.page}
              totalPages={Math.ceil(org.skillCount / data.pageSize)}
              totalItems={org.skillCount}
              itemsPerPage={data.pageSize}
              baseUrl={profilePath}
            />
          {/if}
        {:else}
          <div class="empty-state">
            <svg
              class="empty-icon"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
              stroke-width="1.5"
            >
              <path
                stroke-linecap="round"
                stroke-linejoin="round"
                d="M9.663 17h4.673M12 3v1m6.364 1.636l-.707.707M21 12h-1M4 12H3m3.343-5.657l-.707-.707m2.828 9.9a5 5 0 117.072 0l-.548.547A3.374 3.374 0 0014 18.469V19a2 2 0 11-4 0v-.531c0-.895-.356-1.754-.988-2.386l-.548-.547z"
              />
            </svg>
            <h3>{copy.org.emptySkillsTitle}</h3>
            <p>{copy.org.emptySkillsDescription}</p>
            {#if isOwner}
              <div class="starter-actions">
                <Button variant="cute" href={i18n.href(`${profilePath}/settings/skills`)}>{privacy.publishFirst}</Button>
                <Button variant="cute-secondary" href={i18n.href(`${profilePath}/settings/members`)}>{privacy.manageMembers}</Button>
              </div>
            {/if}
          </div>
        {/if}
      {:else}
        <!-- Members Tab -->
        {#if isOwner || isMember}
          <div class="membership-actions">
            <p class="full-label">{org.visibility === 'private' ? privacy.profileHint : privacy.publicChoice}</p>
            <p class="short-label">{org.visibility === 'private' ? privacy.privateRoster : privacy.publicRoster}</p>
            {#if isOwner}
              <Button variant="cute-secondary" href={i18n.href(`${profilePath}/settings/members`)}>
                {privacy.manageMembers}
              </Button>
            {:else}
              <Button variant="ghost" aria-haspopup="dialog"
                onclick={dialogTrigger(() => { showLeaveConfirm = true; })}>
                {copy.org.leaveAction}
              </Button>
            {/if}
          </div>
        {/if}
        {#if members.length > 0}
          <div class="members-grid">
            {#each members as member}
              <svelte:element
                this={member.githubUsername ? 'a' : 'div'}
                href={member.githubUsername ? i18n.href(`/u/${encodeURIComponent(member.githubUsername)}`) : undefined}
                class="member-card"
              >
                <Avatar
                  src={member.image}
                  alt={member.name}
                  fallback={member.name}
                  size="md"
                />
                <div class="member-info">
                  <span class="member-name">{member.name}</span>
                  <span class="member-role">
                    {member.role === 'owner' ? ui.badges.owner : ui.badges.member}
                  </span>
                </div>
              </svelte:element>
            {/each}
          </div>
        {:else}
          <div class="empty-state">
            <svg
              class="empty-icon"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
              stroke-width="1.5"
            >
              <path
                stroke-linecap="round"
                stroke-linejoin="round"
                d="M17 20h5v-2a3 3 0 00-5.356-1.857M17 20H7m10 0v-2c0-.656-.126-1.283-.356-1.857M7 20H2v-2a3 3 0 015.356-1.857M7 20v-2c0-.656.126-1.283.356-1.857m0 0a5.002 5.002 0 019.288 0M15 7a3 3 0 11-6 0 3 3 0 016 0zm6 3a2 2 0 11-4 0 2 2 0 014 0zM7 10a2 2 0 11-4 0 2 2 0 014 0z"
              />
            </svg>
            <h3>{copy.org.emptyMembersTitle}</h3>
            <p>{copy.org.emptyMembersDescription}</p>
          </div>
        {/if}
      {/if}
    </div>
  {/if}
</div>

<ConfirmDialog
  open={showLeaveConfirm}
  title={copy.org.leaveTitle}
  description={i18n.t(copy.org.leaveDescription, { name: orgName })}
  confirmText={copy.org.leaveConfirm}
  danger={true}
  loading={leaving}
  error={leaveError}
  onConfirm={leaveOrganization}
  onCancel={() => { leaveError = ''; showLeaveConfirm = false; }}
/>
{/if}

<style>
  .org-page {
    max-width: 900px;
    margin: 0 auto;
    padding: 2rem 1rem;
  }

  .org-back, .membership-actions, .starter-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.75rem;
  }

  .short-label { display: none; }

  .org-back {
    grid-column: 1 / -1;
    gap: 0.25rem;
    width: fit-content;
    min-height: 2.75rem;
    margin-top: -0.75rem;
    max-width: 100%;
    flex-wrap: nowrap;
    overflow-wrap: anywhere;
    font-size: 0.875rem;
    color: var(--primary-text);
    font-weight: 600;
  }

  .org-back svg { flex-shrink: 0; }

  .membership-actions {
    justify-content: space-between;
    color: var(--muted-foreground);
    font-size: 0.875rem;
    margin-bottom: 1.25rem;
  }

  .membership-actions :global(.btn-ghost) { color: var(--destructive-text); }
  .starter-actions { justify-content: center; margin-top: 1.25rem; }
  .org-page :global(.btn) { min-height: 2.75rem; max-width: 100%; white-space: normal; }
  .org-page :global(.btn-content) { min-width: 0; overflow-wrap: anywhere; }

  /* Header */
  .org-header {
    display: grid;
    grid-template-columns: minmax(0, 1fr) fit-content(45%);
    align-items: start;
    gap: 0.5rem 1.5rem;
    margin-bottom: 2rem;
    padding-bottom: 2rem;
    border-bottom: 1px solid var(--border);
  }

  .header-left {
    display: flex;
    gap: 1.5rem;
    flex: 1;
    min-width: 0;
  }

  .privacy-label {
    color: var(--primary-text);
    background: var(--primary-subtle);
    border-radius: var(--radius-full);
    font-size: 0.8125rem;
    font-weight: 500;
    padding: 0.25rem 0.625rem;
  }

  .header-info {
    overflow-wrap: anywhere;
    flex: 1;
    min-width: 0;
  }

  .header-title-row {
    display: flex;
    flex-wrap: wrap;
    overflow-wrap: anywhere;
    align-items: center;
    gap: 0.5rem;
    margin-bottom: 0.25rem;
  }

  h1 {
    font-size: 1.75rem;
    font-weight: 700;
  }

  .verified-badge {
    color: var(--primary);
  }

  .org-slug {
    color: var(--muted-foreground);
    margin-bottom: 0.5rem;
  }

  .org-description {
    margin-bottom: 0.75rem;
    line-height: 1.5;
  }

  .org-stats {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem;
    font-size: 0.875rem;
    color: var(--muted-foreground);
  }

  .separator {
    opacity: 0.5;
  }

  .header-actions {
    min-width: 0;
    justify-self: end;
  }

  /* Tab Content */
  .tabs-row {
    margin-bottom: 1.5rem;
  }

  .tab-content {
    min-height: 200px;
  }

  /* Skills Grid */
  .skills-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
    gap: 1rem;
  }

  .skill-card {
    display: flex;
    flex-direction: column;
    padding: 1.25rem;
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
    text-decoration: none;
    color: inherit;
    transition: all 0.15s ease;
    min-width: 0;
  }

  .skill-card:hover {
    border-color: var(--primary);
    box-shadow: 0 2px 8px rgba(0, 0, 0, 0.05);
  }

  .skill-card h3 {
    font-size: 1rem;
    font-weight: 600;
    margin-bottom: 0.25rem;
    overflow-wrap: anywhere;
  }

  .skill-card p {
    font-size: 0.875rem;
    color: var(--muted-foreground);
    margin-bottom: 0.75rem;
    overflow-wrap: anywhere;
    display: -webkit-box;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 3;
    line-clamp: 3;
    overflow: hidden;
  }

  .skill-audience {
    display: inline-block;
    color: var(--primary-text);
    background: var(--primary-subtle);
    border-radius: var(--radius-full);
    font-weight: 600;
    padding: 0.125rem 0.5rem;
  }

  .skill-meta {
    margin-top: auto;
    font-size: 0.8125rem;
    color: var(--muted-foreground);
  }

  .stars {
    display: flex;
    align-items: center;
    gap: 0.25rem;
  }

  /* Members Grid */
  .members-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(240px, 1fr));
    gap: 1rem;
  }

  .member-card {
    display: flex;
    align-items: center;
    gap: 1rem;
    padding: 1rem;
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
    text-decoration: none;
    color: inherit;
    transition: all 0.15s ease;
  }

  a.member-card:hover {
    border-color: var(--primary);
  }

  .member-info {
    display: flex;
    flex-direction: column;
    min-width: 0;
  }

  .member-name {
    font-size: 0.9375rem;
    font-weight: 600;
    color: var(--foreground);
    overflow-wrap: anywhere;
  }

  .member-role {
    font-size: 0.8125rem;
    color: var(--muted-foreground);
    text-transform: capitalize;
  }

  /* Empty State */
  .empty-state {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    padding: 4rem 2rem;
    text-align: center;
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
  }

  .empty-icon {
    width: 3rem;
    height: 3rem;
    color: var(--muted-foreground);
    opacity: 0.5;
    margin-bottom: 1rem;
  }

  .empty-state h3 {
    font-size: 1.125rem;
    font-weight: 600;
    margin-bottom: 0.25rem;
  }

  .empty-state p {
    font-size: 0.875rem;
    color: var(--muted-foreground);
  }

  /* States */
  .loading-state {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    padding: 4rem 2rem;
    text-align: center;
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
  }

  .loading-spinner {
    width: 2rem;
    height: 2rem;
    border: 3px solid var(--border);
    border-top-color: var(--primary);
    border-radius: 50%;
    animation: spin 0.8s linear infinite;
    margin-bottom: 1rem;
  }

  @keyframes spin {
    to {
      transform: rotate(360deg);
    }
  }

  @media (max-width: 640px) {
    .org-page {
      padding: 1rem 0.75rem;
    }

    .org-header {
      gap: 0.875rem 0.5rem;
      align-items: center;
      margin-bottom: 1rem;
      padding-bottom: 0;
      border: 0;
    }

    .org-back {
      grid-column: 1;
      margin-top: 0;
    }

    .header-actions {
      grid-area: 1 / 2;
    }

    .header-actions :global(.btn) {
      padding-inline: 0.75rem;
    }

    .header-left {
      grid-column: 1 / -1;
      gap: 0.75rem;
    }

    .header-left :global(.avatar-container) {
      max-width: 3.25rem;
      max-height: 3.25rem;
      flex-shrink: 0;
    }

    .tabs-row :global(.tabs) {
      flex-wrap: wrap;
      gap: 0.5rem;
    }

    .tabs-row :global(.tab) {
      min-width: min-content;
      padding-inline: 0.5rem;
      gap: 0.375rem;
    }

    .tabs-row :global(.tab svg) { flex-shrink: 0; }
    .starter-actions :global(a) { flex: 1 1 auto; }
    .starter-actions { width: 100%; margin-top: 0.75rem; gap: 0.625rem; }
    .starter-actions :global(.btn) { padding-inline: 0.75rem; }
    .tabs-row, .membership-actions { margin-bottom: 0.875rem; }
    .membership-actions { gap: 0.5rem; }
    .membership-actions :global(.btn) { padding-inline: 0.75rem; }

    .header-info {
      text-align: left;
    }

    .header-title-row {
      justify-content: flex-start;
    }

    h1 {
      font-size: 1.125rem;
    }

    .org-slug {
      font-size: 0.8125rem;
      margin-bottom: 0.25rem;
    }

    .org-description {
      font-size: 0.875rem;
      margin-bottom: 0;
    }

    .org-stats, .full-label, .empty-state > p {
      display: none;
    }

    .short-label { display: inline; }

    .skills-grid {
      grid-template-columns: 1fr;
      gap: 0.75rem;
    }

    .skill-card {
      padding: 1rem;
    }

    .members-grid {
      grid-template-columns: 1fr;
      gap: 0.75rem;
    }

    .member-card {
      padding: 0.75rem;
    }

    .empty-state {
      padding: 1.5rem 0.875rem;
    }

    .loading-state {
      padding: 2.5rem 1.5rem;
    }
  }

  @media (max-width: 24rem) {
    .tabs-row :global(.tab svg) { display: none; }
  }
</style>
