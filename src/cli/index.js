#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  applyDecklist,
  createEmptyState,
  exportDecklist,
  getBuiltInPresets,
  getDecklistProfileDir,
  listSnapshots,
  loadProfileContext,
  loadState,
  planDecklist,
  resolveDshHome,
  rollbackSnapshot,
  selectDefaultProfile,
  switchDeck,
  uninstallDeck,
} from '../core/index.js';

const HELP_TEXT = `dsh-decklist — Offline scene deck hot-switcher and declarative decklist CLI

Usage:
  dsh-decklist <command> [options]

Commands:
  help                               Show this help text
  list                               List saved decks, built-in presets, active deck, and applied decks
  switch <deckId>                    Hot-switch active scene deck via cordis.patch.yml
  export                             Export redacted decklist JSON or DSHDECK1: deck code
  plan <file|url|DSHDECK1:...>       Preview install/enable/seed/conflict plan (read-only)
  apply <file|url|DSHDECK1:...>      Additively apply a decklist with pre-write snapshot
  uninstall <deckId>                 Uninstall an applied deck using exclusive provenance
  snapshots                          List snapshots for a profile
  rollback <snapshotId>              Restore a profile from a snapshot

Options:
  -p, --profile <name>               Target DSH profile (default: desktop > web > most deps)
  --dsh-home <path>                  Override DSH home directory (default: $DSH_HOME or ~/.dsh)
  --dry-run                          Preview changes without writing files
  --json                             Output structured JSON
  --code                             Output DSHDECK1: share code (export)
  -o, --out <file>                   Write exported decklist JSON or code to file (export)
  --id <slug>                        Deck ID slug (export)
  --name <title>                     Deck display name (export)
  --description <text>               Deck description (export)
  --author <name>                    Deck author (export)
  --tags <a,b>                       Comma-separated tags (export)
  --plugins <a,b>                    Comma-separated plugin package names (export)
  --no-config                        Exclude redacted plugin configs from export
  --mode <disable|remove>            Uninstall mode (default: disable)
  --allow-restart                    Allow package.json bundles edit during switch
  -y, --yes                          Accept non-interactive apply
  --manual-only                      Print manual dsh plugin add commands instead of running CLI
  --switch-after                     Switch active scene to the applied deck after apply
  -h, --help                         Show this help text
`;

const BOOL_FLAGS = new Map([
  ['--help', 'help'],
  ['-h', 'help'],
  ['--dry-run', 'dryRun'],
  ['--json', 'json'],
  ['--code', 'code'],
  ['--allow-restart', 'allowRestart'],
  ['--yes', 'yes'],
  ['-y', 'yes'],
  ['--manual-only', 'manualOnly'],
  ['--switch-after', 'switchAfter'],
  ['--no-config', 'noConfig'],
]);

const VALUE_FLAGS = new Map([
  ['--profile', 'profile'],
  ['-p', 'profile'],
  ['--dsh-home', 'dshHome'],
  ['--out', 'out'],
  ['-o', 'out'],
  ['--mode', 'mode'],
  ['--id', 'id'],
  ['--name', 'name'],
  ['--description', 'description'],
  ['--author', 'author'],
  ['--tags', 'tags'],
  ['--plugins', 'plugins'],
]);

function writeLine(stream, text) {
  stream.write(`${text}\n`);
}

function parseCsvList(raw, flagName) {
  const items = String(raw)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (items.length === 0) {
    throw new Error(`${flagName} must contain at least one non-empty value.`);
  }
  return items;
}

function defaultDeckSlug(profileName) {
  const cleaned = String(profileName || 'exported-deck')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .replace(/-+$/, '')
    .slice(0, 64);
  return cleaned || 'exported-deck';
}

