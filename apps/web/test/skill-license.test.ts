import { describe, expect, it, vi } from 'vitest';
import { assessLicenseFile, assessUploadLicense, isLicenseFile } from '../src/lib/server/skill/license';
import { GithubLicenseReader } from '../workers/shared/github-license';
import { githubFetch } from '../workers/shared/utils/github';
import type { GitHubTreeItem } from '../workers/shared/types';

vi.mock('../workers/shared/utils/github', async (original) => ({
  ...await original<typeof import('../workers/shared/utils/github')>(), githubFetch: vi.fn(),
}));

const frontmatter = (license: string) => '---\nname: example\nlicense: ' + license + '\n---\nInstructions';
const proprietary = 'CLOSED / PROPRIETARY — NO REUSE WITHOUT WRITTEN PERMISSION';
const file = (path: string, content: string) => ({ path, content });
const blob = (path: string, sha: string): GitHubTreeItem => ({ path, sha, mode: '100644', type: 'blob', size: 100 });
const githubFile = (content: string) => ({ encoding: 'base64', size: content.length, content: btoa(content) });
const rootLicense = { ...githubFile('SPDX-License-Identifier: MIT'), path: 'LICENSE', sha: 'root', license: { spdx_id: 'MIT' } };

describe('license evidence for public discovery', () => {
  it.each([
    ['MIT', 'redistributable'], ['MIT license', 'redistributable'], ['Apache 2.0', 'redistributable'],
    ['Unlicense', 'redistributable'], ['"Apache-2.0" # note', 'redistributable'],
    ['UNLICENSED', 'restricted'], ['LicenseRef-Proprietary', 'restricted'], ['CC-BY-NC-4.0', 'restricted'],
    ['Commercial', 'restricted'], ['Enterprise', 'restricted'], ['BUSL-1.1', 'unknown'],
    ['SSPL-1.0', 'unknown'], ['Elastic-2.0', 'unknown'], ['FSL-1.1-MIT', 'unknown'],
    ['PolyForm-Shield-1.0.0', 'unknown'], ['PolyForm-Small-Business-1.0.0', 'unknown'],
    ['PolyForm-Noncommercial-1.0.0', 'restricted'], ['PolyForm-Strict-1.0.0', 'restricted'],
    ['Commons-Clause', 'restricted'], ['All rights reserved', 'restricted'],
    ['BSL-1.0', 'redistributable'],
    ['MIT except for marketplaces', 'unknown'], ['NOASSERTION', 'unknown'], ['MIT OR LicenseRef-Custom', 'unknown'],
    ['(MIT OR Apache-2.0) AND BSD-2-Clause', 'redistributable'], ['MIT AND OR MIT', 'unknown'],
    ['(MIT OR Apache-2.0', 'unknown'], ['MIT WITH LicenseRef-Terms', 'unknown'],
    ['[MIT, Proprietary]', 'unknown'], ['null', 'unknown'],
  ])('classifies the full frontmatter declaration %s', (declaration, status) => {
    expect(assessUploadLicense(frontmatter(declaration), [])).toMatchObject({ status, source: 'SKILL.md' });
  });

  it('requires affirmative evidence and honors conflicting bundled terms', () => {
    expect(assessUploadLicense('# Instructions', []).status).toBe('unknown');
    expect(assessUploadLicense('# Instructions', [file('vendor/LICENSE', 'MIT')]).status).toBe('unknown');
    expect(assessUploadLicense(frontmatter('MIT'), [file('vendor/LICENSE.txt', proprietary)]))
      .toMatchObject({ status: 'restricted', source: 'vendor/LICENSE.txt' });
    expect(assessUploadLicense('# Instructions', [], 'MIT-0')).toMatchObject({ status: 'redistributable', label: 'MIT-0' });
    expect(assessUploadLicense(frontmatter('Private'), [], 'MIT-0').status).toBe('restricted');
    expect(assessLicenseFile(proprietary, 'LICENSE', 'MIT').status).toBe('restricted');
    expect(assessLicenseFile(null, 'LICENSE', 'MIT').status).toBe('unknown');
  });

  it('resolves local references and holds malformed or ambiguous declarations', () => {
    expect(assessUploadLicense(frontmatter('See LICENSE.txt'), [file('LICENSE.txt', 'MIT')])).toMatchObject({
      label: 'MIT', status: 'redistributable', source: 'LICENSE.txt',
    });
    expect(assessUploadLicense(frontmatter('Complete terms in LICENSE.txt'), [file('LICENSE.txt', 'Apache-2.0')])).toMatchObject({
      label: 'Apache-2.0', status: 'redistributable', source: 'LICENSE.txt',
    });
    expect(assessUploadLicense(frontmatter('See LICENSE.txt'), [file('LICENSE', 'MIT')]).status).toBe('unknown');
    for (const yaml of ['license: MIT\nlicense: Proprietary', 'license: "MIT', '<<: {license: proprietary}']) {
      expect(assessUploadLicense(`---\n${yaml}\n---\n`, [file('LICENSE', 'MIT')]).status).toBe('unknown');
    }
    expect(assessUploadLicense('---\n' + 'description: '.padEnd(17000, 'x') + '\nlicense: private\n---\n', [file('LICENSE', 'MIT')]).status).toBe('unknown');
  });

  it('verifies root and parent notices at the indexed revision without borrowing a different file from the bundle', async () => {
    const fetch = vi.mocked(githubFetch);
    fetch.mockReset().mockImplementation(async url => {
      if (url.endsWith('/license?ref=abcdef')) return rootLicense;
      if (url.endsWith('/git/blobs/parent')) return githubFile('Proprietary');
      throw new Error('Unexpected request ' + url);
    });
    const reader = new GithubLicenseReader('o', 'r', {});
    const tree = { sha: 'abcdef', truncated: false, tree: [
      blob('LICENSE', 'root'), blob('packs/LICENSE', 'parent'),
      blob('packs/tool/SKILL.md', 'skill'), blob('packs/other/LICENSE', 'sibling'),
    ] };
    const indexed = { markdown: frontmatter('MIT'), tree, contents: new Map([['packs/LICENSE', 'MIT']]) };
    expect(await reader.review('abcdef', 'packs/tool', indexed)).toMatchObject({ status: 'restricted', source: 'packs/LICENSE' });
    expect(await reader.review('abcdef', 'packs/tool', indexed)).toMatchObject({ status: 'restricted' });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(await reader.review('abcdef', 'packs/tool', { ...indexed, tree: { ...tree, truncated: true } })).toMatchObject({ status: 'unknown' });
    const mismatched = { ...tree, tree: tree.tree.filter(entry => entry.path !== 'LICENSE') };
    expect(await reader.review('abcdef', 'packs/tool', { ...indexed, tree: mismatched })).toMatchObject({ source: 'license_revision_mismatch' });
  });

  it('isolates siblings, permits a verified local copy and holds uninspected notices', async () => {
    vi.mocked(githubFetch).mockReset().mockResolvedValue(rootLicense);
    const reader = new GithubLicenseReader('o', 'r', {});
    const entries = [blob('LICENSE', 'root'), blob('tool/SKILL.md', 'md'), blob('tool/LICENSE.txt', 'root'), blob('other/LICENSE', 'restricted')];
    const review = (tree: GitHubTreeItem[]) => reader.review('head', 'tool', {
      tree: { sha: 'head', tree, truncated: false }, markdown: frontmatter('LICENSE.txt'), contents: new Map(),
    });
    expect(await review(entries)).toMatchObject({ status: 'redistributable', label: 'MIT', source: 'tool/LICENSE.txt' });
    expect(await review(entries.filter(entry => entry.path !== 'tool/SKILL.md'))).toMatchObject({ status: 'unavailable', source: 'missing_skill' });
    expect(await review([...entries, { ...blob('tool/COPYING', 'link'), mode: '120000' }])).toMatchObject({ status: 'unknown' });
    expect(await review([...entries, ...Array.from({ length: 5 }, (_, i) => blob('tool/LICENSE.' + i, String(i)))])).toMatchObject({ status: 'unknown' });
  });

  it('recognizes standard full-text licenses without GitHub SPDX metadata and excludes code/doc files from isLicenseFile', () => {
    const markdownMit = `# MIT License

Copyright (c) 2026 Example

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:
The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.
THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`;
    expect(assessLicenseFile(markdownMit, 'LICENSE.md')).toMatchObject({ status: 'redistributable', label: 'MIT' });

    const apacheText = `Apache License
Version 2.0, January 2004
http://www.apache.org/licenses/

TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION
2. Grant of Copyright License. Subject to the terms and conditions...
3. Grant of Patent License. Subject to the terms and conditions...
7. Disclaimer of Warranty. Unless required by applicable law...
8. Limitation of Liability. In no event and under no legal theory...
END OF TERMS AND CONDITIONS`;
    expect(assessUploadLicense('# Tool', [file('LICENSE', apacheText)])).toMatchObject({
      status: 'redistributable',
      label: 'Apache-2.0',
    });

    const iscText = `ISC License

Copyright (c) 2026 Example

Permission to use, copy, modify, and/or distribute this software for any purpose with or without fee is hereby granted, provided that the above copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.`;
    expect(assessLicenseFile(iscText, 'LICENSE')).toMatchObject({ status: 'redistributable', label: 'ISC' });

    expect(isLicenseFile('LICENSE')).toBe(true);
    expect(isLicenseFile('LICENSE.txt')).toBe(true);
    expect(isLicenseFile('LICENSE-APACHE')).toBe(true);
    expect(isLicenseFile('LICENSE-ENTERPRISE')).toBe(true);
    expect(isLicenseFile('COPYING.LESSER')).toBe(true);
    expect(isLicenseFile('src/license.ts')).toBe(false);
    expect(isLicenseFile('licenses.json')).toBe(false);
    expect(isLicenseFile('LICENSE-3rdparty.csv')).toBe(false);
    expect(isLicenseFile('LICENSE-FAQ.md')).toBe(false);
    expect(isLicenseFile('LICENSE-PENDING.md')).toBe(false);
    expect(isLicenseFile('LICENSE_STATUS.md')).toBe(false);
    expect(isLicenseFile('scripts/license-check.py')).toBe(false);
    expect(isLicenseFile('docs/license-guide.md')).toBe(false);
    expect(isLicenseFile('copying-files.md')).toBe(false);

    // Explicit commercial, private authorization, standalone All Rights Reserved, and Chinese restrictions
    expect(assessLicenseFile('A commercial license is required to use this package.', 'LICENSE')).toMatchObject({ status: 'restricted' });
    expect(assessLicenseFile('Contact sales@example.com for a commercial license.', 'LICENSE')).toMatchObject({ status: 'restricted' });
    expect(assessLicenseFile('You may not distribute or reuse this software without prior written authorization.', 'LICENSE')).toMatchObject({ status: 'restricted' });
    expect(assessLicenseFile('Enterprise terms.', 'LICENSE-ENTERPRISE')).toMatchObject({ status: 'restricted' });
    expect(assessLicenseFile('Copyright (c) 2026 Acme Corp.\nAll rights reserved.', 'LICENSE')).toMatchObject({ status: 'restricted', label: 'All Rights Reserved' });
    expect(assessLicenseFile('本技能禁止再分发，如需商用需要商业授权。', 'LICENSE')).toMatchObject({ status: 'restricted' });
    expect(assessLicenseFile('版权所有，未经书面授权不得使用或传播。', 'LICENSE')).toMatchObject({ status: 'restricted' });

    // Standard BSD-3-Clause with "All rights reserved" and endorsement clause must remain redistributable
    const bsd3Text = `BSD 3-Clause License

Copyright (c) 2026 Example. All rights reserved.

Redistribution and use in source and binary forms, with or without modification, are permitted provided that the following conditions are met:

1. Redistributions of source code must retain the above copyright notice, this list of conditions and the following disclaimer.
2. Redistributions in binary form must reproduce the above copyright notice, this list of conditions and the following disclaimer in the documentation and/or other materials provided with the distribution.
3. Neither the name of the copyright holder nor the names of its contributors may be used to endorse or promote products derived from this software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.`;
    expect(assessLicenseFile(bsd3Text, 'LICENSE', 'BSD-3-Clause')).toMatchObject({ status: 'redistributable', label: 'BSD-3-Clause' });

    // MIT (requires attribution) must never be refined into MIT-0 (no attribution)
    expect(assessLicenseFile(markdownMit, 'LICENSE', 'MIT-0')).toMatchObject({ status: 'unknown' });

    // BSD with an extra custom clause inserted between clause 2 and disclaimer must not pass
    const bsdWithExtraClause = `BSD 2-Clause License

Copyright (c) 2026 Example

Redistribution and use in source and binary forms, with or without modification, are permitted provided that the following conditions are met:

1. Redistributions of source code must retain the above copyright notice, this list of conditions and the following disclaimer.
2. Redistributions in binary form must reproduce the above copyright notice, this list of conditions and the following disclaimer in the documentation and/or other materials provided with the distribution.
3. All advertising materials mentioning features or use of this software must display the following acknowledgement: This product includes software developed by Example.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.`;
    expect(assessLicenseFile(bsdWithExtraClause, 'LICENSE')).toMatchObject({ status: 'unknown' });

    // Source-available licenses that grant free copying/redistribution (ELv2, BUSL-1.1, PolyForm Shield,
    // and Apache/GPL with SaaS or open-core directory carve-outs) resolve to 'unknown' (discoverable).
    const elv2 = `Elastic License 2.0 (ELv2)
The licensor grants you a non-exclusive, royalty-free, worldwide, non-sublicensable, non-transferable license to use, copy, distribute, make available, and prepare derivative works of the software.
You may not provide the software to third parties as a hosted or managed service.`;
    expect(assessLicenseFile(elv2, 'LICENSE')).toMatchObject({ status: 'unknown' });

    const busl11 = `Business Source License 1.1
The Licensor hereby grants You the right to copy, modify, create derivative works, redistribute, and make non-production use of the Licensed Work.
If your use does not comply with the requirements, you must purchase a commercial license from the Licensor.`;
    expect(assessLicenseFile(busl11, 'LICENSE')).toMatchObject({ status: 'unknown' });

    const apacheSaasAddendum = `FastGPT Open Source License
Copyright (c) 2026 Example. All rights reserved.
The project is licensed under the Apache License 2.0, with the following additional conditions:
Multi-tenant SaaS service: you must contact the producer to obtain a commercial license.
Please contact hello@example.com by email to inquire about licensing matters.`;
    expect(assessLicenseFile(apacheSaasAddendum, 'LICENSE', 'Apache-2.0')).toMatchObject({ status: 'unknown', label: null });

    const gplWithSubdirBuslNote = `Except where a file states otherwise, this repository is licensed under the GNU General Public License v3.0 or later.
The server directories each contain their own LICENSE file with the Business Source License 1.1, which requires a commercial license for production use.`;
    expect(assessLicenseFile(gplWithSubdirBuslNote, 'LICENSE')).toMatchObject({ status: 'unknown' });
  });

  it('does not block open-core repositories where LICENSE/LICENSE-MIT coexists with LICENSE-ENTERPRISE', async () => {
    const fetch = vi.mocked(githubFetch);
    const enterpriseText = 'Enterprise License: requires a separate written commercial license. You may not redistribute the Enterprise Software.';
    const mitText = 'SPDX-License-Identifier: MIT';

    // Case 1: GitHub /license returns primary Apache-2.0 LICENSE alongside root LICENSE-ENTERPRISE
    fetch.mockReset().mockImplementation(async (url) => {
      if (url.endsWith('/license?ref=head')) {
        return { ...githubFile('SPDX-License-Identifier: Apache-2.0'), path: 'LICENSE', sha: 'apache', license: { spdx_id: 'Apache-2.0' } };
      }
      if (url.endsWith('/git/blobs/ee')) return githubFile(enterpriseText);
      if (url.endsWith('/git/blobs/local-mit')) return githubFile(mitText);
      throw new Error('Unexpected ' + url);
    });
    const reader = new GithubLicenseReader('org', 'opencore', {});
    const tree = {
      sha: 'head',
      truncated: false,
      tree: [
        blob('LICENSE', 'apache'),
        blob('LICENSE-ENTERPRISE', 'ee'),
        blob('.agents/skills/plain/SKILL.md', 'md1'),
        blob('.agents/skills/local/SKILL.md', 'md2'),
        blob('.agents/skills/local/LICENSE.txt', 'local-mit'),
        blob('enterprise/skills/pro/SKILL.md', 'md3'),
      ],
    };
    expect(await reader.review('head', '.agents/skills/plain', {
      tree, markdown: '# Plain skill', contents: new Map(),
    })).toMatchObject({ status: 'unknown', source: 'LICENSE-ENTERPRISE' });
    expect(await reader.review('head', '.agents/skills/local', {
      tree, markdown: '# Local MIT skill', contents: new Map([['LICENSE.txt', mitText]]),
    })).toMatchObject({ status: 'redistributable', label: 'MIT', source: '.agents/skills/local/LICENSE.txt' });
    expect(await reader.review('head', 'enterprise/skills/pro', {
      tree, markdown: '# Enterprise skill', contents: new Map(),
    })).toMatchObject({ status: 'restricted', source: 'LICENSE-ENTERPRISE' });

    // Case 2: Root SKILL.md is not poisoned by a nested sibling skill's proprietary LICENSE
    const multiSkillTree = {
      sha: 'head',
      truncated: false,
      tree: [
        blob('LICENSE', 'apache'),
        blob('SKILL.md', 'root-md'),
        blob('skills/pro/SKILL.md', 'pro-md'),
        blob('skills/pro/LICENSE', 'ee'),
      ],
    };
    expect(await reader.review('head', '', {
      tree: multiSkillTree, markdown: '# Root skill', contents: new Map(),
    })).toMatchObject({ status: 'redistributable', label: 'Apache-2.0', source: 'LICENSE' });
  });
});
