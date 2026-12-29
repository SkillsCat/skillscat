import type { SupportedLocale } from '$lib/i18n/config';

export interface LegalSubsection {
  title: string;
  paragraphs?: string[];
  items?: string[];
}

export interface LegalSection {
  title: string;
  paragraphs?: string[];
  items?: string[];
  subsections?: LegalSubsection[];
}

export interface LegalDocument {
  title: string;
  lastUpdated: string;
  lead: string;
  sections: LegalSection[];
}

interface LegalCopy {
  privacy: LegalDocument;
  terms: LegalDocument;
}

const GITHUB_REPO_LINK =
  '<a href="https://github.com/skillscat/skillscat" target="_blank" rel="noopener noreferrer">GitHub repository</a>';
const SUPPORT_LINK_EN = '<a href="/support">Copyright and takedown support (/support)</a>';
const USER_SKILLS_LINK_EN = '<a href="/user/skills">My Skills (/user/skills)</a>';

const GITHUB_REPO_LINK_ZH =
  '<a href="https://github.com/skillscat/skillscat" target="_blank" rel="noopener noreferrer">GitHub 仓库</a>';
const SUPPORT_LINK_ZH = '<a href="/support">版权与下架支持页（/support）</a>';
const USER_SKILLS_LINK_ZH = '<a href="/user/skills">我的技能（/user/skills）</a>';

const GITHUB_REPO_LINK_JA =
  '<a href="https://github.com/skillscat/skillscat" target="_blank" rel="noopener noreferrer">GitHub リポジトリ</a>';
const SUPPORT_LINK_JA = '<a href="/support">著作権・掲載停止サポート（/support）</a>';
const USER_SKILLS_LINK_JA = '<a href="/user/skills">マイスキル（/user/skills）</a>';

const GITHUB_REPO_LINK_KO =
  '<a href="https://github.com/skillscat/skillscat" target="_blank" rel="noopener noreferrer">GitHub 저장소</a>';
const SUPPORT_LINK_KO = '<a href="/support">저작권 및 게시 중단 지원 페이지(/support)</a>';
const USER_SKILLS_LINK_KO = '<a href="/user/skills">내 스킬(/user/skills)</a>';