function parseArgs(argv) {
  const opts = {
    help: false,
    dryRun: false,
    json: false,
    code: false,
    allowRestart: false,
    yes: false,
    manualOnly: false,
    switchAfter: false,
    noConfig: false,
  };
  const positionals = [];
  let endOfFlags = false;

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (endOfFlags) {
      positionals.push(token);
      continue;
    }
    if (token === '--') {
      endOfFlags = true;
      continue;
    }

    const eqIdx = token.indexOf('=');
    if (token.startsWith('-') && eqIdx !== -1) {
      const flag = token.slice(0, eqIdx);
      const val = token.slice(eqIdx + 1);
      const key = VALUE_FLAGS.get(flag);
      if (!key) {
        throw new Error(`Unknown option: ${flag}`);
      }
      if (val.length === 0) {
        throw new Error(`Option ${flag} requires a value.`);
      }
      opts[key] = val;
      continue;
    }

    if (BOOL_FLAGS.has(token)) {
      opts[BOOL_FLAGS.get(token)] = true;
      continue;
    }

    if (VALUE_FLAGS.has(token)) {
      const next = argv[i + 1];
      if (next === undefined) {
        throw new Error(`Option ${token} requires a value.`);
      }
      opts[VALUE_FLAGS.get(token)] = next;
      i++;
      continue;
    }

    if (token.startsWith('-')) {
      throw new Error(`Unknown option: ${token}`);
    }

    positionals.push(token);
  }

  return { opts, positionals };
}

function resolveProfile(dshHome, requestedProfile) {
  if (requestedProfile !== undefined) {
    const trimmed = String(requestedProfile).trim();
    getDecklistProfileDir(dshHome, trimmed);
    return trimmed;
  }
  const picked = selectDefaultProfile(dshHome);
  if (!picked) return null;
  getDecklistProfileDir(dshHome, picked);
  return picked;
}

function requirePositional(value, label, usage) {
  if (!value || value.trim().length === 0) {
    throw new Error(`Missing required argument <${label}>. Usage: ${usage}`);
  }
  return value;
}

/**
 * Execute the offline `dsh-decklist` CLI.
 * @param {string[]} argv
 * @param {{ stdout?: { write: Function }, stderr?: { write: Function }, dshHome?: string, cliRunner?: Function, fetchImpl?: typeof fetch, lookup?: Function }} [io]
 * @returns {Promise<number>} Exit code (`0` on success, `1` on error).
 */
