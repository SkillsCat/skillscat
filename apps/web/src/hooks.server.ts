import { D1_RETRY_AFTER_SECONDS, isD1ReadUnavailable } from '$lib/server/db/shared/overload';
import { discoveryCdnCacheControl, getLicenseDiscoveryRevision } from '$lib/server/cache/license-discovery';
import { stripSeoLocale, isLocalizedPublicPath, isCatalanEditorialPath, getPathLocale, localizeHref } from '$lib/seo/locale-path';
import type { AuthEnv } from '$lib/server/auth';
import { building, version } from '$app/environment';
import type { Handle, ResolveOptions } from '@sveltejs/kit';
import { getXRobotsTagForPath, runRequestSecurity } from '$lib/server/security/request';
import { getCachedText, peekCachedText, putCachedText, peekCachedResponse, putCachedResponse, refreshCachedResponse, setCacheVersion } from '$lib/server/cache';
import { getSkillBySlug } from '$lib/server/db/business/detail';
import {
  shouldForceDefaultLocaleForPublicPage,
  shouldUseDefaultLocaleForIndexablePage,
} from '$lib/server/seo/locale';
import { getCanonicalHostRedirectLocation } from '$lib/server/seo/host';
import {
  buildSkillSlug,
  getCanonicalSkillPathFromPathname,
  normalizeSkillName,
  normalizeSkillOwner,
} from '$lib/skill-path';
import { getHtmlLang, resolveRequestLocale } from '$lib/i18n/resolve';
import { LOCALE_COOKIE_NAME, type SupportedLocale } from '$lib/i18n/config';
import {
  buildOpenClawHomeMarkdown,
  buildOpenClawSkillMarkdown,
  isOpenClawUserAgent,
} from '$lib/server/openclaw/agent-markdown';
import {
  getSkillHtmlCacheKey,
  getSkillPublicHintCacheKey,
} from '$lib/server/cache/keys';
import { getPublicDiscoveryHtmlCacheKey } from '$lib/server/cache/public-html';
import { createPublicHtmlCacheResponse, getPublicHtmlCacheStatus, type PublicHtmlCacheStatus } from '$lib/server/cache/public-ssr';
import { resolveTokenBackedIdentity } from '$lib/server/auth/request-user';
import type { SkillAccessPrincipal } from '$lib/server/auth/permissions';
import { getCurrentSkillVisibility } from '$lib/server/skill/visibility';
import { withHomeAgentDiscoveryLinks } from '$lib/server/agent/discovery-links';

const NO_INDEX_VALUE = 'noindex, nofollow, noarchive';
const STATUS_OVERRIDE_HEADER = 'X-Skillscat-Status-Override';
const AUTHOR_LINK_COOKIE = 'sc-author-linked';
const AUTHOR_LINK_COOKIE_TTL_SECONDS = 24 * 60 * 60;
const PUBLIC_SKILL_HTML_CACHE_HEADER = 'X-Skillscat-Public-Skill-Cache';
const SKILL_HTML_CACHE_TTL_SECONDS = 5 * 60;
// A hint may avoid opening the HTML cache for non-public skills. It cannot
// grant access: Cache API invalidation does not span all data centers.
const SKILL_PUBLIC_HINT_CACHE_TTL_SECONDS = 60;
const HOME_HTML_CACHE_TTL_SECONDS = 60;
const DISCOVERY_HTML_CACHE_TTL_SECONDS = 5 * 60;
const PUBLIC_HTML_CDN_CACHE_HEADER = 'Cloudflare-CDN-Cache-Control';
const PUBLIC_HTML_VARY = 'Cookie, Host, Accept';
const OPENCLAW_HOME_CACHE_KEY = 'ua:openclaw:home:v1';
const OPENCLAW_HOME_CACHE_TTL_SECONDS = 3600;
const OPENCLAW_SKILL_CACHE_TTL_SECONDS = 300;
const NEGOTIATED_MARKDOWN_CACHE_TTL_SECONDS = 60;
const LEGACY_OPENCLAW_API_PREFIX = '/api/v1';
const OPENCLAW_API_PREFIX = '/openclaw/api/v1';
const BENIGN_MARKETING_QUERY_PARAMS = new Set(['ref', 'fbclid', 'gclid']);
const DISCOVERY_ROUTE_IDS = new Set([
  '/',
  '/trending',
  '/recent',
  '/top',
  '/categories',
  '/category/[slug]',
  '/search',
  '/skills/[owner]/[...name]',
]);

type AuthModule = typeof import('$lib/server/auth');
type BetterAuthSvelteKitModule = typeof import('better-auth/svelte-kit');

let authModulesPromise: Promise<[AuthModule, BetterAuthSvelteKitModule]> | null = null;

function loadAuthModules(): Promise<[AuthModule, BetterAuthSvelteKitModule]> {
  if (!authModulesPromise) {
    authModulesPromise = Promise.all([
      import('$lib/server/auth'),
      import('better-auth/svelte-kit'),
    ]).catch((error: unknown) => {
      authModulesPromise = null;
      throw error;
    });
  }
  return authModulesPromise;
}

export function isStatelessPublicAssetOrDocEndpoint(
  pathname: string,
  routeId?: string | null
): boolean {
  return (
    pathname === '/avatar'
    || pathname === '/og'
    || pathname === '/llm.txt'
    || pathname === '/llms.txt'
    || pathname === '/openapi.json'
    || pathname === '/.well-known/agent-card.json'
    || pathname === '/.well-known/api-catalog'
    || pathname === '/.well-known/clawhub.json'
    || pathname === '/.well-known/clawdhub.json'
    || pathname === '/sitemap.xml'
    || pathname.startsWith('/sitemaps/')
    || routeId === '/[key].txt'
  );
}

function isLocaleAgnosticMachineOrAssetPath(
  pathname: string,
  routeId?: string | null
): boolean {
  return (
    isStatelessPublicAssetOrDocEndpoint(pathname, routeId)
    || pathname.startsWith('/api/')
    || pathname.startsWith('/registry/')
    || pathname === '/mcp'
    || pathname === '/a2a'
  );
}

function hasFunctionalQueryParams(url: URL): boolean {
  if (!url.search || url.search === '?') return false;
  for (const key of url.searchParams.keys()) {
    const lower = key.toLowerCase();
    if (!lower.startsWith('utm_') && !BENIGN_MARKETING_QUERY_PARAMS.has(lower)) {
      return true;
    }
  }
  return false;
}
type RuntimeEnv = AuthEnv & {
  R2?: R2Bucket;
  CACHE_VERSION?: string;
};

function withHtmlLangTransform(lang: string): ResolveOptions {
  return {
    // Eagerly fetching every transitive JS chunk competes with the CSS and
    // fonts for first paint. The entry modules discover their own imports.
    preload: ({ type, path }) => type === 'css' || (type === 'js' && path.includes('/immutable/entry/')),
    // app.html is already English. Let SvelteKit pass the document through.
    transformPageChunk: lang === 'en' ? undefined
      : ({ html }) => html.replace(/<html lang="[^"]*">/, `<html lang="${lang}">`),
  };
}