const en = {
  privacy: {
    title: 'Privacy Policy',
    lastUpdated: 'Last updated: December 29, 2026',
    lead:
      'SkillsCat ("we", "our", or "us") is an open platform for discovering, sharing, and installing AI agent skills. This Privacy Policy explains how we collect, use, and safeguard your information when you use our website and services.',
    sections: [
      {
        title: '1. Information We Collect',
        subsections: [
          {
            title: '1.1 Information You Provide',
            paragraphs: ['When you use SkillsCat, we may collect:'],
            items: [
              '<strong>Account Information:</strong> When you sign in using GitHub OAuth, we receive account data such as your username, email address, profile image, and GitHub account identifier.',
              '<strong>Submitted Content:</strong> Skills you submit or upload, including repository URLs, uploaded SKILL.md content, companion files, and related metadata.',
              '<strong>Sharing and Collaboration Data:</strong> If you share private skills or manage organizations, we store the user IDs or email addresses needed to enforce those permissions.',
              '<strong>User Preferences and Credentials:</strong> Your favorites, GitHub indexing visibility preferences, API token metadata, and account/session records. We store your GitHub OAuth access token to perform actions you authorize.',
            ],
          },
          {
            title: '1.2 Information Collected Automatically',
            paragraphs: ['We automatically collect certain information when you visit our website or use our APIs:'],
            items: [
              '<strong>Security and Session Data:</strong> Request metadata such as IP address and user-agent may be processed for authentication security, abuse prevention, and rate limiting.',
              '<strong>Usage Events:</strong> We record aggregate product events such as skill accesses, submissions, installs, downloads, favorites, and unfavorites with timestamps.',
              '<strong>Infrastructure Logs:</strong> Cloudflare infrastructure may generate operational logs for reliability and security.',
            ],
          },
        ],
      },
      {
        title: '2. How We Use Your Information',
        paragraphs: ['We use the collected information to:'],
        items: [
          'Provide and maintain our services',
          'Authenticate your identity and manage your account',
          'Process skill submissions or uploads, maintain our catalog, and enforce visibility and licensing policies',
          'Enforce access controls for private, unlisted, and shared skills',
          'Generate aggregate usage statistics such as trending, access, install, and download metrics',
          'Provide account features such as API tokens, notifications, GitHub indexing controls, and organization permissions',
          'Handle copyright, attribution, and takedown inquiries',
          'Detect and prevent fraud or abuse',
        ],
      },
      {
        title: '3. Information Sharing',
        paragraphs: [
          'We do not sell, trade, or rent your personal information to third parties. We may share information in the following circumstances:',
        ],
        items: [
          '<strong>Public Content:</strong> Public skills and related public profile metadata are visible to other users.',
          '<strong>Service Providers:</strong> We use providers such as Cloudflare (hosting, CDN, D1, KV, R2, and security infrastructure), GitHub (OAuth and repository APIs), optional AI model providers such as OpenRouter (for automated skill classification and security analysis when enabled), optional OnFire support portal (when you choose to open support tickets, only your SkillsCat account identifier is shared to issue a portal session token), and Google Fonts (font delivery).',
          '<strong>Collaboration Features:</strong> If you share a private skill with another user or email address, that permission data is stored and used to grant access.',
          '<strong>Legal Requirements:</strong> When required by law or to protect our rights.',
        ],
      },
      {
        title: '4. Data Storage and Security',
        paragraphs: [
          'Your data is stored primarily on Cloudflare infrastructure, including D1, KV, R2, and edge/response caches. Cached copies of indexed public skill metadata and text are stored and managed as described in our Terms of Service. We implement reasonable technical and organizational measures to protect personal information against unauthorized access, alteration, disclosure, or destruction.',
        ],
      },
      {
        title: '5. Third-Party Services',
        paragraphs: ['Our service integrates with:'],
        items: [
          '<strong>GitHub:</strong> For OAuth authentication and access to repository metadata, licenses, and content. When you click “Refresh skills” in skill settings, we may use your token and personal GitHub API quota to read only the public repository you specify for that refresh. We never use your token or quota for other users’ requests or routine automated indexing.',
          '<strong>Cloudflare:</strong> For hosting, CDN, D1, KV, R2, Queues, Cache API, and security services.',
          '<strong>OpenRouter and configured AI providers (optional):</strong> For automated skill classification and security analysis if configured.',
          '<strong>OnFire (optional):</strong> For private support, copyright, and takedown ticket portals when enabled; opening the portal shares only your SkillsCat account identifier. Submitting the support form also sends the subject and message you enter to OnFire. If verification is enabled, Cloudflare Turnstile processes browser signals for abuse prevention.',
          '<strong>Google Fonts:</strong> For web font delivery.',
        ],
      },
      {
        title: '6. Your Rights',
        paragraphs: ['You can:'],
        items: [
          'Delete your account from account settings. This removes sessions, tokens, favorites, private skills, and related account data.',
          'Understand that public skills are preserved as public records and detached from your account after deletion; signing in again with the same GitHub account can relink them.',
          `Manage visibility and default GitHub indexing preferences through ${USER_SKILLS_LINK_EN}, or manage favorites, API tokens, and shared-skill permissions through product settings.`,
          'Update core profile information through your GitHub account.',
          `Submit copyright, attribution, takedown, or additional privacy requests via ${SUPPORT_LINK_EN} or our ${GITHUB_REPO_LINK}.`,
        ],
      },
      {
        title: '7. Cookies',
        paragraphs: [
          'We use essential cookies for authentication, session management, and UI preferences such as language selection. We do not use advertising cookies or third-party tracking cookies.',
        ],
      },
      {
        title: "8. Children's Privacy",
        paragraphs: [
          'Our service is not intended for children under 13 years of age. We do not knowingly collect personal information from children under 13.',
        ],
      },
      {
        title: '9. Changes to This Policy',
        paragraphs: [
          'We may update this Privacy Policy from time to time. We will notify you of any changes by posting the new Privacy Policy on this page and updating the last updated date.',
        ],
      },
      {
        title: '10. Contact Us',
        paragraphs: [
          `If you have any questions about this Privacy Policy, please contact us through ${SUPPORT_LINK_EN} or our ${GITHUB_REPO_LINK}.`,
        ],
      },
      {
        title: '11. Open Source',
        paragraphs: [
          `SkillsCat is open source software licensed under AGPL-3.0. You can review our source code and data handling practices on our ${GITHUB_REPO_LINK}.`,
        ],
      },
    ],
  },
  terms: {
    title: 'Terms of Service',
    lastUpdated: 'Last updated: December 4, 2026',
    lead:
      'By accessing or using SkillsCat, you agree to these Terms of Service. Please read them carefully before using the website, CLI, registry APIs, and related services.',
    sections: [
      {
        title: '1. Acceptance of Terms',
        paragraphs: [
          'By accessing or using SkillsCat, you agree to these Terms and our Privacy Policy. If you do not agree to them, you may not use our services.',
        ],
      },
      {
        title: '2. Description of Service',
        paragraphs: [
          'SkillsCat is an open platform for discovering, sharing, and installing AI agent skills. Our catalog includes both skills submitted or uploaded directly by users and organizations, and entries automatically discovered and indexed from publicly accessible GitHub repositories containing SKILL.md files. We provide:',
        ],
        items: [
          'A searchable catalog and detail pages for AI agent skills',
          'Website views, registry and CLI endpoints, ZIP download endpoints, and OpenClaw-compatible or agent discovery interfaces',
          'Tools to publish, upload, manage visibility for, and share your own or your organization\'s skills',
          'Creator visibility controls, license screening for public discovery, and copyright/takedown request channels',
        ],
      },
      {
        title: '3. User Accounts',
        subsections: [
          {
            title: '3.1 Account Creation',
            paragraphs: [
              'To access certain features, you must sign in using GitHub OAuth. Some API and CLI features also require API tokens generated from your account. You are responsible for maintaining the security of your account and tokens.',
            ],
          },
          {
            title: '3.2 Account Responsibilities',
            paragraphs: ['You agree to:'],
            items: [
              'Provide accurate information',
              'Keep your account credentials secure',
              'Notify us of any unauthorized access',
              'Be responsible for all activities under your account',
            ],
          },
        ],
      },
      {
        title: '4. User Content',
        subsections: [
          {
            title: '4.1 Submitted and Uploaded Skills',
            paragraphs: [
              'When you submit a repository URL, upload skill files, or publish a skill through the web interface, CLI, or OpenClaw-compatible API, you represent that:',
            ],
            items: [
              'You have the right and necessary permissions to share and distribute the content',
              'The content and its declared license do not violate any laws or third-party intellectual property rights',
              'The content is not malicious, harmful, or deceptive',
            ],
          },
          {
            title: '4.2 License Grant for Submitted Content',
            paragraphs: [
              'By submitting or uploading content to SkillsCat, you grant SkillsCat a non-exclusive, worldwide, royalty-free license to store, cache, display, package, distribute, and promote your submitted skills on our platform in accordance with your chosen visibility settings and applicable license terms.',
              'This submission license grant applies solely to content that you submit or upload. SkillsCat does not rely on this clause, or on public visibility on GitHub, as a redistribution license or authorization from creators whose public repositories were discovered automatically.',
            ],
          },
          {
            title: '4.3 Content Removal and Restrictions',
            paragraphs: [
              'We reserve the right to withhold from public discovery, restrict, or remove any content that violates these Terms, raises licensing, copyright, or security concerns, or that we deem inappropriate, without prior notice.',
            ],
          },
        ],
      },
      {
        title: '5. Automated Indexing, Storage, Caching, and Distribution',
        subsections: [
          {
            title: '5.1 Automated Discovery and Indexing',
            paragraphs: [
              'SkillsCat operates automated indexers that discover publicly accessible GitHub repositories containing SKILL.md files and may create a separate catalog entry for each skill directory.',
            ],
          },
          {
            title: '5.2 Storage and Caching',
            paragraphs: [
              'To operate the catalog and delivery interfaces, SkillsCat stores indexed metadata (including repository owner, source link, skill path, name, description, license metadata and review status, file tree structure, and aggregate usage metrics) and stores cached copies of skill text (including SKILL.md and eligible supporting text files) on Cloudflare infrastructure, including our database (D1), object storage (R2), key-value storage (KV), and edge/response caches (Cache API and CDN).',
            ],
          },
          {
            title: '5.3 Distribution Interfaces',
            paragraphs: [
              'Stored or cached skill content may be displayed on our website, returned through our registry and CLI APIs, packaged into ZIP downloads, and served through OpenClaw-compatible and agent discovery interfaces. These serving and download paths may read from our database, object storage, or response caches without re-checking GitHub on every request.',
            ],
          },
          {
            title: '5.4 License Screening, Upstream Visibility Changes, and Cache Expiration',
            paragraphs: [
              'Public discovery listings (including the homepage, rankings, categories, public search, recommendations, and registry/OpenClaw search) filter out entries with explicit redistribution prohibitions, commercial or private authorization requirements, proprietary terms, or unavailable upstream sources. Entries without an explicit open-source license or awaiting background verification remain visible unless restricted or withdrawn by the creator; the SkillsCat CLI blocks restricted entries by default unless confirmed and displays upstream license notices for entries without a recognized license.',
              'Background checks periodically review indexed GitHub repositories for visibility, deletion, and license changes. When we detect that a GitHub repository has become private, internal, or deleted, we remove the indexed entries and clean up stored database rows, R2 files, archives, and derived caches. However, because of database, object storage, CDN, and browser caching, changing a repository\'s visibility or license on GitHub does not immediately cut off every cached copy; previously cached responses may remain accessible until they expire or are invalidated.',
            ],
          },
        ],
      },
      {
        title: '6. Intellectual Property, Licensing, and Creator Controls',
        subsections: [
          {
            title: '6.1 Our Content',
            paragraphs: [
              'The SkillsCat website, logo, and original content are protected by copyright and other intellectual property laws. SkillsCat is open source software licensed under AGPL-3.0.',
            ],
          },
          {
            title: '6.2 Third-Party Content and Upstream Licenses',
            paragraphs: [
              'All skills listed on SkillsCat—whether user-submitted or indexed from GitHub—remain the property of their respective creators and are governed by their own upstream license terms. We do not claim ownership of third-party skills, nor do we grant you any license to use, copy, modify, or redistribute third-party content beyond the creator\'s applicable license.',
              'Public visibility on GitHub does not necessarily grant a redistribution or commercial license. You are solely responsible for reviewing and complying with the upstream license before viewing, downloading, installing, or using any skill, including when you choose to proceed past a CLI license risk warning.',
            ],
          },
          {
            title: '6.3 Creator Controls, Attribution, and Takedown Requests',
            paragraphs: [
              `Creators who sign in with GitHub can link previously indexed repositories, switch individual entries to private or unlisted, and configure default visibility for newly indexed skills in ${USER_SKILLS_LINK_EN} (or in organization settings at <code>/org/&lt;slug&gt;/settings/skills</code> for verified organizations).`,
              `Creators and rights holders can request attribution corrections, withdrawal of cached text and downloads, or removal from the catalog and exclusion from future indexing via ${SUPPORT_LINK_EN}. A single repository-level request can cover all entries from a repository, and you do not need to make your repository private to request removal or restriction. Confirmed exclusions continue to block future re-indexing. Signed-in CLI users can also flag individual entries with <code>npx skillscat report &lt;slug&gt; --reason copyright</code>.`,
            ],
          },
        ],
      },
      {
        title: '7. Acceptable Use',
        paragraphs: ['You agree not to:'],
        items: [
          'Use the service for any illegal purpose or in violation of third-party copyright or license terms',
          'Submit malicious code or content',
          'Attempt to gain unauthorized access to our systems',
          'Interfere with or disrupt the service',
          'Scrape or collect data without permission',
          'Impersonate others or misrepresent your affiliation',
          'Violate any applicable laws or regulations',
        ],
      },
      {
        title: '8. Third-Party Services',
        paragraphs: [
          'Our service integrates with third-party services including GitHub (authentication, repository metadata, license inspection, and content access), Cloudflare (hosting, storage, caching, and security infrastructure), optional AI model providers such as OpenRouter (automated classification and security analysis), and optional OnFire support portals. Your use of these services is subject to their respective terms and policies.',
        ],
      },
      {
        title: '9. Disclaimer of Warranties',
        paragraphs: [
          'THE SERVICE IS PROVIDED "AS IS" AND "AS AVAILABLE" WITHOUT WARRANTIES OF ANY KIND, EXPRESS OR IMPLIED. WE DO NOT WARRANT THAT THE SERVICE WILL BE UNINTERRUPTED, SECURE, OR ERROR-FREE.',
          'We do not guarantee the accuracy, completeness, safety, usefulness, or licensing status of any skills listed on or installed through our platform. Automated license detection is best-effort and not legal advice. Users install and use skills at their own risk.',
        ],
      },
      {
        title: '10. Limitation of Liability',
        paragraphs: [
          'TO THE MAXIMUM EXTENT PERMITTED BY LAW, SKILLSCAT SHALL NOT BE LIABLE FOR ANY INDIRECT, INCIDENTAL, SPECIAL, CONSEQUENTIAL, OR PUNITIVE DAMAGES ARISING FROM YOUR USE OF THE SERVICE.',
        ],
      },
      {
        title: '11. Indemnification',
        paragraphs: [
          'You agree to indemnify and hold harmless SkillsCat and its operators from any claims, damages, or expenses arising from your use of the service, your installation or use of third-party skills in violation of their licenses, or your violation of these Terms.',
        ],
      },
      {
        title: '12. Changes to Terms',
        paragraphs: [
          'We may modify these Terms at any time. We will notify users of significant changes by posting a notice on our website. Continued use of the service after changes constitutes acceptance of the new Terms.',
        ],
      },
      {
        title: '13. Termination',
        paragraphs: [
          'We may terminate or suspend your access to the service at any time, without prior notice, for conduct that we believe violates these Terms or is harmful to other users or the service.',
        ],
      },
      {
        title: '14. Governing Law',
        paragraphs: [
          'These Terms shall be governed by and construed in accordance with applicable laws, without regard to conflict of law principles.',
        ],
      },
      {
        title: '15. Contact',
        paragraphs: [
          `For copyright, attribution, takedown, or licensing inquiries, please use ${SUPPORT_LINK_EN}. For general questions about these Terms, you may also contact us through our ${GITHUB_REPO_LINK}.`,
        ],
      },
      {
        title: '16. Open Source',
        paragraphs: [
          'SkillsCat is open source software. The source code is available under the AGPL-3.0 license. By contributing to the project, you agree that your contributions will be licensed under the same license.',
        ],
      },
    ],
  },
} as const satisfies LegalCopy;

