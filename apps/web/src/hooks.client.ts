import type { ClientInit } from '@sveltejs/kit';
import { STREAMED_README_PARAM } from '$lib/markdown/readme-protocol';

export const init: ClientInit = () => {
  const originalFetch = window.fetch.bind(window);
  window.fetch = (input, init) => {
    // SvelteKit fetches navigation data with an absolute URL string.
    if (typeof input === 'string' && input.includes('/__data.json')) {
      const url = new URL(input, location.href);
      if (url.origin === location.origin && /^\/(?:zh-CN\/|ca\/)?skills\/.+\/__data\.json$/.test(url.pathname)) {
        url.searchParams.set(STREAMED_README_PARAM, '1');
        return originalFetch(url, init);
      }
    }
    return originalFetch(input, init);
  };
};
