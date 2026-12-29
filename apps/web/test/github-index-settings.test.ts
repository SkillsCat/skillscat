import { readFileSync } from 'node:fs';
import { untrack, type Component } from 'svelte';
import { compile } from 'svelte/compiler';
import * as svelteServer from 'svelte/internal/server';
import { render } from 'svelte/server';
import { describe, expect, it } from 'vitest';
import { LOCALES, type SupportedLocale } from '$lib/i18n/config';
import { rightsCopy } from '$lib/i18n/rights';

// Exercise the actual form, including Button's forwarding of native formaction
// for users who submit without JavaScript.
function loadComponent(path: string, imports: Record<string, unknown> = {}) {
  const source = readFileSync(new URL(`../src/lib/components/${path}.svelte`, import.meta.url), 'utf8');
  const code = compile(source, { filename: `${path}.svelte`, generate: 'server' }).js.code
    .replace(/^import[\s\S]*?;\n/gm, '')
    .replace('export default function', 'return function');
  const deps = { $: svelteServer, ...imports };
  return new Function(...Object.keys(deps), code)(...Object.values(deps)) as Component<Record<string, unknown>>;
}

const Button = loadComponent('ui/Button');
const SettingsSection = loadComponent('settings/SettingsSection');
const repository = 'https://github.com/example/skills';

function settings(locale: SupportedLocale, outcome: Record<string, string>) {
  const component = loadComponent('settings/GithubIndexSettings', {
    Button, SettingsSection, untrack, rightsCopy,
    useI18n: () => ({ locale: () => locale, href: (path: string) => path }),
  });
  return render(component, { props: { indexDefault: 'private', form: { repository, ...outcome } } }).body;
}

describe('GitHub skill management', () => {
  it('keeps the repository available for refresh after linking and preserves the default visibility', () => {
    const html = settings('en', { claim: 'linked' });
    expect(html).toMatch(/<option[^>]*value="private"[^>]*selected/);
    expect(html).toContain('action="?/claim"');
    expect(html).toContain(`name="repository" type="url" value="${repository}"`);
    expect(html).toContain(rightsCopy.en.linked);
  });

  it('only submits the GitHub authorization marker when using the refresh button', () => {
    const html = settings('en', {});
    const button = html.match(/<button[^>]*formaction="\?\/refresh"[^>]*>/)?.[0];
    expect(button).toContain('type="submit"');
    expect(button).toContain('name="refreshAuth"');
    expect(button).toContain('value="github"');
    expect(button).toContain('aria-describedby="github-refresh-authorization"');
    expect(html.match(/name="refreshAuth"/g)).toHaveLength(1);
  });

  it.each(LOCALES)('reports queued refreshes and errors in %s', (locale) => {
    const copy = rightsCopy[locale];
    const initial = settings(locale, {});
    expect(initial).toContain(copy.refreshAuthorization);
    expect(copy.refreshAuthorization).toContain(copy.refresh);
    expect(copy.refreshAuthorization).toContain('GitHub');
    expect(copy.refreshAuthorization).toContain('API');
    const queued = settings(locale, { refresh: 'queued' });
    expect(queued).toContain(copy.refresh);
    expect(queued).toContain(copy.repositoryHelp);
    expect(queued).toContain(`role="status">${copy.queued}`);
    for (const refresh of ['invalid', 'forbidden', 'notLinked', 'rateLimited', 'unavailable'] as const) {
      const html = settings(locale, { refresh });
      const message = refresh === 'unavailable' ? copy.refreshUnavailable : copy[refresh];
      expect(html).toContain(`role="alert">${message}`);
      expect(html).not.toContain(copy.queued);
    }
  });
});
