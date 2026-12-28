import { describe, expect, it } from 'vitest';
import {
  buildAgentInstallPrompt,
  buildSkillInstallData,
  buildSkillscatInstallCommand,
  buildSkillscatRepoInstallCommand,
  buildVercelSkillsInstallCommand,
  splitShellCommand,
} from '../src/lib/skill-install';

describe('buildSkillscatInstallCommand', () => {
  it('uses the slug for root GitHub skills', () => {
    expect(buildSkillscatInstallCommand({
      slug: 'testowner/testrepo',
      sourceType: 'github',
      repoOwner: 'testowner',
      repoName: 'testrepo',
    })).toBe('npx skillscat add testowner/testrepo');
  });

  it('uses the exact slug for multi-skill GitHub skills', () => {
    expect(buildSkillscatInstallCommand({
      slug: 'testowner/testrepo/nested-skill',
      skillName: 'Nested Skill',
      skillPath: 'skills/nested-skill',
      sourceType: 'github',
      repoOwner: 'testowner',
      repoName: 'testrepo',
    })).toBe('npx skillscat add testowner/testrepo/nested-skill');
  });

  it('falls back to slug for uploaded skills', () => {
    expect(buildSkillscatInstallCommand({
      slug: 'testowner/uploaded-skill',
    })).toBe('npx skillscat add testowner/uploaded-skill');
  });

  it('falls back to exact slug for colliding GitHub root skills', () => {
    expect(buildSkillscatInstallCommand({
      slug: 'testowner/testrepo-ab12',
      skillName: 'Test Repo',
      sourceType: 'github',
      repoOwner: 'testowner',
      repoName: 'testrepo',
    })).toBe('npx skillscat add testowner/testrepo-ab12');
  });
});

describe('buildSkillscatRepoInstallCommand', () => {
  it('keeps repo shorthand for root GitHub skills', () => {
    expect(buildSkillscatRepoInstallCommand({
      slug: 'testowner/testrepo',
      sourceType: 'github',
      repoOwner: 'testowner',
      repoName: 'testrepo',
    })).toBe('npx skillscat add testowner/testrepo');
  });

  it('supports repo plus --skill for multi-skill GitHub skills', () => {
    expect(buildSkillscatRepoInstallCommand({
      slug: 'testowner/testrepo/nested-skill',
      skillName: 'Nested Skill',
      skillPath: 'skills/nested-skill',
      sourceType: 'github',
      repoOwner: 'testowner',
      repoName: 'testrepo',
    })).toBe('npx skillscat add testowner/testrepo --skill "Nested Skill"');
  });
});

describe('buildVercelSkillsInstallCommand', () => {
  it('uses add subcommand for root GitHub skills', () => {
    expect(buildVercelSkillsInstallCommand({
      slug: 'testowner/testrepo',
      sourceType: 'github',
      repoOwner: 'testowner',
      repoName: 'testrepo',
    })).toBe('npx skills add testowner/testrepo');
  });

  it('uses --skill for multi-skill GitHub skills', () => {
    expect(buildVercelSkillsInstallCommand({
      slug: 'testowner/testrepo/nested-skill',
      skillName: 'Nested Skill',
      skillPath: 'skills/nested-skill',
      sourceType: 'github',
      repoOwner: 'testowner',
      repoName: 'testrepo',
    })).toBe('npx skills add testowner/testrepo --skill "Nested Skill"');
  });

  it('returns null for uploaded skills', () => {
    expect(buildVercelSkillsInstallCommand({
      slug: 'testowner/uploaded-skill',
      sourceType: 'upload',
    })).toBeNull();
  });
});

describe('splitShellCommand', () => {
  it('keeps quoted skill names together', () => {
    expect(splitShellCommand('npx skills add testowner/testrepo --skill "Nested Skill"')).toEqual([
      'npx',
      'skills',
      'add',
      'testowner/testrepo',
      '--skill',
      '"Nested Skill"',
    ]);
  });
});

describe('buildAgentInstallPrompt', () => {
  it.each(['public', 'private', 'unlisted'] as const)('localizes the Catalan %s prompt without changing installation commands or bundle paths', (visibility) => {
    const target = {
      slug: 'testowner/nested-skill',
      skillName: 'Original Skill Name',
      repoOwner: 'testowner',
      repoName: 'multi-skill-repo',
      skillPath: 'skills/nested',
      sourceType: 'github' as const,
      visibility,
    };
    const prompt = buildAgentInstallPrompt(target, 'ca');
    const english = buildAgentInstallPrompt(target);
    expect(prompt).toContain('Instal·la aquest skill de SkillsCat');
    expect(prompt).toContain('Skill: Original Skill Name');
    expect(prompt).toContain('Repositori: testowner/multi-skill-repo');
    expect(prompt).toContain(`Ordre:\nnpx skillscat add testowner/nested-skill${visibility === 'private' ? ' --private' : ''} --yes`);
    expect(prompt).not.toContain('--skill');
    expect(prompt.match(/https:\/\/\S+/g)).toEqual(english.match(/https:\/\/\S+/g));
    if (visibility === 'private') {
      expect(prompt).toContain('Aquest skill és privat.');
      expect(prompt).toContain('npx skillscat login');
    } else if (visibility === 'unlisted') {
      expect(prompt).toContain('Aquest skill no és llistat.');
    }
  });

  it('uses the slug-based SkillsCat command for public GitHub skills', () => {
    const prompt = buildAgentInstallPrompt({
      slug: 'testowner/testrepo/nested-skill',
      skillName: 'Nested Skill',
      skillPath: 'skills/nested-skill',
      sourceType: 'github',
      repoOwner: 'testowner',
      repoName: 'testrepo',
      visibility: 'public',
    });

    expect(prompt).toContain('Install this SkillsCat skill into the current workspace.');
    expect(prompt).toContain('Command:\nnpx skillscat add testowner/testrepo/nested-skill --yes');
    expect(prompt).not.toContain('Preferred command:');
    expect(prompt).not.toContain('Fallback command:');
    expect(prompt).not.toContain('Alternate SkillsCat command:');
    expect(prompt).toContain('https://skills.cat/api/skills/testowner%2Ftestrepo%2Fnested-skill/files');
  });

  it('adds private-auth guidance when the skill is private', () => {
    const prompt = buildAgentInstallPrompt({
      slug: 'testowner/private-skill',
      skillName: 'Private Skill',
      sourceType: 'upload',
      visibility: 'private',
    });

    expect(prompt).toContain('This skill is private.');
    expect(prompt).toContain('npx skillscat login');
    expect(prompt).not.toContain('Fallback command:');
  });
});

describe('buildSkillInstallData', () => {
  it('returns both CLI methods for public GitHub skills', () => {
    expect(buildSkillInstallData({
      slug: 'testowner/testrepo',
      skillName: 'Test Repo',
      sourceType: 'github',
      repoOwner: 'testowner',
      repoName: 'testrepo',
      visibility: 'public',
    }).cli).toEqual([
      { id: 'skillscat', command: 'npx skillscat add testowner/testrepo' },
      { id: 'skills', command: 'npx skills add testowner/testrepo' },
    ]);
  });

  it('keeps only the SkillsCat CLI for non-public installs', () => {
    expect(buildSkillInstallData({
      slug: 'testowner/private-skill',
      skillName: 'Private Skill',
      sourceType: 'github',
      repoOwner: 'testowner',
      repoName: 'private-skill',
      visibility: 'private',
    }).cli).toEqual([
      { id: 'skillscat', command: 'npx skillscat add testowner/private-skill --private' },
    ]);
  });
});
