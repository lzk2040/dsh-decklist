import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  isOfficialPackage,
  isSelfPackage,
  loadProfileContext,
  resolveDshHome,
  selectDefaultProfile,
} from './dsh-env.js';
import { applyPatchMutations } from './patch-editor.js';
import { getBuiltInPresets } from './presets.js';
import { createSnapshot, getDecklistProfileDir } from './snapshot.js';
import { loadState, saveState } from './store.js';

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

function addUnique(list, seen, value) {
  if (!seen.has(value)) {
    seen.add(value);
    list.push(value);
  }
}

function resolveTargetPlugins({ deckId, plugins, state, profileCtx }) {
  if (Array.isArray(plugins)) {
    const cleaned = plugins
      .filter((name) => typeof name === 'string')
      .map((name) => name.trim())
      .filter((name) => name.length > 0);
    const resolvedDeckId =
      typeof deckId === 'string' && deckId.trim().length > 0 ? deckId.trim() : null;
    return {
      resolvedDeckId,
      targetSet: new Set(cleaned),
    };
  }

  if (typeof deckId === 'string' && deckId.trim().length > 0) {
    const requestedId = deckId.trim();
    const savedDeck = state.decks.find((deck) => deck.id === requestedId);
    if (savedDeck) {
      return {
        resolvedDeckId: savedDeck.id,
        targetSet: new Set(savedDeck.plugins),
      };
    }

    const dynamicPreset = getBuiltInPresets(profileCtx).find(
      (preset) => preset.id === requestedId && preset.kind === 'dynamic-scene'
    );
    if (dynamicPreset && Array.isArray(dynamicPreset.plugins)) {
      return {
        resolvedDeckId: dynamicPreset.id,
        targetSet: new Set(dynamicPreset.plugins),
      };
    }

    throw new Error(`Unknown deck or dynamic preset: ${requestedId}`);
  }

  throw new Error('Either deckId or plugins[] must be provided.');
}

/**
 * Hot-switch a DSH profile's active plugin scene via `cordis.patch.yml` (default).
 * Only touches `package.json` `dsh.profile.bundles` when `allowBundleEdit === true`.
 * @param {{ dshHome?: string, profile?: string, deckId?: string, plugins?: string[], dryRun?: boolean, allowBundleEdit?: boolean }} [options]
 */
