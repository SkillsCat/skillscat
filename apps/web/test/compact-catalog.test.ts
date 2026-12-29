import { describe, expect, it } from 'vitest';
import { CATEGORY_SECTIONS } from '$lib/constants/categories';
import { LOCALES } from '$lib/i18n/config';
import { formatMessage, getMessages } from '$lib/i18n/messages';
import { getOrgVisibilityCopy } from '$lib/i18n/org-visibility';
import { getSettingsCopy } from '$lib/i18n/settings';
import { categoryGuide } from '$lib/seo/category-guide';

describe.each(LOCALES)('compact catalog and organization labels (%s)', (locale) => {
  const messages = getMessages(locale);

  it('keeps the formatted catalog count and distinct audience labels', () => {
    const count = new Intl.NumberFormat(locale).format(12345);
    expect(formatMessage(messages.home.compactCount, { count })).toContain(count);
    expect(messages.home.compactTitle.trim()).toBeTruthy();
    expect(getSettingsCopy(locale).orgMembers.inviteShort.trim()).toBeTruthy();
    const { privateRoster, publicRoster } = getOrgVisibilityCopy(locale);
    expect(privateRoster.trim()).toBeTruthy();
    expect(publicRoster.trim()).toBeTruthy();
    expect(privateRoster).not.toBe(publicRoster);
  });

  it('provides local guidance and sibling links for every predefined category', () => {
    expect(messages.categories.guideTitle.trim()).toBeTruthy();
    expect(messages.categories.related.trim()).toBeTruthy();
    for (const { categories } of CATEGORY_SECTIONS) {
      for (const { slug } of categories) {
        const { text, related } = categoryGuide(slug, locale);
        expect(text?.trim(), slug).toBeTruthy();
        if (locale !== 'en') expect(text, slug).not.toEqual(categoryGuide(slug, 'en').text);
        const siblings = categories.filter((category) => category.slug !== slug);
        expect(related).toEqual(siblings.slice(0, 4));
      }
    }
    expect(categoryGuide('unknown-category', locale)).toEqual({ text: undefined, related: [] });
  });
});
