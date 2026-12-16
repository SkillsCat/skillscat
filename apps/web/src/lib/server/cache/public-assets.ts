import { getCachedResponse } from '$lib/server/cache';

type WaitUntilFn = (promise: Promise<unknown>) => void;

interface PublicAssetOptions {
  url: string;
  cacheKeyPrefix: string;
  ttlSeconds: number;
  headers?: HeadersInit;
  waitUntil?: WaitUntilFn;
}

function normalizeHeadersForKey(headers: Headers): string {
  return [...headers.entries()]
    .sort(([leftKey, leftValue], [rightKey, rightValue]) => {
      if (leftKey !== rightKey) return leftKey.localeCompare(rightKey);
      return leftValue.localeCompare(rightValue);
    })
    .map(([key, value]) => `${key}:${value}`)
    .join('\n');
}

const FNV64_OFFSET_A = 0xcbf29ce484222325n;
const FNV64_PRIME_A = 0x100000001b3n;
const FNV64_OFFSET_B = 0x84222325cbf29ce4n;
const FNV64_PRIME_B = 0x100000001b5n;
const FNV64_MASK = 0xffffffffffffffffn;
const BASE64_CHUNK_SIZE = 8192;

function fnv1a128Hex(input: string): string {
  let hashA = FNV64_OFFSET_A;
  let hashB = FNV64_OFFSET_B;
  for (let i = 0; i < input.length; i++) {
    const code = BigInt(input.charCodeAt(i));
    hashA = ((hashA ^ code) * FNV64_PRIME_A) & FNV64_MASK;
    hashB = ((hashB ^ (code + BigInt(i & 0xff))) * FNV64_PRIME_B) & FNV64_MASK;
  }
  const lenHex = input.length.toString(16).padStart(8, '0');
  return `${hashA.toString(16).padStart(16, '0')}${hashB.toString(16).padStart(16, '0')}${lenHex}`;
}

export function bytesToBase64(bytes: Uint8Array): string {
  if (bytes.length === 0) return '';
  const chunks: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += BASE64_CHUNK_SIZE) {
    const slice = bytes.subarray(offset, offset + BASE64_CHUNK_SIZE);
    chunks.push(String.fromCharCode(...slice));
  }
  return btoa(chunks.join(''));
}

export function buildPublicAssetCacheKey(url: string, headers: Headers, cacheKeyPrefix: string): string {
  const canonical = `${url}\n${normalizeHeadersForKey(headers)}`;
  const digest = fnv1a128Hex(canonical);
  return `${cacheKeyPrefix}:${digest}`;
}

export async function fetchPublicAssetResponse({
  url,
  cacheKeyPrefix,
  ttlSeconds,
  headers,
  waitUntil,
}: PublicAssetOptions): Promise<{ response: Response; hit: boolean }> {
  const requestHeaders = new Headers(headers ?? {});
  const cacheKey = buildPublicAssetCacheKey(url, requestHeaders, cacheKeyPrefix);

  return getCachedResponse(
    cacheKey,
    () => fetch(url, { headers: requestHeaders }),
    ttlSeconds,
    {
      waitUntil,
      shouldCache: (response) => response.ok,
    },
  );
}

export async function fetchPublicTextAsset(
  options: PublicAssetOptions,
): Promise<{ data: string; contentType: string | null; hit: boolean }> {
  const { response, hit } = await fetchPublicAssetResponse(options);
  if (!response.ok) {
    throw new Error(`Failed to fetch text asset: ${options.url} (${response.status})`);
  }

  return {
    data: await response.text(),
    contentType: response.headers.get('content-type'),
    hit,
  };
}

export async function fetchPublicBinaryAsset(
  options: PublicAssetOptions,
): Promise<{ data: Uint8Array; contentType: string | null; hit: boolean }> {
  const { response, hit } = await fetchPublicAssetResponse(options);
  if (!response.ok) {
    throw new Error(`Failed to fetch binary asset: ${options.url} (${response.status})`);
  }

  return {
    data: new Uint8Array(await response.arrayBuffer()),
    contentType: response.headers.get('content-type'),
    hit,
  };
}

export async function fetchPublicDataUri(
  options: PublicAssetOptions,
): Promise<{ dataUri: string; contentType: string; hit: boolean }> {
  const { data, contentType, hit } = await fetchPublicBinaryAsset(options);
  const resolvedContentType = contentType || 'application/octet-stream';

  return {
    dataUri: `data:${resolvedContentType};base64,${bytesToBase64(data)}`,
    contentType: resolvedContentType,
    hit,
  };
}