const zhCN = {
  privacy: {
    title: '隐私政策',
    lastUpdated: '最后更新：2026 年 12 月 29 日',
    lead:
      'SkillsCat（“我们”）是一个用于发现、分享和安装 AI agent skills 的开放平台。本隐私政策说明你在使用我们的网站和服务时，我们如何收集、使用并保护你的信息。',
    sections: [
      {
        title: '1. 我们收集的信息',
        subsections: [
          {
            title: '1.1 你主动提供的信息',
            paragraphs: ['当你使用 SkillsCat 时，我们可能会收集：'],
            items: [
              '<strong>账号信息：</strong>当你通过 GitHub OAuth 登录时，我们会接收用户名、邮箱地址、头像和 GitHub 账号标识等信息。',
              '<strong>提交内容：</strong>你提交或上传的技能，包括仓库地址、上传的 SKILL.md 内容、配套文件及相关元数据。',
              '<strong>分享与协作数据：</strong>如果你分享私有技能或管理组织，我们会保存执行这些权限所需的用户 ID 或邮箱地址。',
              '<strong>偏好与凭据：</strong>你的收藏、GitHub 收录可见性偏好、API Token 元数据，以及账号和会话记录。我们会保存你的 GitHub OAuth 访问令牌，用于执行你授权的操作。',
            ],
          },
          {
            title: '1.2 自动收集的信息',
            paragraphs: ['当你访问我们的网站或使用我们的 API 时，我们会自动收集部分信息：'],
            items: [
              '<strong>安全与会话数据：</strong>为了认证安全、防滥用和限流，我们可能会处理 IP 地址、User-Agent 等请求元数据。',
              '<strong>使用事件：</strong>我们会记录技能访问、提交、安装、下载、收藏和取消收藏等聚合产品事件及其时间戳。',
              '<strong>基础设施日志：</strong>Cloudflare 基础设施可能会出于可靠性和安全性生成运行日志。',
            ],
          },
        ],
      },
      {
        title: '2. 我们如何使用你的信息',
        paragraphs: ['我们会将收集到的信息用于：'],
        items: [
          '提供并维护我们的服务',
          '验证你的身份并管理账号',
          '处理技能提交或上传、维护目录，并执行可见性与许可证策略',
          '为私有、未列出和共享技能执行访问控制',
          '生成聚合统计，例如热门趋势、访问量、安装量和下载数据',
          '提供 API Token、通知、GitHub 收录控制和组织权限等账号功能',
          '处理版权、署名与下架咨询请求',
          '检测并防止欺诈或滥用行为',
        ],
      },
      {
        title: '3. 信息共享',
        paragraphs: ['我们不会出售、交易或出租你的个人信息。在以下情形下，我们可能会共享信息：'],
        items: [
          '<strong>公开内容：</strong>公开技能及相关公开资料信息对其他用户可见。',
          '<strong>服务提供方：</strong>我们使用 Cloudflare（托管、CDN、D1、KV、R2 与安全基础设施）、GitHub（OAuth 与仓库 API）、可选的 AI 模型服务商（如 OpenRouter，在启用时用于自动分类和安全分析）、可选的 OnFire 工单门户（当你主动打开支持工单时，仅共享你的 SkillsCat 账号标识以签发门户会话令牌）以及 Google Fonts（字体分发）等服务。',
          '<strong>协作功能：</strong>如果你将私有技能分享给其他用户或邮箱地址，我们会保存并使用相应授权数据。',
          '<strong>法律要求：</strong>在法律要求或保护我们权利时，我们可能会披露必要信息。',
        ],
      },
      {
        title: '4. 数据存储与安全',
        paragraphs: [
          '你的数据主要存储在 Cloudflare 基础设施上，包括 D1、KV、R2 以及边缘/响应缓存。已索引公开技能的元数据与文本缓存副本的存储和清理方式详见我们的服务条款。我们会采取合理的技术和组织措施，防止个人信息被未授权访问、篡改、披露或销毁。',
        ],
      },
      {
        title: '5. 第三方服务',
        paragraphs: ['我们的服务集成了以下第三方服务：'],
        items: [
          '<strong>GitHub：</strong>用于 OAuth 登录、获取仓库元数据、核验许可证和读取内容。当你在技能管理页点击“刷新技能”时，我们可能会使用你的令牌和个人 GitHub API 额度，在本次刷新中仅读取你指定的公开仓库。我们不会将你的令牌或额度用于其他用户的请求或日常自动采集。',
          '<strong>Cloudflare：</strong>用于托管、CDN、D1、KV、R2、Queues、Cache API 以及安全服务。',
          '<strong>OpenRouter 及已配置的 AI 服务商（可选）：</strong>在启用时用于自动技能分类和安全分析。',
          '<strong>OnFire（可选）：</strong>在启用时用于提供私密的支持、版权与下架工单门户；进入门户时仅共享你的 SkillsCat 账号标识。提交站内支持表单还会将你填写的主题和正文发送给 OnFire；启用验证时，Cloudflare Turnstile 会处理浏览器信号以防止滥用。',
          '<strong>Google Fonts：</strong>用于网页字体分发。',
        ],
      },
      {
        title: '6. 你的权利',
        paragraphs: ['你可以：'],
        items: [
          '在账号设置中删除账号。删除后会清除会话、Token、收藏、私有技能以及相关账号数据。',
          '了解公开技能会作为公开记录保留，并在删除账号后与账号解绑；若你以后使用同一个 GitHub 账号重新登录，可以重新关联这些技能。',
          `通过 ${USER_SKILLS_LINK_ZH} 管理 GitHub 收录技能的可见性与默认设置，并通过产品设置管理收藏、API Token 和共享技能权限。`,
          '通过 GitHub 账号更新核心资料信息。',
          `如有版权、署名、下架或进一步的隐私请求，可通过 ${SUPPORT_LINK_ZH} 或我们的 ${GITHUB_REPO_LINK_ZH} 联系我们。`,
        ],
      },
      {
        title: '7. Cookies',
        paragraphs: [
          '我们使用必要 Cookie 进行认证、会话管理以及语言等 UI 偏好保存。我们不使用广告 Cookie 或第三方跟踪 Cookie。',
        ],
      },
      {
        title: '8. 儿童隐私',
        paragraphs: ['我们的服务不面向 13 岁以下儿童。我们不会在知情情况下收集 13 岁以下儿童的个人信息。'],
      },
      {
        title: '9. 政策更新',
        paragraphs: ['我们可能会不时更新本隐私政策。若有更新，我们会在本页发布新版政策，并同步更新最后更新时间。'],
      },
      {
        title: '10. 联系我们',
        paragraphs: [`如果你对本隐私政策有任何疑问，请通过 ${SUPPORT_LINK_ZH} 或我们的 ${GITHUB_REPO_LINK_ZH} 联系我们。`],
      },
      {
        title: '11. 开源',
        paragraphs: [`SkillsCat 是基于 AGPL-3.0 许可的开源软件。你可以在我们的 ${GITHUB_REPO_LINK_ZH} 查看源代码和数据处理方式。`],
      },
    ],
  },
  terms: {
    title: '服务条款',
    lastUpdated: '最后更新：2026 年 12 月 4 日',
    lead: '访问或使用 SkillsCat 即表示你同意遵守本服务条款。在使用网站、CLI、Registry API 和相关服务前，请仔细阅读。',
    sections: [
      {
        title: '1. 条款接受',
        paragraphs: ['访问或使用 SkillsCat 即表示你同意本条款和我们的隐私政策。如果你不同意，则不得使用我们的服务。'],
      },
      {
        title: '2. 服务说明',
        paragraphs: [
          'SkillsCat 是一个用于发现、分享和安装 AI agent skills 的开放平台。我们的目录既包含由用户或组织直接提交、上传的技能，也包含从包含 SKILL.md 的公开 GitHub 仓库自动发现并索引的条目。我们提供：',
        ],
        items: [
          '可搜索的 AI agent skills 目录与详情页',
          '网页展示、Registry 与 CLI 接口、ZIP 下载接口，以及 OpenClaw 兼容和 agent 发现接口',
          '用于发布、上传、管理可见性及分享你个人或组织技能的工具',
          '创作者可见性控制、公共发现页许可证筛选，以及版权与下架受理通道',
        ],
      },
      {
        title: '3. 用户账号',
        subsections: [
          {
            title: '3.1 账号创建',
            paragraphs: ['要访问部分功能，你必须使用 GitHub OAuth 登录。某些 API 和 CLI 功能还需要从账号中生成 API Token。你有责任保护好账号和 Token 的安全。'],
          },
          {
            title: '3.2 账号责任',
            paragraphs: ['你同意：'],
            items: ['提供准确的信息', '妥善保管账号凭据', '及时通知未授权访问', '对账号下的所有活动负责'],
          },
        ],
      },
      {
        title: '4. 用户内容',
        subsections: [
          {
            title: '4.1 提交与上传的技能',
            paragraphs: ['当你通过网页、CLI 或 OpenClaw 兼容接口提交仓库地址、上传技能文件或发布技能时，即表示你声明：'],
            items: [
              '你有权并已获得必要许可来分享和分发该内容',
              '该内容及其声明的许可证不违反任何法律或第三方知识产权',
              '该内容不包含恶意、有害或误导性信息',
            ],
          },
          {
            title: '4.2 提交内容的许可授权',
            paragraphs: [
              '通过向 SkillsCat 提交或上传内容，你授予 SkillsCat 一项非独占、全球范围、免版税的许可，以便按照你所选择的可见性设置及适用许可条款，在平台上存储、缓存、展示、打包、分发和推广你提交的技能。',
              '上述提交授权条款仅适用于由你主动提交或上传的内容。对于自动发现的第三方公开 GitHub 仓库，SkillsCat 不以本条款或仓库在 GitHub 上的公开可见性作为创作者授予再分发许可的依据。',
            ],
          },
          {
            title: '4.3 内容移除与限制',
            paragraphs: ['对于违反本条款、存在许可证/版权/安全争议，或我们认为不适当的内容，我们保留在不事先通知的情况下暂停公开展示、限制访问或移除的权利。'],
          },
        ],
      },
      {
        title: '5. 自动索引、存储、缓存与分发披露',
        subsections: [
          {
            title: '5.1 自动发现与索引',
            paragraphs: [
              'SkillsCat 运行自动索引器以发现包含 SKILL.md 的公开 GitHub 仓库，并可能为仓库中的每个技能目录创建独立的目录条目。',
            ],
          },
          {
            title: '5.2 存储与缓存说明',
            paragraphs: [
              '为提供目录检索与文件服务，SkillsCat 会存储索引元数据（包括仓库所有者、来源链接、技能路径、名称、描述、许可证标签与核验状态、文件目录结构及聚合使用指标），并将技能文本（包括 SKILL.md 及符合条件的配套文本文件）的缓存副本存储在 Cloudflare 基础设施中，包括数据库（D1）、对象存储（R2）、键值存储（KV）及边缘/响应缓存（Cache API 与 CDN）。',
            ],
          },
          {
            title: '5.3 分发与服务路径',
            paragraphs: [
              '已存储或缓存的技能内容可能会通过我们的网站页面展示、经由 Registry 与 CLI 接口返回、打包为 ZIP 文件提供下载，以及通过 OpenClaw 兼容和 agent 发现接口对外提供。这些展示、接口和下载路径可能会直接读取我们的数据库、对象存储或响应缓存，而不会在每次请求时重新向 GitHub 核对。',
            ],
          },
          {
            title: '5.4 许可证筛选、上游可见性变化与缓存过期',
            paragraphs: [
              '公共发现列表（包括首页、榜单、分类、公共搜索、推荐以及 Registry/OpenClaw 搜索）会隐去包含明确禁止再分发、需要商业授权或私下授权、专有条款以及上游来源不可用/已缺失的条目。未声明明确开源许可证或等待后台核验的公开条目仍可展示，创作者可随时通过可见性控制或版权通道下架；通过 SkillsCat CLI 安装时，明确受限条目默认触发风险拦截，未识别到明确开源许可证的条目会提示用户自行核对上游许可条款。',
              '后台任务会定期检查已索引 GitHub 仓库的可见性、删除状态与许可证变化。当我们检测到 GitHub 仓库转为私有、内部可见或被删除后，后台会下架对应条目并清理数据库记录、R2 文件、归档及衍生缓存。但由于数据库、对象存储、CDN 和浏览器缓存机制，仅在 GitHub 上修改仓库可见性或许可证并不能保证立即切断所有已缓存路径；此前已缓存的响应可能持续存在直至过期或失效。',
            ],
          },
        ],
      },
      {
        title: '6. 知识产权、许可证与创作者控制',
        subsections: [
          {
            title: '6.1 我们的内容',
            paragraphs: ['SkillsCat 网站、Logo 和原创内容受版权及其他知识产权法律保护。SkillsCat 是基于 AGPL-3.0 许可的开源软件。'],
          },
          {
            title: '6.2 第三方内容与上游许可证',
            paragraphs: [
              'SkillsCat 上展示的所有技能——无论是用户提交还是自 GitHub 索引——均归各自创作者所有，并受其各自上游许可条款约束。我们不主张拥有第三方技能的所有权，也不授予超出创作者适用许可证范围的任何使用、复制、修改或再分发权利。',
              '仓库在 GitHub 上的公开可见性并不必然构成再分发许可或商业授权。你在查看、下载、安装或使用任何技能之前（包括你在 CLI 中确认风险并执意安装时），须自行核对并遵守该技能的上游许可证要求。',
            ],
          },
          {
            title: '6.3 创作者控制、署名与下架请求',
            paragraphs: [
              `创作者使用 GitHub 登录后，可在 ${USER_SKILLS_LINK_ZH} 关联此前已索引的仓库、将单个条目设为私有或不列出，并配置后续新收录技能的默认可见性（已验证组织可在 <code>/org/&lt;slug&gt;/settings/skills</code> 进行组织级管理）。`,
              `创作者和权利人可通过 ${SUPPORT_LINK_ZH} 提交署名更正、撤回缓存文本与下载，或从目录移除并排除未来索引的请求。单次仓库级请求即可覆盖该仓库下的全部条目，无需将仓库设为私有。经审核确认的排除规则将持续阻止后续重新索引。已登录的 CLI 用户也可通过 <code>npx skillscat report &lt;slug&gt; --reason copyright</code> 举报单个条目。`,
            ],
          },
        ],
      },
      {
        title: '7. 可接受使用',
        paragraphs: ['你同意不会：'],
        items: [
          '将服务用于任何非法目的，或违反第三方版权与许可条款使用内容',
          '提交恶意代码或内容',
          '尝试未授权访问我们的系统',
          '干扰或破坏服务运行',
          '未经许可抓取或收集数据',
          '冒充他人或虚假陈述关联关系',
          '违反任何适用法律或法规',
        ],
      },
      {
        title: '8. 第三方服务',
        paragraphs: [
          '我们的服务集成了 GitHub（认证、仓库元数据、许可证核验与内容访问）、Cloudflare（托管、存储、缓存与安全基础设施）、用于自动分类和安全分析的可选 AI 模型服务商（如 OpenRouter）以及可选的 OnFire 工单门户。你对这些服务的使用需遵守其各自条款和政策。',
        ],
      },
      {
        title: '9. 免责声明',
        paragraphs: [
          '本服务按“现状”和“可用”提供，不附带任何明示或默示保证。我们不保证服务不会中断、绝对安全或完全无错误。',
          '我们不保证平台所列或通过平台安装技能的准确性、完整性、安全性、实用性或授权合法性。自动许可证识别仅供辅助参考，不构成法律意见。用户需自行承担安装和使用技能的全部风险。',
        ],
      },
      {
        title: '10. 责任限制',
        paragraphs: ['在法律允许的最大范围内，SkillsCat 不对因你使用服务而产生的任何间接、附带、特殊、后果性或惩罚性损害承担责任。'],
      },
      {
        title: '11. 赔偿',
        paragraphs: ['你同意就因你使用服务、违反第三方技能许可证安装或使用技能，或违反本条款而产生的任何索赔、损害或费用，对 SkillsCat 及其运营方进行赔偿并使其免责。'],
      },
      {
        title: '12. 条款变更',
        paragraphs: ['我们可随时修改本条款。若有重大变更，我们会在网站上发布通知。你在变更后继续使用服务即表示接受新条款。'],
      },
      {
        title: '13. 终止',
        paragraphs: ['若我们认为你的行为违反本条款，或对其他用户或服务有害，我们可在不事先通知的情况下终止或暂停你对服务的访问。'],
      },
      {
        title: '14. 适用法律',
        paragraphs: ['本条款应依据适用法律解释和适用，不考虑法律冲突原则。'],
      },
      {
        title: '15. 联系方式',
        paragraphs: [`如有版权、署名、下架或授权咨询，请通过 ${SUPPORT_LINK_ZH} 联系我们；关于本条款的一般问题，也可通过我们的 ${GITHUB_REPO_LINK_ZH} 与我们联系。`],
      },
      {
        title: '16. 开源',
        paragraphs: ['SkillsCat 是开源软件，源代码依据 AGPL-3.0 许可发布。向项目提交贡献即表示你同意以相同许可发布你的贡献。'],
      },
    ],
  },
} as const satisfies LegalCopy;

