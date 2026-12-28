#!/usr/bin/env node

import { Command, Option } from 'commander';
import { add } from './commands/add';
import { list } from './commands/list';
import { search } from './commands/search';
import { remove } from './commands/remove';
import { update } from './commands/update';
import { convert } from './commands/convert';
import { selfUpgrade } from './commands/self-upgrade';
import { info } from './commands/info';
import { login } from './commands/login';
import { logout } from './commands/logout';
import { whoami } from './commands/whoami';
import { publish } from './commands/publish';
import { submit } from './commands/submit';
import { report } from './commands/report';
import { audit } from './commands/audit';
import { unpublishSkill } from './commands/unpublish';
import { view } from './commands/view';
import { configSet, configGet, configList, configDelete } from './commands/config';
import { setVerbose } from './utils/core/verbose';
import { CLI_VERSION } from './version';
import { AGENTS } from './utils/agents/agents';
import { cancelled, closePromptInput, error, PromptCancelledError } from './utils/core/ui';

const program = new Command();
const agentHelp = '\nSupported agents:\n  ' + AGENTS.map((agent) => agent.id).join(', ');
program.configureOutput({ outputError: (message) => error(message.replace(/^error:\s*/, '').trim()) });

program
  .name('skillscat')
  .description('Find, install, update, and publish AI agent skills with SkillsCat')
  .version(CLI_VERSION)
  .addHelpText('after', '\nGetting started:\n  npx skillscat search "code review"\n  npx skillscat add <slug>\n  npx skillscat install . --list')
  .option('-v, --verbose', 'Enable verbose output')
  .hook('preAction', (thisCommand) => {
    const opts = thisCommand.opts();
    if (opts.verbose) {
      setVerbose(true);
    }
  });

// Main add command
program
  .command('add <source>')
  .alias('install')
  .alias('a')
  .alias('i')
  .description('Add a published skill, repository, or local directory (e.g., install .)')
  .option('-g, --global', 'Install to user directory instead of project')
  .option('-a, --agent <agents...>', 'Target specific agents (e.g., claude-code, cursor, agents)')
  .option('--global-agent <agents...>', 'Shortcut for --global --agent <agents...> (e.g., codex, claude, opencode)')
  .option('--private', 'Require a private registry skill by exact slug, with no repository fallback')
  .option('-r, --repo', 'Treat <source> as a repository instead of an exact published skill slug')
  .option('-s, --skill <skills...>', 'Install specific skills by name or relative path')
  .option('-l, --list', 'List available skills without installing')
  .option('-y, --yes', 'Skip standard prompts (still blocks skills with license or security risk unless override flags are set)')
  .option('-f, --force', 'Overwrite existing skills')
  .option('--accept-license-risk', 'Proceed with installing skills that have restrictive, unverified, or missing licenses')
  .option('--allow-unsafe', 'Proceed with installing skills that triggered high or critical security findings')
  .addHelpText('after', agentHelp)
  .action(add);

// Remove command
program
  .command('remove <skill>')
  .alias('rm')
  .alias('uninstall')
  .description('Remove an installed skill by name or exact published slug')
  .option('-g, --global', 'Remove from user directory')
  .option('-a, --agent <agents...>', 'Remove from specific agents')
  .action(remove);

// List command
program
  .command('list')
  .alias('ls')
  .description('List installed skills')
  .option('-g, --global', 'List skills from user directory')
  .option('-a, --agent <agents...>', 'List skills for specific agents')
  .option('--all', 'List all skills (project + global)')
  .action(list);

// Update command
program
  .command('update [skill]')
  .alias('upgrade')
  .description('Update tracked skills by name or slug (default: all known projects and global installs)')
  .addOption(new Option('--project', 'Only update installations in the current project').conflicts('global'))
  .option('-g, --global', 'Only update global installations')
  .option('-a, --agent <agents...>', 'Update for specific agents')
  .option('--check', 'Check for updates without installing')
  .option('--allow-unsafe', 'Apply updates even if they triggered high or critical security findings')
  .action(update);

