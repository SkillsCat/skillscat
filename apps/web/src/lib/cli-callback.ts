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
