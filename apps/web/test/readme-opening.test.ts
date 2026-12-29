import { describe, expect, it, vi } from 'vitest';
import { getReadmeOpeningSource, README_OPENING_LIMIT, LONG_README_LENGTH } from '$lib/markdown/readme-opening';
import { streamReadmeOpening } from '$lib/server/skill/progressive-readme';
import { renderReadmeMarkdown } from '$lib/server/text/markdown';
import { loadSkillReadmeFromR2 } from '$lib/server/db/business/readme';

const tail = '\n\n## Details\n\nSee the detailed instructions.\n'.repeat(1500);

describe('readme storage keys', () => {
  it.each([[null, 'demo'], ['acme', null], [null, null], ['', 'demo'], ['acme', '  ']])(
    'skips R2 when a GitHub source lacks a repository coordinate (%s, %s)', async (repoOwner, repoName) => {
      const get = vi.fn();
      const skill = {
        slug: 'acme/demo', name: 'demo', repoOwner, repoName, skillPath: '', sourceType: 'github' as const,
      };
      await expect(loadSkillReadmeFromR2({ R2: { get } as never }, skill)).resolves.toBeNull();
      expect(get).not.toHaveBeenCalled();
    },
  );

  it('still uses the upload key for skills with no GitHub repository', async () => {
    const get = vi.fn().mockResolvedValue(null);
    await expect(loadSkillReadmeFromR2({ R2: { get } as never }, {
      id: 'upload', slug: 'acme/demo', name: 'demo', repoOwner: null, repoName: null, skillPath: '', sourceType: 'upload',
    })).resolves.toBeNull();
    expect(get).toHaveBeenCalledTimes(1);
    expect(get.mock.calls[0][0]).toContain('acme/demo');
  });
});

describe('progressive long articles', () => {
  it.each([
    '# Title\n\nAn opening with **emphasis**.',
    '| Name | Value |\n| --- | --- |\n| A | B |',
    '1. First\n2. Second\n   - Nested',
    '```html\n<h1>Code</h1>\n```',
    '    Indented code',
    '> A quote with a [file](guide.md) link.',
  ])('keeps complete Markdown blocks and a bounded prefix (%s)', async (lead) => {
    const raw = '---\r\nname: Example\r\n---\r\n' + lead + tail;
    const opening = getReadmeOpeningSource(raw)!;
    expect(opening).toContain(lead);
    expect(opening.length).toBeLessThanOrEqual(README_OPENING_LIMIT);
    const deferred = Promise.withResolvers<{ html: string }>();
    const article = await streamReadmeOpening(opening, () => deferred.promise);
    if (!article || !('html' in article) || !article.remainder) throw new Error('Missing opening');
    const fullHtml = renderReadmeMarkdown(raw);
    deferred.resolve({ html: fullHtml });
    expect(fullHtml.startsWith(article.html)).toBe(true);
    await expect(article.remainder).resolves.toEqual({ append: fullHtml.slice(article.html.length) });
  });

  it('falls back for short documents, unfinished frontmatter, long fences, and raw HTML', () => {
    expect(getReadmeOpeningSource('# Short')).toBeUndefined();
    for (const prefix of ['---\nkey: ', '```js\n', '<div>\n']) {
      expect(getReadmeOpeningSource(prefix + 'text '.repeat(8000))).toBeUndefined();
    }
  });

  it('replaces an opening changed by a reference definition later in the file', async () => {
    const raw = '[Manual][docs].' + tail + '\n\n[docs]: https://example.com';
    const html = renderReadmeMarkdown(raw);
    const article = await streamReadmeOpening(getReadmeOpeningSource(raw), async () => ({ html }));
    if (!article || !('html' in article)) throw new Error('Missing opening');
    await expect(article.remainder).resolves.toEqual({ replace: html });
  });

  it('retains a readable opening and signals an interrupted remainder', async () => {
    const article = await streamReadmeOpening('# Read this', async () => ({ failed: true }));
    if (!article || !('html' in article)) throw new Error('Missing opening');
    await expect(article.remainder).resolves.toEqual({ failed: true });
  });

  it('publishes an R2 opening before EOF and decodes split UTF-8 from one GET', async () => {
    const start = '# Opening\n\nRead the first paragraph.\n\n' + tail.slice(0, 9000);
    const end = '末尾 🐈' + tail;
    const raw = new TextEncoder().encode(start + end);
    const cut = new TextEncoder().encode(start).length + 1;
    const rest = Promise.withResolvers<void>();
    const body = new ReadableStream({ async start(controller) {
      controller.enqueue(raw.subarray(0, cut));
      await rest.promise;
      controller.enqueue(raw.subarray(cut));
      controller.close();
    } });
    const get = vi.fn(async () => ({ size: raw.length, body }));
    const opening = Promise.withResolvers<string>();
    const readme = loadSkillReadmeFromR2({ R2: { get } as never }, {
      slug: 'acme/example', name: 'example', repoOwner: 'acme', repoName: 'example', skillPath: '', sourceType: 'github',
    }, opening.resolve);
    expect(await opening.promise).toContain('Read the first paragraph');
    rest.resolve();
    await expect(readme).resolves.toBe(start + end);
    expect(get).toHaveBeenCalledOnce();
  });

  it('streams a cached opening only at a complete HTML element boundary', async () => {
    const html = '<h1>Guide</h1>\n<p>First.</p>\n' + '<p><em>Text</em></p>\n'.repeat(LONG_README_LENGTH / 10);
    const article = await streamReadmeOpening(undefined, async () => ({ html }));
    expect(article).toMatchObject({ html: '<h1>Guide</h1>\n<p>First.</p>\n' });
    if (!article || !('html' in article)) throw new Error('Missing opening');
    await expect(article.remainder).resolves.toEqual({ append: html.slice(article.html.length) });
  });
});
