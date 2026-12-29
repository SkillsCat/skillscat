import { isMap, isScalar, parseDocument } from 'yaml';
import type { SkillLicenseStatus } from '../../types';

export interface LicenseAssessment {
  status: SkillLicenseStatus;
  label: string | null;
  source: string;
}

export const HIDDEN_LICENSE_STATUSES = ['restricted', 'unavailable'] as const;

export function isHiddenLicenseStatus(status: SkillLicenseStatus | string | null | undefined): boolean {
  return status === 'restricted' || status === 'unavailable';
}

export function isDiscoverableLicenseStatus(status: SkillLicenseStatus | string | null | undefined): boolean {
  return !isHiddenLicenseStatus(status);
}

export function discoverableLicenseStatusSql(alias = ''): string {
  const prefix = alias ? `${alias}.` : '';
  return `${prefix}license_status NOT IN ('restricted', 'unavailable')`;
}

export function hiddenLicenseStatusSql(alias = ''): string {
  const prefix = alias ? `${alias}.` : '';
  return `${prefix}license_status IN ('restricted', 'unavailable')`;
}

// These exact identifiers qualify as recognized open-source redistributable licenses.
const LICENSE_IDS = new Map([
  '0BSD', 'AFL-3.0', 'AGPL-3.0', 'AGPL-3.0-only', 'AGPL-3.0-or-later',
  'Apache-2.0', 'Artistic-2.0', 'BSD-2-Clause', 'BSD-3-Clause', 'BSL-1.0',
  'CC0-1.0', 'CC-BY-4.0', 'CC-BY-SA-4.0', 'ECL-2.0', 'EPL-1.0', 'EPL-2.0',
  'EUPL-1.2', 'GPL-2.0', 'GPL-2.0-only', 'GPL-2.0-or-later',
  'GPL-3.0', 'GPL-3.0-only', 'GPL-3.0-or-later', 'ISC',
  'LGPL-2.0-only', 'LGPL-2.0-or-later', 'LGPL-2.1', 'LGPL-2.1-only',
  'LGPL-2.1-or-later', 'LGPL-3.0', 'LGPL-3.0-only', 'LGPL-3.0-or-later',
  'MIT', 'MIT-0', 'MPL-2.0', 'NCSA', 'OFL-1.1', 'PostgreSQL', 'Unlicense',
  'UPL-1.0', 'WTFPL', 'Zlib',
].map(id => [id.toLowerCase(), id]));

const LICENSE_ALIASES = new Map<string, string>([
  ['mit license', 'MIT'],
  ['the mit license', 'MIT'],
  ['apache 2.0', 'Apache-2.0'],
  ['apache-2', 'Apache-2.0'],
  ['apache license 2.0', 'Apache-2.0'],
  ['apache license, version 2.0', 'Apache-2.0'],
  ['bsd 2-clause', 'BSD-2-Clause'],
  ['bsd 2-clause license', 'BSD-2-Clause'],
  ['bsd 3-clause', 'BSD-3-Clause'],
  ['bsd 3-clause license', 'BSD-3-Clause'],
  ['isc license', 'ISC'],
  ['gplv2', 'GPL-2.0'],
  ['gpl 2.0', 'GPL-2.0'],
  ['gplv3', 'GPL-3.0'],
  ['gpl 3.0', 'GPL-3.0'],
  ['the unlicense', 'Unlicense'],
  ['cc0', 'CC0-1.0'],
  ['cc0 1.0', 'CC0-1.0'],
]);

