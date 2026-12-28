const AVATAR_PROXY_PATH = '/avatar';
const DEFAULT_AVATAR_SIZE = 96;
const MIN_AVATAR_SIZE = 16;
const MAX_AVATAR_SIZE = 512;
const GITHUB_AVATAR_HOST = 'avatars.githubusercontent.com';
const GITHUB_HOST = 'github.com';

function extractGitHubLoginFromPngPath(pathname: string): string | null {
  const match = pathname.match(/^\/([^/]+)\.png$/i);
  if (!match) return null;

  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

export function clampAvatarSize(size: number | null | undefined): number {
  if (!Number.isFinite(size)) return DEFAULT_AVATAR_SIZE;
  return Math.min(MAX_AVATAR_SIZE, Math.max(MIN_AVATAR_SIZE, Math.round(Number(size))));
}

export function isSupportedPublicAvatarUrl(url: string | null | undefined): boolean {
  if (!url) return false;

  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:') return false;
    if (parsed.hostname === GITHUB_AVATAR_HOST) return true;
    if (parsed.hostname !== GITHUB_HOST) return false;
    return extractGitHubLoginFromPngPath(parsed.pathname) !== null;
  } catch {
    return false;
  }
}

export function normalizePublicAvatarUrl(
  url: string | null | undefined,
  requestedSize: number | null | undefined,
): string | null {
  if (!url) return null;

  const size = clampAvatarSize(requestedSize);

  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:') return url;

    if (parsed.hostname === GITHUB_AVATAR_HOST) {
      const currentSize = Number(parsed.searchParams.get('s'));
      if (!Number.isFinite(currentSize) || currentSize <= 0 || currentSize > size) {
        parsed.searchParams.set('s', String(size));
      }
      return parsed.toString();
    }

    if (parsed.hostname === GITHUB_HOST) {
      const login = extractGitHubLoginFromPngPath(parsed.pathname);
      if (!login) return url;
      return `https://${GITHUB_AVATAR_HOST}/${encodeURIComponent(login)}?s=${size}`;
    }

    return url;
  } catch {
    return url;
  }
}

export function buildAvatarProxyUrl(
  url: string,
  requestedSize: number | null | undefined,
): string {
  const size = clampAvatarSize(requestedSize);
  const normalized = normalizePublicAvatarUrl(url, size) || url;
  const params = new URLSearchParams();
  params.set('u', normalized);
  params.set('s', String(size));
  return `${AVATAR_PROXY_PATH}?${params.toString()}`;
}

let segmenter: Intl.Segmenter | undefined;

export function avatarInitial(alt?: string | null, fallback?: string | null): string {
  const label = alt?.trim() || fallback?.trim();
  if (!label) return '?';

  // Keep emoji sequences and combining accents together, including during SSR.
  if (typeof Intl.Segmenter === 'function') {
    segmenter ??= new Intl.Segmenter('en', { granularity: 'grapheme' });
    return segmenter.segment(label).containing(0)?.segment.toUpperCase() ?? '?';
  }
  return String.fromCodePoint(label.codePointAt(0) ?? 63).toUpperCase();
}

export function resolvePublicAvatarUrl(options: {
  src?: string | null;
  githubLogin?: string | null;
  requestedSize?: number | null;
}): string | null {
  const size = clampAvatarSize(options.requestedSize);
  // Only callers with a public GitHub login can opt in. Display names stay local.
  const login = options.githubLogin;
  const fallbackUrl = login && /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/i.test(login)
    ? `https://${GITHUB_AVATAR_HOST}/${login}?s=${size}`
    : null;
  const rawUrl = options.src || fallbackUrl;
  const normalized = normalizePublicAvatarUrl(rawUrl, size);

  if (!normalized) return null;
  if (!isSupportedPublicAvatarUrl(normalized)) return normalized;

  return buildAvatarProxyUrl(normalized, size);
}

export function resolvePublicAvatarSources(options: {
  src?: string | null;
  githubLogin?: string | null;
  displaySize: number;
}): { src: string | null; srcset?: string } {
  const src = resolvePublicAvatarUrl({
    ...options,
    requestedSize: options.displaySize,
  });

  if (!src) return { src: null };

  const highDensitySrc = resolvePublicAvatarUrl({
    ...options,
    requestedSize: options.displaySize * 2,
  });

  if (!highDensitySrc || highDensitySrc === src) return { src };

  return {
    src,
    srcset: `${src} 1x, ${highDensitySrc} 2x`,
  };
}
