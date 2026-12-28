import { error, heading, hint, quoteShellArgument, skillSummary, spinner, warn } from '../utils/core/ui';
import { selectOne } from '../utils/core/prompts';
import { verboseConfig } from '../utils/core/verbose';
import { searchSkills, type RegistrySearchResult, type RegistrySearchSkill } from '../utils/api/registry';
import { add } from './add';

interface SearchOptions {
  category?: string;
  limit?: string;
  page?: string;
  private?: boolean;
  json?: boolean;
  interactive?: boolean;
}

function printSkill(skill: RegistrySearchSkill, index: number): void {
  const visibility = skill.visibility ?? 'public';
  skillSummary({
    index,
    identifier: skill.slug || skill.name,
    name: skill.name,
    highlight: visibility !== 'public' ? `Visibility: ${visibility}` : undefined,
    metadata: [
      ...(!skill.slug ? [`Repository ${skill.owner}/${skill.repo}`] : []),
      ...((visibility === 'public' || skill.stars > 0) ? [`${skill.stars} ${skill.stars === 1 ? 'star' : 'stars'}`] : []),
      skill.platform === 'gitlab' ? 'GitLab' : '',
      skill.categories.join(', '),
    ],
    description: skill.description,
  });
}

function pageCommand(query: string | undefined, options: SearchOptions, page: number): string {
  const args = ['npx', 'skillscat', 'search'];
  if (options.private) args.push('--private');
  if (options.category) args.push('--category', options.category);
  if (options.limit && options.limit !== '20') args.push('--limit', options.limit);
  if (page > 1) args.push('--page', String(page));
  if (query?.startsWith('-')) args.push('--');
  if (query) args.push(query);
  return args.map((arg) => quoteShellArgument(arg)).join(' ');
}

function installCommand(skill: RegistrySearchSkill): string {
  return `npx skillscat add ${quoteShellArgument(skill.slug!)}${skill.visibility === 'private' ? ' --private' : ''}`;
}

const done = { name: 'Done', value: 'done' };

async function browse(result: RegistrySearchResult, offset: number, limit: number): Promise<'next' | 'previous' | 'done'> {
  while (true) {
    const selected = await selectOne({
      name: 'result',
      message: 'Choose a skill to preview',
      choices: [
        ...result.skills.map((skill, i) => ({
          name: `${offset + i + 1}. ${skill.slug || skill.name}${skill.visibility === 'private' ? '  [private]' : ''}`,
          value: String(i),
          description: [skill.name, skill.description].filter(Boolean).join(' · '),
        })),
        ...(offset + limit < result.total ? [{ name: 'Next page', value: 'next' }] : []),
        ...(offset ? [{ name: 'Previous page', value: 'previous' }] : []),
        done,
      ],
    });
    if (selected === 'next' || selected === 'previous') return selected;
    const skill = result.skills[Number(selected)];
    if (!skill) return 'done';
    printSkill(skill, offset + Number(selected) + 1);
    if (skill.slug) hint('Install command', installCommand(skill));
    const action = await selectOne({
      name: 'action',
      message: 'What would you like to do?',
      choices: [
        { name: 'Back to results', value: 'back' },
        ...(skill.slug ? [{ name: 'Choose agents and review installation', value: 'install' }] : []),
        done,
      ],
    });
    if (action === 'back') continue;
    if (action === 'install' && skill.slug) await add(skill.slug, { exactSlug: true, private: skill.visibility === 'private' });
    return 'done';
  }
}

export async function search(query?: string, options: SearchOptions = {}): Promise<void> {
  const limit = Number(options.limit ?? '20');
  let page = Number(options.page ?? '1');
  if (!/^\d+$/.test(options.limit ?? '20') || limit < 1 || limit > 50) {
    error('Invalid limit. Use an integer from 1 to 50.');
    process.exit(1);
  }
  if (!/^\d+$/.test(options.page ?? '1') || page < 1 || !Number.isSafeInteger(page * limit)) {
    error('Invalid page. Use a positive integer.');
    process.exit(1);
  }
  if (options.interactive && (options.json || !process.stdin.isTTY || !process.stdout.isTTY)) {
    error('Interactive selection requires a terminal. Use --json without --interactive for scripts.');
    process.exit(1);
  }
  verboseConfig();
  while (true) {
    const offset = (page - 1) * limit;
    const progress = options.json ? null : spinner('Searching SkillsCat', { transient: true });
    let result: RegistrySearchResult;
    try {
      result = await searchSkills(query, options.category, limit, { privateOnly: options.private, offset });
    } catch (err) {
      progress?.stop(false);
      error(err instanceof Error ? err.message : 'Failed to search skills');
      process.exit(1);
    }
    progress?.stop(true);
    const { skills, total } = result;
    if (options.json) {
      console.log(JSON.stringify({ total, page, limit, skills }));
      return;
    }
    if (!skills.length) {
      if (page > 1) {
        warn(`No skills on page ${page}.`);
        hint('Return to the first page', pageCommand(query, options, 1));
      } else if (options.private) {
        warn('No matching private skills.');
        hint('Check the signed-in account or organization', 'npx skillscat whoami');
      } else {
        warn('No skills found.');
        if (query || options.category) hint('Browse trending skills', 'npx skillscat search');
        hint('Inspect a known repository', 'npx skillscat info <owner>/<repo>');
      }
      return;
    }

    const count = page > 1 ? `Showing ${offset + 1}–${offset + skills.length} of ${total} skills`
      : total > skills.length ? `Showing ${skills.length} of ${total} skills`
        : `Found ${skills.length} ${skills.length === 1 ? 'skill' : 'skills'}`;
    heading([count, options.private && 'Private', query && `“${query}”`, options.category].filter(Boolean).join('  ·  '));
    if (options.interactive) {
      const action = await browse(result, offset, limit);
      if (action === 'done') return;
      page += action === 'next' ? 1 : -1;
      continue;
    }
    for (const [i, skill] of skills.entries()) {
      console.log();
      printSkill(skill, offset + i + 1);
    }
    console.log();
    const first = skills.find((skill) => skill.slug);
    if (first) hint('Install a skill', installCommand(first));
    else hint('Inspect a repository', 'npx skillscat info <owner>/<repo>');
    if (offset + limit < total) hint('Next page', pageCommand(query, options, page + 1));
    return;
  }
}
