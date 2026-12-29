import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { add } from '../src/commands/add';
import * as ui from '../src/utils/core/ui';
import { configureRegistry, createWorkspace, resetTestCacheDir, resetTestConfigDir } from './helpers/env';
import { runCommand } from './helpers/output';

const REGISTRY_URL = 'http://localhost:3000/registry';

const SKILL_NO_LICENSE = `---
name: Restricted Skill
description: Proprietary skill example
---
# Restricted Skill
Instructions.
`;

const SKILL_MIT_FRONTMATTER = `---
name: Nested Skill
description: Skill with MIT frontmatter
license: MIT
---
# Nested Skill
Instructions.
`;

const PROPRIETARY_LICENSE = 'CLOSED / PROPRIETARY — NO REUSE WITHOUT WRITTEN PERMISSION';

function mockRegistrySkill(overrides: Record<string, unknown> = {}) {
  const skill = {
    slug: 'jussray/founder-control-room/demo',
    name: 'Demo Skill',
    description: 'Catalog skill',
    owner: 'jussray',
    repo: 'founder-control-room',
    stars: 10,
    updatedAt: Date.now(),
    categories: [],
    content: SKILL_NO_LICENSE,
    githubUrl: 'https://github.com/jussray/founder-control-room',
    skillPath: 'skills/demo',
    visibility: 'public',
    license: 'Proprietary',
    licenseStatus: 'restricted',
    licenseSource: 'abc1234:LICENSE',
    ...overrides,
  };

  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    const path = decodeURIComponent(url.pathname);
    if (path === `/registry/skill/${skill.slug}`) {
      return Response.json(skill);
    }
    if (path === `/api/skills/${encodeURIComponent(skill.slug)}/files` || path === `/api/skills/${skill.slug}/files`) {
      return Response.json({
        folderName: 'demo-skill',
        files: [{ path: 'SKILL.md', content: skill.content }],
      });
    }
    if (path.endsWith('/track-install')) {
      return Response.json({ ok: true });
    }
    return new Response(null, { status: 404 });
  }));

  return skill;
}

function mockGitHubRepo(options: {
  skillContent: string;
  licenseText?: string | null;
  repoLicenseSpdx?: string | null;
  nestedLicensePath?: string;
  nestedLicenseText?: string;
  onSubmit?: () => void;
}) {
  const tree: Array<{ path: string; type: 'blob'; sha: string; mode: string }> = [
    { path: 'SKILL.md', type: 'blob', sha: 'sha-skill', mode: '100644' },
  ];
  const files = new Map<string, string>([['SKILL.md', options.skillContent]]);

  if (options.licenseText !== undefined && options.licenseText !== null) {
    tree.push({ path: 'LICENSE', type: 'blob', sha: 'sha-license', mode: '100644' });
    files.set('LICENSE', options.licenseText);
  }
  if (options.nestedLicensePath && options.nestedLicenseText) {
    tree.push({ path: options.nestedLicensePath, type: 'blob', sha: 'sha-nested-license', mode: '100644' });
    files.set(options.nestedLicensePath, options.nestedLicenseText);
  }

  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.startsWith(`${REGISTRY_URL}/skill/`)) return new Response(null, { status: 404 });
    if (url.startsWith(`${REGISTRY_URL}/repo/`)) return Response.json({ skills: [], total: 0 });
    if (url.endsWith('/api/submit')) {
      options.onSubmit?.();
      return Response.json({ success: true });
    }
    if (url.endsWith('/track-install')) return Response.json({ ok: true });

    if (url === 'https://api.github.com/repos/acme/proprietary') {
      return Response.json({
        default_branch: 'main',
        license: options.repoLicenseSpdx ? { spdx_id: options.repoLicenseSpdx } : null,
      });
    }
    if (url.startsWith('https://api.github.com/repos/acme/proprietary/license')) {
      if (!options.repoLicenseSpdx || options.licenseText === undefined || options.licenseText === null) {
        return new Response(null, { status: 404 });
      }
      return Response.json({
        path: 'LICENSE',
        sha: 'sha-license',
        license: { spdx_id: options.repoLicenseSpdx },
      });
    }
    if (url.includes('/git/trees/main?recursive=1')) {
      return Response.json({ tree, truncated: false });
    }
    if (url.includes('raw.githubusercontent.com/acme/proprietary/main/')) {
      return new Response(null, { status: 404 });
    }
    if (url.includes('/git/blobs/')) {
      const sha = url.split('/git/blobs/')[1];
      const entry = tree.find((item) => item.sha === sha);
      const text = entry ? files.get(entry.path) : undefined;
      if (text !== undefined) {
        return Response.json({ encoding: 'base64', content: Buffer.from(text).toString('base64') });
      }
    }
    if (url.includes('/contents/')) {
      const rawPath = url.split('/contents/')[1].split('?')[0];
      const decoded = decodeURIComponent(rawPath);
      const text = files.get(decoded);
      if (text !== undefined) {
        return Response.json({ type: 'file', encoding: 'base64', content: Buffer.from(text).toString('base64'), sha: 'sha-content' });
      }
    }
    return new Response(null, { status: 404 });
  }));
}