export async function runCli(argv = [], io = {}) {
  const stdout = io?.stdout ?? process.stdout;
  const stderr = io?.stderr ?? process.stderr;

  try {
    const { opts, positionals } = parseArgs(Array.isArray(argv) ? argv : []);
    const command = positionals[0];

    if (opts.help || !command || command === 'help') {
      stdout.write(HELP_TEXT);
      return 0;
    }

    const dshHome = resolveDshHome(opts.dshHome ?? io?.dshHome);

    if (command === 'list') {
      const profileName = resolveProfile(dshHome, opts.profile);
      let state = createEmptyState();
      let presets = getBuiltInPresets({ plugins: [] });

      if (profileName) {
        const profileCtx = loadProfileContext(dshHome, profileName);
        state = loadState(dshHome, profileName);
        presets = getBuiltInPresets(profileCtx);
      }

      const payload = {
        profile: profileName,
        activeDeckId: state.activeDeckId,
        pinned: state.pinned,
        decks: state.decks,
        presets,
        appliedDecks: state.appliedDecks,
      };

      if (opts.json) {
        writeLine(stdout, JSON.stringify(payload, null, 2));
      } else {
        writeLine(stdout, `Profile: ${profileName ?? '(none)'}`);
        writeLine(stdout, `Active deck: ${state.activeDeckId ?? '(none)'}`);
        writeLine(stdout, `Pinned plugins: ${state.pinned.length > 0 ? state.pinned.join(', ') : '(none)'}`);
        writeLine(stdout, '');
        writeLine(stdout, `Built-in presets (${presets.length}):`);
        for (const preset of presets) {
          writeLine(stdout, `  - ${preset.id} [${preset.kind}] ${preset.name}`);
        }
        writeLine(stdout, '');
        writeLine(stdout, `Saved decks (${state.decks.length}):`);
        if (state.decks.length === 0) {
          writeLine(stdout, '  (none)');
        } else {
          for (const deck of state.decks) {
            const activeTag = deck.id === state.activeDeckId ? ' *' : '';
            writeLine(stdout, `  - ${deck.id}${activeTag}: ${deck.name} (${deck.plugins.length} plugins)`);
          }
        }
        const appliedEntries = Object.entries(state.appliedDecks);
        writeLine(stdout, '');
        writeLine(stdout, `Applied decks (${appliedEntries.length}):`);
        if (appliedEntries.length === 0) {
          writeLine(stdout, '  (none)');
        } else {
          for (const [id, entry] of appliedEntries) {
            const count = Array.isArray(entry?.packages) ? entry.packages.length : 0;
            writeLine(stdout, `  - ${id} (${count} packages)`);
          }
        }
      }
      return 0;
    }

    if (command === 'switch') {
      const deckId = requirePositional(positionals[1], 'deckId', 'dsh-decklist switch <deckId>');
      const profileName = resolveProfile(dshHome, opts.profile);
      const result = switchDeck({
        dshHome,
        profile: profileName ?? undefined,
        deckId,
        dryRun: opts.dryRun,
        allowBundleEdit: opts.allowRestart,
      });

      if (opts.json) {
        writeLine(stdout, JSON.stringify(result, null, 2));
      } else {
        writeLine(stdout, result.summary);
        if (result.snapshotId) {
          writeLine(stdout, `Snapshot: ${result.snapshotId}`);
        }
        if (result.requiresRestartBundleEdit.length > 0) {
          writeLine(
            stdout,
            `Requires --allow-restart / bundle edit: ${result.requiresRestartBundleEdit.join(', ')}`
          );
        }
      }
      return 0;
    }

    if (command === 'export') {
      const profileName = resolveProfile(dshHome, opts.profile);
      const id = opts.id || defaultDeckSlug(profileName);
      const name = opts.name || `Exported (${profileName ?? 'profile'})`;
      const tags = opts.tags !== undefined ? parseCsvList(opts.tags, '--tags') : undefined;
      const plugins = opts.plugins !== undefined ? parseCsvList(opts.plugins, '--plugins') : undefined;

      const result = exportDecklist({
        dshHome,
        profile: profileName ?? undefined,
        id,
        name,
        description: opts.description,
        author: opts.author,
        tags,
        plugins,
        includeConfig: !opts.noConfig,
      });

      if (opts.out) {
        const outPath = path.resolve(opts.out);
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        const content = opts.code
          ? `${result.deckCode}\n`
          : `${JSON.stringify(result.decklist, null, 2)}\n`;
        fs.writeFileSync(outPath, content, 'utf8');
      }

      if (opts.json) {
        writeLine(
          stdout,
          JSON.stringify(opts.out ? { ...result, writtenTo: path.resolve(opts.out) } : result, null, 2)
        );
      } else if (opts.code) {
        writeLine(stdout, result.deckCode);
      } else if (opts.out) {
        writeLine(
          stdout,
          `Exported "${result.decklist.id}" (${result.decklist.plugins.length} plugins, ${result.redactions.length} redactions) to ${path.resolve(opts.out)}`
        );
        for (const warning of result.warnings) {
          writeLine(stdout, `Warning: ${warning}`);
        }
      } else {
        writeLine(stdout, JSON.stringify(result.decklist, null, 2));
      }
      return 0;
    }

    if (command === 'plan') {
      const source = requirePositional(
        positionals[1],
        'source',
        'dsh-decklist plan <file|url|DSHDECK1:...>'
      );
      const profileName = resolveProfile(dshHome, opts.profile);
      const plan = await planDecklist({
        dshHome,
        profile: profileName ?? undefined,
        source,
        allowLocalFile: true,
        lookup: io?.lookup,
        fetchImpl: io?.fetchImpl,
      });

      if (opts.json) {
        writeLine(stdout, JSON.stringify(plan, null, 2));
      } else {
        writeLine(stdout, `Plan for "${plan.decklist.id}" (${plan.sourceType}) -> profile "${plan.profile}"`);
        writeLine(
          stdout,
          `  install: ${plan.summary.toInstall}, enable: ${plan.summary.toEnable}, already installed: ${plan.summary.alreadyInstalled}, version diff: ${plan.summary.versionDiff}, seed config: ${plan.summary.configToSeed}, conflicts: ${plan.summary.conflictCount}, skipped unsafe: ${plan.summary.skippedUnsafe}`
        );
        for (const conflict of plan.conflicts) {
          writeLine(stdout, `  CONFLICT [${conflict.kind}]: ${conflict.message}`);
        }
      }
      return 0;
    }

    if (command === 'apply') {
      const source = requirePositional(
        positionals[1],
        'source',
        'dsh-decklist apply <file|url|DSHDECK1:...>'
      );
      const profileName = resolveProfile(dshHome, opts.profile);
      const result = await applyDecklist({
        dshHome,
        profile: profileName ?? undefined,
        source,
        dryRun: opts.dryRun,
        manualCommandsOnly: opts.manualOnly,
        switchAfterApply: opts.switchAfter,
        allowLocalFile: true,
        cliRunner: io?.cliRunner,
        lookup: io?.lookup,
        fetchImpl: io?.fetchImpl,
      });

      if (opts.json) {
        writeLine(stdout, JSON.stringify(result, null, 2));
      } else {
        writeLine(stdout, result.summary);
        if (result.snapshotId) {
          writeLine(stdout, `Snapshot: ${result.snapshotId}`);
        }
        if (result.manualCommands.length > 0) {
          writeLine(stdout, 'Manual commands:');
          for (const cmd of result.manualCommands) {
            writeLine(stdout, `  ${cmd}`);
          }
        }
        if (result.failedInstalls.length > 0) {
          writeLine(stdout, 'Failed installs:');
          for (const item of result.failedInstalls) {
            writeLine(stdout, `  - ${item.package}: ${item.error}`);
          }
        }
        if (result.restartRequired) {
          writeLine(stdout, 'Note: Restart DSH to load newly installed or bundled plugins.');
        }
      }
      return 0;
    }

    if (command === 'uninstall') {
      const deckId = requirePositional(
        positionals[1],
        'deckId',
        'dsh-decklist uninstall <deckId> [--mode disable|remove]'
      );
      const profileName = resolveProfile(dshHome, opts.profile);
      const result = uninstallDeck({
        dshHome,
        profile: profileName ?? undefined,
        deckId,
        mode: opts.mode || 'disable',
        dryRun: opts.dryRun,
      });

      if (opts.json) {
        writeLine(stdout, JSON.stringify(result, null, 2));
      } else {
        writeLine(stdout, result.summary);
        if (result.snapshotId) {
          writeLine(stdout, `Snapshot: ${result.snapshotId}`);
        }
        if (result.manualDiskHint) {
          writeLine(stdout, result.manualDiskHint);
        }
      }
      return 0;
    }

    if (command === 'snapshots') {
      const profileName = resolveProfile(dshHome, opts.profile);
      const snapshots = profileName ? listSnapshots(dshHome, profileName) : [];

      if (opts.json) {
        writeLine(stdout, JSON.stringify({ profile: profileName, snapshots }, null, 2));
      } else {
        writeLine(stdout, `Snapshots for profile "${profileName ?? '(none)'}" (${snapshots.length}):`);
        if (snapshots.length === 0) {
          writeLine(stdout, '  (none)');
        } else {
          for (const snap of snapshots) {
            writeLine(stdout, `  - ${snap.id}  ${snap.createdAt}  ${snap.summary || snap.action}`);
          }
        }
      }
      return 0;
    }

    if (command === 'rollback') {
      const snapshotId = requirePositional(
        positionals[1],
        'snapshotId',
        'dsh-decklist rollback <snapshotId>'
      );
      const profileName = resolveProfile(dshHome, opts.profile);
      if (!profileName) {
        throw new Error('No DSH profile found.');
      }
      const result = rollbackSnapshot({
        dshHome,
        profileName,
        snapshotId,
      });

      if (opts.json) {
        writeLine(stdout, JSON.stringify(result, null, 2));
      } else {
        writeLine(
          stdout,
          `Rolled back snapshot ${result.snapshotId} (restored: ${result.restoredFiles.join(', ') || 'none'}, removed: ${result.removedFiles.join(', ') || 'none'})`
        );
      }
      return 0;
    }

    throw new Error(`Unknown command: ${command}. Run "dsh-decklist help" for usage.`);
  } catch (err) {
    writeLine(stderr, `Error: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

function isDirectExecution() {
  if (!process.argv[1]) return false;
  try {
    const entry = fileURLToPath(import.meta.url);
    const invoked = process.argv[1];
    try {
      return fs.realpathSync(invoked) === fs.realpathSync(entry);
    } catch {
      return path.resolve(invoked) === path.resolve(entry);
    }
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