const ja = {
  privacy: {
    title: 'プライバシーポリシー',
    lastUpdated: '最終更新日: 2026年12月29日',
    lead:
      'SkillsCat（以下「当社」）は、AI agent skills を見つけ、共有し、インストールできるオープンプラットフォームです。このプライバシーポリシーでは、当社サイトおよびサービスの利用時に、どのような情報を収集、利用、保護するかを説明します。',
    sections: [
      {
        title: '1. 収集する情報',
        subsections: [
          {
            title: '1.1 お客様が提供する情報',
            paragraphs: ['SkillsCat を利用する際、当社は次の情報を収集する場合があります。'],
            items: [
              '<strong>アカウント情報:</strong> GitHub OAuth でサインインすると、ユーザー名、メールアドレス、プロフィール画像、GitHub アカウント識別子などを受け取ります。',
              '<strong>投稿コンテンツ:</strong> 提出またはアップロードしたスキル、リポジトリ URL、SKILL.md の内容、付随ファイル、および関連メタデータ。',
              '<strong>共有とコラボレーション情報:</strong> 非公開スキルを共有したり組織を管理したりする場合、その権限を適用するために必要なユーザー ID やメールアドレスを保存します。',
              '<strong>設定と認証情報:</strong> お気に入り、GitHub 索引の公開範囲設定、API トークンのメタデータ、アカウントおよびセッション記録。当社は、お客様が許可した操作を実行するために GitHub OAuth アクセストークンを保存します。',
            ],
          },
          {
            title: '1.2 自動的に収集される情報',
            paragraphs: ['当サイトや API にアクセスすると、一部の情報を自動で収集します。'],
            items: [
              '<strong>セキュリティおよびセッション情報:</strong> IP アドレスや User-Agent などのリクエストメタデータは、認証セキュリティ、不正利用防止、レート制限のために処理される場合があります。',
              '<strong>利用イベント:</strong> スキルのアクセス、投稿、インストール、ダウンロード、お気に入り追加や解除などの集計イベントと、そのタイムスタンプを記録します。',
              '<strong>インフラログ:</strong> Cloudflare インフラは、信頼性とセキュリティのために運用ログを生成する場合があります。',
            ],
          },
        ],
      },
      {
        title: '2. 情報の利用方法',
        paragraphs: ['収集した情報は次の目的で利用します。'],
        items: [
          'サービスの提供および維持',
          '本人確認とアカウント管理',
          'スキル投稿またはアップロードの処理、カタログ維持、および公開範囲・ライセンス方針の適用',
          '非公開、限定公開、共有スキルのアクセス制御',
          'トレンド、アクセス、インストール、ダウンロード指標などの集計統計の生成',
          'API トークン、通知、GitHub 索引設定、組織権限などのアカウント機能の提供',
          '著作権、帰属表示、掲載停止に関するお問い合わせへの対応',
          '不正または濫用の検知と防止',
        ],
      },
      {
        title: '3. 情報共有',
        paragraphs: ['当社は個人情報を第三者に販売、交換、賃貸しません。次の場合に限り情報を共有することがあります。'],
        items: [
          '<strong>公開コンテンツ:</strong> 公開スキルと関連する公開プロフィール情報は他のユーザーに表示されます。',
          '<strong>サービス提供者:</strong> Cloudflare（ホスティング、CDN、D1、KV、R2、セキュリティインフラ）、GitHub（OAuth とリポジトリ API）、任意の AI モデル提供者（OpenRouter など、自動分類およびセキュリティ分析用）、任意の OnFire サポートポータル（サポートチケットを開く際にポータルセッション発行のため SkillsCat アカウント識別子のみを共有）、Google Fonts（フォント配信）などを利用します。',
          '<strong>コラボレーション機能:</strong> 非公開スキルを他ユーザーやメールアドレスと共有すると、その権限データを保存してアクセス制御に使用します。',
          '<strong>法的要件:</strong> 法令に基づく場合、または当社の権利を保護するために必要な場合。',
        ],
      },
      {
        title: '4. データ保存とセキュリティ',
        paragraphs: ['データは主に Cloudflare インフラ（D1、KV、R2、エッジ/レスポンスキャッシュを含む）に保存されます。索引化された公開スキルのメタデータと本文キャッシュの取扱いは利用規約に定めます。当社は個人情報を不正アクセス、改ざん、開示、破壊から守るため、合理的な技術的・組織的措置を講じます。'],
      },
      {
        title: '5. 第三者サービス',
        paragraphs: ['当サービスは次の外部サービスと連携します。'],
        items: [
          '<strong>GitHub:</strong> OAuth 認証、リポジトリのメタデータや内容の取得、ライセンスの確認に利用します。スキル管理画面で「スキルを更新」を押すと、その更新のためにお客様のトークンと個人の GitHub API 利用枠を使い、指定された公開リポジトリのみを読み取る場合があります。他のユーザーからのリクエストや定期的な自動収集には、お客様のトークンや利用枠を使用しません。',
          '<strong>Cloudflare:</strong> ホスティング、CDN、D1、KV、R2、Queues、Cache API、およびセキュリティサービス。',
          '<strong>OpenRouter および設定された AI プロバイダー（任意）:</strong> 設定されている場合の自動スキル分類およびセキュリティ分析。',
          '<strong>OnFire（任意）:</strong> 有効な場合の著作権・掲載停止サポートポータル。ポータルを開く際は SkillsCat アカウント識別子のみを共有します。サポートフォームの送信時には入力した件名と本文も OnFire に送信します。認証が有効な場合、Cloudflare Turnstile が不正利用防止のためブラウザーのシグナルを処理します。',
          '<strong>Google Fonts:</strong> Web フォント配信。',
        ],
      },
      {
        title: '6. お客様の権利',
        paragraphs: ['お客様は次のことができます。'],
        items: [
          'アカウント設定からアカウントを削除する。削除により、セッション、トークン、お気に入り、非公開スキル、関連データが削除されます。',
          '公開スキルは公開記録として保持され、削除後はアカウントとの紐付けのみ解除されることを理解する。同じ GitHub アカウントで再ログインすると再リンクできます。',
          `${USER_SKILLS_LINK_JA} から GitHub 索引スキルの公開範囲や既定設定を管理し、製品設定からお気に入り、API トークン、共有スキルの権限を管理する。`,
          'GitHub アカウントを通じて基本プロフィール情報を更新する。',
          `著作権、帰属表示、掲載停止、または追加のプライバシー要請については ${SUPPORT_LINK_JA} または ${GITHUB_REPO_LINK_JA} から連絡する。`,
        ],
      },
      {
        title: '7. Cookie',
        paragraphs: ['当社は認証、セッション管理、および言語設定などの UI 設定保存のために必須 Cookie を使用します。広告 Cookie や第三者トラッキング Cookie は使用しません。'],
      },
      {
        title: '8. 児童のプライバシー',
        paragraphs: ['当サービスは 13 歳未満の児童を対象としていません。当社は 13 歳未満の児童から個人情報を故意に収集しません。'],
      },
      {
        title: '9. ポリシーの変更',
        paragraphs: ['当社は本ポリシーを随時更新する場合があります。変更があった場合は、このページに新しいプライバシーポリシーを掲載し、最終更新日を更新します。'],
      },
      {
        title: '10. お問い合わせ',
        paragraphs: [`本ポリシーに関するご質問は、${SUPPORT_LINK_JA} または ${GITHUB_REPO_LINK_JA} からお問い合わせください。`],
      },
      {
        title: '11. オープンソース',
        paragraphs: [`SkillsCat は AGPL-3.0 ライセンスのオープンソースソフトウェアです。ソースコードおよびデータ処理の実践は ${GITHUB_REPO_LINK_JA} で確認できます。`],
      },
    ],
  },
  terms: {
    title: '利用規約',
    lastUpdated: '最終更新日: 2026年12月4日',
    lead: 'SkillsCat にアクセスまたはこれを利用することで、本利用規約に同意したものとみなされます。ウェブサイト、CLI、レジストリ API および関連サービスをご利用になる前に必ずお読みください。',
    sections: [
      {
        title: '1. 規約への同意',
        paragraphs: ['SkillsCat にアクセスまたはこれを利用することで、本規約およびプライバシーポリシーに同意したものとみなされます。同意しない場合はサービスを利用できません。'],
      },
      {
        title: '2. サービス概要',
        paragraphs: [
          'SkillsCat は、AI agent skills を見つけ、共有し、インストールできるオープンプラットフォームです。当カタログには、ユーザーや組織が直接投稿・アップロードしたスキルと、SKILL.md を含む公開 GitHub リポジトリから自動発見・索引化されたエントリの両方が含まれます。当社は以下を提供します。',
        ],
        items: [
          '検索可能な AI agent skills のカタログおよび詳細ページ',
          'ウェブ表示、レジストリ・CLI エンドポイント、ZIP ダウンロード、および OpenClaw 互換・エージェント向け発見インターフェース',
          '個人または組織のスキルを公開、アップロード、公開範囲管理、共有するためのツール',
          '作成者向けの公開範囲管理、公開カタログのライセンス審査、および著作権・掲載停止の受付窓口',
        ],
      },
      {
        title: '3. ユーザーアカウント',
        subsections: [
          {
            title: '3.1 アカウント作成',
            paragraphs: ['一部機能を利用するには GitHub OAuth でのサインインが必要です。API や CLI の一部機能では、アカウントから生成した API トークンも必要です。アカウントとトークンの安全管理は利用者の責任です。'],
          },
          {
            title: '3.2 アカウントの責任',
            paragraphs: ['利用者は次に同意します。'],
            items: ['正確な情報を提供すること', '認証情報を安全に保つこと', '不正アクセスがあれば通知すること', 'アカウントで行われたすべての活動に責任を負うこと'],
          },
        ],
      },
      {
        title: '4. ユーザーコンテンツ',
        subsections: [
          {
            title: '4.1 投稿・アップロードされたスキル',
            paragraphs: ['ウェブ、CLI、または OpenClaw 互換 API を通じてリポジトリ URL を投稿し、またはスキルファイルをアップロード・公開することで、利用者は次を表明します。'],
            items: [
              'そのコンテンツを共有・配布する権利および必要な許諾を有すること',
              'コンテンツおよび宣言されたライセンスが法令や第三者の知的財産権を侵害しないこと',
              '悪意ある、有害な、または誤解を招く内容ではないこと',
            ],
          },
          {
            title: '4.2 投稿コンテンツに関するライセンスの付与',
            paragraphs: [
              'SkillsCat にコンテンツを投稿またはアップロードすることで、利用者は選択した公開範囲と適用ライセンスに従い、投稿したスキルを保存、キャッシュ、表示、パッケージ化、配布、宣伝するための非独占的、全世界的、ロイヤリティフリーのライセンスを SkillsCat に付与します。',
              'このライセンス付与条項は、利用者が自ら投稿またはアップロードしたコンテンツにのみ適用されます。自動発見された第三者の公開 GitHub リポジトリについて、当社は本条項や GitHub 上の公開可視性を再配布許諾の根拠とはしません。',
            ],
          },
          {
            title: '4.3 コンテンツの削除および制限',
            paragraphs: ['当社は、本規約に違反する内容、ライセンス・著作権・セキュリティ上の懸念がある内容、または不適切と判断した内容を、事前通知なく公開カタログから除外、制限、または削除する権利を留保します。'],
          },
        ],
      },
      {
        title: '5. 自動索引、保存、キャッシュおよび配布に関する開示',
        subsections: [
          {
            title: '5.1 自動発見と索引化',
            paragraphs: [
              'SkillsCat は、SKILL.md を含む公開 GitHub リポジトリを自動的に発見・索引化し、スキルディレクトリごとに個別のカタログエントリを作成する場合があります。',
            ],
          },
          {
            title: '5.2 保存およびキャッシュ',
            paragraphs: [
              'カタログおよび配信機能の運用のため、SkillsCat は索引メタデータ（リポジトリ所有者、ソースリンク、スキルパス、名称、説明、ライセンス情報と審査状態、ファイル構造、集計利用統計など）およびスキル本文（SKILL.md や対象となる補助テキストファイル）のキャッシュコピーを、Cloudflare インフラ（D1 データベース、R2 オブジェクトストレージ、KV ストレージ、Cache API・CDN などのエッジ/レスポンスキャッシュ）に保存します。',
            ],
          },
          {
            title: '5.3 配布および提供経路',
            paragraphs: [
              '保存・キャッシュされたコンテンツは、ウェブサイトでの表示、レジストリおよび CLI API での返却、ZIP 形式でのダウンロード提供、ならびに OpenClaw 互換およびエージェント発見インターフェースを通じて提供される場合があります。これらの経路は、リクエストごとに GitHub を再確認することなく、当社のデータベース、オブジェクトストレージ、またはレスポンスキャッシュから直接応答する場合があります。',
            ],
          },
          {
            title: '5.4 ライセンス審査、リポジトリ公開状態の変更およびキャッシュ有効期限',
            paragraphs: [
              '公開ディスカバリー一覧（トップページ、ランキング、カテゴリ、公開検索、おすすめ、レジストリ/OpenClaw 検索など）は、再配布可能なライセンスが確認されたエントリのみを表示します。専有、再配布禁止、独自条項、未確認、またはライセンス未記載のエントリは公開一覧から除外され、SkillsCat CLI でのインストール時にリスク警告が表示されます。',
              'バックグラウンド処理は、索引済み GitHub リポジトリの公開状態、削除、ライセンス変更を定期的に確認します。リポジトリの非公開化、内部限定化、または削除を検出した場合、該当エントリを掲載停止し、D1 レコード、R2 ファイル、アーカイブおよび派生キャッシュを削除します。ただし、データベース、オブジェクトストレージ、CDN、ブラウザのキャッシュ機構により、GitHub 側で公開範囲やライセンスを変更してもすべてのキャッシュ経路が即時に遮断されるわけではなく、配信済みの応答は期限切れまたは無効化されるまで残存する場合があります。',
            ],
          },
        ],
      },
      {
        title: '6. 知的財産、ライセンスおよび作成者による管理',
        subsections: [
          {
            title: '6.1 当社コンテンツ',
            paragraphs: ['SkillsCat のウェブサイト、ロゴ、および独自コンテンツは著作権その他の知的財産法で保護されています。SkillsCat は AGPL-3.0 ライセンスのオープンソースソフトウェアです。'],
          },
          {
            title: '6.2 第三者コンテンツと上流ライセンス',
            paragraphs: [
              'SkillsCat に掲載されるすべてのスキル（投稿または GitHub からの索引化を問いません）は各作成者に帰属し、それぞれの上流ライセンス条件に従います。当社は第三者スキルの所有権を主張せず、作成者の適用ライセンスを超える利用・複製・改変・再配布権を付与しません。',
              'GitHub 上で公開されていること自体は、包括的な再配布ライセンスや商用利用許諾を意味しません。利用者は、スキルの閲覧、ダウンロード、インストールまたは利用を行う前に（CLI のライセンスリスク警告を確認のうえ続行する場合を含みます）、自身の責任において上流ライセンスを確認し遵守する必要があります。',
            ],
          },
          {
            title: '6.3 作成者設定、帰属表示および掲載停止申請',
            paragraphs: [
              `作成者は GitHub でサインインし、${USER_SKILLS_LINK_JA} から既存索引リポジトリの紐付け、個別エントリの非公開・限定公開設定、および新規索引スキルの既定公開範囲を設定できます（認証済み組織は <code>/org/&lt;slug&gt;/settings/skills</code> から管理できます）。`,
              `作成者および権利者は、${SUPPORT_LINK_JA} から帰属表示の修正、キャッシュ本文・ダウンロードの撤回、またはカタログからの削除と今後の索引除外を申請できます。1 回のリポジトリ単位の申請で当該リポジトリの全エントリを対象とでき、リポジトリを非公開にする必要はありません。承認された除外設定は今後の再索引を継続的に防止します。サインイン済みの CLI ユーザーは <code>npx skillscat report &lt;slug&gt; --reason copyright</code> により個別エントリを報告することもできます。`,
            ],
          },
        ],
      },
      {
        title: '7. 許容される利用',
        paragraphs: ['利用者は次の行為を行わないことに同意します。'],
        items: [
          '違法な目的、または第三者の著作権・ライセンス条件に違反する形でサービスを利用すること',
          '悪意あるコードやコンテンツを投稿すること',
          '当社システムへの不正アクセスを試みること',
          'サービスを妨害または中断させること',
          '許可なくデータをスクレイピングまたは収集すること',
          '他者になりすます、または関係を偽ること',
          '適用法令に違反すること',
        ],
      },
      {
        title: '8. 第三者サービス',
        paragraphs: ['当サービスは GitHub（認証、リポジトリデータ、ライセンス確認、コンテンツ取得）、Cloudflare（ホスティング、ストレージ、キャッシュ、セキュリティインフラ）、自動分類・セキュリティ分析用の任意 AI モデルプロバイダー（OpenRouter など）、および任意の OnFire サポートポータルと連携します。これらサービスの利用は、それぞれの規約とポリシーに従います。'],
      },
      {
        title: '9. 保証の否認',
        paragraphs: [
          '本サービスは「現状有姿」かつ「提供可能な範囲」で提供され、明示または黙示を問わず一切の保証を行いません。当社は、サービスが中断せず、安全で、エラーがないことを保証しません。',
          '当プラットフォームに掲載または経由してインストールされるスキルの正確性、完全性、安全性、有用性、またはライセンス適法性も保証しません。自動ライセンス判定は補助的なものであり法的助言ではありません。スキルのインストールと利用は利用者自身の責任で行ってください。',
        ],
      },
      {
        title: '10. 責任の制限',
        paragraphs: ['法令で認められる最大限の範囲で、SkillsCat は、サービス利用に起因する間接的、付随的、特別、結果的、懲罰的損害について責任を負いません。'],
      },
      {
        title: '11. 補償',
        paragraphs: ['利用者は、サービス利用、第三者スキルのライセンス違反を伴うインストールまたは利用、もしくは本規約違反に起因する請求、損害、費用について、SkillsCat および運営者を補償し、免責することに同意します。'],
      },
      {
        title: '12. 規約の変更',
        paragraphs: ['当社はいつでも本規約を変更できます。重要な変更がある場合は、サイト上に通知を掲載します。変更後もサービスを継続利用することで、新しい規約を受け入れたものとみなされます。'],
      },
      {
        title: '13. 利用終了',
        paragraphs: ['当社は、本規約に違反すると判断した場合、または他のユーザーやサービスに有害だと判断した場合、事前通知なくアクセスを停止または終了することがあります。'],
      },
      {
        title: '14. 準拠法',
        paragraphs: ['本規約は、法の抵触原則にかかわらず、適用される法令に従って解釈されます。'],
      },
      {
        title: '15. 連絡先',
        paragraphs: [`著作権、帰属表示、掲載停止またはライセンスに関するお問い合わせは ${SUPPORT_LINK_JA} をご利用ください。本規約全般に関するご質問は ${GITHUB_REPO_LINK_JA} からもご連絡いただけます。`],
      },
      {
        title: '16. オープンソース',
        paragraphs: ['SkillsCat はオープンソースソフトウェアです。ソースコードは AGPL-3.0 ライセンスで公開されています。プロジェクトへの貢献は、同じライセンスで提供されることに同意したものとみなされます。'],
      },
    ],
  },
} as const satisfies LegalCopy;