function cloneResponseWithHeader(response: Response, key: string, value: string): Response {
  if (response.headers.get(key) === value) return response;
  const headers = new Headers(response.headers);
  headers.set(key, value);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function cloneResponseWithoutHeader(response: Response, key: string): Response {
  const headers = new Headers(response.headers);
  headers.delete(key);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function applyResponseSecurityHeaders(pathname: string, response: Response, isDataRequest = false): Response {
  const statusOverride = response.headers.get(STATUS_OVERRIDE_HEADER);
  const needsApiCacheControl = pathname.startsWith('/api/') && !response.headers.has('Cache-Control');
  const robotsTag = getXRobotsTagForPath(pathname);
  const needsRobotsTag = Boolean(robotsTag && response.headers.get('X-Robots-Tag') !== robotsTag);

  if (!statusOverride && !needsApiCacheControl && !needsRobotsTag) {
    return response;
  }

  const headers = new Headers(response.headers);
  let nextStatus = response.status;
  let nextStatusText = response.statusText;

  if (statusOverride) {
    headers.delete(STATUS_OVERRIDE_HEADER);
    // A page load can successfully serialize its own 404/503 view. A
    // non-2xx transport status would make SvelteKit discard that data and
    // issue a second request for a generic error boundary instead.
    if (isDataRequest) {
      headers.set('Cache-Control', 'no-store');
      headers.set('CDN-Cache-Control', 'no-store');
      headers.set(PUBLIC_HTML_CDN_CACHE_HEADER, 'no-store');
    }
    const parsedStatus = Number.parseInt(statusOverride, 10);
    if (
      !isDataRequest &&
      Number.isInteger(parsedStatus) &&
      parsedStatus >= 400 &&
      parsedStatus <= 599 &&
      parsedStatus !== response.status
    ) {
      nextStatus = parsedStatus;
      nextStatusText = '';
    }
  }

  if (needsApiCacheControl) {
    headers.set('Cache-Control', 'no-store');
  }

  if (robotsTag) {
    headers.set('X-Robots-Tag', robotsTag);
  }

  return new Response(response.body, {
    status: nextStatus,
    statusText: nextStatusText,
    headers,
  });
}

function cloneResponseWithHeaders(
  response: Response,
  updates: Record<string, string | null>
): Response {
  const headers = new Headers(response.headers);
  let mutated = false;

  for (const [key, value] of Object.entries(updates)) {
    if (value === null) {
      if (headers.has(key)) {
        headers.delete(key);
        mutated = true;
      }
      continue;
    }

    if (headers.get(key) !== value) {
      headers.set(key, value);
      mutated = true;
    }
  }

  if (!mutated) {
    return response;
  }

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function isHomeRouteRequest(event: Parameters<Handle>[0]['event']): boolean {
  return event.route.id === '/' && ['GET', 'HEAD'].includes(event.request.method);
}

function isSkillRouteRequest(event: Parameters<Handle>[0]['event']): boolean {
  return event.route.id === '/skills/[owner]/[...name]'
    && ['GET', 'HEAD'].includes(event.request.method);
}

function isSkillHtmlCacheableRequest(event: Parameters<Handle>[0]['event']): boolean {
  return event.request.method === 'GET'
    && !event.isDataRequest
    && event.route.id === '/skills/[owner]/[...name]';
}

function resolvePublicDiscoveryHtmlCacheKey(
  event: Parameters<Handle>[0]['event']
): string | null {
  return getPublicDiscoveryHtmlCacheKey({
    routeId: event.route.id,
    locale: event.locals.locale,
    searchParams: event.url.searchParams,
    params: {
      slug: event.params.slug,
    },
  });
}

function isPublicDiscoveryRouteRequest(event: Parameters<Handle>[0]['event']): boolean {
  return ['GET', 'HEAD'].includes(event.request.method)
    && !event.isDataRequest
    && resolvePublicDiscoveryHtmlCacheKey(event) !== null;
}

function isPublicDiscoveryHtmlCacheableRequest(event: Parameters<Handle>[0]['event']): boolean {
  return event.request.method === 'GET'
    && !event.isDataRequest
    && resolvePublicDiscoveryHtmlCacheKey(event) !== null;
}

function applyPublicHtmlCacheHeaders(
  response: Response,
  locale: SupportedLocale,
  cacheStatus: PublicHtmlCacheStatus,
  request: Request,
  cacheReadStartedAt?: number
): Response {
  // Cached responses carry internal expiry/build headers. Only copy the asset
  // hints to the outgoing response; a freshly rendered response keeps its headers.
  const headers = cacheReadStartedAt === undefined
    ? new Headers(response.headers)
    : publicHtmlCacheHitHeaders(response, cacheReadStartedAt, cacheStatus);
  headers.set('Cache-Control', 'no-store');
  headers.set(PUBLIC_HTML_CDN_CACHE_HEADER, request.headers.has('cookie') || request.headers.has('authorization')
    || !response.ok || response.headers.has(STATUS_OVERRIDE_HEADER) || response.headers.has('set-cookie') || cacheStatus === 'STALE' ? 'no-store' : discoveryCdnCacheControl(request));
  headers.set('Content-Language', locale);
  if (!headers.get('Content-Type')) headers.set('Content-Type', 'text/html; charset=utf-8');
  headers.set('Vary', request.method === 'GET' || request.method === 'HEAD' ? PUBLIC_HTML_VARY : 'Cookie, Host');
  headers.set('X-Cache', cacheStatus);
  headers.delete(PUBLIC_SKILL_HTML_CACHE_HEADER);
  return new Response(response.body, cacheReadStartedAt === undefined
    ? { headers, status: response.status, statusText: response.statusText }
    : { headers });
}

function getPublicDiscoveryHtmlCacheTtl(event: Parameters<Handle>[0]['event']): number {
  return event.route.id === '/' ? HOME_HTML_CACHE_TTL_SECONDS : DISCOVERY_HTML_CACHE_TTL_SECONDS;
}

function isHtmlResponse(response: Response): boolean {
  return (response.headers.get('content-type') || '').includes('text/html');
}

/**
 * Return true when the client explicitly allows the Markdown representation.
 * A q=0 entry is an opt-out and must not trigger conversion.
 */
export function acceptsMarkdown(request: Request): boolean {
  const accept = request.headers.get('accept');
  if (!accept || !/text\/markdown/i.test(accept)) return false;
  return accept.split(',').some((part) => {
    const [mediaType, ...parameters] = part.trim().toLowerCase().split(';');
    if (mediaType.trim() !== 'text/markdown') {
      return false;
    }

    const quality = parameters
      .map((parameter) => parameter.trim().match(/^q\s*=\s*(.+)$/)?.[1])
      .find((value) => value !== undefined);
    return quality ? Number.parseFloat(quality) > 0 : true;
  });
}

function decodeHtmlEntities(value: string): string {
  const decodeCodePoint = (codePoint: number, fallback: string): string =>
    Number.isInteger(codePoint) && codePoint >= 0 && codePoint <= 0x10ffff
      ? String.fromCodePoint(codePoint)
      : fallback;

  return value
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (entity: string, code: string) => decodeCodePoint(Number(code), entity))
    .replace(/&#x([\da-f]+);/gi, (entity: string, code: string) =>
      decodeCodePoint(Number.parseInt(code, 16), entity));
}

/** Convert the semantic page content to a compact Markdown document. */
export function htmlToMarkdown(html: string): string {
  const metadata = new Map<string, string>();
  for (const match of html.matchAll(/<meta\s+[^>]*?(?:name|property)=["']([^"']+)["'][^>]*?content=["']([^"']*)["'][^>]*>/gi)) {
    metadata.set(match[1].toLowerCase(), decodeHtmlEntities(match[2]).trim());
  }

  const title = metadata.get('title') || metadata.get('og:title');
  const description = metadata.get('description') || metadata.get('og:description');
  const image = metadata.get('og:image');
  const frontmatter = [
    title && `title: ${JSON.stringify(title)}`,
    description && `description: ${JSON.stringify(description)}`,
    image && `image: ${JSON.stringify(image)}`,
  ]
    .filter((value): value is string => Boolean(value));

  // SvelteKit pages place their useful content in <main>; removing global
  // chrome keeps the result useful to agents without navigation noise.
  const mainMatch = html.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i);
  let content = mainMatch?.[1] || html;
  content = content
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(?:script|style|noscript|template|svg|header|footer|nav|aside|form)\b[^>]*>[\s\S]*?<\/(?:script|style|noscript|template|svg|header|footer|nav|aside|form)>/gi, '')
    .replace(/<input\b[^>]*>|<button\b[^>]*>[\s\S]*?<\/button>/gi, '');

  content = content
    // Keep code escaped until after HTML tags are removed, otherwise examples
    // such as &lt;main&gt; would be mistaken for page markup.
    .replace(/<pre\b[^>]*>\s*<code\b[^>]*>([\s\S]*?)<\/code>\s*<\/pre>/gi, (_, code: string) => `\n\n\`\`\`\n${code.trim()}\n\`\`\`\n\n`)
    .replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_, code: string) => `\`${code.trim()}\``)
    .replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_, level: string, text: string) => `\n\n${'#'.repeat(Number(level))} ${text}\n\n`)
    .replace(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_, href: string, text: string) => `[${text}](${href})`)
    .replace(/<img\b[^>]*alt=["']([^"']*)["'][^>]*src=["']([^"']+)["'][^>]*>/gi, '![$1]($2)')
    .replace(/<img\b[^>]*src=["']([^"']+)["'][^>]*alt=["']([^"']*)["'][^>]*>/gi, '![$2]($1)')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, '\n- $1\n')
    .replace(/<\/(?:p|div|section|article|blockquote|ul|ol|table|tr|h[1-6])\s*>/gi, '\n\n')
    .replace(/<[^>]+>/g, '')
    .split('\n')
    .map((line) => decodeHtmlEntities(line).replace(/[ \t]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  const body = frontmatter.length > 0 ? `---\n${frontmatter.join('\n')}\n---\n\n${content}` : content;
  return body.trim();
}

function estimateMarkdownTokens(markdown: string): number {
  return Math.ceil(markdown.trim().length / 4);
}

function hasVaryValue(varyHeader: string | null, value: string): boolean {
  if (!varyHeader) return false;
  const target = value.toLowerCase();
  return varyHeader
    .split(',')
    .some((part) => {
      const trimmed = part.trim().toLowerCase();
      return trimmed === '*' || trimmed === target;
    });
}

function appendVary(headers: Headers, value: string): void {
  const values = (headers.get('Vary') || '').split(',').map((item) => item.trim()).filter(Boolean);
  if (values.includes('*')) {
    return;
  }
  if (!values.some((item) => item.toLowerCase() === value.toLowerCase())) {
    values.push(value);
  }
  headers.set('Vary', values.join(', '));
}

export async function withMarkdownNegotiation(
  request: Request,
  response: Response,
  options?: { waitUntil?: (promise: Promise<unknown>) => void }
): Promise<Response> {
  if (!isHtmlResponse(response) || (request.method !== 'GET' && request.method !== 'HEAD')) {
    return response;
  }

  const markdownRequested = acceptsMarkdown(request);
  if (!markdownRequested && hasVaryValue(response.headers.get('Vary'), 'Accept')) return response;
  const headers = new Headers(response.headers);
  appendVary(headers, 'Accept');

  if (!markdownRequested) {
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  const canCacheNegotiatedMarkdown = request.method === 'GET'
    && response.body !== null
    && !request.headers.has('cookie')
    && !request.headers.has('authorization')
    && response.ok
    && !response.headers.has('set-cookie')
    && isPublicHtmlCdnCacheable(response);

  let markdown: string;
  if (canCacheNegotiatedMarkdown) {
    const url = new URL(request.url);
    const mdCacheKey = `md:negotiated:v1:${url.pathname}:${url.search}`;
    const cachedMarkdown = await peekCachedText(mdCacheKey, { allowLegacyFallback: false });
    if (cachedMarkdown !== null) {
      void response.body?.cancel().catch(() => undefined);
      markdown = cachedMarkdown;
    } else {
      markdown = htmlToMarkdown(await response.text());
      void putCachedText(mdCacheKey, markdown, NEGOTIATED_MARKDOWN_CACHE_TTL_SECONDS, {
        waitUntil: options?.waitUntil,
        contentType: 'text/markdown; charset=utf-8',
      });
    }
  } else {
    markdown = htmlToMarkdown(await response.text());
  }

  headers.set('Content-Type', 'text/markdown; charset=utf-8');
  // The CDN policy applies to the HTML representation only. Markdown is an
  // explicit content-negotiated response and must execute this negotiation
  // path on every request rather than being served as an HTML cache variant.
  headers.delete(PUBLIC_HTML_CDN_CACHE_HEADER);
  headers.set('x-markdown-tokens', String(estimateMarkdownTokens(markdown)));
  for (const header of ['Content-Encoding', 'Content-Length', 'Content-Range', 'ETag', 'Last-Modified', 'Transfer-Encoding']) {
    headers.delete(header);
  }

  return new Response(request.method === 'HEAD' || response.body === null ? null : markdown, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

type SkillPageVisibility = 'public' | 'private' | 'unlisted' | null;

// Per-request memo so the HTML cache peek and the auth-skip check share one
// visibility resolution instead of each issuing their own lookup.
const skillPageVisibilityByEvent = new WeakMap<object, Promise<SkillPageVisibility>>();

function parseSkillPublicHint(hint: string | null): SkillPageVisibility | undefined {
  if (hint === null) {
    return undefined;
  }
  // Legacy entries only recorded that the skill was public.
  if (hint === '1' || hint === 'public') {
    return 'public';
  }
  if (hint === 'private' || hint === 'unlisted') {
    return hint;
  }
  return undefined;
}

async function readCachedSkillVisibility(slug: string) {
  return parseSkillPublicHint(await peekCachedText(getSkillPublicHintCacheKey(slug), { allowLegacyFallback: false }));
}

async function loadSkillVisibility(
  event: Parameters<Handle>[0]['event'], slug: string, hint?: SkillPageVisibility
): Promise<SkillPageVisibility> {
  const db = event.platform?.env?.DB;
  if (!db) return null;

  const visibility = await getCurrentSkillVisibility(db, slug);
  if (visibility && visibility !== hint) {
    // Visibility mutations invalidate this hint along with the HTML.
    await putCachedText(getSkillPublicHintCacheKey(slug), visibility, SKILL_PUBLIC_HINT_CACHE_TTL_SECONDS, {
      waitUntil: event.platform?.context?.waitUntil?.bind(event.platform.context),
      contentType: 'text/plain; charset=utf-8',
    });
  }
  return visibility;
}

function resolveSkillPageVisibility(
  event: Parameters<Handle>[0]['event'], slug: string
): Promise<SkillPageVisibility> {
  const pending = skillPageVisibilityByEvent.get(event);
  if (pending) return pending;
  const resolution = readCachedSkillVisibility(slug).then(hint =>
    hint === 'private' || hint === 'unlisted' ? hint : loadSkillVisibility(event, slug, hint));
  skillPageVisibilityByEvent.set(event, resolution);
  return resolution;
}

function publicHtmlCacheHitHeaders(cached: Response, startedAt: number, status: PublicHtmlCacheStatus): Headers {
  const headers = new Headers({
    'Content-Type': 'text/html; charset=utf-8',
    'Server-Timing': `ssr_cache;dur=${(performance.now() - startedAt).toFixed(1)};desc="${status}"`,
  });
  const link = cached.headers.get('Link');
  if (link) headers.set('Link', link);
  return headers;
}

const STATIC_PUBLIC_PAGES = new Set([
  '/docs',
  '/docs/cli',
  '/docs/openclaw',
  '/privacy',
  '/terms',
  '/ca/catala',
  '/ca/blog',
  '/ca/blog/[slug]',
]);

// Called inside Better Auth's resolve callback, after session resolution.
// Only store the anonymous document; per-request auth headers are applied outside.
async function resolveStaticPublicHtml(
  event: Parameters<Handle>[0]['event'],
  render: () => Response | Promise<Response>
): Promise<Response> {
  if (!STATIC_PUBLIC_PAGES.has(event.route.id ?? '') ||
      !['GET', 'HEAD'].includes(event.request.method)) return render();
  const cookie = event.request.headers.get('cookie');
  if (event.locals.user || event.locals.session || event.locals.authPrincipal ||
      event.request.headers.has('authorization') ||
      (cookie && !/^sc_locale=(?:en|ca|zh-CN|ja|ko)$/.test(cookie.trim()))) {
    return cloneResponseWithHeaders(await render(), {
      'Cache-Control': 'private, no-store',
      [PUBLIC_HTML_CDN_CACHE_HEADER]: 'no-store',
    });
  }
  if (event.request.method !== 'GET' || event.isDataRequest || hasFunctionalQueryParams(event.url)) return render();

  const key = `page:static:html:v1:${event.url.pathname}:${event.locals.locale}:${event.locals.localeSource}`;
  const waitUntil = event.platform?.context?.waitUntil?.bind(event.platform.context);
  const startedAt = performance.now();
  const cached = await peekCachedResponse(key, { waitUntil, allowLegacyFallback: false });
  if (cached && getPublicHtmlCacheStatus(cached, version) === 'HIT') {
    const headers = publicHtmlCacheHitHeaders(cached, startedAt, 'HIT');
    headers.set('Cache-Control', 'no-store');
    headers.set('X-Cache', 'HIT');
    return new Response(cached.body, { headers });
  }
  void cached?.body?.cancel().catch(() => undefined);
  const response = await render();
  const ttl = 3600;
  const snapshot = createPublicHtmlCacheResponse(response.clone(), version, ttl);
  if (!snapshot) return response;
  void putCachedResponse(key, snapshot, ttl, { waitUntil });
  return cloneResponseWithHeaders(response, { 'Cache-Control': 'no-store', 'X-Cache': 'MISS' });
}

async function discoveryHtmlBuild(event: Parameters<Handle>[0]['event']): Promise<string> {
  return version + ':license:' + await getLicenseDiscoveryRevision(event.platform?.env?.DB, event.request);
}

async function readDiscoveryHtml(event: Parameters<Handle>[0]['event'], key: string) {
  const waitUntil = event.platform?.context?.waitUntil?.bind(event.platform.context);
  const cached = peekCachedResponse(key, { waitUntil, allowLegacyFallback: false });
  try {
    return await Promise.all([cached, discoveryHtmlBuild(event)]);
  } catch (cause) {
    // The Cache API stream can arrive after D1 rejected the revision read.
    void cached.then(response => response?.body?.cancel()).catch(() => undefined);
    throw cause;
  }
}

async function maybeRespondWithCachedSkillHtml(
  event: Parameters<Handle>[0]['event'],
  render: () => Promise<Response>,
  slug: string | null,
  anonymousDetailRead: boolean
): Promise<Response | null> {
  if (!slug || !isSkillHtmlCacheableRequest(event)) {
    return null;
  }

  const visibility = anonymousDetailRead ? await readCachedSkillVisibility(slug) : await resolveSkillPageVisibility(event, slug);
  if (visibility !== undefined && visibility !== 'public') return null;

  const waitUntil = event.platform?.context?.waitUntil?.bind(event.platform.context);
  const cacheKey = getSkillHtmlCacheKey(event.locals.locale, slug);
  const startedAt = performance.now();
  // The v5 HTML keys were introduced after Cache API namespacing.
  const [cachedHtml, build] = await readDiscoveryHtml(event, cacheKey);
  const status = cachedHtml ? getPublicHtmlCacheStatus(cachedHtml, build) : 'MISS';
  if (!cachedHtml || status === 'MISS') {
    void cachedHtml?.body?.cancel().catch(() => undefined);
    return null;
  }
  // Anonymous misses use the detail loader's own access check. Credentialed
  // hits were checked above. Never treat a stale public hint as authorization.
  if (anonymousDetailRead) {
    let authorized = false;
    try {
      authorized = await loadSkillVisibility(event, slug, visibility) === 'public';
    } finally {
      if (!authorized) void cachedHtml.body?.cancel().catch(() => undefined);
    }
    if (!authorized) return null;
  }

  if (status === 'STALE' && waitUntil) {
    refreshCachedResponse(cacheKey, async () => {
      const response = await render();
      if (response.headers.get(PUBLIC_SKILL_HTML_CACHE_HEADER) !== '1') {
        void response.body?.cancel().catch(() => undefined);
        return null;
      }
      return createPublicHtmlCacheResponse(response, build, SKILL_HTML_CACHE_TTL_SECONDS);
    }, SKILL_HTML_CACHE_TTL_SECONDS, { waitUntil });
  }

  return applyPublicHtmlCacheHeaders(cachedHtml, event.locals.locale, status,
    event.request, startedAt);
}

function isAnonymousSkillDetailRead(
  event: Parameters<Handle>[0]['event']
): boolean {
  if (!isSkillRouteRequest(event) || event.request.headers.has('authorization')) return false;
  const cookie = event.request.headers.get('cookie');
  if (cookie && cookie !== `${LOCALE_COOKIE_NAME}=${event.locals.locale}`) return false;
  // OpenClaw has its own visibility-dependent Markdown responses on direct visits.
  return event.isDataRequest || (event.request.method === 'GET'
    && !isOpenClawUserAgent(event.request.headers.get('user-agent')));
}

async function maybeRespondWithCachedDiscoveryHtml(
  event: Parameters<Handle>[0]['event'],
  render: () => Promise<Response>
): Promise<Response | null> {
  if (event.request.method !== 'GET' || event.isDataRequest) {
    return null;
  }

  const cacheKey = resolvePublicDiscoveryHtmlCacheKey(event);
  if (!cacheKey) {
    return null;
  }

  const waitUntil = event.platform?.context?.waitUntil?.bind(event.platform.context);
  const startedAt = performance.now();
  const [cachedHtml, build] = await readDiscoveryHtml(event, cacheKey);
  const status = cachedHtml ? getPublicHtmlCacheStatus(cachedHtml, build) : 'MISS';
  if (!cachedHtml || status === 'MISS') {
    void cachedHtml?.body?.cancel().catch(() => undefined);
    return null;
  }

  if (status === 'STALE' && waitUntil) {
    const ttl = getPublicDiscoveryHtmlCacheTtl(event);
    refreshCachedResponse(cacheKey, async () => createPublicHtmlCacheResponse(
      await render(), build, ttl
    ), ttl, { waitUntil });
  }

  return applyPublicHtmlCacheHeaders(cachedHtml, event.locals.locale, status,
    event.request, startedAt);
}

async function maybeWriteDiscoveryHtmlCache(
  event: Parameters<Handle>[0]['event'],
  response: Response
): Promise<void> {
  if (!isPublicDiscoveryHtmlCacheableRequest(event)) {
    return;
  }

  if (!response.ok || !isHtmlResponse(response)) {
    return;
  }

  // These routes render anonymously, but never let a personalized response
  // into the shared cache.
  if (response.headers.has('set-cookie')) {
    return;
  }

  // Pages signal error states through the status-override header while the
  // response itself is still a 200. Caching one would serve a stale error
  // page as a fresh 200, so never write them to the shared cache.
  if (response.headers.has(STATUS_OVERRIDE_HEADER)) {
    return;
  }

  const cacheKey = resolvePublicDiscoveryHtmlCacheKey(event);
  if (!cacheKey) {
    return;
  }

  const ttlSeconds = getPublicDiscoveryHtmlCacheTtl(event);
  const waitUntil = event.platform?.context?.waitUntil?.bind(event.platform.context);
  // Cache the stream directly; buffering HTML here spends CPU even in waitUntil.
  const cachedResponse = createPublicHtmlCacheResponse(response.clone(), await discoveryHtmlBuild(event), ttlSeconds);
  if (cachedResponse) void putCachedResponse(cacheKey, cachedResponse, ttlSeconds, { waitUntil });
}

async function maybeWriteSkillHtmlCache(
  event: Parameters<Handle>[0]['event'],
  response: Response,
  slug: string | null
): Promise<void> {
  if (!slug || !isSkillHtmlCacheableRequest(event)) {
    return;
  }

  if (response.headers.get(PUBLIC_SKILL_HTML_CACHE_HEADER) !== '1') {
    return;
  }

  if (!response.ok || response.headers.has('set-cookie') || response.headers.has(STATUS_OVERRIDE_HEADER)) {
    return;
  }

  const contentType = response.headers.get('content-type') || '';
  if (!contentType.includes('text/html')) {
    return;
  }

  const waitUntil = event.platform?.context?.waitUntil?.bind(event.platform.context);
  const cachedResponse = createPublicHtmlCacheResponse(response.clone(), await discoveryHtmlBuild(event), SKILL_HTML_CACHE_TTL_SECONDS);
  if (!cachedResponse) return;
  void putCachedResponse(getSkillHtmlCacheKey(event.locals.locale, slug), cachedResponse,
    SKILL_HTML_CACHE_TTL_SECONDS, { waitUntil });
  void putCachedText(
    getSkillPublicHintCacheKey(slug),
    'public',
    SKILL_PUBLIC_HINT_CACHE_TTL_SECONDS,
    { waitUntil, contentType: 'text/plain; charset=utf-8' }
  );
}

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function getSkillOwnerFromPathname(pathname: string): string | null {
  const pathOnly = stripSeoLocale(pathname).replace(/\/+$/, '') || '/';
  const segments = pathOnly.split('/').filter(Boolean);
  if (segments[0] !== 'skills' || segments.length !== 2) {
    return null;
  }
  return safeDecodeURIComponent(segments[1] || '');
}

async function resolveProfilePathForSkillOwner(db: D1Database, ownerSegment: string): Promise<string | null> {
  const owner = normalizeSkillOwner(ownerSegment);
  if (!owner) return null;

  // Organization takes precedence for /org routing.
  const org = await db.prepare(`
    SELECT slug
    FROM organizations
    WHERE slug = ? COLLATE NOCASE AND visibility = 'public'
    LIMIT 1
  `)
    .bind(owner)
    .first<{ slug: string }>();

  if (org?.slug) {
    return `/org/${encodeURIComponent(org.slug)}`;
  }

  const user = await db.prepare(`
    SELECT name
    FROM user
    WHERE name = ? COLLATE NOCASE
    LIMIT 1
  `)
    .bind(owner)
    .first<{ name: string }>();

  if (user?.name) {
    return `/u/${encodeURIComponent(user.name)}`;
  }

  const author = await db.prepare(`
    SELECT username
    FROM authors
    WHERE username = ? COLLATE NOCASE
    LIMIT 1
  `)
    .bind(owner)
    .first<{ username: string }>();

  if (author?.username) {
    return `/u/${encodeURIComponent(author.username)}`;
  }

  return null;
}

function buildMarkdownResponse(body: string | null, options: {
  status?: number;
  cacheControl: string;
  vary: string;
  cacheStatus?: 'HIT' | 'MISS' | 'BYPASS';
}): Response {
  const headers = new Headers({
    'Content-Type': 'text/markdown; charset=utf-8',
    'Cache-Control': options.cacheControl,
    Vary: options.vary,
  });

  if (options.cacheStatus) {
    headers.set('X-Cache', options.cacheStatus);
  }

  return new Response(body, {
    status: options.status ?? 200,
    headers,
  });
}

function getLegacyOpenClawApiRedirectLocation(url: URL): string | null {
  if (url.pathname === LEGACY_OPENCLAW_API_PREFIX) {
    return `${OPENCLAW_API_PREFIX}${url.search}`;
  }

  if (!url.pathname.startsWith(`${LEGACY_OPENCLAW_API_PREFIX}/`)) {
    return null;
  }

  const suffix = url.pathname.slice(LEGACY_OPENCLAW_API_PREFIX.length);
  return `${OPENCLAW_API_PREFIX}${suffix}${url.search}`;
}

function buildPermanentRedirectResponse(location: string): Response {
  return new Response(null, {
    status: 308,
    headers: {
      Location: location,
    },
  });
}

function buildApiRedirectResponse(location: string): Response {
  return new Response(null, {
    status: 308,
    headers: {
      Location: location,
      'Cache-Control': 'no-store',
      'X-Robots-Tag': NO_INDEX_VALUE,
    },
  });
}

function getSkillSlugFromPathname(pathname: string): string | null {
  const pathOnly = stripSeoLocale(pathname).replace(/\/+$/, '') || '/';
  const segments = pathOnly.split('/').filter(Boolean);
  if (segments[0] !== 'skills' || segments.length < 3) {
    return null;
  }

  const owner = normalizeSkillOwner(safeDecodeURIComponent(segments[1] || ''));
  const name = normalizeSkillName(
    segments.slice(2).map((segment) => safeDecodeURIComponent(segment)).join('/')
  );

  return owner && name ? buildSkillSlug(owner, name) : null;
}

async function maybeRespondWithOpenClawHomeMarkdown(event: Parameters<Handle>[0]['event']): Promise<Response | null> {
  if (event.url.pathname !== '/') {
    return null;
  }

  if (!isOpenClawUserAgent(event.request.headers.get('user-agent'))) {
    return null;
  }

  if (event.request.method !== 'GET' && event.request.method !== 'HEAD') {
    return null;
  }

  const waitUntil = event.platform?.context?.waitUntil?.bind(event.platform.context);
  const { data, hit } = await getCachedText(
    OPENCLAW_HOME_CACHE_KEY,
    async () => buildOpenClawHomeMarkdown(),
    OPENCLAW_HOME_CACHE_TTL_SECONDS,
    { waitUntil }
  );

  return buildMarkdownResponse(event.request.method === 'HEAD' ? null : data, {
    cacheControl: `public, max-age=${OPENCLAW_HOME_CACHE_TTL_SECONDS}, stale-while-revalidate=86400`,
    vary: 'User-Agent',
    cacheStatus: hit ? 'HIT' : 'MISS',
  });
}

async function maybeRespondWithOpenClawSkillMarkdown(
  event: Parameters<Handle>[0]['event'],
  env: RuntimeEnv,
  principal: SkillAccessPrincipal | null
): Promise<Response | null> {
  if (!isOpenClawUserAgent(event.request.headers.get('user-agent'))) {
    return null;
  }

  if (event.request.method !== 'GET' && event.request.method !== 'HEAD') {
    return null;
  }

  const slug = getSkillSlugFromPathname(event.url.pathname);
  if (!slug) {
    return null;
  }

  const skill = await getSkillBySlug(
    {
      DB: env.DB,
      R2: env.R2,
    },
    slug,
    principal
  );

  if (!skill) {
    const body = [
      '# Skill Not Found',
      '',
      'OpenClaw user agent detected.',
      '',
      `The skill \`${slug}\` was not found, or the current session does not have permission to view it.`,
      '',
      '- Search the registry from: https://skills.cat/',
      '- Machine guide: https://skills.cat/llm.txt',
      '- OpenClaw guide: https://skills.cat/docs/openclaw',
    ].join('\n');

    return buildMarkdownResponse(event.request.method === 'HEAD' ? null : body, {
      status: 404,
      cacheControl: 'no-store',
      vary: 'User-Agent, Authorization, Cookie',
      cacheStatus: 'BYPASS',
    });
  }

  if (skill.visibility === 'public') {
    const waitUntil = event.platform?.context?.waitUntil?.bind(event.platform.context);
    const freshnessToken = skill.updatedAt || skill.indexedAt || skill.createdAt || 0;
    const { data, hit } = await getCachedText(
      `ua:openclaw:skill:${skill.id}:${freshnessToken}`,
      async () => buildOpenClawSkillMarkdown(skill),
      OPENCLAW_SKILL_CACHE_TTL_SECONDS,
      { waitUntil }
    );

    return buildMarkdownResponse(event.request.method === 'HEAD' ? null : data, {
      cacheControl: `public, max-age=${OPENCLAW_SKILL_CACHE_TTL_SECONDS}, stale-while-revalidate=600`,
      vary: 'User-Agent',
      cacheStatus: hit ? 'HIT' : 'MISS',
    });
  }

  return buildMarkdownResponse(
    event.request.method === 'HEAD' ? null : buildOpenClawSkillMarkdown(skill),
    {
      cacheControl: 'private, no-store',
      vary: 'User-Agent, Authorization, Cookie',
      cacheStatus: 'BYPASS',
    }
  );
}

const baseHandle: Handle = async ({ event, resolve }) => {
  const pathname = event.url.pathname;
  const routeId = event.route?.id ?? null;
  const statelessPublicEndpoint = isStatelessPublicAssetOrDocEndpoint(pathname, routeId);
  const shouldForceDefaultLocale = shouldForceDefaultLocaleForPublicPage(
    pathname,
    event.request.method
  );
  if (isLocalizedPublicPath(pathname) || isCatalanEditorialPath(pathname)) {
    const pathLocale = getPathLocale(pathname);
    const cookieLocale = pathLocale === 'en' && !shouldForceDefaultLocale ? event.cookies.get(LOCALE_COOKIE_NAME) : undefined;
    // Japanese and Korean retain the existing cookie-based interface on base
    // routes; explicit SEO prefixes always take precedence over preferences.
    event.locals.locale = cookieLocale === 'ja' || cookieLocale === 'ko' ? cookieLocale : pathLocale;
    event.locals.localeSource = 'path';
  } else if (statelessPublicEndpoint) {
    event.locals.locale = 'en';
    event.locals.localeSource = 'default';
  } else if (isLocaleAgnosticMachineOrAssetPath(pathname, routeId)) {
    const resolved = resolveRequestLocale({
      cookieLocale: shouldForceDefaultLocale ? null : event.cookies.get(LOCALE_COOKIE_NAME),
      acceptLanguage: null,
      preferDefaultLocale: true,
    });
    event.locals.locale = resolved.locale;
    event.locals.localeSource = resolved.source;
  } else {
    const resolved = resolveRequestLocale({
      cookieLocale: shouldForceDefaultLocale ? null : event.cookies.get(LOCALE_COOKIE_NAME),
      acceptLanguage: shouldForceDefaultLocale ? null : event.request.headers.get('accept-language'),
      preferDefaultLocale: shouldForceDefaultLocale || shouldUseDefaultLocaleForIndexablePage(pathname, event.request.method),
    });
    event.locals.locale = resolved.locale;
    event.locals.localeSource = resolved.source;
  }
  event.locals.htmlLang = getHtmlLang(event.locals.locale);

  const canonicalHostLocation = getCanonicalHostRedirectLocation(
    event.url,
    (event.platform?.env as { PUBLIC_APP_URL?: string } | undefined)?.PUBLIC_APP_URL
  );
  if (canonicalHostLocation) {
    return buildPermanentRedirectResponse(canonicalHostLocation);
  }

  const unlocalizedPath = stripSeoLocale(pathname);
  const canonicalSkillPath = getCanonicalSkillPathFromPathname(unlocalizedPath);
  if (canonicalSkillPath && canonicalSkillPath !== unlocalizedPath) {
    const location = `${localizeHref(canonicalSkillPath, event.locals.locale, true)}${event.url.search}`;
    return buildPermanentRedirectResponse(location);
  }

  const legacyOpenClawApiLocation = getLegacyOpenClawApiRedirectLocation(event.url);
  if (legacyOpenClawApiLocation) {
    return buildApiRedirectResponse(legacyOpenClawApiLocation);
  }

  setCacheVersion((event.platform?.env as { CACHE_VERSION?: string } | undefined)?.CACHE_VERSION);

  const blocked = await runRequestSecurity(event);
  if (blocked) {
    return blocked;
  }

  const env = event.platform?.env as RuntimeEnv | undefined;

  const openClawHomeResponse = await maybeRespondWithOpenClawHomeMarkdown(event);
  if (openClawHomeResponse) {
    return openClawHomeResponse;
  }

  // The same anonymous rendering already used below, also available to refresh
  // an existing public HTML entry. Auth eligibility and user-state paths stay
  // unchanged; a refresh never resolves sessions or stores response cookies.
  const renderPublicHtml = async () => {
    event.locals.auth = async () => ({ user: null });
    event.locals.session = null;
    event.locals.user = null;
    event.locals.authPrincipal = null;
    const startedAt = performance.now();
    const response = await resolve(event, withHtmlLangTransform(event.locals.htmlLang));
    if (!isHtmlResponse(response)) return response;
    const timings = [response.headers.get('Server-Timing'),
      `ssr_render;dur=${(performance.now() - startedAt).toFixed(1)}`].filter(Boolean);
    return cloneResponseWithHeader(response, 'Server-Timing', timings.join(', '));
  };

  const anonymousDetailRead = isAnonymousSkillDetailRead(event);
  const skillSlug = isSkillRouteRequest(event) ? getSkillSlugFromPathname(pathname) : null;
  let shouldSkipAuthForSharedSkill = false;
  try {
    const cached = await maybeRespondWithCachedSkillHtml(event, renderPublicHtml, skillSlug, anonymousDetailRead)
      ?? await maybeRespondWithCachedDiscoveryHtml(event, renderPublicHtml);
    if (cached) return applyResponseSecurityHeaders(event.url.pathname, cached);
    shouldSkipAuthForSharedSkill = Boolean(skillSlug && (anonymousDetailRead
      || await resolveSkillPageVisibility(event, skillSlug) === 'public'));
  } catch (cause) {
    if (!isD1ReadUnavailable(cause) || !DISCOVERY_ROUTE_IDS.has(event.route.id ?? '')) throw cause;
    console.warn('D1 temporarily unavailable during discovery access check');
    event.locals.discoveryUnavailable = true;
    // A navigation may not rerun the page load. Use SvelteKit's HTTP error
    // format directly so even an invalidation cannot expose a cached result.
    if (event.isDataRequest) {
      return Response.json('Service Unavailable', { status: 503 });
    }
    // withDiscoveryAvailability stops the loader before it can fetch data.
    const failure = await renderPublicHtml();
    if (failure.status === 503) return failure;
    void failure.body?.cancel().catch(() => undefined);
    return new Response('Service Unavailable', { status: 503 });
  }

  if (env?.DB) {
    const skillOwner = getSkillOwnerFromPathname(event.url.pathname);
    if (skillOwner) {
      const profilePath = await resolveProfilePathForSkillOwner(env.DB, skillOwner);
      if (profilePath) {
        const location = `${profilePath}${event.url.search}`;
        return buildPermanentRedirectResponse(location);
      }
    }
  }

  const shouldSkipAuthForHome = isHomeRouteRequest(event);
  const shouldSkipAuthForPublicDiscovery = isPublicDiscoveryRouteRequest(event);

  // During build or if env is not available, skip auth
  if (
    building
    || !env?.DB
    || statelessPublicEndpoint
    || shouldSkipAuthForHome
    || shouldSkipAuthForSharedSkill
    || shouldSkipAuthForPublicDiscovery
  ) {
    const response = await renderPublicHtml();
    const shouldApplySharedPublicHtmlOptimization = isPublicDiscoveryHtmlCacheableRequest(event)
      && isHtmlResponse(response);
    await maybeWriteSkillHtmlCache(event, response, skillSlug);
    if (shouldApplySharedPublicHtmlOptimization) await maybeWriteDiscoveryHtmlCache(event, response);
    const shouldApplySkillHtmlOptimization = response.headers.get(PUBLIC_SKILL_HTML_CACHE_HEADER) === '1'
      && isHtmlResponse(response);
    const optimizedResponse = shouldApplySharedPublicHtmlOptimization || shouldApplySkillHtmlOptimization
      ? applyPublicHtmlCacheHeaders(
        response,
        event.locals.locale,
        'MISS',
        event.request
      )
      : response.headers.get(PUBLIC_SKILL_HTML_CACHE_HEADER) === '1'
        ? cloneResponseWithoutHeader(response, PUBLIC_SKILL_HTML_CACHE_HEADER)
        : response;

    return applyResponseSecurityHeaders(event.url.pathname, optimizedResponse, event.isDataRequest);
  }

  const [{ createAuth, linkAuthorToUser }, { svelteKitHandler }] = await loadAuthModules();

  // Prefer the configured app URL (e.g. a dev proxy domain) over the request
  // origin so OAuth redirects never point at localhost.
  const configuredAppURL = (event.platform?.env as { PUBLIC_APP_URL?: string } | undefined)
    ?.PUBLIC_APP_URL?.trim();
  const baseURL = configuredAppURL || `${event.url.protocol}//${event.url.host}`;

  // Create auth instance with runtime environment and base URL
  const auth = createAuth(env, baseURL);
  let sessionDataPromise: Promise<Awaited<ReturnType<typeof auth.api.getSession>>> | null = null;
  const getSessionData = () => {
    if (!sessionDataPromise) {
      // An account deletion must check the live session even inside the
      // regular cookie cache window. Keep ordinary reads on the fast path.
      const confirmAccount = event.route.id === '/api/account' && event.request.method === 'DELETE';
      sessionDataPromise = auth.api.getSession({
        headers: event.request.headers,
        query: confirmAccount ? { disableCookieCache: true } : undefined,
      });
    }
    return sessionDataPromise;
  };

  // Set up auth function on locals for use in endpoints and server load functions
  event.locals.auth = async () => {
    const sessionData = await getSessionData();
    return {
      user: sessionData?.user ?? null,
    };
  };

  // Also populate session and user directly for convenience
  const sessionData = await getSessionData();

  if (sessionData) {
    event.locals.session = sessionData.session;
    event.locals.user = sessionData.user;
    event.locals.authPrincipal = {
      userId: sessionData.user.id,
      orgId: null,
      scopes: ['read', 'write', 'publish'],
    };

    if (sessionData.user.id) {
      const markerValue = `u:${sessionData.user.id}`;
      const marker = event.cookies.get(AUTHOR_LINK_COOKIE);
      if (marker !== markerValue) {
        let linkCheckCompleted = false;
        try {
          // Get the user's GitHub ID from the account table (created by Better Auth)
          const account = await env.DB.prepare(`
            SELECT account_id FROM account
            WHERE user_id = ? AND provider_id = 'github'
          `).bind(sessionData.user.id).first<{ account_id: string }>();

          if (account?.account_id) {
            const githubId = Number(account.account_id);
            // This is idempotent - only updates if user_id IS NULL
            if (Number.isSafeInteger(githubId) && githubId > 0) await linkAuthorToUser(env.DB, sessionData.user.id, githubId);
          }
          linkCheckCompleted = true;
        } catch (error) {
          console.error('[Auth] Failed to link author to user:', error);
        }

        if (linkCheckCompleted) {
          event.cookies.set(AUTHOR_LINK_COOKIE, markerValue, {
            path: '/',
            maxAge: AUTHOR_LINK_COOKIE_TTL_SECONDS,
            httpOnly: true,
            sameSite: 'lax',
            secure: event.url.protocol === 'https:',
          });
        }
      }
    }
  } else {
    event.locals.session = null;
    const tokenIdentity = isSkillRouteRequest(event)
      ? await resolveTokenBackedIdentity(event.request, env.DB)
      : null;
    event.locals.user = tokenIdentity?.user ?? null;
    event.locals.authPrincipal = tokenIdentity?.principal ?? null;
    event.locals.auth = async () => ({
      user: event.locals.user,
    });
  }

  const openClawSkillResponse = await maybeRespondWithOpenClawSkillMarkdown(
    event,
    env,
    event.locals.authPrincipal?.scopes.includes('read')
      ? {
          userId: event.locals.authPrincipal.userId,
          orgId: event.locals.authPrincipal.orgId,
        }
      : null
  );
  if (openClawSkillResponse) {
    return openClawSkillResponse;
  }

  const response = await svelteKitHandler({
    event,
    resolve: (currentEvent) => resolveStaticPublicHtml(currentEvent,
      () => resolve(currentEvent, withHtmlLangTransform(event.locals.htmlLang))),
    auth,
    building,
  });
  await maybeWriteSkillHtmlCache(event, response, skillSlug);
  const shouldApplySkillHtmlOptimization = response.headers.get(PUBLIC_SKILL_HTML_CACHE_HEADER) === '1'
    && isHtmlResponse(response);
  const optimizedResponse = shouldApplySkillHtmlOptimization
    ? applyPublicHtmlCacheHeaders(
      response,
      event.locals.locale,
      'MISS',
      event.request
    )
    : response.headers.get(PUBLIC_SKILL_HTML_CACHE_HEADER) === '1'
      ? cloneResponseWithoutHeader(response, PUBLIC_SKILL_HTML_CACHE_HEADER)
      : response;

  return applyResponseSecurityHeaders(event.url.pathname, optimizedResponse, event.isDataRequest);
};

/**
 * JS-readable presence marker for the better-auth session cookie.
 *
 * better-auth marks every cookie (session_token and the session_data cookie
 * cache) as HttpOnly, so client code cannot see them via document.cookie.
 * The lazy auth session loader (lib/auth-session.ts) needs a signal to
 * decide whether loading the auth client is worthwhile; this mirrors the
 * session cookie's presence into a non-HttpOnly hint cookie.
 *
 * Applied per response (never baked into shared HTML caches). Better Auth
 * callback responses are also inspected so the marker is available on the
 * first page load after OAuth redirects.
 */
export const AUTH_HINT_COOKIE_NAME = 'sc_auth_hint';
const SESSION_REQUEST_COOKIE_PATTERN = /(?:^|;\s*)(?:__Secure-)?better-auth\.session_token=/;
const SESSION_RESPONSE_COOKIE_PATTERN = /(?:^|,\s*)(?:__Secure-)?better-auth\.session_token=([^;,]*)(?:;|,|$)/g;
const AUTH_HINT_SET_VALUE = `${AUTH_HINT_COOKIE_NAME}=1; Path=/; Max-Age=${60 * 60 * 24 * 30}; Secure; SameSite=Lax`;
const AUTH_HINT_DELETE_VALUE = `${AUTH_HINT_COOKIE_NAME}=; Path=/; Max-Age=0; Secure; SameSite=Lax`;

function isPublicHtmlCdnCacheable(response: Response): boolean {
  return response.headers.get(PUBLIC_HTML_CDN_CACHE_HEADER)?.trim().toLowerCase()
    .startsWith('public') ?? false;
}

function getSessionCookieMutation(response: Response): 'set' | 'delete' | null {
  const getSetCookie = (response.headers as Headers & {
    getSetCookie?: () => string[];
  }).getSetCookie;
  const values = typeof getSetCookie === 'function'
    ? getSetCookie.call(response.headers)
    : [response.headers.get('set-cookie') ?? ''];

  for (const value of values) {
    SESSION_RESPONSE_COOKIE_PATTERN.lastIndex = 0;
    const match = SESSION_RESPONSE_COOKIE_PATTERN.exec(value);
    if (match) {
      return match[1] ? 'set' : 'delete';
    }
  }

  return null;
}

export function withAuthHintCookie(request: Request, pathname: string, response: Response): Response {
  const rawCookie = request.headers.get('cookie') ?? '';
  const hasSessionCookie = SESSION_REQUEST_COOKIE_PATTERN.test(rawCookie);
  const sessionCookieMutation = getSessionCookieMutation(response);
  const isAuthRoute = pathname.startsWith('/api/auth');

  // OAuth callback responses are redirects rather than HTML. Mirror the
  // session cookie Better Auth just issued so the first redirected page can
  // start the lazy client session loader immediately.
  if (isAuthRoute) {
    if (!sessionCookieMutation) {
      return response;
    }

    const headers = new Headers(response.headers);
    headers.append(
      'set-cookie',
      sessionCookieMutation === 'set' ? AUTH_HINT_SET_VALUE : AUTH_HINT_DELETE_VALUE
    );
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  if (!isHtmlResponse(response)) {
    return response;
  }

  const hasOnlyLocaleCookieWithoutAuthHint = Boolean(rawCookie)
    && !rawCookie.includes(`${AUTH_HINT_COOKIE_NAME}=`)
    && /^sc_locale=(?:en|ca|zh-CN|ja|ko)$/.test(rawCookie.trim());
  if (!sessionCookieMutation && !hasSessionCookie && (isPublicHtmlCdnCacheable(response)
    || (response.headers.has('X-Cache') && (!rawCookie || hasOnlyLocaleCookieWithoutAuthHint)))) {
    // An anonymous cached page has no auth hint to update.
    return response;
  }
  const headers = new Headers(response.headers);
  if (sessionCookieMutation === 'delete') {
    headers.append('set-cookie', AUTH_HINT_DELETE_VALUE);
  } else if (hasSessionCookie || sessionCookieMutation === 'set') {
    headers.append('set-cookie', AUTH_HINT_SET_VALUE);
  } else {
    headers.append('set-cookie', AUTH_HINT_DELETE_VALUE);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * Workers Cache heuristically stores successful responses with no cache policy.
 * Make every response opt out unless the public SSR path explicitly opted in.
 */
export function withWorkersCacheSafety(response: Response): Response {
  if (response.headers.has(PUBLIC_HTML_CDN_CACHE_HEADER)) {
    return response;
  }

  return cloneResponseWithHeader(response, PUBLIC_HTML_CDN_CACHE_HEADER, 'no-store');
}

export const handle: Handle = async (input) => {
  const waitUntil = input.event.platform?.context?.waitUntil?.bind(input.event.platform.context);
  const response = withWorkersCacheSafety(
    withHomeAgentDiscoveryLinks(
      input.event.request,
      input.event.url.pathname,
      await withMarkdownNegotiation(
        input.event.request,
        withAuthHintCookie(
          input.event.request,
          input.event.url.pathname,
          await baseHandle(input)
        ),
        { waitUntil }
      )
    )
  );
  // Settings HTML and SvelteKit data both carry user-scoped data. Keep
  // browsers and intermediaries from retaining it after a grant is revoked.
  const route = input.event.route?.id ?? '';
  if (input.event.locals.discoveryUnavailable) {
    return cloneResponseWithHeaders(response, {
      'Cache-Control': 'private, no-store',
      'CDN-Cache-Control': 'no-store',
      [PUBLIC_HTML_CDN_CACHE_HEADER]: 'no-store',
      'Content-Language': input.event.locals.htmlLang,
      'Retry-After': String(D1_RETRY_AFTER_SECONDS),
      'X-Cache': 'BYPASS',
      'X-Robots-Tag': NO_INDEX_VALUE,
    });
  }
  const cliAuth = route.startsWith('/registry/auth/');
  const privatePage = cliAuth || route === '/user' || route.startsWith('/user/')
    || route === '/org/[slug]/settings' || route.startsWith('/org/[slug]/settings/')
    || route === '/bookmarks';
  // A pre-Worker CDN hit on a detail page would skip the access check.
  const checkSkillAccess = route === '/skills/[owner]/[...name]'
    && response.headers.get(PUBLIC_HTML_CDN_CACHE_HEADER) !== 'no-store';
  const needsDiscoveryNoStore = DISCOVERY_ROUTE_IDS.has(route)
    && !response.headers.get('Cache-Control')?.includes('no-store');
  const needsContentLanguage = isHtmlResponse(response)
    && response.headers.get('Content-Language') !== input.event.locals.htmlLang;

  if (!privatePage && !checkSkillAccess && !needsDiscoveryNoStore && !needsContentLanguage) {
    return response;
  }

  return cloneResponseWithHeaders(response, {
    ...(privatePage || checkSkillAccess || needsDiscoveryNoStore
      ? { 'Cache-Control': privatePage ? 'private, no-store' : 'no-store', [PUBLIC_HTML_CDN_CACHE_HEADER]: 'no-store' }
      : {}),
    ...(cliAuth ? { 'Referrer-Policy': 'no-referrer', 'CDN-Cache-Control': 'no-store' } : {}),
    ...(needsContentLanguage
      ? { 'Content-Language': input.event.locals.htmlLang }
      : {}),
  });
};
