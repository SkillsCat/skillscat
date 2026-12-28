/** Same loopback contract for the registry and the browser handoff. */
export function isCliCallbackUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'http:'
      && (url.hostname === 'localhost' || url.hostname === '127.0.0.1')
      && url.pathname === '/callback'
      && !url.username && !url.password;
  } catch {
    return false;
  }
}

/** The CLI acknowledges receipt before it exchanges the code for tokens. */
export async function notifyCli(url: string, signal: AbortSignal): Promise<boolean> {
  if (!isCliCallbackUrl(url)) return false;
  try {
    const response = await fetch(url, {
      mode: 'cors',
      cache: 'no-store',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      redirect: 'error',
      signal,
    });
    return response.status === 200 && (await response.text()) === 'OK';
  } catch {
    return false;
  }
}
