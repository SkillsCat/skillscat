<script lang="ts">
  import type { PageData } from './$types';
  import { onMount, tick } from 'svelte';
  import { invalidateAll, goto } from '$app/navigation';
  import Modal, { dialogTrigger } from '$lib/components/ui/Modal.svelte';
  import Avatar from '$lib/components/common/Avatar.svelte';
  import Button from '$lib/components/ui/Button.svelte';
  import ConfirmDialog from '$lib/components/ui/ConfirmDialog.svelte';
  import SettingsSection from '$lib/components/settings/SettingsSection.svelte';
  import { toast } from '$lib/components/ui/toast-store';
  import { useI18n } from '$lib/i18n/runtime';
  import { getSettingsCopy } from '$lib/i18n/settings';
  import { getUiCopy } from '$lib/i18n/ui';
  import { HugeiconsIcon } from '$lib/components/ui/hugeicons';
  import { Delete02Icon } from '@hugeicons/core-free-icons';

  type Member = PageData['members'][number];
  type Invitation = PageData['pending']['items'][number];
  let { data }: { data: PageData } = $props();
  let ready = $state(false);
  onMount(() => { ready = true; });
  const i18n = useI18n();
  const messages = $derived(i18n.messages());
  const copy = $derived(getSettingsCopy(i18n.locale()));
  const ui = $derived(getUiCopy(i18n.locale()));

  let members = $derived(data.members);
  const org = $derived(data.settingsOrg);
  const slug = $derived(org.slug);
  const isOwner = $derived(data.orgRole === 'owner');
  const currentUserId = $derived(data.currentUserId);
  const pending = $derived(data.pending);
  let revokeTarget = $state<Invitation | null>(null);
  let revoking = $state(false);
  let revokeError = $state('');
  let actionError = $state('');
  let inviteInput = $state<HTMLInputElement>();
  let roster = $state<HTMLDivElement>();
  let inviteHeading: HTMLHeadingElement;

  function memberError(status: number, fallback: string) {
    // A second owner may have removed access while this page was open.
    if (status === 401 || status === 403) void invalidateAll().catch(() => {});
    if (status === 401) return copy.organizations.signInAgain;
    if (status === 403) return copy.organizations.noAccess;
    return fallback;
  }

  function invitesHref(page: number) {
    const query = page > 1 ? `?invitePage=${page}` : '';
    return i18n.href(`/org/${slug}/settings/members${query}`);
  }

  async function refreshInvitations(reset = false) {
    try {
      if (pending.page > 1 && (reset || pending.items.length <= 1)) {
        await goto(invitesHref(reset ? 1 : pending.page - 1), {
          invalidateAll: true, noScroll: true, keepFocus: true,
        });
      } else {
        await invalidateAll();
      }
    } catch {
      toast(copy.skillManage.refreshFailed, 'error');
    }
  }

  async function revokeInvitation() {
    if (!revokeTarget || revoking) return;
    revoking = true;
    revokeError = '';
    try {
      const index = pending.items.findIndex(item => item.id === revokeTarget?.id);
      const res = await fetch(`/api/orgs/${slug}/invitations/${encodeURIComponent(revokeTarget.id)}`, {
        method: 'DELETE',
        signal: AbortSignal.timeout(20_000),
      });
      if (!res.ok && res.status !== 404) {
        revokeError = memberError(res.status, copy.orgMembers.revokeFailed);
        return;
      }
      revokeTarget = null;
      toast(res.ok ? copy.orgMembers.revoked : copy.orgMembers.outdated, res.ok ? 'success' : 'error');
      await refreshInvitations();
      // Keep keyboard users near the invitation they were working on.
      const buttons = document.querySelectorAll<HTMLButtonElement>('.pending-item button');
      (buttons[index] ?? buttons[buttons.length - 1] ?? inviteHeading)?.focus();
    } catch {
      revokeError = copy.orgMembers.revokeFailed;
    } finally {
      revoking = false;
    }
  }

  // Invite dialog state
  let showInviteDialog = $state(false);
  let inviteUsername = $state("");
  let inviting = $state(false);
  let inviteError = $state<string | null>(null);
  let inviteSuccess = $state<string | null>(null);
  let removeTarget = $state<Member | null>(null);
  let removing = $state(false);
  let roleTarget = $state<Member | null>(null);
  let changingRole = $state(false);

  function formatDate(timestamp: number): string {
    return i18n.formatDate(timestamp, {
      year: "numeric",
      month: "short",
      day: "numeric",
    });
  }

  function getRoleLabel(role: string): string {
    switch (role) {
      case 'owner':
        return ui.badges.owner;
      default:
        return ui.badges.member;
    }
  }

  function getRoleBadgeClass(role: string): string {
    switch (role) {
      case "owner":
        return "role-owner";
      default:
        return "role-member";
    }
  }

  function openInviteDialog() {
    inviteUsername = "";
    inviteError = null;
    inviteSuccess = null;
    showInviteDialog = true;
  }

  function closeInviteDialog() {
    showInviteDialog = false;
    inviteUsername = "";
    inviteError = null;
    inviteSuccess = null;
  }

  async function handleInvite() {
    const recipient = inviteUsername.trim();
    if (!recipient || inviting) return;

    inviting = true;
    inviteError = null;
    inviteSuccess = null;

    try {
      const res = await fetch(`/api/orgs/${slug}/members`, {
        signal: AbortSignal.timeout(20_000),
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(recipient.startsWith('user:')
          ? { memberId: recipient }
          : { githubUsername: recipient }),
      });

      if (res.ok) {
        inviteSuccess = `${copy.orgMembers.inviteSuccess} · ${recipient}`;
        inviteUsername = "";
        // The invitation has committed. Do not lock a successful dialog
        // while the pending list reloads, or report a refresh as a failed POST.
        void refreshInvitations(true);
      } else if (res.status === 409) {
        const { code } = await res.json().catch(() => ({})) as { code?: string };
        inviteError = code === 'already_member' ? copy.orgMembers.alreadyMember
          : code === 'pending_invite' ? copy.orgMembers.alreadySent
          : copy.orgMembers.conflict;
        if (code) void refreshInvitations(true);
      } else {
        inviteError = res.status === 404 ? copy.orgMembers.notFound
          : res.status === 400 ? copy.orgMembers.invalid
          : memberError(res.status, copy.orgMembers.inviteFailed);
      }
    } catch {
      inviteError = copy.orgMembers.inviteFailed;
    } finally {
      inviting = false;
      await tick();
      if (showInviteDialog) inviteInput?.focus();
    }
  }

  async function confirmRemoveMember() {
    if (!removeTarget || removing) return;

    removing = true;
    actionError = '';
    try {
      const res = await fetch(`/api/orgs/${slug}/members`, {
        signal: AbortSignal.timeout(20_000),
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: removeTarget.userId }),
      });
      if (!res.ok) {
        actionError = memberError(res.status, copy.orgMembers.removeFailed);
        return;
      }

      members = members.filter((member) => member.userId !== removeTarget?.userId);
      removeTarget = null;
      toast(copy.orgMembers.removeSuccess, 'success');
      await tick();
      roster?.focus();
    } catch {
      actionError = copy.orgMembers.removeFailed;
    } finally {
      removing = false;
    }
  }

  const duplicateNames = $derived.by(() => {
    const seen = new Set<string>();
    const duplicates = new Set<string>();
    for (const member of members) {
      if (seen.has(member.name)) duplicates.add(member.name);
      seen.add(member.name);
    }
    return duplicates;
  });

  function memberIdentity(member: Member) {
    const name = member.name || member.githubUsername || member.userId;
    // Confirm the exact account even if two members have the same display name.
    if (duplicateNames.has(member.name)) {
      return `${name} (${member.email || member.githubUsername || member.userId})`;
    }
    return name;
  }

  const removeDescription = $derived(
    removeTarget
      ? i18n.t(copy.orgMembers.removeDescription, {
          name: memberIdentity(removeTarget),
        })
      : ''
  );

  const roleTargetNewRole = $derived<'owner' | 'member'>(
    roleTarget?.role === 'owner' ? 'member' : 'owner'
  );
  const roleTargetName = $derived(
    roleTarget
      ? memberIdentity(roleTarget)
      : ''
  );
  const roleChangeTitle = $derived(
    roleTargetNewRole === 'owner' ? copy.orgMembers.promoteTitle : copy.orgMembers.demoteTitle
  );
  const roleChangeDescription = $derived(
    roleTarget
      ? i18n.t(
          roleTargetNewRole === 'owner'
            ? copy.orgMembers.promoteDescription
            : copy.orgMembers.demoteDescription,
          { name: roleTargetName }
        )
      : ''
  );

  function canChangeRole(member: Member): boolean {
    if (!isOwner || member.userId === currentUserId) return false;
    // The creator referenced by organizations.owner_id must stay an owner.
    if (member.userId === org.ownerId && member.role === 'owner') return false;
    return true;
  }

  async function confirmChangeRole() {
    if (!roleTarget || changingRole) return;

    changingRole = true;
    actionError = '';
    try {
      const res = await fetch(`/api/orgs/${slug}/members`, {
        signal: AbortSignal.timeout(20_000),
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: roleTarget.userId, role: roleTargetNewRole }),
      });
      if (!res.ok) {
        actionError = memberError(res.status, copy.orgMembers.roleUpdateFailed);
        return;
      }

      const changedUserId = roleTarget.userId;
      members = members.map((member) =>
        member.userId === changedUserId ? { ...member, role: roleTargetNewRole } : member
      );
      roleTarget = null;
      toast(copy.orgMembers.roleUpdateSuccess, 'success');
      if (pending.items.length) void refreshInvitations(true);
    } catch {
      actionError = copy.orgMembers.roleUpdateFailed;
    } finally {
      changingRole = false;
    }
  }