export const LICENSE_TEXT_LIMIT = 65_536;
const FRONTMATTER_LIMIT = 16_384;
// Source-available licenses that permit free copying and redistribution while only
// restricting competing SaaS/managed offerings or large production deployments
// (e.g. Elastic-2.0, BUSL-1.1, FSL, SSPL, PolyForm-Shield/Small-Business) resolve
// to 'unknown' (discoverable) rather than 'restricted'.
const RESTRICTIVE_DECLARATION_PATTERN = /^(?:LicenseRef-)?(?:proprietary|private|unlicensed|commercial(?:[- ]only)?|enterprise(?:[- ]only)?|closed[- ]source|non[- ]commercial)\b|^LicenseRef-[^\s]*(?:proprietary|commercial|enterprise|private|non[- ]?commercial|internal|restricted)\b|^all rights reserved\b|^CC-BY-NC(?:-|$)|^(?:PolyForm-(?:Noncommercial|Strict|Internal-Use)|Commons-Clause)(?:[-.\d]|$)/i;
const UNCONDITIONAL_RESTRICTIVE_TERMS = new RegExp([
  // Explicit prohibition on redistribution, resale, or commercial use
  String.raw`\b(?:no redistribution|not for redistribution|redistribution (?:is )?(?:strictly )?(?:prohibited|forbidden|not (?:permitted|allowed))|do not (?:redistribute|republish|resell)|may not (?:be )?(?:[a-z]+,\s*)*(?:redistributed|republished)|does not grant any right to redistribute|commercial use (?:is )?(?:prohibited|forbidden|not (?:permitted|allowed)))`,
  // Private / written authorization required for use or redistribution (avoids BSD-3 endorsement clause)
  String.raw`\b(?:no (?:use|copying|reproduction|distribution|redistribution|reuse)|(?:not|never|prohibit(?:ed)?|forbid(?:den)?|may not|cannot|must not)\b[^.\n]{0,80}\b(?:copy|modify|distribute|redistribute|reproduce|share|sublicense|resell|reuse)\b[^.\n]{0,80}) without (?:the )?(?:(?:prior|express|explicit)\s+)*written (?:permission|consent|authorization|approval|agreement)\b`,
  // Explicit no-license / proprietary software notice
  String.raw`\b(?:proprietary software\s*[—–-]\s*not open source|no licen[cs]e to use,\s*copy,\s*modify)\b`,
  // Personal / internal / non-commercial / evaluation-only restrictions
  String.raw`\b(?:for (?:personal|internal|non-commercial|evaluation|educational) use only|non-commercial use only|internal use only|solely for (?:your )?internal (?:operations|use))\b`,
  // Named non-commercial / non-redistributable licenses
  String.raw`\b(?:commons clause|polyform (?:noncommercial|strict|internal use) license|creative commons attribution-noncommercial|cc[- ]by[- ]nc(?:[- ](?:sa|nd))?(?:[- ]\d\.\d)?)\b`,
  // Chinese unconditional restrictive terms
  String.raw`(?:禁止|不得|严禁|不允许)(?:任何形式的)?(?:再分发|二次分发|分发|转载|商用|商业使用)`,
  String.raw`(?:仅限|仅供)(?:个人|内部|非商业|非商用|学习|评估)(?:使用|用途)`,
  String.raw`(?:闭源|专有)(?:软件)?(?:许可证|协议|授权)`,
  String.raw`(?:保留所有权利|版权所有)[，,。.\s]{0,6}(?:未经(?:书面)?(?:许可|授权)(?:不得|禁止))`,
].join('|'), 'i');
const CONDITIONAL_COMMERCIAL_TERMS = new RegExp([
  // Commercial / enterprise / private license requirement (only blocks when the file
  // does not contain an affirmative open-source or redistribution grant)
  String.raw`\b(?:(?:requires?|require|needs?|subject to|(?:must|shall) (?:obtain|purchase)) (?:a )?(?:(?:separate|paid|valid|written)\s+)*(?:commercial|enterprise|private|written) licen[cs]e|(?:commercial|enterprise|private) licen[cs]e (?:is )?(?:required|needed|necessary|mandatory|must be obtained)|(?:separate|paid) commercial licen[cs]e|custom commercial terms|commercial terms apply|licen[cs]ed separately|(?:contact|reach out to|email|inquire with)\b(?:[^.\n]|\.(?=\w)){0,60}\b(?:for|to obtain|to inquire about|regarding) (?:a )?(?:(?:commercial|enterprise|private|paid)\s+)?licen[cs](?:e|ing))\b`,
  String.raw`(?:需要|须获得|必须获得|请联系[^，。\n]{0,20}(?:获取|购买))(?:单独的?)?(?:商业授权|商用授权|企业授权|书面授权|书面许可|私下授权|付费授权)`,
].join('|'), 'i');
export const RESTRICTIVE_FILENAME_PATTERN = /(?:^|\/)(?:licen[cs]es?|copying)[._-](?:proprietary|commercial|enterprise|private|closed[-_]?source)(?:\.[^/]+)?$/i;
const ENTERPRISE_ONLY_SKILL_PATH_PATTERN = /^(?:ee|enterprise|commercial|proprietary)(?:\/|$)/i;
const PERMISSIVE_GRANT_PHRASE = /\b(?:permission is hereby granted|redistribution and use\b[^.\n]{0,60}\bare permitted|hereby grant|grant of copyright license|free and unencumbered|permission to use,\s*copy,\s*modify|public domain)\b/i;
const AFFIRMATIVE_REDISTRIBUTION_OR_OSS_GRANT = new RegExp([
  PERMISSIVE_GRANT_PHRASE.source,
  String.raw`\b(?:licensed under|based on|follow(?:s)?|governed by|available under) (?:the )?(?:Apache License(?:,?\s*Version\s*2\.0|\s*2\.0)?|MIT License|GNU (?:Affero |Lesser )?General Public License|Mozilla Public License|BSD (?:[23]-Clause )?License|ISC License)\b`,
  String.raw`\bgrants? you (?:a |an )?(?:[^.\n]{0,120}\b)?(?:right|licen[cs]e)\b[^.\n]{0,120}\b(?:distribute|redistribute)\b`,
].join('|'), 'i');
// Match the complete standard grant and disclaimer. A title or a few opening
// words also occur in licenses that add restrictions later in the document.
const MIT_BODY = `Permission is hereby granted, free of charge, to any person obtaining a copy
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
SOFTWARE.`.replace(/\s+/g, ' ');