describe('CLI license risk interception', () => {
  beforeEach(async () => {
    createWorkspace('license-risk');
    resetTestConfigDir();
    resetTestCacheDir();
    await configureRegistry(REGISTRY_URL);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('blocks restricted registry skills under --yes unless --accept-license-risk is passed', async () => {
    const skill = mockRegistrySkill();
    const blocked = await runCommand(() => add(skill.slug, { yes: true, agent: ['agents'] }));

    expect(blocked.exitCode).toBe(1);
    expect(blocked.stderr).toContain('License risk detected');
    expect(blocked.stderr).toContain('Installation blocked due to license risk');
    expect(blocked.stdout).toContain('Restricted / Proprietary');
    expect(blocked.stdout).toContain('Proprietary');
    expect(blocked.stdout).toContain('LICENSE');
    expect(blocked.stdout).toContain('--accept-license-risk');
    expect(existsSync(join(process.cwd(), '.agents', skill.name, 'SKILL.md'))).toBe(false);

    const accepted = await runCommand(() => add(skill.slug, {
      yes: true,
      agent: ['agents'],
      acceptLicenseRisk: true,
    }));

    expect(accepted.exitCode).toBeNull();
    expect(accepted.stderr).toContain('License risk detected');
    expect(accepted.stderr).toContain('--accept-license-risk');
    expect(existsSync(join(process.cwd(), '.agents', skill.name, 'SKILL.md'))).toBe(true);
  });

  it.each([
    ['restricted', 'Proprietary', 'Restricted / Proprietary'],
    ['unavailable', null, 'Upstream unavailable'],
  ])('prompts interactively for %s registry skill and cancels on default/no, installs on yes', async (status, label, statusText) => {
    const skill = mockRegistrySkill({ license: label, licenseStatus: status, licenseSource: 'LICENSE' });

    const promptSpy = vi.spyOn(ui, 'prompt').mockResolvedValueOnce('');
    const declined = await runCommand(() => add(skill.slug, { agent: ['agents'] }));

    expect(declined.exitCode).toBeNull();
    expect(declined.stdout).toContain(statusText);
    expect(declined.stdout).toContain('Installation cancelled due to license risk');
    expect(existsSync(join(process.cwd(), '.agents', skill.name, 'SKILL.md'))).toBe(false);

    promptSpy.mockResolvedValueOnce('y').mockResolvedValueOnce('y');
    const confirmed = await runCommand(() => add(skill.slug, { agent: ['agents'] }));

    expect(confirmed.exitCode).toBeNull();
    expect(confirmed.stderr).toContain('Continuing at your own risk');
    expect(existsSync(join(process.cwd(), '.agents', skill.name, 'SKILL.md'))).toBe(true);
  });

  it.each([
    ['unknown', null],
    ['pending', null],
  ])('prints a non-blocking license notice for %s registry skills without blocking installation', async (status, label) => {
    const skill = mockRegistrySkill({ license: label, licenseStatus: status, licenseSource: 'SKILL.md' });
    const result = await runCommand(() => add(skill.slug, { yes: true, agent: ['agents'] }));

    expect(result.exitCode).toBeNull();
    expect(result.stderr).toContain('License notice:');
    expect(result.stderr).not.toContain('Installation blocked due to license risk');
    expect(existsSync(join(process.cwd(), '.agents', skill.name, 'SKILL.md'))).toBe(true);
  });

  it('does not intercept redistributable or private registry skills', async () => {
    const redistributable = mockRegistrySkill({
      slug: 'acme/open/mit-skill',
      name: 'MIT Skill',
      license: 'MIT',
      licenseStatus: 'redistributable',
      licenseSource: 'LICENSE',
    });
    const okResult = await runCommand(() => add(redistributable.slug, { yes: true, agent: ['agents'] }));
    expect(okResult.exitCode).toBeNull();
    expect(okResult.stderr).not.toContain('License risk detected');
    expect(existsSync(join(process.cwd(), '.agents', redistributable.name, 'SKILL.md'))).toBe(true);

    const privateSkill = mockRegistrySkill({
      slug: 'acme/private/internal-skill',
      name: 'Internal Skill',
      visibility: 'private',
      license: null,
      licenseStatus: 'unknown',
    });
    const privateResult = await runCommand(() => add(privateSkill.slug, { yes: true, agent: ['agents'] }));
    expect(privateResult.exitCode).toBeNull();
    expect(privateResult.stderr).not.toContain('License risk detected');
    expect(existsSync(join(process.cwd(), '.agents', privateSkill.name, 'SKILL.md'))).toBe(true);
  });

  it('intercepts direct GitHub installs with proprietary LICENSE even if SKILL.md says MIT, and skips background submit', async () => {
    let submitted = false;
    mockGitHubRepo({
      skillContent: SKILL_MIT_FRONTMATTER,
      licenseText: PROPRIETARY_LICENSE,
      onSubmit: () => { submitted = true; },
    });

    const blocked = await runCommand(() => add('acme/proprietary', { yes: true, agent: ['agents'] }));
    expect(blocked.exitCode).toBe(1);
    expect(blocked.stdout).toContain('Restricted / Proprietary');
    expect(blocked.stdout).toContain('https://github.com/acme/proprietary');
    expect(existsSync(join(process.cwd(), '.agents', 'Nested Skill', 'SKILL.md'))).toBe(false);

    const overridden = await runCommand(() => add('acme/proprietary', {
      yes: true,
      agent: ['agents'],
      acceptLicenseRisk: true,
    }));
    expect(overridden.exitCode).toBeNull();
    expect(existsSync(join(process.cwd(), '.agents', 'Nested Skill', 'SKILL.md'))).toBe(true);
    expect(submitted).toBe(false);
  });

  it('allows direct GitHub installs with verified root Apache-2.0 license without warning', async () => {
    mockGitHubRepo({
      skillContent: SKILL_NO_LICENSE,
      licenseText: [
        'Apache License',
        'Version 2.0, January 2004',
        'http://www.apache.org/licenses/',
        '',
        'TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION',
        '1. Definitions. "License" shall mean the terms and conditions for use, reproduction, and distribution as defined by Sections 1 through 9 of this document.',
      ].join('\n'),
      repoLicenseSpdx: 'Apache-2.0',
    });

    const result = await runCommand(() => add('acme/proprietary', { yes: true, agent: ['agents'] }));
    expect(result.exitCode).toBeNull();
    expect(result.stderr).not.toContain('License risk detected');
    expect(existsSync(join(process.cwd(), '.agents', 'Restricted Skill', 'SKILL.md'))).toBe(true);
  });

  it('ignores non-license code/doc files when primary LICENSE is Apache-2.0', async () => {
    mockGitHubRepo({
      skillContent: SKILL_NO_LICENSE,
      licenseText: [
        'Apache License',
        'Version 2.0, January 2004',
        'http://www.apache.org/licenses/',
        '',
        'TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION',
        '2. Grant of Copyright License.',
        '3. Grant of Patent License.',
        '7. Disclaimer of Warranty.',
        '8. Limitation of Liability.',
        'END OF TERMS AND CONDITIONS',
      ].join('\n'),
      repoLicenseSpdx: 'Apache-2.0',
      nestedLicensePath: 'src/license.ts',
      nestedLicenseText: 'export const check = "no redistribution";',
    });

    const allowed = await runCommand(() => add('acme/proprietary', { yes: true, agent: ['agents'] }));
    expect(allowed.exitCode).toBeNull();
    expect(allowed.stderr).not.toContain('License risk detected');
  });

  it('warns without blocking for open-core sibling root LICENSE-COMMERCIAL when primary LICENSE is Apache-2.0, while still blocking skill-scoped LICENSE-COMMERCIAL', async () => {
    const apacheFullText = [
      'Apache License',
      'Version 2.0, January 2004',
      'http://www.apache.org/licenses/',
      '',
      'TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION',
      '2. Grant of Copyright License.',
      '3. Grant of Patent License.',
      '7. Disclaimer of Warranty.',
      '8. Limitation of Liability.',
      'END OF TERMS AND CONDITIONS',
    ].join('\n');

    mockGitHubRepo({
      skillContent: SKILL_NO_LICENSE,
      licenseText: apacheFullText,
      repoLicenseSpdx: 'Apache-2.0',
      nestedLicensePath: 'LICENSE-COMMERCIAL',
      nestedLicenseText: 'Custom commercial terms apply to this package.',
    });

    const openCoreAllowed = await runCommand(() => add('acme/proprietary', { yes: true, agent: ['agents'] }));
    expect(openCoreAllowed.exitCode).toBeNull();
    expect(openCoreAllowed.stderr).toContain('License notice:');
    expect(openCoreAllowed.stderr).not.toContain('Installation blocked due to license risk');

    // A repository without an open-source root license is still blocked by LICENSE-COMMERCIAL
    resetTestCacheDir();
    mockGitHubRepo({
      skillContent: SKILL_NO_LICENSE,
      licenseText: null,
      repoLicenseSpdx: null,
      nestedLicensePath: 'LICENSE-COMMERCIAL',
      nestedLicenseText: 'Custom commercial terms apply to this package.',
    });

    const standaloneCommercialBlocked = await runCommand(() => add('acme/proprietary', { yes: true, agent: ['agents'] }));
    expect(standaloneCommercialBlocked.exitCode).toBe(1);
    expect(standaloneCommercialBlocked.stderr).toContain('License risk detected');
  });

  it('warns without blocking when a public registry skill omits licenseStatus and has no SKILL.md license declaration', async () => {
    const skill = mockRegistrySkill({
      slug: 'acme/unverified-public',
      visibility: 'public',
      licenseStatus: undefined,
      license: null,
      content: SKILL_NO_LICENSE,
    });

    const result = await runCommand(() => add(skill.slug, { yes: true, agent: ['agents'] }));
    expect(result.exitCode).toBeNull();
    expect(result.stderr).toContain('License notice:');
    expect(existsSync(join(process.cwd(), '.agents', skill.name, 'SKILL.md'))).toBe(true);
  });
});
