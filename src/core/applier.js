import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  isOfficialPackage,
  isSelfPackage,
  loadProfileContext,
  parseCordisPatchContent,
  resolveDshHome,
  selectDefaultProfile,
} from './dsh-env.js';
import { applyPatchMutations } from './patch-editor.js';
import { planDecklist } from './planner.js';
import { createSnapshot, getDecklistProfileDir } from './snapshot.js';
import { loadState, saveState, upsertLocalDeck } from './store.js';
import { switchDeck } from './switcher.js';

const CLI_TIMEOUT_MS = 120_000;
const JS_ENTRY_RE = /\.(?:mjs|cjs|js)$/i;
const WIN_SHIM_RE = /\.(?:cmd|bat)$/i;
const BUNDLED_RUNTIME_CANDIDATES = [
  ['bin', 'dsh.js'],
  ['bin', 'dsh.mjs'],
  ['bin', 'dsh.cjs'],
  ['bin', 'dsh.exe'],
  ['bin', 'dsh.cmd'],
  ['bin', 'dsh'],
  ['dsh.js'],
  ['dsh.mjs'],
  ['dsh.cjs'],
  ['dsh.exe'],
  ['dsh.cmd'],
  ['dsh'],
  ['cli.js'],
  ['node_modules', '@deepseek-ai', 'dsh', 'bin', 'dsh.js'],
  ['node_modules', '@deepseek-ai', 'dsh', 'dist', 'cli.js'],
  ['node_modules', '@deepseek-ai', 'dsh', 'lib', 'cli.js'],
];

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isExistingFile(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isDirectory(dirPath) {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function dedupeStrings(items) {
  if (!Array.isArray(items)) return [];
  const out = [];
  const seen = new Set();
  for (const item of items) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function unionStrings(...lists) {
  const out = [];
  const seen = new Set();
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (typeof item !== 'string') continue;
      const trimmed = item.trim();
      if (trimmed.length === 0 || seen.has(trimmed)) continue;
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

function addUnique(list, seen, value) {
  if (!seen.has(value)) {
    seen.add(value);
    list.push(value);
  }
}

function setsEqual(a, b) {
  if (a.size !== b.size) return false;
  for (const item of a) {
    if (!b.has(item)) return false;
  }
  return true;
}

function writeFileAtomicSync(targetPath, data) {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpName = `.${path.basename(targetPath)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  const tmpPath = path.join(dir, tmpName);
  try {
    fs.writeFileSync(tmpPath, data, 'utf8');
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // Ignore temp cleanup failures.
    }
    throw err;
  }
}

function serializePackageJsonPreservingFormat(pkgPath, nextPkg) {
  let hasBom = false;
  let eol = '\n';
  let hasTrailingNewline = true;
  try {
    const raw = fs.readFileSync(pkgPath, 'utf8');
    hasBom = raw.charCodeAt(0) === 0xfeff;
    eol = raw.includes('\r\n') ? '\r\n' : '\n';
    hasTrailingNewline = raw.endsWith('\n') || raw.endsWith('\r');
  } catch {
    // Use defaults if original file cannot be re-read.
  }
  const formatted = JSON.stringify(nextPkg, null, 2).replace(/\n/g, eol);
  return (hasBom ? '\uFEFF' : '') + formatted + (hasTrailingNewline ? eol : '');
}

function resolveWindowsCmdShim(shimPath) {
  let content;
  try {
    content = fs.readFileSync(shimPath, 'utf8');
  } catch {
    return null;
  }
  const shimDir = path.dirname(shimPath);
  const candidates = [];

  const quotedRe = /"([^"\r\n]+\.(?:mjs|cjs|js))"/gi;
  let match;
  while ((match = quotedRe.exec(content)) !== null) {
    candidates.push(match[1]);
  }

  const unquotedRe = /(?:%~dp0|%dp0%)([\\/]?[^\s"'&|<>]+\.(?:mjs|cjs|js))/gi;
  while ((match = unquotedRe.exec(content)) !== null) {
    candidates.push(`%~dp0\\${match[1]}`);
  }

  for (const rawTarget of candidates) {
    let expanded = rawTarget.trim();
    expanded = expanded.replace(/%~dp0[\\/]?/gi, `${shimDir}${path.sep}`);
    expanded = expanded.replace(/%dp0%[\\/]?/gi, `${shimDir}${path.sep}`);
    if (/%[^%]+%/.test(expanded)) continue;
    expanded = expanded.replace(/\\/g, path.sep);
    const resolved = path.resolve(shimDir, expanded);
    if (isExistingFile(resolved)) {
      return resolved;
    }
  }
  return null;
}

function toCliSpec(candidatePath, platform = process.platform) {
  if (JS_ENTRY_RE.test(candidatePath)) {
    return { command: process.execPath, prefixArgs: [candidatePath] };
  }
  // Never return raw .cmd/.bat shims on Windows because execFile(..., { shell: false }) throws EINVAL.
  if (platform === 'win32' && WIN_SHIM_RE.test(candidatePath)) {
    const resolvedJs = resolveWindowsCmdShim(candidatePath);
    if (resolvedJs) {
      return { command: process.execPath, prefixArgs: [resolvedJs] };
    }
    return null;
  }
  return { command: candidatePath, prefixArgs: [] };
}

function formatInstallSpec(pkgName, version) {
  const ver = typeof version === 'string' ? version.trim() : '';
  return ver.length > 0 ? `${pkgName}@${ver}` : pkgName;
}

function defaultExecFileRunner(command, args, options) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { ...options, shell: false }, (err, stdout, stderr) => {
      if (err) {
        const detail =
          typeof stderr === 'string' && stderr.trim().length > 0 ? stderr.trim() : err.message;
        reject(new Error(detail));
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

function getEnvPathValue(env) {
  if (Object.prototype.hasOwnProperty.call(env, 'PATH')) {
    return typeof env.PATH === 'string' ? env.PATH : '';
  }
  if (Object.prototype.hasOwnProperty.call(env, 'Path')) {
    return typeof env.Path === 'string' ? env.Path : '';
  }
  return '';
}

function resolveDshHomeWithEnv(dshHome, env) {
  if (typeof dshHome === 'string' && dshHome.trim().length > 0) {
    return resolveDshHome(dshHome);
  }
  if (typeof env.DSH_HOME === 'string' && env.DSH_HOME.trim().length > 0) {
    return path.resolve(env.DSH_HOME.trim());
  }
  return resolveDshHome();
}

function findBundledRuntimeCli(resolvedHome, platform = process.platform) {
  const runtimesDir = path.join(resolvedHome, 'dsh-runtimes');
  if (!isDirectory(runtimesDir)) {
    return null;
  }

  let entries;
  try {
    entries = fs.readdirSync(runtimesDir, { withFileTypes: true });
  } catch {
    return null;
  }

  const dirs = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort((a, b) => {
      if (a === 'current') return -1;
      if (b === 'current') return 1;
      return b.localeCompare(a, undefined, { numeric: true });
    });

  for (const dirName of dirs) {
    const runtimeRoot = path.join(runtimesDir, dirName);
    for (const relParts of BUNDLED_RUNTIME_CANDIDATES) {
      const candidate = path.join(runtimeRoot, ...relParts);
      if (isExistingFile(candidate)) {
        const spec = toCliSpec(candidate, platform);
        if (spec) return spec;
      }
    }
  }
  return null;
}

/**
 * Locate the DSH CLI binary/entrypoint from `env.DSH_CLI`, `PATH`, or `<dshHome>/dsh-runtimes/`.
 * Returns `null` if no CLI entrypoint is found.
 *
 * @param {{ dshHome?: string, env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform }} [options]
 * @returns {{ command: string, prefixArgs: string[] } | null}
 */
export function detectDshCli({
  dshHome,
  env = process.env,
  platform = process.platform,
} = {}) {
  const safeEnv = env && typeof env === 'object' ? env : process.env;

  if (typeof safeEnv.DSH_CLI === 'string' && safeEnv.DSH_CLI.trim().length > 0) {
    const envCli = safeEnv.DSH_CLI.trim();
    if (isExistingFile(envCli)) {
      const spec = toCliSpec(envCli, platform);
      if (spec) return spec;
    }
  }

  const pathValue = getEnvPathValue(safeEnv);
  if (pathValue.length > 0) {
    const delimiter = platform === 'win32' ? ';' : ':';
    // On Windows, skip extensionless POSIX shell scripts (npm places `dsh` next to `dsh.cmd`).
    const names = platform === 'win32' ? ['dsh.exe', 'dsh.cmd'] : ['dsh'];
    for (const rawDir of pathValue.split(delimiter)) {
      const dir = rawDir.trim().replace(/^"(.*)"$/, '$1');
      if (dir.length === 0) continue;
      for (const name of names) {
        const candidate = path.join(dir, name);
        if (isExistingFile(candidate)) {
          const spec = toCliSpec(candidate, platform);
          if (spec) return spec;
        }
      }
    }
  }

  const resolvedHome = resolveDshHomeWithEnv(dshHome, safeEnv);
  return findBundledRuntimeCli(resolvedHome, platform);
}

/**
 * Additively apply a decklist to a DSH profile with pre-write snapshots and provenance tracking.
 *
 * @param {{
 *   dshHome?: string,
 *   profile?: string,
 *   source: string | object,
 *   selectedPackages?: string[],
 *   forceVersionPackages?: string[],
 *   switchAfterApply?: boolean,
 *   dryRun?: boolean,
 *   manualCommandsOnly?: boolean,
 *   allowLocalFile?: boolean,
 *   cliRunner?: (command: string, args: string[], options: object) => Promise<any> | any,
 *   lookup?: Function,
 *   fetchImpl?: typeof fetch,
 * }} [options]
 */
export async function applyDecklist({
  dshHome,
  profile,
  source,
  selectedPackages,
  forceVersionPackages,
  switchAfterApply = false,
  dryRun = false,
  manualCommandsOnly = false,
  allowLocalFile = true,
  cliRunner,
  lookup,
  fetchImpl,
} = {}) {
  const plan = await planDecklist({
    dshHome,
    profile,
    source,
    lookup,
    fetchImpl,
    allowLocalFile,
  });

  const resolvedHome = resolveDshHome(dshHome);
  const profileName = plan.profile;
  const decklist = plan.decklist;
  const deckId = decklist.id;

  const unsafeSet = new Set(plan.items.skipped_unsafe.map((item) => item.package));
  const selectedSet = Array.isArray(selectedPackages) ? new Set(selectedPackages) : null;
  const forceVersionSet = new Set(
    Array.isArray(forceVersionPackages) ? forceVersionPackages : []
  );

  const isActionable = (pkgName) => {
    if (unsafeSet.has(pkgName)) return false;
    if (selectedSet !== null && !selectedSet.has(pkgName)) return false;
    return true;
  };

  const deckPluginByName = new Map(decklist.plugins.map((plugin) => [plugin.package, plugin]));

  const packagesToInstall = [];
  const installSeen = new Set();
  for (const item of plan.items.to_install) {
    if (!isActionable(item.package)) continue;
    installSeen.add(item.package);
    packagesToInstall.push({
      package: item.package,
      version: item.version,
      cordisId: item.cordisId ?? null,
      isNewInstall: true,
    });
  }
  for (const item of plan.items.version_diff) {
    if (!isActionable(item.package) || !forceVersionSet.has(item.package)) continue;
    if (installSeen.has(item.package)) continue;
    installSeen.add(item.package);
    packagesToInstall.push({
      package: item.package,
      version: item.requestedVersion,
      cordisId: deckPluginByName.get(item.package)?.cordisId ?? null,
      isNewInstall: false,
    });
  }

  const packagesToEnable = plan.items.to_enable.filter((item) => isActionable(item.package));
  const newInstallPkgSet = new Set(
    packagesToInstall.filter((item) => item.isNewInstall).map((item) => item.package)
  );
  const configsToSeed = plan.items.config_to_seed.filter(
    (item) => isActionable(item.package) && newInstallPkgSet.has(item.package)
  );

  const detectedCli = manualCommandsOnly ? null : detectDshCli({ dshHome: resolvedHome });
  const useManualCommands =
    packagesToInstall.length > 0 && (manualCommandsOnly || (!cliRunner && !detectedCli));
  const manualCommands = useManualCommands
    ? packagesToInstall.map(
        (item) => `dsh plugin --profile ${profileName} add ${formatInstallSpec(item.package, item.version)}`
      )
    : [];

  if (dryRun) {
    const wouldChange =
      packagesToInstall.length > 0 ||
      packagesToEnable.length > 0 ||
      configsToSeed.length > 0 ||
      Boolean(switchAfterApply);
    const summary = `[dry-run] Would apply deck "${deckId}" to profile "${profileName}" (install: ${packagesToInstall.length}, enable: ${packagesToEnable.length}, seed: ${configsToSeed.length}${manualCommands.length > 0 ? `, manual: ${manualCommands.length}` : ''}).`;
    return {
      profile: profileName,
      deckId,
      dryRun: true,
      changed: wouldChange,
      snapshotId: null,
      installed: [],
      failedInstalls: [],
      enabled: [],
      seededConfigs: [],
      manualCommands,
      restartRequired:
        (packagesToInstall.length > 0 && !useManualCommands) ||
        packagesToEnable.some((item) => !item.inBundles),
      switched: null,
      plan,
      summary,
    };
  }

  const snapshot = createSnapshot({
    dshHome: resolvedHome,
    profileName,
    action: 'apply-decklist',
    summary: `Apply deck "${deckId}" to profile "${profileName}"`,
    deckId,
  });
  const snapshotId = snapshot.id;

  const installed = [];
  const newlyInstalled = [];
  const failedInstalls = [];
  const manualPackageSet = new Set();

  if (useManualCommands) {
    for (const item of packagesToInstall) {
      manualPackageSet.add(item.package);
    }
  } else if (packagesToInstall.length > 0) {
    const cli = detectedCli ?? { command: 'dsh', prefixArgs: [] };
    const runner = typeof cliRunner === 'function' ? cliRunner : defaultExecFileRunner;

    for (const item of packagesToInstall) {
      if (item.package.startsWith('-')) {
        failedInstalls.push({
          package: item.package,
          error: `Refusing to install unsafe package name: ${item.package}`,
        });
        continue;
      }
      const spec = formatInstallSpec(item.package, item.version);
      const args = [...cli.prefixArgs, 'plugin', '--profile', profileName, 'add', spec];
      try {
        await runner(cli.command, args, { shell: false, timeout: CLI_TIMEOUT_MS });
        installed.push(item.package);
        if (item.isNewInstall) {
          newlyInstalled.push(item.package);
        }
      } catch (err) {
        failedInstalls.push({
          package: item.package,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  // Reload profile context after installs so newly installed plugins' cordisIds can be resolved.
  const reloadedCtx = loadProfileContext(resolvedHome, profileName);
  const reloadedByName = new Map(reloadedCtx.plugins.map((plugin) => [plugin.name, plugin]));
  const existingPatchById = new Map(reloadedCtx.patch.entries.map((entry) => [entry.id, entry]));

  const patchMutations = [];
  const enabledCandidates = [];
  const enabledCandidateSeen = new Set();
  const nextBundles = [...reloadedCtx.bundles];
  const nextBundleSet = new Set(nextBundles);
  const bundleEnabledSet = new Set();
  let bundlesChanged = false;
  const newlyInstalledSet = new Set(newlyInstalled);
  const seededOwnerById = new Map();

  for (const item of packagesToEnable) {
    const localPlugin = reloadedByName.get(item.package);
    if (!localPlugin) continue;

    let queuedEnable = false;
    if (!localPlugin.inBundles) {
      if (!nextBundleSet.has(item.package)) {
        nextBundles.push(item.package);
        nextBundleSet.add(item.package);
        bundlesChanged = true;
      }
      bundleEnabledSet.add(item.package);
      queuedEnable = true;
    }

    for (const cordisId of localPlugin.cordisIds) {
      const existingEntry = existingPatchById.get(cordisId);
      if (existingEntry && existingEntry.disabled === true) {
        patchMutations.push({ cordisId, disabled: false });
        queuedEnable = true;
      }
    }
    if (queuedEnable) {
      addUnique(enabledCandidates, enabledCandidateSeen, item.package);
    }
  }

  for (const seedItem of configsToSeed) {
    if (!newlyInstalledSet.has(seedItem.package)) continue;
    const deckPlugin = deckPluginByName.get(seedItem.package);
    if (!isPlainObject(deckPlugin?.config) || Object.keys(deckPlugin.config).length === 0) {
      continue;
    }

    const reloadedPlugin = reloadedByName.get(seedItem.package);
    const resolvedCordisId =
      typeof seedItem.cordisId === 'string' && seedItem.cordisId.trim().length > 0
        ? seedItem.cordisId.trim()
        : reloadedPlugin?.cordisIds?.[0] ?? null;
    if (!resolvedCordisId) continue;

    // Never overwrite an existing patch entry or user config.
    if (existingPatchById.has(resolvedCordisId)) continue;
    if (seededOwnerById.has(resolvedCordisId)) continue;

    seededOwnerById.set(resolvedCordisId, seedItem.package);
    patchMutations.push({ cordisId: resolvedCordisId, seedConfig: deckPlugin.config });
  }

  const rawPatch = reloadedCtx.patch.exists ? reloadedCtx.patch.raw : '';
  const patchResult = applyPatchMutations(rawPatch, patchMutations);
  if (patchResult.changed) {
    writeFileAtomicSync(reloadedCtx.patchPath, patchResult.content);
  }

  if (bundlesChanged) {
    if (reloadedCtx.pkgError || !reloadedCtx.pkg) {
      throw new Error(
        `Failed to update profile package.json bundles for "${profileName}": ${reloadedCtx.pkgError?.message || 'invalid JSON'}`
      );
    }
    const nextPkg = structuredClone(reloadedCtx.pkg);
    if (!nextPkg.dsh || typeof nextPkg.dsh !== 'object') {
      nextPkg.dsh = {};
    }
    if (!nextPkg.dsh.profile || typeof nextPkg.dsh.profile !== 'object') {
      nextPkg.dsh.profile = {};
    }
    nextPkg.dsh.profile.bundles = nextBundles;
    writeFileAtomicSync(
      reloadedCtx.pkgPath,
      serializePackageJsonPreservingFormat(reloadedCtx.pkgPath, nextPkg)
    );
  }

  const changedCordisIds = new Set([
    ...patchResult.updatedInPlace,
    ...patchResult.managedWritten,
  ]);
  const enabled = [];
  const enabledSeen = new Set();
  for (const pkgName of enabledCandidates) {
    const localPlugin = reloadedByName.get(pkgName);
    if (
      bundleEnabledSet.has(pkgName) ||
      (localPlugin && localPlugin.cordisIds.some((id) => changedCordisIds.has(id)))
    ) {
      addUnique(enabled, enabledSeen, pkgName);
    }
  }
  const seededConfigs = [...patchResult.seededConfigs];
  const newSeededConfigOwners = {};
  for (const cid of seededConfigs) {
    const owner = seededOwnerById.get(cid);
    if (owner) {
      newSeededConfigOwners[cid] = owner;
    }
  }

  const failedSet = new Set(failedInstalls.map((item) => item.package));
  const deckPluginNames = dedupeStrings(
    decklist.plugins
      .map((plugin) => plugin.package)
      .filter((pkgName) => isActionable(pkgName))
  );
  const appliedPackageNames = deckPluginNames.filter(
    (pkgName) => !failedSet.has(pkgName) && !manualPackageSet.has(pkgName)
  );

  const currentState = loadState(resolvedHome, profileName);
  const prevDeck = currentState.decks.find((deck) => deck.id === deckId) ?? null;
  const prevApplied = isPlainObject(currentState.appliedDecks[deckId])
    ? currentState.appliedDecks[deckId]
    : null;

  const nextLocalDeckPlugins = prevDeck
    ? unionStrings(prevDeck.plugins, deckPluginNames)
    : deckPluginNames;

  let nextState = upsertLocalDeck(currentState, {
    id: deckId,
    name: decklist.name,
    description: decklist.description ?? '',
    plugins: nextLocalDeckPlugins,
    tags: decklist.tags ?? [],
  });

  // Preserve original ownership on re-apply by unioning prior provenance sets.
  const mergedApplied = {
    packages: unionStrings(prevApplied?.packages, appliedPackageNames),
    installedPackages: unionStrings(prevApplied?.installedPackages, newlyInstalled),
    enabledPackages: unionStrings(prevApplied?.enabledPackages, enabled),
    seededConfigIds: unionStrings(prevApplied?.seededConfigIds, seededConfigs),
    seededConfigOwners: {
      ...(isPlainObject(prevApplied?.seededConfigOwners) ? prevApplied.seededConfigOwners : {}),
      ...newSeededConfigOwners,
    },
    appliedAt: new Date().toISOString(),
    sourceType: plan.sourceType,
    snapshotId,
  };

  nextState = {
    ...nextState,
    appliedDecks: {
      ...nextState.appliedDecks,
      [deckId]: mergedApplied,
    },
  };
  saveState(resolvedHome, profileName, nextState);

  let switched = null;
  if (switchAfterApply) {
    switched = switchDeck({ dshHome: resolvedHome, profile: profileName, deckId });
  }

  const membershipChanged =
    !prevDeck ||
    !setsEqual(new Set(prevDeck.plugins), new Set(nextLocalDeckPlugins)) ||
    !prevApplied ||
    !setsEqual(new Set(dedupeStrings(prevApplied.packages)), new Set(mergedApplied.packages));

  const changed =
    installed.length > 0 ||
    enabled.length > 0 ||
    seededConfigs.length > 0 ||
    Boolean(switched?.changed) ||
    membershipChanged;

  const restartRequired = installed.length > 0 || bundlesChanged;
  const summaryParts = [
    `installed: ${installed.length}`,
    `enabled: ${enabled.length}`,
    `seeded: ${seededConfigs.length}`,
  ];
  if (failedInstalls.length > 0) summaryParts.push(`failed: ${failedInstalls.length}`);
  if (manualCommands.length > 0) summaryParts.push(`manual: ${manualCommands.length}`);
  if (switched) summaryParts.push(`switched: ${switched.deckId}`);
  const summary = `Applied deck "${deckId}" to profile "${profileName}" (${summaryParts.join(', ')}).`;

  return {
    profile: profileName,
    deckId,
    dryRun: false,
    changed,
    snapshotId,
    installed,
    failedInstalls,
    enabled,
    seededConfigs,
    manualCommands,
    restartRequired,
    switched,
    plan,
    summary,
  };
}

function getOtherDeckRefs(appliedDecks, currentDeckId) {
  const refsByPackage = new Map();
  const otherSeededIds = new Set();

  for (const [otherId, entry] of Object.entries(appliedDecks)) {
    if (otherId === currentDeckId || !isPlainObject(entry)) continue;
    const pkgs = unionStrings(entry.packages, entry.installedPackages, entry.enabledPackages);
    for (const pkgName of pkgs) {
      const holders = refsByPackage.get(pkgName) ?? [];
      holders.push(otherId);
      refsByPackage.set(pkgName, holders);
    }
    for (const cid of dedupeStrings(entry.seededConfigIds)) {
      otherSeededIds.add(cid);
    }
  }

  return { refsByPackage, otherSeededIds };
}

function cloneAppliedDecks(appliedDecks) {
  const out = {};
  for (const [id, entry] of Object.entries(appliedDecks)) {
    if (!isPlainObject(entry)) continue;
    out[id] = structuredClone(entry);
  }
  return out;
}

function resolveSeededOwners(cid, seededOwners, profileCtx) {
  if (typeof seededOwners[cid] === 'string' && seededOwners[cid].trim().length > 0) {
    return [seededOwners[cid].trim()];
  }
  const owners = [];
  const seen = new Set();
  for (const plugin of profileCtx.plugins) {
    if (plugin.cordisIds.includes(cid)) {
      addUnique(owners, seen, plugin.name);
    }
  }
  for (const entry of profileCtx.patch.entries) {
    if (entry.id === cid && entry.name) {
      addUnique(owners, seen, entry.name);
    }
  }
  return owners;
}

/**
 * Uninstall an applied deck using exclusive provenance reference counting across
 * `official` ∪ `self` ∪ `state.pinned` ∪ other `state.appliedDecks` (ignoring local `state.decks` scenes).
 * Neither `disable` nor `remove` mode deletes `node_modules` so snapshot rollback remains reversible.
 *
 * @param {{
 *   dshHome?: string,
 *   profile?: string,
 *   deckId: string,
 *   mode?: 'disable' | 'remove',
 *   dryRun?: boolean,
 * }} [options]
 */
export function uninstallDeck({
  dshHome,
  profile,
  deckId,
  mode = 'disable',
  dryRun = false,
} = {}) {
  if (mode !== 'disable' && mode !== 'remove') {
    throw new Error(`Invalid uninstall mode: ${JSON.stringify(mode)} (expected "disable" or "remove").`);
  }
  const targetDeckId = typeof deckId === 'string' ? deckId.trim() : '';
  if (targetDeckId.length === 0) {
    throw new Error('deckId must be a non-empty string.');
  }

  const resolvedHome = resolveDshHome(dshHome);
  const profileName = selectDefaultProfile(resolvedHome, profile);
  if (!profileName) {
    throw new Error('No DSH profile found.');
  }

  // Validate profileName against path traversal before reading any profile files.
  getDecklistProfileDir(resolvedHome, profileName);

  const state = loadState(resolvedHome, profileName);
  const applied = state.appliedDecks[targetDeckId];
  if (!isPlainObject(applied)) {
    throw new Error(
      `Deck "${targetDeckId}" has no applied provenance record in profile "${profileName}".`
    );
  }

  const profileCtx = loadProfileContext(resolvedHome, profileName);
  if (profileCtx.pkgError || !profileCtx.pkg) {
    throw new Error(
      `Failed to load profile package.json for "${profileName}": ${profileCtx.pkgError?.message || 'invalid JSON'}`
    );
  }

  const pluginByName = new Map(profileCtx.plugins.map((plugin) => [plugin.name, plugin]));
  const pinnedSet = new Set(state.pinned);
  // Exclusively reference-count against official ∪ self ∪ pinned ∪ OTHER appliedDecks (NEVER state.decks).
  const { refsByPackage, otherSeededIds } = getOtherDeckRefs(state.appliedDecks, targetDeckId);

  const isRetained = (pkgName) =>
    isOfficialPackage(pkgName) ||
    isSelfPackage(pkgName) ||
    pinnedSet.has(pkgName) ||
    refsByPackage.has(pkgName);

  const protectedCordisIds = new Set(['dsh-decklist']);
  for (const plugin of profileCtx.plugins) {
    if (isRetained(plugin.name)) {
      for (const cid of plugin.cordisIds) {
        protectedCordisIds.add(cid);
      }
    }
  }

  const appliedPackages = dedupeStrings(applied.packages);
  const appliedInstalled = dedupeStrings(applied.installedPackages);
  const appliedInstalledSet = new Set(appliedInstalled);
  const appliedEnabled = dedupeStrings(applied.enabledPackages);
  const appliedSeeded = dedupeStrings(applied.seededConfigIds);
  const seededOwners = isPlainObject(applied.seededConfigOwners) ? applied.seededConfigOwners : {};

  const protectedRetained = [];
  const protectedSeen = new Set();
  for (const pkgName of unionStrings(appliedInstalled, appliedEnabled, appliedPackages)) {
    if (isRetained(pkgName)) {
      addUnique(protectedRetained, protectedSeen, pkgName);
    }
  }

  const nextDeps = isPlainObject(profileCtx.pkg.dependencies)
    ? { ...profileCtx.pkg.dependencies }
    : {};
  const nextBundles = [...profileCtx.bundles];
  let depsRemoved = false;
  let bundlesChanged = false;

  const removeSeededIds = [];
  const removeSeededSeen = new Set();
  const disableCordisIds = [];
  const disableCordisSeen = new Set();
  const trackedSeededRemovals = [];
  const trackedSeededSeen = new Set();

  const disabledPackages = [];
  const disabledSeen = new Set();
  const disabledPatchCandidates = [];
  const disabledPatchSeen = new Set();
  const removedDeclarations = [];
  const removedDeclSeen = new Set();
  const reDisabledCandidates = [];
  const reDisabledSeen = new Set();
  const reDisabledPackages = [];
  const reDisabledOutSeen = new Set();

  const patchEntriesById = new Map();
  for (const entry of profileCtx.patch.entries) {
    const list = patchEntriesById.get(entry.id) ?? [];
    list.push(entry);
    patchEntriesById.set(entry.id, list);
  }

  // Track provenance transfer when a retained package is still referenced by another applied deck.
  const nextAppliedDecks = cloneAppliedDecks(state.appliedDecks);
  delete nextAppliedDecks[targetDeckId];

  const transferOwnership = (pkgName, kind, extraCid = null) => {
    if (isOfficialPackage(pkgName) || isSelfPackage(pkgName)) return;
    const holders = refsByPackage.get(pkgName);
    if (!holders || holders.length === 0) return;
    const targetId = holders[0];
    const targetEntry = nextAppliedDecks[targetId];
    if (!targetEntry) return;

    if (kind === 'installed') {
      targetEntry.installedPackages = unionStrings(targetEntry.installedPackages, [pkgName]);
      if (Array.isArray(targetEntry.enabledPackages)) {
        targetEntry.enabledPackages = targetEntry.enabledPackages.filter((p) => p !== pkgName);
      }
    } else if (kind === 'enabled') {
      const targetInstalled = new Set(dedupeStrings(targetEntry.installedPackages));
      if (!targetInstalled.has(pkgName)) {
        targetEntry.enabledPackages = unionStrings(targetEntry.enabledPackages, [pkgName]);
      }
    } else if (kind === 'seeded' && extraCid) {
      targetEntry.seededConfigIds = unionStrings(targetEntry.seededConfigIds, [extraCid]);
      const owners = isPlainObject(targetEntry.seededConfigOwners)
        ? targetEntry.seededConfigOwners
        : {};
      owners[extraCid] = pkgName;
      targetEntry.seededConfigOwners = owners;
    }
  };

  // A. Exclusive installedPackages
  for (const pkgName of appliedInstalled) {
    if (isRetained(pkgName)) {
      transferOwnership(pkgName, 'installed');
      continue;
    }

    const plugin = pluginByName.get(pkgName);
    if (mode === 'disable') {
      if (!plugin) continue;
      if (plugin.cordisIds.length > 0) {
        let queued = false;
        for (const cid of plugin.cordisIds) {
          if (protectedCordisIds.has(cid)) continue;
          addUnique(disableCordisIds, disableCordisSeen, cid);
          queued = true;
        }
        if (queued) {
          addUnique(disabledPatchCandidates, disabledPatchSeen, pkgName);
        }
      } else {
        const idx = nextBundles.indexOf(pkgName);
        if (idx !== -1) {
          nextBundles.splice(idx, 1);
          bundlesChanged = true;
          addUnique(disabledPackages, disabledSeen, pkgName);
        }
      }
      continue;
    }

    // mode === 'remove' (never delete node_modules)
    let touched = false;
    if (Object.prototype.hasOwnProperty.call(nextDeps, pkgName)) {
      delete nextDeps[pkgName];
      depsRemoved = true;
      touched = true;
    }
    const bundleIdx = nextBundles.indexOf(pkgName);
    if (bundleIdx !== -1) {
      nextBundles.splice(bundleIdx, 1);
      bundlesChanged = true;
      touched = true;
    }
    if (plugin && plugin.cordisIds.length > 0) {
      for (const cid of plugin.cordisIds) {
        if (protectedCordisIds.has(cid)) continue;
        const entries = patchEntriesById.get(cid) ?? [];
        const hasManaged = entries.some((entry) => entry.inManagedBlock);
        const hasNonManagedEnabled = entries.some(
          (entry) => !entry.inManagedBlock && entry.disabled !== true
        );
        if (hasManaged) {
          addUnique(removeSeededIds, removeSeededSeen, cid);
          touched = true;
        }
        if (hasNonManagedEnabled) {
          addUnique(disableCordisIds, disableCordisSeen, cid);
          touched = true;
        }
      }
    }
    if (touched) {
      addUnique(removedDeclarations, removedDeclSeen, pkgName);
    }
  }

  // B. Exclusive enabledPackages (preinstalled plugins flipped disabled -> enabled; never remove from package.json)
  for (const pkgName of appliedEnabled) {
    if (appliedInstalledSet.has(pkgName)) continue;
    if (isRetained(pkgName)) {
      transferOwnership(pkgName, 'enabled');
      continue;
    }

    const plugin = pluginByName.get(pkgName);
    if (!plugin) continue;
    if (plugin.cordisIds.length > 0) {
      let queued = false;
      for (const cid of plugin.cordisIds) {
        if (protectedCordisIds.has(cid)) continue;
        addUnique(disableCordisIds, disableCordisSeen, cid);
        queued = true;
      }
      if (queued) {
        addUnique(reDisabledCandidates, reDisabledSeen, pkgName);
      }
    } else {
      const idx = nextBundles.indexOf(pkgName);
      if (idx !== -1) {
        nextBundles.splice(idx, 1);
        bundlesChanged = true;
        addUnique(reDisabledPackages, reDisabledOutSeen, pkgName);
      }
    }
  }

  // C. Exclusive seededConfigIds
  // Resolve owners and transfer provenance BEFORE bailing on protectedCordisIds,
  // because protectedCordisIds includes cordisIds of plugins retained by other applied decks.
  for (const cid of appliedSeeded) {
    if (otherSeededIds.has(cid)) continue;
    const owners = resolveSeededOwners(cid, seededOwners, profileCtx);
    const retainedOwner = owners.find((owner) => isRetained(owner));
    if (retainedOwner) {
      transferOwnership(retainedOwner, 'seeded', cid);
      continue;
    }
    if (protectedCordisIds.has(cid)) continue;
    addUnique(removeSeededIds, removeSeededSeen, cid);
    addUnique(trackedSeededRemovals, trackedSeededSeen, cid);
  }

  const rawPatch = profileCtx.patch.exists ? profileCtx.patch.raw : '';
  const beforeManagedIds = new Set(
    profileCtx.patch.entries.filter((entry) => entry.inManagedBlock).map((entry) => entry.id)
  );

  // Pass 1: strip exclusive managed entries (seeded configs and managed declarations in remove mode).
  const pass1Mutations = removeSeededIds.map((cordisId) => ({ cordisId, removeSeeded: true }));
  const pass1 = applyPatchMutations(rawPatch, pass1Mutations);
  const afterPass1ManagedIds = new Set(
    parseCordisPatchContent(pass1.content)
      .entries.filter((entry) => entry.inManagedBlock)
      .map((entry) => entry.id)
  );
  const removedSeededConfigs = trackedSeededRemovals.filter(
    (cid) => beforeManagedIds.has(cid) && !afterPass1ManagedIds.has(cid)
  );

  // Pass 2: apply disabled: true for exclusive disable/re-disable targets and non-managed remove targets.
  const pass2Mutations = disableCordisIds.map((cordisId) => ({ cordisId, disabled: true }));
  const pass2 = applyPatchMutations(pass1.content, pass2Mutations);
  const finalPatchContent = pass2.content;
  const patchChanged = finalPatchContent !== rawPatch;
  const disabledChangedIds = new Set([...pass2.updatedInPlace, ...pass2.managedWritten]);

  for (const pkgName of disabledPatchCandidates) {
    const plugin = pluginByName.get(pkgName);
    if (plugin && plugin.cordisIds.some((cid) => disabledChangedIds.has(cid))) {
      addUnique(disabledPackages, disabledSeen, pkgName);
    }
  }
  for (const pkgName of reDisabledCandidates) {
    const plugin = pluginByName.get(pkgName);
    if (plugin && plugin.cordisIds.some((cid) => disabledChangedIds.has(cid))) {
      addUnique(reDisabledPackages, reDisabledOutSeen, pkgName);
    }
  }

  const pkgChanged = depsRemoved || bundlesChanged;
  // Removing state.appliedDecks[targetDeckId] always mutates profile state.
  const changed = true;
  const manualDiskHint =
    mode === 'remove' && removedDeclarations.length > 0
      ? `node_modules retained for snapshot rollback; to reclaim disk space run: dsh plugin --profile ${profileName} remove ${removedDeclarations.join(' ')}`
      : null;

  const summary = `${dryRun ? '[dry-run] ' : ''}Uninstalled deck "${targetDeckId}" (${mode}) from profile "${profileName}" (disabled: ${disabledPackages.length}, removed: ${removedDeclarations.length}, re-disabled: ${reDisabledPackages.length}, unseeded: ${removedSeededConfigs.length}, retained: ${protectedRetained.length}).`;

  let snapshotId = null;
  if (!dryRun) {
    const snap = createSnapshot({
      dshHome: resolvedHome,
      profileName,
      action: 'uninstall-deck',
      summary,
      deckId: targetDeckId,
    });
    snapshotId = snap.id;

    if (patchChanged) {
      writeFileAtomicSync(profileCtx.patchPath, finalPatchContent);
    }

    if (pkgChanged) {
      const nextPkg = structuredClone(profileCtx.pkg);
      if (depsRemoved) {
        nextPkg.dependencies = nextDeps;
      }
      if (bundlesChanged) {
        if (!nextPkg.dsh || typeof nextPkg.dsh !== 'object') {
          nextPkg.dsh = {};
        }
        if (!nextPkg.dsh.profile || typeof nextPkg.dsh.profile !== 'object') {
          nextPkg.dsh.profile = {};
        }
        nextPkg.dsh.profile.bundles = nextBundles;
      }
      writeFileAtomicSync(
        profileCtx.pkgPath,
        serializePackageJsonPreservingFormat(profileCtx.pkgPath, nextPkg)
      );
    }

    saveState(resolvedHome, profileName, {
      ...state,
      appliedDecks: nextAppliedDecks,
    });
  }

  return {
    profile: profileName,
    deckId: targetDeckId,
    mode,
    dryRun: Boolean(dryRun),
    changed,
    snapshotId,
    disabledPackages,
    removedDeclarations,
    reDisabledPackages,
    removedSeededConfigs,
    protectedRetained,
    manualDiskHint,
    summary,
  };
}