</script>

<div class="members-page">
  <div class="page-header">
    <div>
      <h1 bind:this={inviteHeading} tabindex="-1">{copy.orgMembers.title}</h1>
      <p class="description intro">{copy.orgMembers.description}</p>
      {#if pending.items.length > 3}
        <a class="skip-pending" href="#org-roster">{copy.orgMembers.showRoster} ({members.length})</a>
      {/if}
    </div>
    {#if isOwner}
      <Button variant="cute" size="sm" aria-haspopup="dialog" onclick={dialogTrigger(openInviteDialog)} disabled={!ready}>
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
            d="M12 4.5v15m7.5-7.5h-15"
          />
        </svg>
        <span class="full-action">{copy.orgMembers.inviteAction}</span>
        <span class="short-action">{copy.orgMembers.inviteShort}</span>
      </Button>
    {/if}
  </div>

  {#if pending.items.length || pending.page > 1}
    <SettingsSection title={copy.orgMembers.pending}>
      {#if pending.items.length === 0}
        <p class="description">{copy.orgMembers.outdated}</p>
      {/if}
      <ul class="pending-list">
        {#each pending.items as invitation (invitation.id)}
          <li class="pending-item">
            <div>
              <strong>{invitation.recipient}</strong>
              <p class="member-joined">{i18n.t(copy.orgMembers.invitedOn, { date: formatDate(invitation.sentAt) })}</p>
            </div>
            <Button
              variant="ghost" size="sm" disabled={!ready}
              aria-label={`${copy.orgMembers.revoke} ${invitation.recipient}`}
              aria-haspopup="dialog" onclick={dialogTrigger(() => { revokeTarget = invitation; revokeError = ''; })}
            >
              {copy.orgMembers.revoke}
            </Button>
          </li>
        {/each}
      </ul>
      {#if pending.more || pending.page > 1}
        <nav class="invitation-pages" aria-label={copy.orgMembers.pending}>
          {#if pending.page > 1}
            <a href={invitesHref(pending.page - 1)}>{messages.pagination.previousPage}</a>
          {/if}
          {#if pending.more}
            <a href={invitesHref(pending.page + 1)}>{messages.pagination.nextPage}</a>
          {/if}
        </nav>
      {/if}
    </SettingsSection>
  {/if}

  <SettingsSection
    title={copy.orgMembers.sectionTitle}
    description={copy.orgMembers.sectionDescription}
    mobileLayout={pending.items.length || pending.page > 1 ? 'group' : 'content'}
  >
    {#if members.length === 0}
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
            d="M18 18.72a9.094 9.094 0 003.741-.479 3 3 0 00-4.682-2.72m.94 3.198l.001.031c0 .225-.012.447-.037.666A11.944 11.944 0 0112 21c-2.17 0-4.207-.576-5.963-1.584A6.062 6.062 0 016 18.719m12 0a5.971 5.971 0 00-.941-3.197m0 0A5.995 5.995 0 0012 12.75a5.995 5.995 0 00-5.058 2.772m0 0a3 3 0 00-4.681 2.72 8.986 8.986 0 003.74.477m.94-3.197a5.971 5.971 0 00-.94 3.197M15 6.75a3 3 0 11-6 0 3 3 0 016 0zm6 3a2.25 2.25 0 11-4.5 0 2.25 2.25 0 014.5 0zm-13.5 0a2.25 2.25 0 11-4.5 0 2.25 2.25 0 014.5 0z"
          />
        </svg>
        <h3>{copy.orgMembers.emptyTitle}</h3>
        <p>{copy.orgMembers.emptyDescription}</p>
      </div>
    {:else}
      <div class="members-list" id="org-roster" tabindex="-1" bind:this={roster}>
        {#each members as member (member.userId)}
          <div class="member-card">
            <Avatar
              src={member.image}
              alt={member.name}
              fallback={member.name}
              size="md"
            />
            <div class="member-info">
              <div class="member-header">
                {#if member.githubUsername}
                  <a href={i18n.href(`/u/${encodeURIComponent(member.githubUsername)}`)} class="member-name">{member.name}</a>
                {:else}
                  <span class="member-name">{member.name}</span>
                {/if}
                {#if member.userId === currentUserId}<span class="self">{copy.orgMembers.you}</span>{/if}
                <span class="role-badge {getRoleBadgeClass(member.role)}"
                  >{getRoleLabel(member.role)}</span
                >
              </div>
              {#if member.email}<p class="member-email">{member.email}</p>{/if}
              <p class="member-joined">{i18n.t(copy.orgMembers.joinedOn, { date: formatDate(member.joinedAt) })}</p>
            </div>
            {#if canChangeRole(member)}
              {@const roleLabel = member.role === 'owner' ? copy.orgMembers.makeMember : copy.orgMembers.makeOwner}
              <div class="member-actions">
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={!ready}
                  aria-haspopup="dialog" onclick={dialogTrigger(() => { actionError = ''; roleTarget = member; })}
                  aria-label={`${roleLabel} · ${memberIdentity(member)}`}
                  title={i18n.t(member.role === 'owner' ? copy.orgMembers.demoteAction : copy.orgMembers.promoteAction, { name: member.name })}
                >
                  {roleLabel}
                </Button>
                {#if member.role !== "owner"}
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={!ready}
                    aria-haspopup="dialog" onclick={dialogTrigger(() => { actionError = ''; removeTarget = member; })}
                    aria-label={i18n.t(copy.orgMembers.removeAction, { name: memberIdentity(member) })}
                    title={i18n.t(copy.orgMembers.removeAction, { name: member.name })}
                  >
                    <HugeiconsIcon icon={Delete02Icon} size={16} />
                  </Button>
                {/if}
              </div>
            {/if}
          </div>
        {/each}
      </div>
    {/if}
  </SettingsSection>
</div>

{#if showInviteDialog}
  <Modal titleId="invite-dialog-title" onClose={closeInviteDialog} busy={inviting}>
    <form method="post" class="dialog" onsubmit={event => { event.preventDefault(); void handleInvite(); }}>
      <h2 id="invite-dialog-title">{copy.orgMembers.inviteDialogTitle}</h2>
      <p class="invite-team">{org.displayName || org.name} · {org.visibility === 'private' ? copy.organizations.privateOrganization : copy.organizations.publicOrganization}</p>
      <p id="invite-help" class="dialog-description">{copy.orgMembers.inviteDialogDescription}</p>
      <div class="form-group">
        <label for="invite-recipient">{copy.orgMembers.recipient}</label>
        <div class="input-wrapper" class:invalid={!!inviteError}>
          <input
            id="invite-recipient" required autocomplete="off" autocapitalize="none"
            bind:this={inviteInput} placeholder="@alex / user:…"
            aria-describedby={inviteError ? 'invite-help invite-error' : 'invite-help'}
            aria-invalid={!!inviteError} maxlength="133" spellcheck="false"
            bind:value={inviteUsername}
            oninput={() => { inviteError = null; inviteSuccess = null; }}
            class="invite-input"
            readonly={inviting}
          />
        </div>
      </div>
      {#if inviteError}
        <p id="invite-error" class="invite-error" role="alert">{inviteError}</p>
      {/if}
      {#if inviteSuccess}
        <p class="invite-success" role="status">{inviteSuccess}</p>
      {/if}
      <div class="dialog-actions">
        <Button type="button" variant="ghost" onclick={closeInviteDialog} disabled={inviting}>
          {inviteSuccess ? messages.common.close : messages.common.cancel}
        </Button>
        <Button type="submit" variant="cute" disabled={inviting || !inviteUsername.trim()}>
          {inviting ? copy.orgMembers.sendingInvitation : copy.orgMembers.sendInvitation}
        </Button>
      </div>
    </form>
  </Modal>
{/if}

<ConfirmDialog
  open={!!revokeTarget}
  title={copy.orgMembers.revokeTitle}
  description={i18n.t(copy.orgMembers.revokeDescription, { name: revokeTarget?.recipient ?? '' })}
  confirmText={copy.orgMembers.revoke}
  loading={revoking}
  error={revokeError}
  onConfirm={revokeInvitation}
  onCancel={() => { revokeTarget = null; }}
/>

<ConfirmDialog
  open={!!removeTarget}
  title={copy.orgMembers.removeTitle}
  description={removeDescription}
  confirmText={copy.orgMembers.removeConfirm}
  danger={true}
  loading={removing}
  error={actionError}
  onConfirm={confirmRemoveMember}
  onCancel={() => { removeTarget = null; }}
/>

<ConfirmDialog
  open={!!roleTarget}
  title={roleChangeTitle}
  description={roleChangeDescription}
  confirmText={roleTargetNewRole === 'owner' ? copy.orgMembers.makeOwner : copy.orgMembers.makeMember}
  danger={roleTargetNewRole === 'member'}
  loading={changingRole}
  error={actionError}
  onConfirm={confirmChangeRole}
  onCancel={() => { roleTarget = null; }}
/>

<style>
  .short-action { display: none; }

  .members-page {
    container-type: inline-size;
    max-width: 800px;
  }

  .page-header {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    gap: 1rem;
    margin-bottom: 2rem;
  }

  h1 {
    font-size: 1.75rem;
    font-weight: 700;
    margin-bottom: 0.25rem;
  }

  .description {
    color: var(--muted-foreground);
    font-size: 0.9375rem;
  }

  .skip-pending, .invitation-pages a {
    display: inline-flex;
    align-items: center;
    min-height: 2.75rem;
    font-weight: 600;
    color: var(--primary-text);
    font-size: 0.875rem;
  }

  #org-roster, .pending-item, h1 { scroll-margin-top: 6rem; }
  .pending-list {
    display: grid;
    list-style: none;
    gap: 0;
    padding: 0;
  }

  .invitation-pages, .member-actions {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 0.5rem;
  }

  .pending-item {
    display: grid;
    grid-template-columns: minmax(0, 1fr) fit-content(45%);
    gap: 0.75rem;
    align-items: center;
    padding-block: 0.5rem;
    font-size: 0.9375rem;
    overflow-wrap: anywhere;
  }

  .pending-item + .pending-item { border-top: 1px solid var(--border); }
  .pending-item strong { font-weight: 600; }
  .pending-item :global(button) { padding-inline: 0.625rem; }

  .invitation-pages {
    margin-block-start: 1rem;
    font-weight: 600;
    color: var(--primary-text);
  }

  .empty-state {
    text-align: center;
    padding: 2rem 0.5rem;
  }

  .empty-icon {
    width: 3rem;
    height: 3rem;
    color: var(--muted-foreground);
    opacity: 0.5;
    margin-bottom: 0.75rem;
  }

  .empty-state h3 {
    font-size: 1rem;
    font-weight: 600;
    margin-bottom: 0.25rem;
    color: var(--foreground);
  }

  .empty-state p {
    font-size: 0.875rem;
    color: var(--muted-foreground);
  }

  /* Members List */
  .members-list {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
  }

  .member-card {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr) auto;
    align-items: center;
    gap: 1rem;
    padding: 1rem;
    background: var(--background);
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    transition: border-color 0.15s ease;
  }

  .self { font-size: 0.8125rem; color: var(--muted-foreground); }

  .member-info {
    max-width: 100%;
    overflow-wrap: anywhere;
    flex: 1;
    min-width: 0;
  }

  .member-header {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem;
    margin-bottom: 0.25rem;
  }

  .member-name {
    font-weight: 600;
    color: var(--foreground);
    text-decoration: none;
  }

  a.member-name:hover {
    color: var(--primary-text);
  }

  .role-badge {
    font-size: 0.6875rem;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.025em;
    padding: 0.125rem 0.5rem;
    border-radius: var(--radius-full);
  }

  .role-owner {
    background: var(--primary-subtle);
    color: var(--primary-text);
  }

  .role-member {
    background: var(--muted);
    color: var(--muted-foreground);
  }

  .member-email {
    font-size: 0.8125rem;
    color: var(--muted-foreground);
    margin-bottom: 0.125rem;
  }

  .member-joined {
    font-size: 0.75rem;
    color: var(--muted-foreground);
  }

  .member-actions {
    justify-content: flex-end;
    max-width: 100%;
    gap: 0.25rem;
  }

  .member-actions :global(button + button) {
    min-width: 2.75rem;
    padding-inline: 0.625rem;
    color: var(--destructive-text);
  }

  @container (max-width: 38rem) {
    h1 {
      font-size: 1.375rem;
    }

    .page-header {
      flex-wrap: wrap;
      align-items: center;
      gap: 0.5rem;
      margin-bottom: 1rem;
    }

    .page-header > div { min-width: 0; overflow-wrap: anywhere; }
    .intro, .full-action { display: none; }
    .short-action { display: inline; }

    .member-card {
      grid-template-columns: auto minmax(0, 1fr);
      padding: 0.875rem;
      gap: 0.5rem 0.75rem;
      align-items: start;
    }

    .member-card :global(.avatar-container) { max-width: 2.25rem; max-height: 2.25rem; }

    .member-header { gap: 0.25rem 0.375rem; }
    .member-actions {
      grid-column: 1 / -1;
      border-top: 1px solid var(--border);
      padding-top: 0.375rem;
      justify-content: space-between;
    }

    .member-actions :global(button:first-child) { padding-inline: 0.375rem; }
  }

  /* Dialog */
  .dialog h2 {
    font-size: 1.25rem;
    font-weight: 600;
    margin-bottom: 0.5rem;
  }

  .invite-team { font-size: 0.875rem; font-weight: 600; color: var(--primary-text); margin-bottom: 0.5rem; }

  .dialog-description {
    font-size: 0.875rem;
    color: var(--muted-foreground);
    margin-bottom: 1rem;
    text-align: left;
  }

  .form-group {
    margin-bottom: 1rem;
  }

  .form-group label {
    display: block;
    font-size: 0.875rem;
    font-weight: 500;
    margin-bottom: 0.5rem;
  }

  .input-wrapper {
    display: flex;
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    background: var(--background);
  }

  .input-wrapper.invalid { border-color: var(--destructive-text); }
  .input-wrapper:focus-within {
    outline: 2px solid var(--foreground);
    outline-offset: 2px;
  }

  .invite-input {
    flex: 1;
    padding: 0.75rem;
    min-width: 0;
    border: none;
    background: transparent;
    color: var(--foreground);
    font-size: 1rem;
    outline: none;
  }

  .invite-input:focus-visible { outline: none; }
  .invite-input::placeholder { color: var(--muted-foreground); opacity: 1; }

  .invite-error {
    font-size: 0.875rem;
    color: var(--destructive-text);
    margin-bottom: 1rem;
  }

  .invite-success {
    font-size: 0.875rem;
    color: var(--foreground);
    font-weight: 600;
    margin-bottom: 1rem;
  }

  .dialog-actions {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: 0.75rem;
    margin-top: 1.5rem;
  }
</style>