export function unknownLicense(source: string, label: string | null = null): LicenseAssessment {
  return { status: 'unknown', source, label };
}

export function unavailableLicense(source: string, label: string | null = null): LicenseAssessment {
  return { status: 'unavailable', source, label };
}

function knownSpdxExpression(label: string): boolean {
  if (label.length > 128 || !/\b(?:AND|OR)\b/.test(label)) return false;
  let depth = 0;
  let expectLicense = true;
  for (const token of label.match(/[^\s()]+|[()]/g) ?? []) {
    if (expectLicense) {
      if (token === '(') depth++;
      else if (LICENSE_IDS.has(token.toLowerCase())) expectLicense = false;
      else return false;
    } else if (token === ')' && depth > 0) {
      depth--;
    } else if (token === 'AND' || token === 'OR') {
      expectLicense = true;
    } else {
      return false;
    }
  }
  return depth === 0 && !expectLicense;
}

export function assessLicenseDeclaration(value: string, source: string): LicenseAssessment {
  const label = value.trim();
  const lower = label.toLowerCase();
  const known = LICENSE_IDS.get(lower) ?? LICENSE_ALIASES.get(lower);
  if (known) return { status: 'redistributable', label: known, source };
  if (knownSpdxExpression(label)) return { status: 'redistributable', label, source };
  const restricted = RESTRICTIVE_DECLARATION_PATTERN.test(label)
    || UNCONDITIONAL_RESTRICTIVE_TERMS.test(label)
    || (CONDITIONAL_COMMERCIAL_TERMS.test(label) && !AFFIRMATIVE_REDISTRIBUTION_OR_OSS_GRANT.test(label));
  return { status: restricted ? 'restricted' : 'unknown', label: label.slice(0, 128) || null, source };
}

