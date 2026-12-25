import fs from 'node:fs';
import {
  getBarePackageName,
  isOfficialPackage,
  isSelfPackage,
  loadProfileContext,
  resolveDshHome,
  selectDefaultProfile,
} from './dsh-env.js';
import { getDecklistProfileDir } from './snapshot.js';
import { MAX_DECKLIST_BYTES, validateDecklist } from './schema.js';
import { decodeDeckCode, isDeckCode } from './deck-code.js';
import { fetchRemoteDecklist } from './remote-fetch.js';

const ANY_URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const HTTP_URL_RE = /^https?:\/\//i;

function parseDecklistText(rawText, label) {
  const clean = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText;
  if (Buffer.byteLength(clean, 'utf8') > MAX_DECKLIST_BYTES) {
    throw new Error(`${label} exceeds maximum size of ${MAX_DECKLIST_BYTES} bytes`);
  }
  if (isDeckCode(clean)) {
    return decodeDeckCode(clean);
  }
  let parsed;
  try {
    parsed = JSON.parse(clean);
  } catch (err) {
    throw new Error(`Invalid JSON in ${label}: ${err instanceof Error ? err.message : String(err)}`);
  }
  const validation = validateDecklist(parsed);
  if (!validation.ok) {
    throw new Error(`Invalid decklist in ${label}: ${validation.errors.join('; ')}`);
  }
  return validation.decklist;
}

function normalizeVersion(ver) {
  if (typeof ver !== 'string') return '';
  return ver.trim().replace(/^[~^]/, '');
}

function hasVersionMismatch(localPlugin, requestedVersion) {
  const req = typeof requestedVersion === 'string' ? requestedVersion.trim() : '';
  if (req === 'latest' || req === '*') {
    return false;
  }
  const localVer = localPlugin.installedVersion || localPlugin.versionSpec;
  return normalizeVersion(localVer) !== normalizeVersion(req);
}

function hasConfigKeys(plugin) {
  return Boolean(
    plugin.config &&
      typeof plugin.config === 'object' &&
      !Array.isArray(plugin.config) &&
      Object.keys(plugin.config).length > 0
  );
}

/**
 * Parse and validate a decklist input from an object, JSON string, `DSHDECK1:` code,
 * local file path (when `allowLocalFile !== false`), or remote HTTPS URL.
 *
 * @param {string | object} source
 * @param {{
 *   lookup?: Function,
 *   fetchImpl?: typeof fetch,
 *   allowLocalFile?: boolean,
 * }} [options]
 * @returns {Promise<{ decklist: object, sourceType: 'object' | 'json' | 'code' | 'file' | 'url' }>}
 */
export async function resolveDecklistInput(
  source,
  { lookup, fetchImpl, allowLocalFile = true } = {}
) {
  if (source !== null && typeof source === 'object' && !Array.isArray(source)) {
    const validation = validateDecklist(source);
    if (!validation.ok) {
      throw new Error(`Invalid decklist object: ${validation.errors.join('; ')}`);
    }
    return { decklist: validation.decklist, sourceType: 'object' };
  }

  if (typeof source !== 'string') {
    throw new Error('Decklist source must be a string or plain object');
  }

  const trimmed = source.trim();
  if (trimmed.length === 0) {
    throw new Error('Decklist source is empty');
  }

  if (isDeckCode(trimmed)) {
    return { decklist: decodeDeckCode(trimmed), sourceType: 'code' };
  }

  if (trimmed.startsWith('{')) {
    return {
      decklist: parseDecklistText(trimmed, 'JSON input'),
      sourceType: 'json',
    };
  }

  if (HTTP_URL_RE.test(trimmed)) {
    const remoteText = await fetchRemoteDecklist(trimmed, { lookup, fetchImpl });
    return {
      decklist: parseDecklistText(remoteText, 'remote decklist'),
      sourceType: 'url',
    };
  }

  if (ANY_URL_SCHEME_RE.test(trimmed)) {
    throw new Error(`Unsupported decklist URL scheme: ${trimmed}`);
  }

  if (!allowLocalFile) {
    throw new Error('Local file decklist input is disabled');
  }

  let stat;
  try {
    stat = fs.statSync(trimmed);
  } catch {
    throw new Error(`Decklist file not found: ${trimmed}`);
  }

  if (!stat.isFile()) {
    throw new Error(`Decklist path is not a regular file: ${trimmed}`);
  }
  if (stat.size > MAX_DECKLIST_BYTES) {
    throw new Error(`Decklist file exceeds maximum size of ${MAX_DECKLIST_BYTES} bytes`);
  }

  const raw = fs.readFileSync(trimmed, 'utf8');
  return {
    decklist: parseDecklistText(raw, 'decklist file'),
    sourceType: 'file',
  };
}

/**
 * Compute a read-only install/enable/seed/conflict preflight plan for importing a decklist
 * into a DSH profile.
 *
 * @param {{
 *   dshHome?: string,
 *   profile?: string,
 *   source: string | object,
 *   lookup?: Function,
 *   fetchImpl?: typeof fetch,
 *   allowLocalFile?: boolean,
 * }} options
 */
