import { CLI_USER_AGENT } from '../../version';
import { getValidToken, getBaseUrl } from '../auth/auth';
import { fetchWithTimeout, getBackgroundRequestTimeoutMs } from '../core/fetch';

/**
 * Track a skill installation on the server.
 * Non-blocking, fail-silent — should never interrupt the install flow.
 */
export async function trackInstallation(slug: string): Promise<void> {
  try {
    const baseUrl = getBaseUrl();
    const token = await getValidToken();

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'User-Agent': CLI_USER_AGENT,
    };
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }

    await fetchWithTimeout(`${baseUrl}/api/skills/${encodeURIComponent(slug)}/track-install`, {
      method: 'POST',
      headers,
      timeoutMs: getBackgroundRequestTimeoutMs(),
    });
  } catch {
    // Fail silently — tracking should never block installation
  }
}