const ko = {
  privacy: {
    title: '개인정보 처리방침',
    lastUpdated: '최종 업데이트: 2026년 12월 29일',
    lead:
      'SkillsCat(이하 "당사")는 AI agent skills를 찾고, 공유하고, 설치할 수 있는 오픈 플랫폼입니다. 이 개인정보 처리방침은 웹사이트와 서비스를 사용할 때 당사가 정보를 어떻게 수집, 사용, 보호하는지 설명합니다.',
    sections: [
      {
        title: '1. 수집하는 정보',
        subsections: [
          {
            title: '1.1 사용자가 제공하는 정보',
            paragraphs: ['SkillsCat을 사용할 때 당사는 다음 정보를 수집할 수 있습니다.'],
            items: [
              '<strong>계정 정보:</strong> GitHub OAuth로 로그인하면 사용자 이름, 이메일 주소, 프로필 이미지, GitHub 계정 식별자 등을 받습니다.',
              '<strong>제출한 콘텐츠:</strong> 제출하거나 업로드한 스킬, 저장소 URL, SKILL.md 내용, 부속 파일 및 관련 메타데이터.',
              '<strong>공유 및 협업 데이터:</strong> 비공개 스킬을 공유하거나 조직을 관리하는 경우, 해당 권한을 적용하는 데 필요한 사용자 ID 또는 이메일 주소를 저장합니다.',
              '<strong>환경설정 및 자격 정보:</strong> 즐겨찾기, GitHub 색인 공개 범위 기본값, API 토큰 메타데이터, 계정 및 세션 기록. 당사는 회원님이 승인한 작업을 수행하기 위해 GitHub OAuth 액세스 토큰을 저장합니다.',
            ],
          },
          {
            title: '1.2 자동으로 수집되는 정보',
            paragraphs: ['웹사이트나 API에 접근하면 일부 정보를 자동으로 수집합니다.'],
            items: [
              '<strong>보안 및 세션 데이터:</strong> IP 주소와 User-Agent 등의 요청 메타데이터는 인증 보안, 남용 방지, 속도 제한을 위해 처리될 수 있습니다.',
              '<strong>사용 이벤트:</strong> 스킬 조회(접근), 제출, 설치, 다운로드, 즐겨찾기 추가 및 해제 등의 집계 제품 이벤트와 타임스탬프를 기록합니다.',
              '<strong>인프라 로그:</strong> Cloudflare 인프라는 안정성과 보안을 위해 운영 로그를 생성할 수 있습니다.',
            ],
          },
        ],
      },
      {
        title: '2. 정보 이용 목적',
        paragraphs: ['수집한 정보는 다음과 같은 목적으로 사용됩니다.'],
        items: [
          '서비스 제공 및 유지',
          '사용자 신원 확인 및 계정 관리',
          '스킬 제출 또는 업로드 처리, 카탈로그 유지, 공개 범위 및 라이선스 정책 적용',
          '비공개, 목록 비공개, 공유 스킬의 접근 제어',
          '트렌드, 조회, 설치 및 다운로드 지표 등의 집계 통계 생성',
          'API 토큰, 알림, GitHub 색인 설정, 조직 권한 등 계정 기능 제공',
          '저작권, 저작자 표시 및 게시 중단 문의 처리',
          '사기 또는 남용 탐지와 방지',
        ],
      },
      {
        title: '3. 정보 공유',
        paragraphs: ['당사는 개인정보를 제3자에게 판매, 거래 또는 임대하지 않습니다. 다만 다음 상황에서는 정보를 공유할 수 있습니다.'],
        items: [
          '<strong>공개 콘텐츠:</strong> 공개 스킬과 관련 공개 프로필 정보는 다른 사용자에게 보입니다.',
          '<strong>서비스 제공업체:</strong> Cloudflare(호스팅, CDN, D1, KV, R2 및 보안 인프라), GitHub(OAuth 및 저장소 API), 선택적 AI 모델 제공업체(OpenRouter 등, 자동 분류 및 보안 분석용), 선택적 OnFire 지원 포털(지원 티켓 포털을 열 때 포털 세션 토큰 발급을 위해 SkillsCat 계정 식별자만 전달), Google Fonts(폰트 제공) 등을 사용합니다.',
          '<strong>협업 기능:</strong> 비공개 스킬을 다른 사용자나 이메일 주소와 공유하면 해당 권한 데이터가 저장되어 접근 제어에 사용됩니다.',
          '<strong>법적 요구:</strong> 법률에 따라 요구되거나 당사의 권리를 보호하기 위해 필요한 경우.',
        ],
      },
      {
        title: '4. 데이터 저장 및 보안',
        paragraphs: ['데이터는 주로 Cloudflare 인프라(D1, KV, R2 및 엣지/응답 캐시 포함)에 저장됩니다. 색인된 공개 스킬의 메타데이터 및 본문 캐시 사본의 저장과 정리 방식은 서비스 약관에 설명되어 있습니다. 당사는 개인정보를 무단 접근, 변경, 공개, 파기로부터 보호하기 위해 합리적인 기술적·조직적 조치를 시행합니다.'],
      },
      {
        title: '5. 제3자 서비스',
        paragraphs: ['당사 서비스는 다음과 같은 제3자 서비스와 연동됩니다.'],
        items: [
          '<strong>GitHub:</strong> OAuth 인증, 저장소 메타데이터 및 콘텐츠 조회, 라이선스 확인에 사용합니다. 스킬 관리 화면에서 ‘스킬 새로고침’을 누르면 해당 새로고침에 한해 회원님의 토큰과 개인 GitHub API 할당량을 사용하여 지정한 공개 저장소만 읽을 수 있습니다. 다른 사용자의 요청이나 정기적인 자동 수집에는 회원님의 토큰이나 할당량을 사용하지 않습니다.',
          '<strong>Cloudflare:</strong> 호스팅, CDN, D1, KV, R2, Queues, Cache API 및 보안 서비스.',
          '<strong>OpenRouter 및 구성된 AI 제공업체(선택 사항):</strong> 설정된 경우 자동 스킬 분류 및 보안 분석.',
          '<strong>OnFire(선택 사항):</strong> 활성화된 경우 비공개 지원, 저작권 및 게시 중단 티켓 포털 제공. 포털을 열 때 SkillsCat 계정 식별자만 전달됩니다. 지원 양식을 제출하면 입력한 제목과 본문도 OnFire에 전달됩니다. 인증이 활성화된 경우 Cloudflare Turnstile이 남용 방지를 위해 브라우저 신호를 처리합니다.',
          '<strong>Google Fonts:</strong> 웹 폰트 제공.',
        ],
      },
      {
        title: '6. 사용자의 권리',
        paragraphs: ['사용자는 다음을 수행할 수 있습니다.'],
        items: [
          '계정 설정에서 계정을 삭제할 수 있습니다. 삭제 시 세션, 토큰, 즐겨찾기, 비공개 스킬 및 관련 계정 데이터가 제거됩니다.',
          '공개 스킬은 공개 기록으로 유지되며 계정 삭제 후 계정과의 연결만 해제된다는 점을 이해할 수 있습니다. 이후 같은 GitHub 계정으로 다시 로그인하면 다시 연결할 수 있습니다.',
          `${USER_SKILLS_LINK_KO}에서 GitHub 색인 스킬의 공개 범위와 기본값을 관리하고, 제품 설정에서 즐겨찾기, API 토큰, 공유 스킬 권한을 관리할 수 있습니다.`,
          'GitHub 계정을 통해 핵심 프로필 정보를 업데이트할 수 있습니다.',
          `저작권, 저작자 표시, 게시 중단 또는 추가적인 개인정보 요청은 ${SUPPORT_LINK_KO} 또는 ${GITHUB_REPO_LINK_KO}를 통해 문의할 수 있습니다.`,
        ],
      },
      {
        title: '7. 쿠키',
        paragraphs: ['당사는 인증, 세션 관리, 언어 선택과 같은 UI 환경설정 저장을 위해 필수 쿠키를 사용합니다. 광고 쿠키나 제3자 추적 쿠키는 사용하지 않습니다.'],
      },
      {
        title: '8. 아동의 개인정보',
        paragraphs: ['당사 서비스는 13세 미만 아동을 대상으로 하지 않습니다. 당사는 13세 미만 아동의 개인정보를 고의로 수집하지 않습니다.'],
      },
      {
        title: '9. 정책 변경',
        paragraphs: ['당사는 이 개인정보 처리방침을 수시로 업데이트할 수 있습니다. 변경 시 이 페이지에 새 정책을 게시하고 최종 업데이트 날짜를 수정합니다.'],
      },
      {
        title: '10. 문의하기',
        paragraphs: [`이 개인정보 처리방침에 대한 질문이 있다면 ${SUPPORT_LINK_KO} 또는 ${GITHUB_REPO_LINK_KO}를 통해 문의해 주세요.`],
      },
      {
        title: '11. 오픈소스',
        paragraphs: [`SkillsCat은 AGPL-3.0 라이선스의 오픈소스 소프트웨어입니다. 소스 코드와 데이터 처리 관행은 ${GITHUB_REPO_LINK_KO}에서 확인할 수 있습니다.`],
      },
    ],
  },
  terms: {
    title: '서비스 약관',
    lastUpdated: '최종 업데이트: 2026년 12월 4일',
    lead: 'SkillsCat에 접근하거나 이를 이용함으로써 본 서비스 약관에 동의하게 됩니다. 웹사이트, CLI, 레지스트리 API 및 관련 서비스를 사용하기 전에 주의 깊게 읽어 주세요.',
    sections: [
      {
        title: '1. 약관 수락',
        paragraphs: ['SkillsCat에 접근하거나 이를 이용함으로써 본 약관과 개인정보 처리방침에 동의하게 됩니다. 동의하지 않으면 서비스를 이용할 수 없습니다.'],
      },
      {
        title: '2. 서비스 설명',
        paragraphs: [
          'SkillsCat은 AI agent skills를 찾고, 공유하고, 설치할 수 있는 오픈 플랫폼입니다. 카탈로그에는 사용자나 조직이 직접 제출·업로드한 스킬과 SKILL.md가 포함된 공개 GitHub 저장소에서 자동 발견 및 색인된 항목이 모두 포함됩니다. 당사는 다음을 제공합니다.',
        ],
        items: [
          '검색 가능한 AI agent skills 카탈로그 및 상세 페이지',
          '웹 페이지, 레지스트리 및 CLI API, ZIP 다운로드 엔드포인트, OpenClaw 호환 및 에이전트 탐색 인터페이스',
          '개인 또는 조직의 스킬을 게시, 업로드, 공개 범위 관리 및 공유하는 도구',
          '제작자 공개 범위 제어, 공개 탐색용 라이선스 심사, 저작권 및 게시 중단 요청 채널',
        ],
      },
      {
        title: '3. 사용자 계정',
        subsections: [
          {
            title: '3.1 계정 생성',
            paragraphs: ['일부 기능에 접근하려면 GitHub OAuth로 로그인해야 합니다. 일부 API 및 CLI 기능은 계정에서 생성한 API 토큰도 필요합니다. 계정과 토큰 보안은 사용자의 책임입니다.'],
          },
          {
            title: '3.2 계정 책임',
            paragraphs: ['사용자는 다음에 동의합니다.'],
            items: ['정확한 정보를 제공할 것', '계정 자격 정보를 안전하게 보관할 것', '무단 접근이 발생하면 통지할 것', '계정에서 발생한 모든 활동에 책임을 질 것'],
          },
        ],
      },
      {
        title: '4. 사용자 콘텐츠',
        subsections: [
          {
            title: '4.1 제출 및 업로드된 스킬',
            paragraphs: ['웹, CLI 또는 OpenClaw 호환 API를 통해 저장소 URL을 제출하거나 스킬 파일을 업로드·게시하면 다음을 진술하는 것으로 간주됩니다.'],
            items: [
              '해당 콘텐츠를 공유하고 배포할 권리와 필요한 허가를 보유함',
              '콘텐츠와 명시된 라이선스가 법률이나 제3자 지식재산권을 침해하지 않음',
              '콘텐츠가 악성, 유해, 기만적이지 않음',
            ],
          },
          {
            title: '4.2 제출 콘텐츠에 대한 라이선스 부여',
            paragraphs: [
              'SkillsCat에 콘텐츠를 제출하거나 업로드하면 선택한 공개 범위와 적용 라이선스에 따라 플랫폼에서 해당 스킬을 저장, 캐시, 표시, 패키징, 배포, 홍보할 수 있는 비독점적이고 전 세계적이며 로열티 없는 라이선스를 SkillsCat에 부여하게 됩니다.',
              '이 제출 라이선스 부여 조항은 사용자가 직접 제출하거나 업로드한 콘텐츠에만 적용됩니다. 자동으로 발견된 제3자의 공개 GitHub 저장소에 대해 당사는 본 조항이나 GitHub의 공개 상태를 재배포 허가 근거로 삼지 않습니다.',
            ],
          },
          {
            title: '4.3 콘텐츠 삭제 및 제한',
            paragraphs: ['당사는 본 약관을 위반하거나 라이선스·저작권·보안 우려가 있거나 부적절하다고 판단되는 콘텐츠를 사전 통지 없이 공개 탐색에서 제외하거나 제한·제거할 권리를 보유합니다.'],
          },
        ],
      },
      {
        title: '5. 자동 색인, 저장, 캐시 및 배포에 관한 고지',
        subsections: [
          {
            title: '5.1 자동 발견 및 색인',
            paragraphs: [
              'SkillsCat은 SKILL.md 파일이 포함된 공개 GitHub 저장소를 자동으로 발견하고 색인하며, 각 스킬 디렉터리별로 별도의 카탈로그 항목을 생성할 수 있습니다.',
            ],
          },
          {
            title: '5.2 저장 및 캐시',
            paragraphs: [
              '카탈로그 및 제공 기능을 운영하기 위해 SkillsCat은 색인 메타데이터(저장소 소유자, 원본 링크, 스킬 경로, 이름, 설명, 라이선스 메타데이터 및 심사 상태, 파일 구조, 집계 사용 지표 등)와 스킬 본문(SKILL.md 및 대상 보조 텍스트 파일)의 캐시 사본을 Cloudflare 인프라(D1 데이터베이스, R2 객체 스토리지, KV 스토리지, Cache API 및 CDN 응답 캐시)에 저장합니다.',
            ],
          },
          {
            title: '5.3 배포 및 제공 경로',
            paragraphs: [
              '저장 또는 캐시된 스킬 콘텐츠는 웹사이트에 표시되거나, 레지스트리 및 CLI API를 통해 반환되거나, ZIP 파일로 패키징되어 다운로드로 제공되거나, OpenClaw 호환 및 에이전트 탐색 인터페이스를 통해 제공될 수 있습니다. 이러한 제공 및 다운로드 경로는 요청마다 GitHub를 다시 확인하지 않고 당사의 데이터베이스, 객체 스토리지 또는 응답 캐시에서 직접 응답할 수 있습니다.',
            ],
          },
          {
            title: '5.4 라이선스 심사, 원본 공개 상태 변경 및 캐시 만료',
            paragraphs: [
              '공개 탐색 목록(홈, 순위, 카테고리, 공개 검색, 추천, 레지스트리/OpenClaw 검색 포함)은 재배포 가능한 라이선스가 확인된 항목만 표시합니다. 독점, 재배포 금지, 사용자 정의, 미확인 또는 라이선스가 누락된 항목은 공개 탐색에서 보류되며 SkillsCat CLI 설치 시 위험 경고가 표시됩니다.',
              '백그라운드 점검은 색인된 GitHub 저장소의 공개 상태, 삭제 여부 및 라이선스 변경을 주기적으로 확인합니다. GitHub 저장소가 비공개 또는 내부 전용으로 전환되거나 삭제된 것이 확인되면 해당 항목을 내리고 데이터베이스 레코드, R2 파일, 아카이브 및 파생 캐시를 정리합니다. 다만 데이터베이스, 객체 스토리지, CDN 및 브라우저 캐시 특성상 GitHub에서 저장소 공개 상태나 라이선스를 변경하더라도 모든 캐시 경로가 즉시 차단되지는 않으며, 기존에 캐시된 응답은 만료되거나 무효화될 때까지 유지될 수 있습니다.',
            ],
          },
        ],
      },
      {
        title: '6. 지식재산권, 라이선스 및 제작자 제어',
        subsections: [
          {
            title: '6.1 당사 콘텐츠',
            paragraphs: ['SkillsCat 웹사이트, 로고 및 원본 콘텐츠는 저작권 및 기타 지식재산권 법률의 보호를 받습니다. SkillsCat은 AGPL-3.0 라이선스의 오픈소스 소프트웨어입니다.'],
          },
          {
            title: '6.2 제3자 콘텐츠 및 원본 라이선스',
            paragraphs: [
              'SkillsCat에 등록된 모든 스킬(사용자 제출 또는 GitHub 자동 색인 여부 불문)의 소유권은 각 제작자에게 있으며 각 원본 라이선스 조건의 적용을 받습니다. 당사는 제3자 스킬의 소유권을 주장하지 않으며 제작자의 적용 라이선스를 초과하는 사용·복제·수정·재배포 권리를 부여하지 않습니다.',
              'GitHub에서의 공개 상태가 곧 포괄적인 재배포 또는 상업적 라이선스를 의미하지는 않습니다. 사용자는 스킬을 열람, 다운로드, 설치 또는 사용하기 전(CLI 라이선스 위험 경고를 확인하고 계속 설치하는 경우 포함) 원본 라이선스를 직접 확인하고 준수할 전적인 책임이 있습니다.',
            ],
          },
          {
            title: '6.3 제작자 제어, 저작자 표시 및 게시 중단 요청',
            paragraphs: [
              `제작자는 GitHub로 로그인하여 ${USER_SKILLS_LINK_KO}에서 기존 색인 저장소를 연결하고 개별 항목을 비공개 또는 목록 비공개로 전환하며 향후 새로 색인되는 스킬의 기본 공개 범위를 설정할 수 있습니다(인증된 조직은 <code>/org/&lt;slug&gt;/settings/skills</code>에서 관리).`,
              `제작자와 권리자는 ${SUPPORT_LINK_KO}를 통해 저작자 표시 정정, 캐시된 본문 및 다운로드 철회, 또는 카탈로그 제거 및 향후 색인 제외를 요청할 수 있습니다. 저장소 단위의 단일 요청으로 해당 저장소의 모든 항목을 포괄할 수 있으며, 요청을 위해 저장소를 비공개로 전환할 필요는 없습니다. 검토 후 확정된 제외 규칙은 향후 재색인을 지속적으로 차단합니다. 로그인한 CLI 사용자는 <code>npx skillscat report &lt;slug&gt; --reason copyright</code>로 개별 항목을 신고할 수도 있습니다.`,
            ],
          },
        ],
      },
      {
        title: '7. 허용되는 사용',
        paragraphs: ['사용자는 다음 행위를 하지 않기로 동의합니다.'],
        items: [
          '불법적인 목적이나 제3자의 저작권 또는 라이선스 조건을 위반하여 서비스를 사용하는 행위',
          '악성 코드나 콘텐츠를 제출하는 행위',
          '당사 시스템에 무단 접근을 시도하는 행위',
          '서비스를 방해하거나 중단시키는 행위',
          '허가 없이 데이터를 스크래핑하거나 수집하는 행위',
          '타인을 사칭하거나 소속을 허위로 표시하는 행위',
          '적용 가능한 법률 또는 규정을 위반하는 행위',
        ],
      },
      {
        title: '8. 제3자 서비스',
        paragraphs: ['당사 서비스는 GitHub(인증, 저장소 데이터, 라이선스 확인 및 콘텐츠 접근), Cloudflare(호스팅, 저장소, 캐시 및 보안 인프라), 자동 분류 및 보안 분석에 사용되는 선택적 AI 모델 제공업체(OpenRouter 등), 선택적 OnFire 지원 포털과 연동됩니다. 이러한 서비스 사용은 각 서비스의 약관과 정책을 따릅니다.'],
      },
      {
        title: '9. 보증 부인',
        paragraphs: [
          '본 서비스는 "있는 그대로" 그리고 "제공 가능한 범위" 내에서 제공되며, 명시적이든 묵시적이든 어떠한 보증도 제공하지 않습니다. 당사는 서비스가 중단되지 않거나 안전하거나 오류가 없을 것이라고 보증하지 않습니다.',
          '플랫폼에 등록되거나 플랫폼을 통해 설치되는 스킬의 정확성, 완전성, 안전성, 유용성 또는 라이선스 적법성도 보장하지 않습니다. 자동 라이선스 판별은 참고용이며 법률 자문이 아닙니다. 스킬 설치와 사용은 사용자 본인의 책임입니다.',
        ],
      },
      {
        title: '10. 책임 제한',
        paragraphs: ['법이 허용하는 최대 한도 내에서, SkillsCat은 서비스 사용으로 인해 발생하는 간접적, 부수적, 특별, 결과적 또는 징벌적 손해에 대해 책임을 지지 않습니다.'],
      },
      {
        title: '11. 면책',
        paragraphs: ['사용자는 서비스 사용, 제3자 스킬의 라이선스를 위반한 설치 또는 사용, 또는 본 약관 위반으로 인해 발생하는 모든 청구, 손해, 비용에 대해 SkillsCat과 운영자를 면책하고 보호하는 데 동의합니다.'],
      },
      {
        title: '12. 약관 변경',
        paragraphs: ['당사는 언제든지 본 약관을 수정할 수 있습니다. 중요한 변경이 있을 경우 웹사이트에 공지합니다. 변경 후에도 서비스를 계속 사용하면 새로운 약관에 동의한 것으로 간주됩니다.'],
      },
      {
        title: '13. 종료',
        paragraphs: ['당사는 사용자의 행위가 본 약관을 위반하거나 다른 사용자 또는 서비스에 해롭다고 판단되는 경우 사전 통지 없이 서비스 접근을 종료하거나 중단할 수 있습니다.'],
      },
      {
        title: '14. 준거법',
        paragraphs: ['본 약관은 법률 충돌 원칙과 관계없이 적용 가능한 법률에 따라 해석되고 적용됩니다.'],
      },
      {
        title: '15. 연락처',
        paragraphs: [`저작권, 저작자 표시, 게시 중단 또는 라이선스 관련 문의는 ${SUPPORT_LINK_KO}를 이용해 주세요. 본 약관에 관한 일반 질문은 ${GITHUB_REPO_LINK_KO}를 통해서도 문의할 수 있습니다.`],
      },
      {
        title: '16. 오픈소스',
        paragraphs: ['SkillsCat은 오픈소스 소프트웨어입니다. 소스 코드는 AGPL-3.0 라이선스로 제공됩니다. 프로젝트에 기여함으로써 동일한 라이선스로 기여물이 배포되는 것에 동의하게 됩니다.'],
      },
    ],
  },
} as const satisfies LegalCopy;

const copyByLocale: Record<SupportedLocale, LegalCopy> = {
  en,
  // Legal documents are not translated into Catalan yet; retain the English original.
  ca: en,
  'zh-CN': zhCN,
  ja,
  ko,
};

export function getLegalDocument(locale: SupportedLocale, type: keyof LegalCopy): LegalDocument {
  return copyByLocale[locale][type];
}
