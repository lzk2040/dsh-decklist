import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const SELF_PACKAGE_NAMES = new Set([
  '@qingfeng155/dsh-decklist',
  'dsh-decklist',
]);

const MANAGED_START = '# >>> dsh-decklist managed start';
const MANAGED_END = '# <<< dsh-decklist managed end';
const TARBALL_SPEC_RE = /\.(?:tgz|tar\.gz)(?:[?#].*)?$/i;
const BROKEN_COMMENT_ID_RE = /^\s*#.*-\s*id\s*:/;
const ENTRY_ID_LINE_RE = /^(\s*)-\s+id\s*:\s*(.+?)\s*$/;

/**
 * Resolve the DSH home directory from an explicit argument, `DSH_HOME`, or `~/.dsh`.
 * @param {string} [customHome]
 * @returns {string}
 */
export function resolveDshHome(customHome) {
  if (typeof customHome === 'string' && customHome.trim().length > 0) {
    return path.resolve(customHome.trim());
  }
  if (typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.trim().length > 0) {
    return path.resolve(process.env.DSH_HOME.trim());
  }
  return path.join(os.homedir(), '.dsh');
}

/**
 * Safely read and parse a UTF-8 JSON file (stripping an optional leading BOM).
 * @param {string} filePath
 * @returns {{ data: any | null, error: Error | null }}
 */
export function readJsonSafe(filePath) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const clean = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
    return { data: JSON.parse(clean), error: null };
  } catch (err) {
    return { data: null, error: err instanceof Error ? err : new Error(String(err)) };
  }
}

function isDirectory(targetPath) {
  try {
    return fs.statSync(targetPath).isDirectory();
  } catch {
    return false;
  }
}

/**
 * List available profile directory names under `<dshHome>/profiles`.
 * @param {string} dshHome
 * @returns {string[]}
 */
export function listProfiles(dshHome) {
  const profilesDir = path.join(resolveDshHome(dshHome), 'profiles');
  if (!isDirectory(profilesDir)) {
    return [];
  }
  let entries;
  try {
    entries = fs.readdirSync(profilesDir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => {
      if (entry.name.startsWith('.')) return false;
      if (entry.isDirectory()) return true;
      if (entry.isSymbolicLink()) {
        return isDirectory(path.join(profilesDir, entry.name));
      }
      return false;
    })
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));
}

/**
 * Select the default profile: explicit request > `desktop` > `web` > most dependencies.
 * @param {string} dshHome
 * @param {string} [requestedProfile]
 * @returns {string | null}
 */
export function selectDefaultProfile(dshHome, requestedProfile) {
  if (typeof requestedProfile === 'string' && requestedProfile.trim().length > 0) {
    return requestedProfile.trim();
  }
  const resolvedHome = resolveDshHome(dshHome);
  const profiles = listProfiles(resolvedHome);
  if (profiles.length === 0) {
    return null;
  }
  if (profiles.includes('desktop')) {
    return 'desktop';
  }
  if (profiles.includes('web')) {
    return 'web';
  }

  let bestProfile = profiles[0];
  let bestCount = -1;
  for (const name of profiles) {
    const pkgPath = path.join(resolvedHome, 'profiles', name, 'package.json');
    const { data } = readJsonSafe(pkgPath);
    const deps = data && typeof data.dependencies === 'object' && data.dependencies !== null
      ? Object.keys(data.dependencies).length
      : 0;
    if (deps > bestCount) {
      bestCount = deps;
      bestProfile = name;
    }
  }
  return bestProfile;
}

/**
 * @param {string} pkgName
 * @returns {boolean}
 */
export function isOfficialPackage(pkgName) {
  return typeof pkgName === 'string' && pkgName.startsWith('@deepseek-ai/');
}

/**
 * @param {string} pkgName
 * @returns {boolean}
 */
export function isSelfPackage(pkgName) {
  return typeof pkgName === 'string' && SELF_PACKAGE_NAMES.has(pkgName);
}

/**
 * Return the unscoped package name portion (e.g. `@scope/foo` -> `foo`).
 * @param {string} pkgName
 * @returns {string}
 */
export function getBarePackageName(pkgName) {
  if (typeof pkgName !== 'string') return '';
  if (pkgName.startsWith('@')) {
    const slashIdx = pkgName.indexOf('/');
    if (slashIdx !== -1) {
      return pkgName.slice(slashIdx + 1);
    }
  }
  return pkgName;
}

/**
 * Resolve the installed directory for a plugin dependency inside a profile.
 * `.tgz` / `.tar.gz` `file:` specs resolve into `node_modules/<pkgName>` because npm unpacks them there.
 * @param {string} profileDir
 * @param {string} pkgName
 * @param {string} [versionSpec]
 * @returns {string}
 */