const NON_LICENSE_EXTENSIONS = /\.(?:[cm]?[jt]sx?|d\.ts|py|rb|go|rs|java|kt|swift|c|cc|cpp|h|hpp|cs|php|sh|bash|zsh|ps1|bat|json|ya?ml|toml|xml|ini|cfg|conf|env|csv|css|scss|less|svelte|vue|svg|png|jpe?g|gif|webp|ico|pdf|wasm|sql|lock|map)$/i;
const NON_LICENSE_DOC_SUFFIX = /(?:^|\/)(?:licen[cs]es?|copying)[_-](?:check|checker|guide|docs?|faq|header|headers|policy|audit|scanner|helper|utils?|script|test|spec|files?|status|pending|3rdparty|third[-_]?party|notice|notices|summary|list|table|inventory)(?:\.[^/]+)?$/i;

// Standard full-text matchers for common OSI/permissive licenses so uploads and
// subdirectory license files work without GitHub's /license SPDX metadata.
const MIT_0_BODY = `Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so. THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.`.replace(/\s+/g, ' ');

const ISC_BODY = `Permission to use, copy, modify, and/or distribute this software for any purpose with or without fee is hereby granted, provided that the above copyright notice and this permission notice appear in all copies. THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.`.replace(/\s+/g, ' ');

const ZERO_BSD_BODY = `Permission to use, copy, modify, and/or distribute this software for any purpose with or without fee is hereby granted. THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.`.replace(/\s+/g, ' ');

const UNLICENSE_BODY = `This is free and unencumbered software released into the public domain. Anyone is free to copy, modify, publish, use, compile, sell, or distribute this software, either in source code form or as a compiled binary, for any purpose, commercial or non-commercial, and by any means. In jurisdictions that recognize copyright laws, the author or authors of this software dedicate any and all copyright interest in the software to the public domain. We make this dedication for the benefit of the public at large and to the detriment of our heirs and successors. We intend this dedication to be an overt act of relinquishment in perpetuity of all present and future rights to this software under copyright law. THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE. For more information, please refer to <https://unlicense.org>`.replace(/\s+/g, ' ');

