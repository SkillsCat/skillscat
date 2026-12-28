import { basename } from 'node:path';
import { confirm, selectOne } from '../utils/core/prompts';
import { isAuthenticated } from '../utils/auth/auth';
import { login } from './login';
import { cancelled, heading, hint, prompt, quoteShellArgument } from '../utils/core/ui';
import { CLI_VERSION } from '../version';
import { add } from './add';
import { list } from './list';
import { search } from './search';
import { update } from './update';

/** Opening the menu never initiates login or installation automatically. */
export async function start(showHelp: () => void): Promise<void> {
  heading(`SkillsCat ${CLI_VERSION}  ·  ${basename(process.cwd()) || process.cwd()}`);
  const action = await selectOne({
    name: 'action',
    message: 'What would you like to do?',
    choices: [
      { name: 'Search and preview skills', value: 'search', description: 'Browse by keyword, or press Enter on an empty query to see trending skills.' },
      { name: 'Browse private skills', value: 'private', description: 'Find personal, organization and shared skills using your current login.' },
      { name: 'Install by exact slug', value: 'install', description: 'Choose agents and review destinations before installing.' },
      { name: 'List installed skills', value: 'list', description: 'Show this project and global installations.' },
      { name: 'Check project updates', value: 'check', description: 'Preview available updates without changing files.' },
      { name: 'Show all commands', value: 'help' },
      { name: 'Exit', value: 'exit' },
    ],
  });

  if (action === 'search' || action === 'private') {
    if (action === 'private' && !isAuthenticated()) {
      if (!await confirm('Private skills require a login. Sign in with your browser?')) {
        hint('Sign in when ready', 'npx skillscat login');
        return;
      }
      await login({});
      if (!isAuthenticated()) return;
    }
    const query = (await prompt(action === 'private'
      ? 'Filter private skills (Enter for all): '
      : 'Search skills (Enter for trending): ')).trim();
    const command = `npx skillscat search${action === 'private' ? ' --private' : ''} -i`;
    hint('Next time', query ? `${command} ${query.startsWith('-') ? '-- ' : ''}${quoteShellArgument(query)}` : command);
    await search(query || undefined, { private: action === 'private', interactive: true });
  } else if (action === 'install') {
    const slug = (await prompt('Published slug (owner/name): ')).trim();
    if (!slug) return cancelled();
    await add(slug, { exactSlug: true });
  } else if (action === 'list') {
    await list({ all: true });
  } else if (action === 'check') {
    await update(undefined, { project: true, check: true });
  } else if (action === 'help') {
    showHelp();
  }
}
