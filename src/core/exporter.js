import {
  isOfficialPackage,
  isSelfPackage,
  loadProfileContext,
  resolveDshHome,
  selectDefaultProfile,
} from './dsh-env.js';
import { getDecklistProfileDir } from './snapshot.js';
import {
  isValidNpmPackageName,
  isValidVersionSpec,
  validateDecklist,
} from './schema.js';
import { extractSimpleYamlConfig, redactConfigObject } from './redact.js';
import { encodeDeckCode } from './deck-code.js';

const CORDIS_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

function findPatchEntryForPlugin(localPlugin, patchEntries) {
  if (!Array.isArray(patchEntries) || patchEntries.length === 0) {
    return null;
  }

  if (Array.isArray(localPlugin.cordisIds) && localPlugin.cordisIds.length > 0) {
    const idSet = new Set(localPlugin.cordisIds);
    const idMatches = patchEntries.filter((entry) => idSet.has(entry.id));
    if (idMatches.length > 0) {
      return idMatches.find((entry) => entry.hasConfig) ?? idMatches[0];
    }
  }

  const nameMatches = patchEntries.filter((entry) => entry.name === localPlugin.name);
  if (nameMatches.length > 0) {
    return nameMatches.find((entry) => entry.hasConfig) ?? nameMatches[0];
  }

  return null;
}

/**
 * Export selected (or currently enabled third-party) plugins from a DSH profile
 * into a redacted `decklist.v1` object and shareable `DSHDECK1:` code.
 *
 * @param {{
 *   dshHome?: string,
 *   profile?: string,
 *   id: string,
 *   name: string,
 *   description?: string,
 *   author?: string,
 *   tags?: string[],
 *   plugins?: string[],
 *   includeConfig?: boolean,
 * }} options
 */
export function exportDecklist({
  dshHome,
  profile,
  id,
  name,
  description,
  author,
  tags,
  plugins,
  includeConfig = true,
}) {
  const resolvedHome = resolveDshHome(dshHome);
  const profileName = selectDefaultProfile(resolvedHome, profile);
  if (!profileName) {
    throw new Error('No DSH profile found');
  }

  // Validate profileName against path traversal before reading disk.
  getDecklistProfileDir(resolvedHome, profileName);

  const profileCtx = loadProfileContext(resolvedHome, profileName);
  const localByName = new Map(profileCtx.plugins.map((p) => [p.name, p]));

  let selectedTargets;
  if (plugins === undefined) {
    selectedTargets = profileCtx.plugins
      .filter((p) => p.effectiveEnabled && !p.official && !p.isSelf)
      .map((p) => ({ name: p.name, local: p }));
  } else {
    if (!Array.isArray(plugins) || plugins.length === 0) {
      throw new Error('plugins must be a non-empty array of package names when provided');
    }
    const seen = new Set();
    selectedTargets = [];
    for (const rawName of plugins) {
      if (typeof rawName !== 'string' || rawName.trim().length === 0) {
        throw new Error('Each plugin entry must be a non-empty package name string');
      }
      const pkgName = rawName.trim();
      if (seen.has(pkgName)) continue;
      seen.add(pkgName);
      selectedTargets.push({ name: pkgName, local: localByName.get(pkgName) ?? null });
    }
  }

  const exportedPlugins = [];
  const redactions = [];
  const skippedLocal = [];
  const warnings = [];

  for (const target of selectedTargets) {
    const pkgName = target.name;
    const local = target.local;

    if (!local) {
      skippedLocal.push({
        package: pkgName,
        versionSpec: '',
        reason: 'not-installed',
      });
      warnings.push(`未在当前 profile 中找到插件 ${pkgName}，已跳过`);
      continue;
    }

    if (local.official || isOfficialPackage(local.name)) {
      skippedLocal.push({
        package: local.name,
        versionSpec: local.versionSpec,
        reason: 'official-package',
      });
      warnings.push(`已跳过官方插件 ${local.name}`);
      continue;
    }

    if (local.isSelf || isSelfPackage(local.name)) {
      skippedLocal.push({
        package: local.name,
        versionSpec: local.versionSpec,
        reason: 'self-package',
      });
      warnings.push(`已跳过自身插件 ${local.name}`);
      continue;
    }

    if (local.isLocalSpec || local.versionSpec.startsWith('file:') || local.versionSpec.startsWith('link:')) {
      skippedLocal.push({
        package: local.name,
        versionSpec: local.versionSpec,
        reason: 'local-spec',
      });
      warnings.push(`已跳过本地依赖插件 ${local.name} (${local.versionSpec})`);
      continue;
    }

    if (!isValidNpmPackageName(local.name)) {
      skippedLocal.push({
        package: local.name,
        versionSpec: local.versionSpec,
        reason: 'invalid-package-name',
      });
      warnings.push(`插件名不符合 npm 规范，已跳过 ${local.name}`);
      continue;
    }

    const lockedVersion = local.installedVersion || local.versionSpec;
    if (!isValidVersionSpec(lockedVersion)) {
      skippedLocal.push({
        package: local.name,
        versionSpec: local.versionSpec,
        reason: 'invalid-version-spec',
      });
      warnings.push(`插件 ${local.name} 的版本规范无效 (${lockedVersion})，已跳过`);
      continue;
    }

    const entry = {
      package: local.name,
      version: lockedVersion,
    };

    const matchedPatch = findPatchEntryForPlugin(local, profileCtx.patch.entries);
    const candidateCordisId = matchedPatch?.id ?? (local.cordisIds.length > 0 ? local.cordisIds[0] : null);
    if (candidateCordisId && CORDIS_ID_RE.test(candidateCordisId)) {
      entry.cordisId = candidateCordisId;
    } else if (candidateCordisId) {
      warnings.push(`插件 ${local.name} 的 Cordis ID (${candidateCordisId}) 不符合规范，已省略`);
    }

    if (includeConfig !== false && matchedPatch && matchedPatch.hasConfig) {
      const extracted = extractSimpleYamlConfig(profileCtx.patch.lines, matchedPatch);
      if (!extracted.ok) {
        warnings.push(`插件 ${local.name} 包含复杂 YAML 结构，未导出复杂配置`);
      } else {
        const redacted = redactConfigObject(local.name, extracted.config);
        if (redacted.redactions.length > 0) {
          redactions.push(...redacted.redactions);
        }
        if (Object.keys(redacted.config).length > 0) {
          entry.config = redacted.config;
        }
      }
    }

    exportedPlugins.push(entry);
  }

  const candidate = {
    schemaVersion: 1,
    id,
    name,
    exportedAt: new Date().toISOString(),
    plugins: exportedPlugins,
  };
  if (description !== undefined) candidate.description = description;
  if (author !== undefined) candidate.author = author;
  if (tags !== undefined) candidate.tags = [...tags];

  const validation = validateDecklist(candidate);
  if (!validation.ok) {
    throw new Error(`Invalid exported decklist: ${validation.errors.join('; ')}`);
  }

  const deckCode = encodeDeckCode(validation.decklist);

  return {
    profile: profileName,
    decklist: validation.decklist,
    deckCode,
    redactions,
    skippedLocal,
    warnings,
  };
}
