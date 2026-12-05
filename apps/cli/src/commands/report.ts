import { CLI_USER_AGENT } from '../version';
import pc from 'picocolors';

import { getBaseUrl, getValidToken } from '../utils/auth/auth';
import { parseHttpError, parseNetworkError } from '../utils/core/errors';
import { fetchWithTimeout } from '../utils/core/fetch';
import { details, error, info, success } from '../utils/core/ui';
import { selectOne } from '../utils/core/prompts';
import { parseSlug } from '../utils/core/slug';

interface ReportOptions {
  reason?: string;
  details?: string;
}

interface ReportResponse {
  success?: boolean;
  error?: string;
  message?: string;
  supportPath?: string;
  report?: {
    openSecurityReportCount: number;
    riskLevel: 'low' | 'mid' | 'high' | 'fatal';
    premiumEscalated: boolean;
  };
}

function normalizeReason(value: string | undefined): 'security' | 'copyright' | null {
  if (!value) return null;
  const normalized = value.trim().toLowerCase();
  if (normalized === 'security' || normalized === 'copyright') {
    return normalized;
  }
  return null;
}

export async function report(slug: string, options: ReportOptions = {}): Promise<void> {
  parseSlug(slug);
  let reason = normalizeReason(options.reason);
  if (options.reason !== undefined && !reason) {
    error('Invalid report reason. Use `security` or `copyright`.');
    process.exit(1);
  }
  const token = await getValidToken();
  if (!token) {
    error('Authentication required.');
    console.log(pc.dim('Run `skillscat login` first.'));
    process.exit(1);
  }

  if (!reason) {
    const answer = await selectOne({ name: 'reason', message: 'Choose a report reason', nonInteractiveHint: 'Pass --reason security or --reason copyright.', choices: [
      { name: 'Security concern', value: 'security' }, { name: 'Copyright concern', value: 'copyright' },
    ] });
    reason = normalizeReason(answer);
  }

  if (!reason) {
    error('Invalid report reason. Use `security` or `copyright`.');
    process.exit(1);
  }

  const baseUrl = getBaseUrl();
  let response: Response;
  try {
    response = await fetchWithTimeout(`${baseUrl}/api/skills/${encodeURIComponent(slug)}/report`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Origin: baseUrl,
        'User-Agent': CLI_USER_AGENT,
      },
      body: JSON.stringify({
        reason,
        details: options.details || undefined,
      }),
    });
  } catch (requestError) {
    const parsed = parseNetworkError(requestError);
    error(parsed.message);
    if (parsed.suggestion) {
      console.log(pc.dim(parsed.suggestion));
    }
    process.exit(1);
  }

  let payload: ReportResponse = {};
  try {
    payload = await response.json() as ReportResponse;
  } catch {
    // Preserve the HTTP status when an upstream error body is not JSON.
  }
  if (!response.ok || !payload.success) {
    const httpError = parseHttpError(response.status, response.statusText);
    error(payload.error || payload.message || httpError.message || 'Failed to submit report');
    process.exit(1);
  }

  success(payload.message || 'Report submitted');

  if (reason === 'copyright') {
    const supportPath = typeof payload.supportPath === 'string'
      && payload.supportPath.startsWith('/')
      && !payload.supportPath.startsWith('//')
      ? payload.supportPath
      : '/support';
    info(`For a takedown request or follow-up, visit ${baseUrl.replace(/\/+$/, '')}${supportPath} and include ${slug}.`);
  }

  if (reason === 'security' && payload.report) {
    details('Report status', [['Open security reports', String(payload.report.openSecurityReportCount)], ['Risk level', payload.report.riskLevel]]);
    if (payload.report.premiumEscalated) {
      info('Premium review queued');
    }
  }
}
