import pc from 'picocolors';
import { terminalText } from './ui';
import { getConfigDir, getAuthPath, getSettingsPath, getInstalledDbPath, getRegistryUrl } from '../config/config';

let verboseEnabled = false;

/**
 * Enable or disable verbose mode
 */
export function setVerbose(enabled: boolean): void {
  verboseEnabled = enabled;
}

/**
 * Check if verbose mode is enabled
 */
export function isVerbose(): boolean {
  return verboseEnabled;
}

/**
 * Log a message only if verbose mode is enabled
 */
export function verboseLog(message: string, ...args: unknown[]): void {
  if (!verboseEnabled) return;
  console.error(pc.dim(`[verbose] ${terminalText(message)}`), ...args);
}

/**
 * Log request details
 */
export function verboseRequest(method: string, url: string, headers?: Record<string, string>): void {
  if (!verboseEnabled) return;
  console.error(pc.dim(`[verbose] ${pc.cyan(method)} ${terminalText(url)}`));
  if (headers) {
    for (const [key, value] of Object.entries(headers)) {
      // Mask authorization header
      const displayValue = key.toLowerCase() === 'authorization' ? '***' : value;
      console.error(pc.dim(`[verbose]   ${terminalText(key)}: ${terminalText(displayValue)}`));
    }
  }
}

/**
 * Log response details
 */
export function verboseResponse(status: number, statusText: string, timing?: number): void {
  if (!verboseEnabled) return;
  const statusColor = status >= 400 ? pc.red : status >= 300 ? pc.yellow : pc.green;
  let message = `[verbose] ${statusColor(`${status} ${terminalText(statusText)}`)}`;
  if (timing !== undefined) {
    message += pc.dim(` (${timing}ms)`);
  }
  console.error(pc.dim(message));
}

/**
 * Log config file locations
 */
export function verboseConfig(): void {
  if (!verboseEnabled) return;
  console.error(pc.dim('[verbose] Configuration:'));
  console.error(pc.dim(`[verbose]   Config dir: ${getConfigDir()}`));
  console.error(pc.dim(`[verbose]   Auth file: ${getAuthPath()}`));
  console.error(pc.dim(`[verbose]   Settings file: ${getSettingsPath()}`));
  console.error(pc.dim(`[verbose]   Installed DB: ${getInstalledDbPath()}`));
  console.error(pc.dim(`[verbose]   Registry URL: ${getRegistryUrl()}`));
}

/**
 * Log timing information
 */
export function verboseTiming(label: string, startTime: number): void {
  if (!verboseEnabled) return;
  const elapsed = Date.now() - startTime;
  console.error(pc.dim(`[verbose] ${label}: ${elapsed}ms`));
}
