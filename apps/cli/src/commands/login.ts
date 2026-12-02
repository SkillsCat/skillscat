import pc from 'picocolors';
import { setToken, setTokens, isAuthenticated, getPrincipal, getValidToken, getRegistryAuthUrl, getClientInfo, generateRandomState, generateCodeVerifier, computeCodeChallenge, initAuthSession, exchangeCodeForTokens, validateAccessToken } from '../utils/auth/auth';
import { openUrlInBrowser } from '../utils/core/browser';
import { startCallbackServer } from '../utils/auth/callback-server';
import { cancelled as showCancelled, hint, spinner, success, error, info, warn } from '../utils/core/ui';

interface LoginOptions {
  token?: string;
}

export async function login(options: LoginOptions): Promise<void> {
  const registryUrl = getRegistryAuthUrl();

  // If token is provided directly, use it
  if (options.token !== undefined) {
    if (!options.token.trim()) throw new Error('Provide a non-empty API token.');
    const sp = spinner('Validating token...');
    try {
      const principal = await validateAccessToken(options.token);
      if (!principal) throw new Error('Invalid token. Please check your token and try again.');
      setToken(options.token, principal);
    } catch (err) {
      sp.stop(false);
      throw err;
    }
    sp.stop(true);
    success('Successfully logged in with API token.');
    return;
  }

  // Check if already authenticated
  if (isAuthenticated()) {
    const currentToken = await getValidToken();
    const principal = getPrincipal();
    if (currentToken && await validateAccessToken(currentToken)) {
      warn(`Already logged in${principal?.name ? ` as ${principal.name}` : ''}.`);
      info('Run `skillscat logout` to sign out first.');
      return;
    }
  }

  // OAuth-style callback flow
  const initSpinner = spinner('Starting authorization...');

  // Step 1: Generate state, PKCE verifier/challenge, and start local callback server
  const state = generateRandomState();
  const codeVerifier = generateCodeVerifier();
  const codeChallenge = computeCodeChallenge(codeVerifier);
  let callbackServer;

  try {
    callbackServer = await startCallbackServer(state);
  } catch (err) {
    initSpinner.stop(false);
    error('Failed to start local server for authorization.');
    info('Please ensure ports 9876-9886 are available.');
    process.exit(1);
  }

  const callbackUrl = `http://localhost:${callbackServer.port}/callback`;
  const clientInfo = getClientInfo();

  // Step 2: Initialize auth session with server (including PKCE)
  let session;
  try {
    session = await initAuthSession(registryUrl, callbackUrl, state, clientInfo, {
      codeChallenge,
      codeChallengeMethod: 'S256',
    });
    initSpinner.stop(true);
  } catch (err) {
    initSpinner.stop(false);
    callbackServer.close();
    error('Failed to initialize authorization session.');
    if (err instanceof Error) {
      console.log(pc.dim(`Error: ${err.message}`));
    }
    process.exit(1);
  }

  // Step 3: Open browser to authorization page
  const authUrl = `${registryUrl}/auth/login?session=${encodeURIComponent(session.session_id)}`;

  console.log();
  hint('Authorize in Browser:', authUrl);
  console.log();

  // The URL also works in headless sessions and when a browser launcher is unavailable.
  void openUrlInBrowser(authUrl);
  const waitSpinner = spinner('Waiting for authorization... (Press Ctrl+C to cancel)');
  let exchangeSpinner: ReturnType<typeof spinner> | undefined;

  // Handle Ctrl+C gracefully
  let cancelled = false;
  const cleanup = () => {
    cancelled = true;
    waitSpinner.stop('cancelled');
    exchangeSpinner?.stop('cancelled');
    callbackServer.close();
    console.log();
    showCancelled('Authorization cancelled.');
    process.exit(0);
  };
  process.on('SIGINT', cleanup);

  // Step 4: Wait for callback
  try {
    const result = await callbackServer.waitForCallback();
    waitSpinner.stop(true);

    // Step 5: Exchange code for tokens (with PKCE verifier)
    exchangeSpinner = spinner('Exchanging authorization code...');

    const tokens = await exchangeCodeForTokens(registryUrl, result.code, session.session_id, codeVerifier);

    const now = Date.now();
    setTokens({
      accessToken: tokens.access_token,
      accessTokenExpiresAt: now + tokens.expires_in * 1000,
      refreshToken: tokens.refresh_token,
      refreshTokenExpiresAt: now + tokens.refresh_expires_in * 1000,
      user: tokens.user,
    });

    exchangeSpinner.stop(true);
    console.log();
    success(`Successfully logged in as ${tokens.user.name || 'user'}!`);

    process.removeListener('SIGINT', cleanup);
  } catch (err) {
    process.removeListener('SIGINT', cleanup);
    exchangeSpinner?.stop(false);

    if (cancelled) return;

    waitSpinner.stop(false);
    const message = err instanceof Error ? err.message : 'Unknown error';

    if (message === 'access_denied') {
      console.log();
      error('Authorization denied.');
      process.exit(1);
    }

    if (message === 'Authorization timed out') {
      console.log();
      error('Authorization timed out. Please try again.');
      process.exit(1);
    }

    console.log();
    error(`Authorization failed: ${message}`);
    process.exit(1);
  }
}