// Audit command
program
  .command('audit')
  .alias('scan')
  .description('Audit installed agent skills (from any source) for malicious patterns and registry advisories')
  .addOption(new Option('--project', 'Only audit installations in the current project').conflicts('global'))
  .option('-g, --global', 'Only audit global installations')
  .option('--all', 'Audit both project and global installations')
  .option('-a, --agent <agents...>', 'Audit specific agents only')
  .option('--offline', 'Run local static audit only without querying the SkillsCat registry')
  .option('--json', 'Output audit results as JSON')
  .addHelpText('after', agentHelp)
  .action(audit);

program
  .command('convert <agent>')
  .alias('sync')
  .description('Copy skills from .agents into a specific agent directory')
  .option('--from <agent>', 'Source agent directory to copy from', 'agents')
  .option('-g, --global', 'Copy from user directory instead of project')
  .option('-f, --force', 'Overwrite existing skills in the target directory')
  .addHelpText('after', agentHelp)
  .action(convert);

// Self-upgrade command
program
  .command('self-upgrade')
  .description('Upgrade the SkillsCat CLI itself')
  .option('-m, --manager <manager>', 'Package manager to use (npm, pnpm, bun)')
  .action(selfUpgrade);

// Search command (uses SkillsCat registry)
program
  .command('search [query...]')
  .alias('find')
  .description('Search skills in the SkillsCat registry')
  .option('-c, --category <category>', 'Filter by category')
  .option('-l, --limit <number>', 'Limit results', '20')
  .action((terms: string[], options) => search(terms.join(' ') || undefined, options));

// Info command
program
  .command('info <source>')
  .description('Inspect a repository and show the published slugs of its skills')
  .action(info);

// View command
program
  .command('view <slug>')
  .description('Open a published skill in the browser or print its rendered output')
  .option('-o, --output <format>', 'Print `html` or `markdown` to stdout instead of opening a browser')
  .action(view);

// Login command
program
  .command('login')
  .description('Authenticate with SkillsCat')
  .option('-t, --token <token>', 'Use an API token directly')
  .action(login);

// Logout command
program
  .command('logout')
  .description('Sign out from SkillsCat')
  .action(logout);

// Whoami command
program
  .command('whoami')
  .description('Show current authenticated user')
  .action(whoami);

// Publish command
program
  .command('publish <path>')
  .description('Publish a skill to SkillsCat')
  .option('-n, --name <name>', 'Skill name')
  .option('-o, --org <org>', 'Publish under an organization')
  .addOption(new Option('-p, --private', 'Restrict access to the owner, team members and direct recipients').conflicts('public'))
  .addOption(new Option('--public', 'Publish for anyone to install (verified GitHub organizations only)').conflicts('private'))
  .option('-d, --description <desc>', 'Skill description')
  .option('-y, --yes', 'Skip confirmation. For verified organizations, specify --private or --public')
  .action(publish);

// Submit command
program
  .command('submit [url]')
  .description('Submit a GitHub repository to SkillsCat registry')
  .action(submit);

program
  .command('report <slug>')
  .description('Report a skill for security or copyright concerns')
  .option('-r, --reason <reason>', 'Report reason (security or copyright)')
  .option('-d, --details <details>', 'Optional report details')
  .action(report);

// Unpublish command
program
  .command('unpublish <slug>')
  .alias('delete')
  .description('Unpublish a private skill from SkillsCat')
  .option('-y, --yes', 'Skip confirmation prompt')
  .action(unpublishSkill);

// Config command with subcommands
const configCommand = program
  .command('config')
  .description('Manage CLI configuration');

configCommand
  .command('set <key> <value>')
  .description('Set a configuration value')
  .action(configSet);

configCommand
  .command('get <key>')
  .description('Get a configuration value')
  .action(configGet);

configCommand
  .command('list')
  .description('List all configuration values')
  .action(configList);

configCommand
  .command('delete <key>')
  .alias('rm')
  .description('Delete a configuration value (reset to default)')
  .action(configDelete);

// Error handling
program.exitOverride((err) => {
  process.exit(err.code === 'commander.help' ? 0 : err.exitCode);
});

const args = process.argv.slice(2);
program.parseAsync(args.length ? args : ['--help'], { from: 'user' }).catch((err: unknown) => {
  if (err instanceof PromptCancelledError) { cancelled(); return; }
  error(err instanceof Error ? err.message : 'Command failed');
  process.exitCode = 1;
}).finally(closePromptInput);
