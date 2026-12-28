<script lang="ts">
  import { page } from '$app/stores';
  import ErrorState from '$lib/components/feedback/ErrorState.svelte';
  import { useI18n } from '$lib/i18n/runtime';

  // 根据状态码获取默认标题
  const i18n = useI18n();
  const messages = $derived(i18n.messages());

  function getDefaultTitle(status: number): string {
    switch (status) {
      case 400: return messages.errorPage.badRequestTitle;
      case 401: return messages.errorPage.unauthorizedTitle;
      case 403: return messages.errorPage.forbiddenTitle;
      case 404: return messages.errorPage.notFoundTitle;
      case 500: return messages.errorPage.serverErrorTitle;
      case 502: return messages.errorPage.badGatewayTitle;
      case 503: return messages.errorPage.serviceUnavailableTitle;
      default: return messages.errorPage.defaultTitle;
    }
  }

  // 根据状态码获取默认消息
  function getDefaultMessage(status: number): string {
    switch (status) {
      case 400: return messages.errorPage.badRequestMessage;
      case 401: return messages.errorPage.unauthorizedMessage;
      case 403: return messages.errorPage.forbiddenMessage;
      case 404: return messages.errorPage.notFoundMessage;
      case 500: return messages.errorPage.serverErrorMessage;
      case 502: return messages.errorPage.badGatewayMessage;
      case 503: return messages.errorPage.serviceUnavailableMessage;
      default: return messages.errorPage.defaultMessage;
    }
  }

  const status = $derived($page.status);
  const title = $derived(getDefaultTitle(status));
  const serverMessage = $derived($page.error?.message);
  // Translate framework defaults without discarding a route's useful custom
  // message (for example the Catalan article-not-found explanation).
  const isGenericEnglishError = $derived(
    i18n.locale() === 'ca' && ['Page not found', 'Not Found', 'Internal Error'].includes(serverMessage ?? '')
  );
  const unavailable = $derived(status === 503);
  const message = $derived(isGenericEnglishError || (unavailable && serverMessage === 'Service Unavailable')
    ? getDefaultMessage(status)
    : (serverMessage || getDefaultMessage(status)));
</script>

<svelte:head>
  <title>{status} - SkillsCat</title>
  <meta name="description" content={message} />
  <meta name="robots" content="noindex, nofollow" />
</svelte:head>

<ErrorState
  code={status}
  {title}
  {message}
  fullPage
  primaryActionText={unavailable ? messages.common.tryAgain : messages.common.goHome}
  primaryActionHref={unavailable ? $page.url.pathname + $page.url.search : i18n.href('/')}
  primaryActionReload={unavailable}
  secondaryActionText={unavailable ? messages.common.goHome : messages.common.goBack}
  secondaryActionHref={unavailable ? i18n.href('/') : undefined}
  secondaryActionClick={unavailable ? undefined : () => history.back()}
/>
