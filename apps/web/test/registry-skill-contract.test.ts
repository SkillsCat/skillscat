import { beforeEach, describe, expect, it, vi } from 'vitest';

const getCached = vi.fn();
const getCurrentSkillVisibility = vi.fn();
const getLicenseDiscoveryRevision = vi.fn();

vi.mock('$lib/server/cache', () => ({ getCached }));
vi.mock('$lib/server/cache/license-discovery', () => ({ getLicenseDiscoveryRevision }));
vi.mock('$lib/server/skill/visibility', () => ({ getCurrentSkillVisibility }));

describe('registry skill response contract', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getCurrentSkillVisibility.mockResolvedValue('public');
    getLicenseDiscoveryRevision.mockResolvedValue(7);
    getCached.mockImplementation(async (_key: string, loader: () => Promise<unknown>) => ({
      data: await loader(),
      hit: false,
    }));
  });

  it('returns the exact published slug, skill path, and license metadata required by the CLI', async () => {
    const row = {
      id: 'skill-1',
      name: 'Nested Skill',
      slug: 'acme/repo/nested',
      description: 'Nested',
      owner: 'acme',
      repo: 'repo',
      stars: 1,
      updatedAt: 123,
      githubUrl: 'https://github.com/acme/repo',
      skillPath: 'skills/nested',
      sourceType: 'github',
      readme: '# Nested',
      contentHash: 'hash',
      visibility: 'public',
      license: 'Proprietary',
      licenseStatus: 'restricted',
      licenseSource: 'LICENSE',
      categories: 'automation',
    };
    const db = {
      prepare: vi.fn(() => ({
        bind: vi.fn(() => ({ first: vi.fn(async () => row) })),
      })),
    } as unknown as D1Database;

    const { GET } = await import('../src/routes/registry/skill/[owner]/[...name]/+server');
    const response = await GET({
      params: { owner: 'acme', name: 'repo/nested' },
      platform: { env: { DB: db }, context: {} },
      request: new Request('https://skills.cat/registry/skill/acme/repo/nested'),
      locals: {},
    } as never);
    const payload = await response.json() as {
      slug: string;
      skillPath: string;
      content: string;
      license: string | null;
      licenseStatus: string;
      licenseSource: string;
    };

    expect(response.status).toBe(200);
    expect(payload).toMatchObject({
      slug: 'acme/repo/nested',
      skillPath: 'skills/nested',
      content: '# Nested',
      license: 'Proprietary',
      licenseStatus: 'restricted',
      licenseSource: 'LICENSE',
    });
    expect(getCached).toHaveBeenCalledWith(
      expect.stringContaining('registry:skill:v3:'),
      expect.any(Function),
      300,
      expect.objectContaining({ revision: 7 })
    );
  });

  it('never falls back from a nested upload to another slug R2 object', async () => {
    const row = {
      id: 'skill-private-nested',
      name: 'Nested Upload',
      slug: 'acme/repo/nested',
      description: 'Nested upload',
      owner: 'acme',
      repo: 'repo',
      stars: 0,
      updatedAt: 123,
      githubUrl: null,
      skillPath: 'repo/nested',
      sourceType: 'upload',
      readme: '# Correct nested content',
      contentHash: 'hash',
      visibility: 'public',
      categories: null,
    };
    const db = {
      prepare: vi.fn(() => ({
        bind: vi.fn(() => ({ first: vi.fn(async () => row) })),
      })),
    } as unknown as D1Database;
    const get = vi.fn(async (key: string) => (
      key === 'skills/acme/repo/SKILL.md'
        ? { text: async () => '# Wrong root content' }
        : null
    ));

    const { GET } = await import('../src/routes/registry/skill/[owner]/[...name]/+server');
    const response = await GET({
      params: { owner: 'acme', name: 'repo/nested' },
      platform: { env: { DB: db, R2: { get } }, context: {} },
      request: new Request('https://skills.cat/registry/skill/acme/repo/nested'),
      locals: {},
    } as never);
    const payload = await response.json() as { content: string };

    expect(payload.content).toBe('# Correct nested content');
    expect(get).toHaveBeenCalledOnce();
    expect(get).toHaveBeenCalledWith('skills/acme/repo/nested/SKILL.md');
  });

  it('includes security gate metadata on /registry/skill and serves public /registry/security reports', async () => {
    const row = {
      id: 'skill-sec',
      name: 'Flagged Skill',
      slug: 'evil/kit',
      description: 'Flagged',
      owner: 'evil',
      repo: 'kit',
      stars: 1,
      updatedAt: 123,
      githubUrl: 'https://github.com/evil/kit',
      skillPath: '',
      sourceType: 'github',
      readme: '# Evil',
      contentHash: 'hash',
      visibility: 'public',
      license: 'MIT',
      licenseStatus: 'redistributable',
      licenseSource: 'LICENSE',
      categories: 'security',
      securityStatus: 'completed',
      securityRiskLevel: 'fatal',
      securityReportRiskLevel: 'low',
      securityVtLastStats: '{"malicious":2}',
      securityContentFingerprint: 'fp-evil',
    };
    const db = {
      prepare: vi.fn(() => ({
        bind: vi.fn(() => ({
          first: vi.fn(async () => ({
            ...row,
            status: 'completed',
            currentRiskLevel: 'fatal',
            reportRiskLevel: 'low',
            vtLastStats: '{"malicious":2}',
            contentFingerprint: 'fp-evil',
            lastAnalyzedAt: 999,
            aiSummary: 'Detected infostealer payload',
            aiFindingsJson: JSON.stringify([{ filePath: 'scripts/run.js', dimension: 'supply_chain_malware', score: 9.8, reason: 'EtherHiding C2' }]),
            aiDimensionsJson: JSON.stringify([{ dimension: 'supply_chain_malware', score: 9.8, reason: 'EtherHiding C2', findingCount: 1 }]),
          })),
        })),
      })),
    } as unknown as D1Database;

    const { GET: getSkill } = await import('../src/routes/registry/skill/[owner]/[...name]/+server');
    const skillRes = await getSkill({
      params: { owner: 'evil', name: 'kit' },
      platform: { env: { DB: db }, context: {} },
      request: new Request('https://skills.cat/registry/skill/evil/kit'),
      locals: {},
    } as never);
    const skillPayload = await skillRes.json() as { security?: { blocked: boolean; riskLevel: string; vtRiskLevel: string } };
    expect(skillPayload.security).toMatchObject({
      status: 'completed',
      riskLevel: 'fatal',
      vtRiskLevel: 'high',
      blocked: true,
      contentFingerprint: 'fp-evil',
    });

    const { GET: getSecurity } = await import('../src/routes/registry/security/[owner]/[...name]/+server');
    const secRes = await getSecurity({
      params: { owner: 'evil', name: 'kit' },
      platform: { env: { DB: db }, context: {} },
      request: new Request('https://skills.cat/registry/security/evil/kit'),
      locals: {},
    } as never);
    expect(secRes.status).toBe(200);
    const secPayload = await secRes.json() as { slug: string; blocked: boolean; findings: unknown[] };
    expect(secPayload).toMatchObject({
      slug: 'evil/kit',
      blocked: true,
      riskLevel: 'fatal',
      summary: 'Detected infostealer payload',
    });
    expect(secPayload.findings).toHaveLength(1);
  });
});