export function switchDeck({
  dshHome,
  profile,
  deckId,
  plugins,
  dryRun = false,
  allowBundleEdit = false,
} = {}) {
  const resolvedHome = resolveDshHome(dshHome);
  const profileName = selectDefaultProfile(resolvedHome, profile);
  if (!profileName) {
    throw new Error('No DSH profile found.');
  }

  // Validate profileName against path traversal before reading any profile files.
  getDecklistProfileDir(resolvedHome, profileName);

  const profileCtx = loadProfileContext(resolvedHome, profileName);
  if (profileCtx.pkgError || !profileCtx.pkg) {
    throw new Error(
      `Failed to load profile package.json for "${profileName}": ${profileCtx.pkgError?.message || 'invalid JSON'}`
    );
  }

  const state = loadState(resolvedHome, profileName);
  const { resolvedDeckId, targetSet } = resolveTargetPlugins({
    deckId,
    plugins,
    state,
    profileCtx,
  });

  const pinnedSet = new Set(state.pinned);
  const isProtectedPlugin = (plugin) =>
    plugin.official ||
    plugin.isSelf ||
    isOfficialPackage(plugin.name) ||
    isSelfPackage(plugin.name) ||
    pinnedSet.has(plugin.name);

  const protectedCordisIds = new Set(['dsh-decklist']);
  for (const plugin of profileCtx.plugins) {
    if (isProtectedPlugin(plugin)) {
      for (const cordisId of plugin.cordisIds) {
        protectedCordisIds.add(cordisId);
      }
    }
  }

  const disabledCordisIds = new Set();
  for (const entry of profileCtx.patch.entries) {
    if (entry.disabled === true) {
      disabledCordisIds.add(entry.id);
    }
  }

  const nextBundles = [...profileCtx.bundles];
  const nextBundleSet = new Set(nextBundles);
  let bundleChanged = false;

  const protectedSkipped = [];
  const requiresRestartBundleEdit = [];
  const requiresSeen = new Set();

  const patchMutations = [];
  const wantEnablePatchPlugins = [];
  const wantDisablePatchPlugins = [];
  const bundleEnabled = new Set();
  const bundleDisabled = new Set();

  for (const plugin of profileCtx.plugins) {
    const isProtected = isProtectedPlugin(plugin);
    const inTarget = targetSet.has(plugin.name);

    // Protected packages are never disabled and left untouched when outside the target deck.
    if (isProtected && !inTarget) {
      protectedSkipped.push(plugin.name);
      continue;
    }

    const desiredEnabled = inTarget;
    if (desiredEnabled) {
      if (!plugin.inBundles) {
        addUnique(requiresRestartBundleEdit, requiresSeen, plugin.name);
        if (allowBundleEdit === true) {
          if (!nextBundleSet.has(plugin.name)) {
            nextBundles.push(plugin.name);
            nextBundleSet.add(plugin.name);
            bundleChanged = true;
          }
          bundleEnabled.add(plugin.name);
          for (const cordisId of plugin.cordisIds) {
            if (disabledCordisIds.has(cordisId)) {
              patchMutations.push({ cordisId, disabled: false });
            }
          }
        }
        continue;
      }

      let hasDisabledPatchEntry = false;
      for (const cordisId of plugin.cordisIds) {
        if (disabledCordisIds.has(cordisId)) {
          patchMutations.push({ cordisId, disabled: false });
          hasDisabledPatchEntry = true;
        }
      }
      if (hasDisabledPatchEntry) {
        wantEnablePatchPlugins.push(plugin);
      }
      continue;
    }

    // desiredEnabled === false (and not protected)
    if (plugin.cordisIds.length === 0) {
      if (plugin.inBundles) {
        addUnique(requiresRestartBundleEdit, requiresSeen, plugin.name);
        if (allowBundleEdit === true && nextBundleSet.has(plugin.name)) {
          const idx = nextBundles.indexOf(plugin.name);
          if (idx !== -1) {
            nextBundles.splice(idx, 1);
            nextBundleSet.delete(plugin.name);
            bundleChanged = true;
            bundleDisabled.add(plugin.name);
          }
        }
      }
      continue;
    }

    if (!plugin.inBundles) {
      continue;
    }

    let queuedDisable = false;
    for (const cordisId of plugin.cordisIds) {
      if (protectedCordisIds.has(cordisId)) {
        continue;
      }
      patchMutations.push({ cordisId, disabled: true });
      queuedDisable = true;
    }
    if (queuedDisable) {
      wantDisablePatchPlugins.push(plugin);
    } else {
      protectedSkipped.push(plugin.name);
    }
  }

  const rawPatch = profileCtx.patch.exists ? profileCtx.patch.raw : '';
  const patchResult = applyPatchMutations(rawPatch, patchMutations);
  const changedCordisIds = new Set([
    ...patchResult.updatedInPlace,
    ...patchResult.managedWritten,
  ]);

  const enabled = [];
  const enabledSeen = new Set();
  for (const name of bundleEnabled) {
    addUnique(enabled, enabledSeen, name);
  }
  for (const plugin of wantEnablePatchPlugins) {
    if (plugin.cordisIds.some((id) => changedCordisIds.has(id))) {
      addUnique(enabled, enabledSeen, plugin.name);
    }
  }

  const disabled = [];
  const disabledSeen = new Set();
  for (const name of bundleDisabled) {
    addUnique(disabled, disabledSeen, name);
  }
  for (const plugin of wantDisablePatchPlugins) {
    if (plugin.cordisIds.some((id) => changedCordisIds.has(id))) {
      addUnique(disabled, disabledSeen, plugin.name);
    }
  }

  const stateChanged =
    (resolvedDeckId !== null && state.activeDeckId !== resolvedDeckId) ||
    (resolvedDeckId === null && (patchResult.changed || bundleChanged) && state.activeDeckId !== null);
  const changed = patchResult.changed || bundleChanged || stateChanged;
  const hmrHotApplied = !dryRun && changed && !bundleChanged;

  const label = resolvedDeckId ?? 'custom';
  const restartNote =
    requiresRestartBundleEdit.length > 0
      ? `, restart/bundle: ${requiresRestartBundleEdit.length}`
      : '';
  const summary = !changed
    ? `No changes needed for deck "${label}" in profile "${profileName}"${restartNote ? ` (${restartNote.slice(2)})` : ''}.`
    : `${dryRun ? '[dry-run] ' : ''}Switched profile "${profileName}" to "${label}" (enabled: ${enabled.length}, disabled: ${disabled.length}, protected: ${protectedSkipped.length}${restartNote}).`;

  let snapshotId = null;
  if (!dryRun && changed) {
    const snap = createSnapshot({
      dshHome: resolvedHome,
      profileName,
      action: 'switch-deck',
      summary,
      deckId: resolvedDeckId,
    });
    snapshotId = snap.id;

    if (patchResult.changed) {
      writeFileAtomicSync(profileCtx.patchPath, patchResult.content);
    }

    if (allowBundleEdit === true && bundleChanged) {
      const nextPkg = structuredClone(profileCtx.pkg);
      if (!nextPkg.dsh || typeof nextPkg.dsh !== 'object') {
        nextPkg.dsh = {};
      }
      if (!nextPkg.dsh.profile || typeof nextPkg.dsh.profile !== 'object') {
        nextPkg.dsh.profile = {};
      }
      nextPkg.dsh.profile.bundles = nextBundles;
      const serialized = serializePackageJsonPreservingFormat(profileCtx.pkgPath, nextPkg);
      writeFileAtomicSync(profileCtx.pkgPath, serialized);
    }

    if (stateChanged) {
      saveState(resolvedHome, profileName, {
        ...state,
        activeDeckId: resolvedDeckId,
      });
    }
  }

  return {
    profile: profileName,
    deckId: resolvedDeckId,
    dryRun: Boolean(dryRun),
    changed,
    snapshotId,
    enabled,
    disabled,
    protectedSkipped,
    requiresRestartBundleEdit,
    hmrHotApplied,
    summary,
  };
}
