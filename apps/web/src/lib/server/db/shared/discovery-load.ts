import { error } from '@sveltejs/kit';
import { isD1Overloaded } from './overload';

/**
 * The HTML cache can fail its access check before a page loader runs.
 * Render only SvelteKit's localized error boundary in that case. In
 * particular, do not retry a failed permission check as an anonymous user.
 */
export function withDiscoveryAvailability<E extends { locals: App.Locals }, T>(
  load: (event: E) => Promise<T>
): (event: E) => Promise<T> {
  return async (event) => {
    if (!event.locals.discoveryUnavailable) {
      try {
        return await load(event);
      } catch (cause) {
        if (!isD1Overloaded(cause)) throw cause;
        event.locals.discoveryUnavailable = true;
        console.warn('D1 overloaded during discovery page load');
      }
    }
    error(503, 'Service Unavailable');
  };
}