export function resolvePluginDir(profileDir, pkgName, versionSpec = '') {
  const nmDir = path.join(profileDir, 'node_modules', ...String(pkgName).split('/'));
  if (typeof versionSpec !== 'string') {
    return nmDir;
  }

  const trimmed = versionSpec.trim();
  if (!trimmed.startsWith('file:') && !trimmed.startsWith('link:')) {
    return nmDir;
  }

  let target;
  if (trimmed.startsWith('file://')) {
    try {
      target = fileURLToPath(trimmed);
    } catch {
      target = trimmed.slice('file://'.length);
    }
  } else {
    target = trimmed.slice(trimmed.indexOf(':') + 1);
  }

  if (TARBALL_SPEC_RE.test(target)) {
    return nmDir;
  }

  if (isDirectory(nmDir)) {
    return nmDir;
  }
  return path.resolve(profileDir, target);
}

function parseYamlScalar(rawValue) {
  if (typeof rawValue !== 'string') return '';
  const trimmed = rawValue.trimStart();
  if (trimmed.length === 0) return '';

  const quote = trimmed[0];
  if (quote === '"' || quote === "'") {
    let out = '';
    for (let i = 1; i < trimmed.length; i++) {
      const ch = trimmed[i];
      if (quote === '"' && ch === '\\' && i + 1 < trimmed.length) {
        out += trimmed[i + 1];
        i++;
        continue;
      }
      if (quote === "'" && ch === "'" && trimmed[i + 1] === "'") {
        out += "'";
        i++;
        continue;
      }
      if (ch === quote) {
        return out;
      }
      out += ch;
    }
    return out;
  }

  if (trimmed.startsWith('#')) {
    return '';
  }
  return trimmed.replace(/\s+#.*$/, '').trim();
}

function getLeadingSpaces(line) {
  let count = 0;
  while (count < line.length && line[count] === ' ') {
    count++;
  }
  return count;
}

/**
 * Parse raw `cordis.patch.yml` content into EOL metadata, line list, entries, and broken comment lines.
 * @param {string} raw
 */
export function parseCordisPatchContent(raw) {
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const withoutBom = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  const normalized = withoutBom.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = normalized === '' ? [] : normalized.split('\n');

  const entries = [];
  const brokenCommentLines = [];
  const lineInManaged = new Array(lines.length).fill(false);

  let inManaged = false;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (trimmed === MANAGED_START || trimmed.startsWith(MANAGED_START)) {
      inManaged = true;
    } else if (trimmed === MANAGED_END || trimmed.startsWith(MANAGED_END)) {
      inManaged = false;
    } else {
      lineInManaged[i] = inManaged;
      if (trimmed.startsWith('#') && BROKEN_COMMENT_ID_RE.test(lines[i])) {
        brokenCommentLines.push({ lineNo: i, text: lines[i] });
      }
    }
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim().startsWith('#')) continue;

    const match = ENTRY_ID_LINE_RE.exec(line);
    if (!match) continue;

    const indent = match[1].length;
    const id = parseYamlScalar(match[2]);
    if (!id) continue;

    let endLineNo = i;
    for (let j = i + 1; j < lines.length; j++) {
      const subLine = lines[j];
      const subTrimmed = subLine.trim();
      if (subTrimmed === '') continue;
      if (subTrimmed.startsWith('#')) {
        if (subTrimmed.startsWith(MANAGED_START) || subTrimmed.startsWith(MANAGED_END)) {
          break;
        }
        continue;
      }
      const subIndent = getLeadingSpaces(subLine);
      if (subIndent <= indent) {
        break;
      }
      endLineNo = j;
    }

    let name = null;
    let disabled = null;
    let hasConfig = false;
    let propIndent = null;
    let inConfigBlock = false;

    for (let j = i + 1; j <= endLineNo; j++) {
      const subLine = lines[j];
      const subTrimmed = subLine.trim();
      if (subTrimmed === '' || subTrimmed.startsWith('#')) continue;

      const subIndent = getLeadingSpaces(subLine);
      if (propIndent === null) {
        propIndent = subIndent;
      }

      if (inConfigBlock) {
        if (subIndent > propIndent || (subIndent === propIndent && subTrimmed.startsWith('-'))) {
          continue;
        }
        inConfigBlock = false;
      }

      if (subIndent !== propIndent) continue;

      const nameMatch = /^name\s*:\s*(.*)$/.exec(subTrimmed);
      if (nameMatch) {
        const parsedName = parseYamlScalar(nameMatch[1]);
        name = parsedName || null;
        continue;
      }

      const disabledMatch = /^disabled\s*:\s*(.*)$/.exec(subTrimmed);
      if (disabledMatch) {
        const val = parseYamlScalar(disabledMatch[1]).toLowerCase();
        if (val === 'true') disabled = true;
        else if (val === 'false') disabled = false;
        continue;
      }

      if (/^config\s*:/.test(subTrimmed)) {
        hasConfig = true;
        const afterColon = subTrimmed.slice(subTrimmed.indexOf(':') + 1).trim();
        if (afterColon === '' || afterColon.startsWith('#')) {
          inConfigBlock = true;
        }
      }
    }

    entries.push({
      id,
      name,
      lineNo: i,
      endLineNo,
      indent,
      disabled,
      hasConfig,
      inManagedBlock: lineInManaged[i],
    });
  }

  return {
    exists: true,
    raw,
    eol,
    lines,
    entries,
    brokenCommentLines,
  };
}

