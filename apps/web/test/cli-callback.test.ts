import { afterEach, describe, expect, it, vi } from 'vitest';

import { notifyCli } from '../src/lib/cli-callback';

const local = 'http://localhost:9876/callback';

afterEach(() => { vi.unstubAllGlobals(); });

describe('browser confirmation of CLI delivery', () => {
  it.each([local, 'http://127.0.0.1:9886/callback'])('waits for the local receipt from %s', async url => {
    const send = vi.fn().mockResolvedValue(new Response('OK'));
    vi.stubGlobal('fetch', send);
    const signal = new AbortController().signal;
    expect(await notifyCli(url, signal)).toBe(true);
    expect(send).toHaveBeenCalledWith(url, {
      mode: 'cors', cache: 'no-store', credentials: 'omit',
      referrerPolicy: 'no-referrer', redirect: 'error', signal,
    });
  });

  it.each(['https://example.com/callback', 'http://localhost:9876/', 'invalid'])(
    'does not deliver outside the local callback route (%s)', async url => {
      const send = vi.fn();
      vi.stubGlobal('fetch', send);
      expect(await notifyCli(url, new AbortController().signal)).toBe(false);
      expect(send).not.toHaveBeenCalled();
    }
  );

  it('keeps an unacknowledged decision available to retry', async () => {
    const send = vi.fn()
      .mockRejectedValueOnce(new TypeError('Offline'))
      .mockResolvedValueOnce(new Response('OK', { status: 400 }))
      .mockResolvedValueOnce(new Response('Unknown listener'))
      .mockResolvedValueOnce(new Response('OK'));
    vi.stubGlobal('fetch', send);
    const signal = new AbortController().signal;
    for (const received of [false, false, false, true]) {
      expect(await notifyCli(local, signal)).toBe(received);
    }
  });
});
