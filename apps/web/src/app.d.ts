/// <reference types="@sveltejs/kit" />
/// <reference types="@cloudflare/workers-types" />

declare global {
  namespace App {
    interface Platform {
      env: {
        DB: D1Database;
        R2: R2Bucket;
        KV: KVNamespace;
        STATE_DO?: DurableObjectNamespace;
        PUBLIC_APP_URL?: string;
        ONFIRE_PORTAL_ORIGIN?: string;
        ONFIRE_PRODUCT_API_KEY?: string;
        ONFIRE_SUPPORT_TYPE_ID?: string;
        ONFIRE_TURNSTILE_SITE_KEY?: string;
        /** Cloudflare Access team-domain/OIDC issuer for protected-resource metadata. */
        CLOUDFLARE_ACCESS_ISSUER?: string;
        CLOUDFLARE_ACCESS_TEAM_DOMAIN?: string;
        CF_ACCESS_TEAM_DOMAIN?: string;
        INDEXING_QUEUE: Queue;
        PRIORITY_INDEXING_QUEUE: Queue;
        CLASSIFICATION_QUEUE: Queue;
        CLASSIFICATION_ANALYTICS?: AnalyticsEngineDataset;
        SECURITY_ANALYSIS_QUEUE: Queue;
        METRICS_QUEUE: Queue;
        GITHUB_CLIENT_ID: string;
        GITHUB_CLIENT_SECRET: string;
        BETTER_AUTH_SECRET: string;
        OPENROUTER_API_KEY: string;
        TYPESAFE_API_KEY?: string;
        TYPESAFE_MODEL?: string;
        VIRUSTOTAL_API_KEY?: string;
        GITHUB_TOKEN?: string;
        GITHUB_TOKENS?: string;
        /** Optional dedicated GitHub token pool for user-facing web requests (submit, org verify, file fetch). */
        GITHUB_INTERACTIVE_TOKENS?: string;
        /** Enables public ZIP-first, HTML-recursive GitHub fallback for submit. */
        GITHUB_HTML_SUBMIT_FALLBACK_ENABLED?: string;
        WORKER_SECRET?: string;
        CACHE_VERSION?: string;
      DISCOVERY_MAX_QUEUED_PER_RUN?: string;
      DISCOVERY_MAX_QUEUED_PER_DAY?: string;
      DISCOVERY_MAX_PENDING?: string;
        SITEMAP_REFRESH_MIN_INTERVAL_SECONDS?: string;
        INDEXNOW_ENABLED?: string;
        INDEXNOW_KEY?: string;
        INDEXNOW_KEY_LOCATION?: string;
        INDEXNOW_API_URL?: string;
        INDEXNOW_DEDUPE_TTL_SECONDS?: string;
        AI_MODEL?: string;
        CLASSIFICATION_PAID_MODEL?: string;
        FREE_MODELS?: string;
        SECURITY_DECISION_MODEL?: string;
        SECURITY_FREE_MODEL?: string;
        SECURITY_FREE_MODELS?: string;
        SECURITY_PREMIUM_MODEL?: string;
        SECURITY_PREMIUM_TOP_N?: string;
        SECURITY_MAX_AI_FILES?: string;
        SECURITY_MAX_AI_TEXT_BYTES?: string;
        SECURITY_STABILITY_ROUNDS?: string;
        SECURITY_HEURISTIC_THRESHOLD?: string;
        VT_ENABLED?: string;
        VT_DAILY_REQUEST_BUDGET?: string;
        VT_MINUTE_REQUEST_BUDGET?: string;
        VT_UPLOAD_MAX_BYTES?: string;
        RATE_LIMIT_BURST_WINDOW_SECONDS?: string;
        RATE_LIMIT_BURST_THRESHOLD?: string;
        RATE_LIMIT_MAX_PENALTY_LEVEL?: string;
        RATE_LIMIT_PENALTY_TTL_LEVEL_1_SECONDS?: string;
        RATE_LIMIT_PENALTY_TTL_LEVEL_2_SECONDS?: string;
        RATE_LIMIT_PENALTY_TTL_LEVEL_3_SECONDS?: string;
      };
      context: ExecutionContext;
      caches: CacheStorage & { default: Cache };
    }
    interface Locals {
      /** Fail closed if a discovery cache or visibility check could not run. */
      discoveryUnavailable?: true;
      user: import('$lib/server/auth').User | null;
      session: import('$lib/server/auth').Session | null;
      auth: () => Promise<{ user: import('$lib/server/auth').User | null }>;
      authPrincipal: {
        userId: string | null;
        orgId: string | null;
        scopes: string[];
      } | null;
      locale: import('$lib/i18n/config').SupportedLocale;
      localeSource: import('$lib/i18n/config').LocaleSource;
      htmlLang: string;
    }
    // interface Error {}
    // interface PageData {}
    interface PageState {
      orgTab?: 'skills' | 'members';
    }
  }
}

export {};