export async function planDecklist({
  dshHome,
  profile,
  source,
  lookup,
  fetchImpl,
  allowLocalFile = true,
}) {
  const resolvedHome = resolveDshHome(dshHome);
  const profileName = selectDefaultProfile(resolvedHome, profile);
  if (!profileName) {
    throw new Error('No DSH profile found');
  }

  // Validate profileName against path traversal before reading disk or fetching remote data.
  getDecklistProfileDir(resolvedHome, profileName);

  const { decklist, sourceType } = await resolveDecklistInput(source, {
    lookup,
    fetchImpl,
    allowLocalFile,
  });

  const profileCtx = loadProfileContext(resolvedHome, profileName);

  const localByName = new Map();
  const localByBareName = new Map();
  const cordisOwners = new Map();
  const patchEntryById = new Map();

  for (const localPlugin of profileCtx.plugins) {
    localByName.set(localPlugin.name, localPlugin);
    const bareList = localByBareName.get(localPlugin.bareName) ?? [];
    bareList.push(localPlugin);
    localByBareName.set(localPlugin.bareName, bareList);

    for (const cid of localPlugin.cordisIds) {
      const owners = cordisOwners.get(cid) ?? new Set();
      owners.add(localPlugin.name);
      cordisOwners.set(cid, owners);
    }
  }

  for (const entry of profileCtx.patch.entries) {
    patchEntryById.set(entry.id, entry);
    if (entry.name) {
      const owners = cordisOwners.get(entry.id) ?? new Set();
      owners.add(entry.name);
      cordisOwners.set(entry.id, owners);
    }
  }

  const items = {
    already_installed: [],
    to_enable: [],
    to_install: [],
    version_diff: [],
    config_to_seed: [],
    config_skipped_existing: [],
    skipped_unsafe: [],
  };
  const conflicts = [];

  for (const plugin of decklist.plugins) {
    if (isOfficialPackage(plugin.package) || isSelfPackage(plugin.package)) {
      items.skipped_unsafe.push({
        package: plugin.package,
        version: plugin.version,
        reason: 'protected-package',
      });
      continue;
    }

    if (plugin.cordisId) {
      const owners = cordisOwners.get(plugin.cordisId);
      if (owners) {
        for (const existingPackage of owners) {
          if (existingPackage !== plugin.package) {
            conflicts.push({
              kind: 'duplicate-cordis-id',
              package: plugin.package,
              existingPackage,
              cordisId: plugin.cordisId,
              message: `Cordis ID "${plugin.cordisId}" 已被已安装插件 "${existingPackage}" 占用`,
            });
          }
        }
      }
    }

    const localPlugin = localByName.get(plugin.package);
    if (!localPlugin) {
      items.to_install.push({
        package: plugin.package,
        version: plugin.version,
        cordisId: plugin.cordisId ?? null,
        optional: plugin.optional === true,
      });

      const bareName = getBarePackageName(plugin.package);
      const sameBare = localByBareName.get(bareName) ?? [];
      for (const existing of sameBare) {
        if (existing.name !== plugin.package) {
          conflicts.push({
            kind: 'scope-collision',
            package: plugin.package,
            existingPackage: existing.name,
            message: `包名冲突："${plugin.package}" 与已安装插件 "${existing.name}" 共享裸包名 "${bareName}"`,
          });
        }
      }

      if (hasConfigKeys(plugin)) {
        const hasExistingPatchEntry = Boolean(
          plugin.cordisId && patchEntryById.has(plugin.cordisId)
        );
        if (!hasExistingPatchEntry) {
          items.config_to_seed.push({
            package: plugin.package,
            cordisId: plugin.cordisId ?? null,
            keys: Object.keys(plugin.config),
          });
        } else {
          items.config_skipped_existing.push({
            package: plugin.package,
            cordisId: plugin.cordisId,
            reason: 'existing-patch-entry',
            keys: Object.keys(plugin.config),
          });
        }
      }
      continue;
    }

    const versionMismatch = hasVersionMismatch(localPlugin, plugin.version);
    if (!localPlugin.effectiveEnabled) {
      items.to_enable.push({
        package: plugin.package,
        version: plugin.version,
        installedVersion: localPlugin.installedVersion,
        inBundles: localPlugin.inBundles,
        patchDisabled: localPlugin.patchDisabled,
      });
    }

    if (versionMismatch) {
      items.version_diff.push({
        package: plugin.package,
        requestedVersion: plugin.version,
        installedVersion: localPlugin.installedVersion || localPlugin.versionSpec,
      });
    } else if (localPlugin.effectiveEnabled) {
      items.already_installed.push({
        package: plugin.package,
        version: plugin.version,
        installedVersion: localPlugin.installedVersion || localPlugin.versionSpec,
      });
    }

    if (hasConfigKeys(plugin)) {
      items.config_skipped_existing.push({
        package: plugin.package,
        cordisId: plugin.cordisId ?? null,
        reason: 'already-installed',
        keys: Object.keys(plugin.config),
      });
    }
  }

  return {
    profile: profileName,
    sourceType,
    decklist,
    summary: {
      total: decklist.plugins.length,
      alreadyInstalled: items.already_installed.length,
      toEnable: items.to_enable.length,
      toInstall: items.to_install.length,
      versionDiff: items.version_diff.length,
      configToSeed: items.config_to_seed.length,
      configSkippedExisting: items.config_skipped_existing.length,
      skippedUnsafe: items.skipped_unsafe.length,
      conflictCount: conflicts.length,
    },
    items,
    conflicts,
  };
}
