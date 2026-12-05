import { describe, expect, it } from 'vitest';
import { LOCALES } from '../src/lib/i18n/config';
import { getLegalDocument, type LegalDocument } from '../src/lib/i18n/legal';

function flattenLegalText(doc: LegalDocument): string {
  const parts: string[] = [doc.title, doc.lastUpdated, doc.lead];
  for (const section of doc.sections) {
    parts.push(section.title);
    if (section.paragraphs) parts.push(...section.paragraphs);
    if (section.items) parts.push(...section.items);
    if (section.subsections) {
      for (const subsection of section.subsections) {
        parts.push(subsection.title);
        if (subsection.paragraphs) parts.push(...subsection.paragraphs);
        if (subsection.items) parts.push(...subsection.items);
      }
    }
  }
  return parts.join('\n');
}

describe('legal disclosures', () => {
  it.each(LOCALES)('discloses storage, caching, distribution, and creator rights in terms for %s', (locale) => {
    const terms = getLegalDocument(locale, 'terms');
    const text = flattenLegalText(terms);

    expect(terms.sections.length).toBe(16);
    expect(text).toContain('D1');
    expect(text).toContain('R2');
    expect(text).toContain('KV');
    expect(text).toContain('ZIP');
    expect(text).toContain('OpenClaw');
    expect(text).toContain('/support');
    expect(text).toContain('/user/skills');
    expect(text).toContain('npx skillscat report');
    expect(text).toContain('SKILL.md');
  });

  it.each(LOCALES)('discloses OnFire support portal and Cloudflare storage in privacy policy for %s', (locale) => {
    const privacy = getLegalDocument(locale, 'privacy');
    const text = flattenLegalText(privacy);

    expect(text).toContain('OnFire');
    expect(text).toContain('D1');
    expect(text).toContain('R2');
    expect(text).toContain('/support');
  });
});
