import type { ReadmeContent, ReadmeRemainder } from '$lib/types';
import { LONG_README_LENGTH, README_OPENING_LIMIT } from '$lib/markdown/readme-opening';
import { renderReadmeMarkdown } from '$lib/server/text/markdown';

type CompleteReadme = { html: string } | { failed: true } | null;

// A cached article may have no source preview. Split only complete text-only
// top-level elements; everything else goes through the normal whole-HTML path.
function cachedOpening(html: string): string {
  if (html.length < LONG_README_LENGTH) return '';
  const sample = html.slice(0, README_OPENING_LIMIT);
  return /^(?:<(h[1-6]|p)>[^<>]*<\/\1>\n?)+/.exec(sample)?.[0] ?? '';
}

export function streamReadmeOpening(
  openingSource: string | undefined,
  load: (onOpening: (markdown: string) => void) => Promise<CompleteReadme>
): Promise<ReadmeContent> {
  const first = Promise.withResolvers<ReadmeContent>();
  let published = false;
  const complete = Promise.resolve().then(() => load(publishMarkdown));

  function publish(html: string) {
    if (!html || published) return;
    published = true;
    const remainder = complete.then((result): ReadmeRemainder => {
      if (!result || 'failed' in result) return { failed: true };
      // A concurrent content change or a document-wide Markdown construct
      // can change how the opening renders. The complete article wins.
      return result.html.startsWith(html)
        ? { append: result.html.slice(html.length) }
        : { replace: result.html };
    }, (): ReadmeRemainder => ({ failed: true }));
    first.resolve({ html, remainder });
  }

  function publishMarkdown(markdown: string) {
    if (published) return;
    try {
      publish(renderReadmeMarkdown(markdown));
    } catch {
      // A partial document is optional. The complete renderer handles errors.
    }
  }

  if (openingSource) publishMarkdown(openingSource);
  void complete.then((result) => {
    if (!published && result && 'html' in result) publish(cachedOpening(result.html));
    first.resolve(result);
  }, first.reject);
  return first.promise;
}