function stripLicenseHeadingAndCopyright(trimmed: string): string {
  return trimmed
    .replace(/^(?:#{1,6}[ \t]+)?(?:(?:The )?(?:MIT|MIT-0|ISC|0BSD|Zero-Clause BSD|BSD(?: [23]-Clause)?|Unlicense|The Unlicense|Apache|GNU General Public|Mozilla Public|CC0 1\.0)[^\n]*\n(?:[ \t]*(?:={3,}|-{3,})[ \t]*\n)?)?/i, '')
    .replace(/^(?:\s*(?:copyright\b|©|\(c\))[^\n]*\n)*/i, '')
    .trim()
    .replace(/\s+/g, ' ');
}

function matchStandardLicenseBody(trimmed: string): string | null {
  const body = stripLicenseHeadingAndCopyright(trimmed);
  if (body === MIT_BODY) return 'MIT';
  if (body === MIT_0_BODY) return 'MIT-0';
  if (body === ISC_BODY) return 'ISC';
  if (body === ZERO_BSD_BODY) return '0BSD';
  if (body.replace(/https?:\/\/unlicense\.org\/?/i, 'https://unlicense.org') === UNLICENSE_BODY) return 'Unlicense';

  // BSD 2-Clause & 3-Clause (allow standard bullet variants and copyright holder names,
  // but reject arbitrary extra clauses between clause 2 and the warranty disclaimer)
  const bsdNorm = body.replace(/\s+(?:\d+\.|[*•-])\s+/g, ' ');
  const bsdPrefix = /^Redistribution and use in source and binary forms, with or without modification, are permitted provided that the following conditions are met: Redistributions of source code must retain the above copyright notice, this list of conditions and the following disclaimer\. Redistributions in binary form must reproduce the above copyright notice, this list of conditions and the following disclaimer in the documentation and\/or other materials provided with the distribution\. /i;
  const bsdPrefixMatch = bsdPrefix.exec(bsdNorm);
  if (bsdPrefixMatch) {
    let rest = bsdNorm.slice(bsdPrefixMatch[0].length);
    let hasThirdClause = false;
    const thirdClauseMatch = /^Neither the name of [^.]+\bnor the names of its contributors may be used to endorse or promote products derived from this software without specific prior written permission\.\s*/i.exec(rest);
    if (thirdClauseMatch) {
      hasThirdClause = true;
      rest = rest.slice(thirdClauseMatch[0].length);
    }
    if (/^THIS SOFTWARE IS PROVIDED BY .+ "AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE DISCLAIMED\. IN NO EVENT SHALL .+ BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES \(INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION\) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT \(INCLUDING NEGLIGENCE OR OTHERWISE\) ARISING IN ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE\.?$/i.test(rest)) {
      return hasThirdClause ? 'BSD-3-Clause' : 'BSD-2-Clause';
    }
  }

  // Apache-2.0 standard full text
  const compact = trimmed.replace(/\s+/g, ' ');
  if (/^Apache License Version 2\.0, January 2004 https?:\/\/www\.apache\.org\/licenses\/? /i.test(compact)
    && compact.includes('TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION')
    && compact.includes('Grant of Copyright License.')
    && compact.includes('Grant of Patent License.')
    && compact.includes('Disclaimer of Warranty.')
    && compact.includes('Limitation of Liability.')
    && compact.includes('END OF TERMS AND CONDITIONS')) {
    return 'Apache-2.0';
  }

  // CC0-1.0 standard full text
  if (/^(?:#{1,6}\s+)?(?:Creative Commons Legal Code\s+)?CC0 1\.0 Universal\b/i.test(compact)
    && compact.includes('Creative Commons Corporation is not a law firm')
    && compact.includes('Public Domain Dedication')
    && compact.includes('No Trademark or Patent Rights')) {
    return 'CC0-1.0';
  }

  // GPL-3.0 / GPL-2.0 / MPL-2.0 standard full texts
  if (/^GNU GENERAL PUBLIC LICENSE Version 3, 29 June 2007 /i.test(compact)
    && compact.includes('TERMS AND CONDITIONS')
    && compact.includes('15. Disclaimer of Warranty.')
    && compact.includes('END OF TERMS AND CONDITIONS')) {
    return 'GPL-3.0';
  }
  if (/^GNU GENERAL PUBLIC LICENSE Version 2, June 1991 /i.test(compact)
    && compact.includes('TERMS AND CONDITIONS FOR COPYING, DISTRIBUTION AND MODIFICATION')
    && compact.includes('NO WARRANTY')
    && compact.includes('END OF TERMS AND CONDITIONS')) {
    return 'GPL-2.0';
  }
  if (/^Mozilla Public License Version 2\.0 /i.test(compact)
    && compact.includes('2.1. Grants')
    && compact.includes('6. Disclaimer of Warranty')
    && compact.includes('7. Limitation of Liability')) {
    return 'MPL-2.0';
  }

  return null;
}

// A copyright line ("all rights reserved") can appear in standard BSD licenses.
export function assessLicenseFile(text: string | null, path: string, spdx?: string | null): LicenseAssessment {
  const hasAffirmativeGrant = Boolean(text && AFFIRMATIVE_REDISTRIBUTION_OR_OSS_GRANT.test(text));
  const hasConditionalCommercial = Boolean(text && CONDITIONAL_COMMERCIAL_TERMS.test(text));
  if (text && (
    /(?:^|\n)\s*(?:#{1,6}\s+)?(?:closed\s*\/\s*proprietary|proprietary (?:software )?licen[cs]e)\b/i.test(text)
    || UNCONDITIONAL_RESTRICTIVE_TERMS.test(text)
    || (hasConditionalCommercial && !hasAffirmativeGrant)
  )) {
    return { status: 'restricted', label: 'Proprietary', source: path };
  }
  if (!text || text.length > LICENSE_TEXT_LIMIT) return unknownLicense(path, spdx ?? null);
  const metadata = spdx && spdx !== 'NOASSERTION' ? assessLicenseDeclaration(spdx, path) : null;
  if (metadata?.status === 'restricted') return metadata;
  const trimmed = text.trim();
  const matchedBody = matchStandardLicenseBody(trimmed);
  const declaration = matchedBody ? assessLicenseDeclaration(matchedBody, path)
    : trimmed.length <= 128 ? assessLicenseDeclaration(trimmed.replace(/^SPDX-License-Identifier:\s*/i, ''), path) : null;
  if (declaration && declaration.status !== 'unknown') {
    if (declaration.status === 'redistributable' && metadata && metadata.label !== declaration.label) {
      // Allow equivalent SPDX family refinement (e.g. GPL-3.0 body with GPL-3.0-only metadata),
      // but never let MIT (attribution required) refine into MIT-0 (no attribution).
      const familyMatch = metadata.status === 'redistributable'
        && (metadata.label === `${declaration.label}-only` || metadata.label === `${declaration.label}-or-later`);
      if (!familyMatch) return unknownLicense(path, spdx);
      return metadata;
    }
    return declaration;
  }
  // A modified open-source license with SaaS/commercial addenda is discoverable ('unknown'),
  // but must not be mislabeled as an unmodified OSI license via GitHub's fuzzy SPDX guess.
  if (hasConditionalCommercial) {
    return unknownLicense(path, null);
  }
  // A standalone LICENSE file that only reserves all rights without granting any
  // license (unlike a BSD copyright line paired with standard redistribution terms)
  // is treated as explicitly restrictive.
  if (!metadata || metadata.status !== 'redistributable') {
    if (RESTRICTIVE_FILENAME_PATTERN.test(path)) {
      return { status: 'restricted', label: 'Proprietary', source: path };
    }
    if (/\ball rights reserved\b/i.test(trimmed) && !hasAffirmativeGrant) {
      return { status: 'restricted', label: 'All Rights Reserved', source: path };
    }
  }
  if (declaration) return declaration;
  // GitHub's matcher can still call an amended MIT text "MIT".
  return metadata && metadata.label !== 'MIT' ? metadata : unknownLicense(path, spdx || null);
}

function readSkillDeclaration(markdown: string): LicenseAssessment | null {
  const head = markdown.slice(0, FRONTMATTER_LIMIT).replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  if (!/^---[ \t]*\n/.test(head)) return null;
  const match = /^---[ \t]*\n([\s\S]*?)^---[ \t]*(?:\n|$)/m.exec(head);
  const yaml = match && (match[0].endsWith('\n') || markdown.length <= FRONTMATTER_LIMIT) ? match[1] : undefined;
  if (yaml === undefined) return unknownLicense('SKILL.md');
  try {
    const doc = parseDocument(yaml, { schema: 'failsafe' });
    if (doc.errors.length || doc.warnings.length || (doc.contents && !isMap(doc.contents))) return unknownLicense('SKILL.md');
    if (doc.has('<<')) return unknownLicense('SKILL.md');
    if (!doc.has('license')) return null;
    const node = doc.get('license', true);
    return isScalar(node) && typeof node.value === 'string'
      ? assessLicenseDeclaration(node.value, 'SKILL.md')
      : unknownLicense('SKILL.md');
  } catch {
    return unknownLicense('SKILL.md');
  }
}

export function isLicenseFile(path: string): boolean {
  if (!/(?:^|\/)(?:licen[cs]es?|copying)(?:$|[._-][^/]+$)/i.test(path)) return false;
  if (NON_LICENSE_EXTENSIONS.test(path) || NON_LICENSE_DOC_SUFFIX.test(path)) return false;
  return true;
}

function isRootFileNotice(item: LicenseAssessment): boolean {
  return !item.source.includes('/') && item.source !== 'SKILL.md' && item.source !== 'OpenClaw publish';
}

/** Explicit restrictions win within the applicable scope. In open-core repositories
 * where a verified open-source root license coexists with a supplementary root file
 * such as LICENSE-ENTERPRISE or LICENSE-COMMERCIAL, non-enterprise skills with their
 * own local open-source license remain redistributable, and others resolve to unknown
 * rather than falsely blocking the entire repository. */
export function assessSkillLicense(
  markdown: string,
  notices: LicenseAssessment[],
  fallback?: LicenseAssessment | null,
  directory = ''
): LicenseAssessment {
  let declaration = readSkillDeclaration(markdown);
  // Agent Skills also permits a reference to a license file. Resolve only an
  // exact local path for which the caller actually supplied verified evidence.
  if (declaration?.status === 'unknown' && declaration.label) {
    const path = /^(?:(?:see|complete terms in|full text in|refer to)\s+)?(?:\.\/)?([\w./-]+)$/i.exec(declaration.label)?.[1];
    if (path && isLicenseFile(path) && !path.split('/').some(part => !part || part === '..' || part === '.')) {
      const source = directory ? directory + '/' + path : path;
      declaration = [...notices, fallback].find(item => item?.source === source) ?? declaration;
    }
  }
  const rawEvidence = [...notices, ...(declaration ? [declaration] : []), ...(fallback ? [fallback] : [])];
  const hasRedistributableRoot = rawEvidence.some(item => isRootFileNotice(item) && item.status === 'redistributable');
  const openCoreDualRoot = hasRedistributableRoot
    && !ENTERPRISE_ONLY_SKILL_PATH_PATTERN.test(directory)
    && rawEvidence.some(item => isRootFileNotice(item) && item.status === 'restricted' && RESTRICTIVE_FILENAME_PATTERN.test(item.source))
    && !rawEvidence.some(item => isRootFileNotice(item) && item.status === 'restricted' && !RESTRICTIVE_FILENAME_PATTERN.test(item.source));

  if (openCoreDualRoot) {
    const localNotices = notices.filter(item => !isRootFileNotice(item));
    const localDecision = [...localNotices, ...(declaration ? [declaration] : [])];
    const localRestricted = localDecision.find(item => item.status === 'restricted')
      ?? localDecision.find(item => item.status === 'unavailable');
    if (localRestricted) return localRestricted;
    if (directory && localDecision.length > 0 && localDecision.every(item => item.status === 'redistributable')) {
      return declaration ?? localDecision[0]!;
    }
    const supplementaryRoot = rawEvidence.find(
      item => isRootFileNotice(item) && item.status === 'restricted' && RESTRICTIVE_FILENAME_PATTERN.test(item.source)
    );
    return unknownLicense(supplementaryRoot?.source ?? 'SKILL.md', null);
  }

  return rawEvidence.find(item => item.status === 'restricted')
    ?? rawEvidence.find(item => item.status === 'unavailable')
    ?? rawEvidence.find(item => item.status !== 'redistributable')
    ?? declaration ?? fallback ?? unknownLicense('SKILL.md');
}

export function assessUploadLicense(
  markdown: string, files: ReadonlyArray<{ path: string; content: string }>, publishLicense?: string | null
): LicenseAssessment {
  const notices = files.filter(file => isLicenseFile(file.path)).map(file => assessLicenseFile(file.content, file.path));
  const grant = publishLicense ? assessLicenseDeclaration(publishLicense, 'OpenClaw publish')
    : notices.find(notice => !notice.source.includes('/'));
  return assessSkillLicense(markdown, notices, grant);
}

// Use in the same statement as any grant. A root revocation can race indexing
// or an audit that started before the new upstream head was observed.
export const GITHUB_LICENSE_GRANT_SQL = `NOT EXISTS (
  SELECT 1 FROM github_license_blocks WHERE repository = ? AND (blocked = 1 OR head IS NOT ?)
)`;

export function nextLicenseCheck(license: LicenseAssessment, source: 'github' | 'upload', now: number): number | null {
  if (license.status === 'pending') return now + 3_600_000;
  return source === 'github' ? now + 14 * 86_400_000 : null;
}