/**
 * Read and parse a `cordis.patch.yml` file on disk.
 * @param {string} patchPath
 */
export function parseCordisPatch(patchPath) {
  if (!fs.existsSync(patchPath)) {
    return {
      exists: false,
      raw: '',
      eol: '\n',
      lines: [],
      entries: [],
      brokenCommentLines: [],
    };
  }
  const raw = fs.readFileSync(patchPath, 'utf8');
  return parseCordisPatchContent(raw);
}

/**
 * Resolve all Cordis IDs declared by a plugin's patch file (`dsh.bundle.patch` or `cordis.patch.yml`).
 * @param {string} pluginDir
 * @param {object | null} pluginPkg
 * @returns {string[]}
 */
export function resolvePluginCordisIds(pluginDir, pluginPkg) {
  const configuredPatch = pluginPkg?.dsh?.bundle?.patch;
  let patchRelPaths;
  if (typeof configuredPatch === 'string' && configuredPatch.trim().length > 0) {
    patchRelPaths = [configuredPatch.trim()];
  } else if (Array.isArray(configuredPatch)) {
    patchRelPaths = configuredPatch.filter((p) => typeof p === 'string' && p.trim().length > 0);
  } else {
    patchRelPaths = ['cordis.patch.yml'];
  }

  const ids = [];
  const seen = new Set();
  const resolvedPluginDir = path.resolve(pluginDir);

  for (const relPath of patchRelPaths) {
    const candidate = path.resolve(resolvedPluginDir, relPath);
    const relFromRoot = path.relative(resolvedPluginDir, candidate);
    if (relFromRoot.startsWith('..') || path.isAbsolute(relFromRoot)) {
      continue;
    }
    const parsed = parseCordisPatch(candidate);
    if (!parsed.exists) continue;
    for (const entry of parsed.entries) {
      if (!seen.has(entry.id)) {
        seen.add(entry.id);
        ids.push(entry.id);
      }
    }
  }

  return ids;
}

/**
 * Load the complete profile context: `package.json`, `bundles`, `cordis.patch.yml`, and plugin metadata.
 * @param {string} dshHome
 * @param {string} profileName
 */
export function loadProfileContext(dshHome, profileName) {
  const resolvedHome = resolveDshHome(dshHome);
  const profileDir = path.join(resolvedHome, 'profiles', profileName);
  const pkgPath = path.join(profileDir, 'package.json');
  const { data: pkg, error: pkgError } = readJsonSafe(pkgPath);

  const rawBundles = pkg?.dsh?.profile?.bundles;
  const bundles = Array.isArray(rawBundles)
    ? rawBundles.filter((item) => typeof item === 'string')
    : [];
  const bundleSet = new Set(bundles);

  const patchPath = path.join(profileDir, 'cordis.patch.yml');
  const patch = parseCordisPatch(patchPath);

  const entryById = new Map();
  for (const entry of patch.entries) {
    entryById.set(entry.id, entry);
  }

  const deps = pkg && typeof pkg.dependencies === 'object' && pkg.dependencies !== null
    ? pkg.dependencies
    : {};

  const plugins = [];
  for (const [name, rawSpec] of Object.entries(deps)) {
    const versionSpec = typeof rawSpec === 'string' ? rawSpec : String(rawSpec ?? '');
    const dir = resolvePluginDir(profileDir, name, versionSpec);
    const exists = isDirectory(dir);
    const pluginPkg = exists ? readJsonSafe(path.join(dir, 'package.json')).data : null;
    const installedVersion = typeof pluginPkg?.version === 'string' ? pluginPkg.version : null;
    const official = isOfficialPackage(name);
    const isSelf = isSelfPackage(name);
    const inBundles = bundleSet.has(name);
    const cordisIds = exists ? resolvePluginCordisIds(dir, pluginPkg) : [];

    const matchedEntries = cordisIds
      .map((id) => entryById.get(id))
      .filter(Boolean);
    const patchDisabled = cordisIds.length > 0 &&
      matchedEntries.length === cordisIds.length &&
      matchedEntries.every((entry) => entry.disabled === true);

    const effectiveEnabled = inBundles && !patchDisabled;
    const isLocalSpec = versionSpec.startsWith('file:') || versionSpec.startsWith('link:');

    plugins.push({
      name,
      bareName: getBarePackageName(name),
      versionSpec,
      installedVersion,
      official,
      isSelf,
      inBundles,
      cordisIds,
      patchDisabled,
      effectiveEnabled,
      isLocalSpec,
      dir,
      exists,
      pkg: pluginPkg,
    });
  }

  return {
    dshHome: resolvedHome,
    profileName,
    profileDir,
    pkgPath,
    pkg,
    pkgError,
    bundles,
    bundleSet,
    plugins,
    patchPath,
    patch,
  };
}
