import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { readJsonSafe, resolveDshHome } from './dsh-env.js';

const SNAPSHOT_FILES = ['package.json', 'cordis.patch.yml', 'state.json'];
const SAFE_SNAPSHOT_ID_RE = /^[A-Za-z0-9._-]+$/;

function assertSafeProfileName(profileName) {
  if (
    typeof profileName !== 'string' ||
    profileName.trim().length === 0 ||
    profileName === '.' ||
    profileName === '..' ||
    /[\\/\0]/.test(profileName)
  ) {
    throw new Error(`Invalid profile name: ${JSON.stringify(profileName)}`);
  }
  return profileName;
}

function assertSafeSnapshotId(snapshotId) {
  if (
    typeof snapshotId !== 'string' ||
    snapshotId.length === 0 ||
    snapshotId === '.' ||
    snapshotId === '..' ||
    !SAFE_SNAPSHOT_ID_RE.test(snapshotId)
  ) {
    throw new Error(`Invalid snapshot ID: ${JSON.stringify(snapshotId)}`);
  }
  return snapshotId;
}

function assertWithinDir(parentDir, targetPath, label) {
  const resolvedParent = path.resolve(parentDir);
  const resolvedTarget = path.resolve(targetPath);
  const prefix = resolvedParent.endsWith(path.sep) ? resolvedParent : resolvedParent + path.sep;
  if (!resolvedTarget.startsWith(prefix)) {
    throw new Error(`Invalid ${label}: path escapes base directory`);
  }
  return resolvedTarget;
}

function writeFileAtomicSync(targetPath, data) {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpName = `.${path.basename(targetPath)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  const tmpPath = path.join(dir, tmpName);
  try {
    fs.writeFileSync(tmpPath, data);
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

function getTargetFileMap(dshHome, profileName) {
  const resolvedHome = resolveDshHome(dshHome);
  const safeProfile = assertSafeProfileName(profileName);
  const profileDir = assertWithinDir(
    path.join(resolvedHome, 'profiles'),
    path.join(resolvedHome, 'profiles', safeProfile),
    'profile name'
  );
  const deckProfileDir = getDecklistProfileDir(resolvedHome, safeProfile);
  return {
    'package.json': path.join(profileDir, 'package.json'),
    'cordis.patch.yml': path.join(profileDir, 'cordis.patch.yml'),
    'state.json': path.join(deckProfileDir, 'state.json'),
  };
}

/**
 * Return the decklist state directory for a profile: `<dshHome>/decklist/profiles/<profileName>`.
 * @param {string} dshHome
 * @param {string} profileName
 * @returns {string}
 */
export function getDecklistProfileDir(dshHome, profileName) {
  const resolvedHome = resolveDshHome(dshHome);
  const safeProfile = assertSafeProfileName(profileName);
  const baseDir = path.join(resolvedHome, 'decklist', 'profiles');
  return assertWithinDir(baseDir, path.join(baseDir, safeProfile), 'profile name');
}

/**
 * Return the snapshots directory for a profile: `<dshHome>/decklist/profiles/<profileName>/snapshots`.
 * @param {string} dshHome
 * @param {string} profileName
 * @returns {string}
 */
export function getSnapshotsDir(dshHome, profileName) {
  return path.join(getDecklistProfileDir(dshHome, profileName), 'snapshots');
}

/**
 * Create a pre-write snapshot of `package.json`, `cordis.patch.yml`, and `state.json`.
 * @param {{ dshHome: string, profileName: string, action: string, summary: string, deckId?: string | null }} options
 */
export function createSnapshot({ dshHome, profileName, action, summary, deckId = null }) {
  const resolvedHome = resolveDshHome(dshHome);
  const safeProfile = assertSafeProfileName(profileName);
  const snapshotsDir = getSnapshotsDir(resolvedHome, safeProfile);
  const targets = getTargetFileMap(resolvedHome, safeProfile);

  const createdAt = new Date().toISOString();
  const stamp = createdAt.replace(/[-:.]/g, '');
  const id = `${stamp}-${crypto.randomBytes(4).toString('hex')}`;
  const snapDir = assertWithinDir(snapshotsDir, path.join(snapshotsDir, id), 'snapshot ID');

  fs.mkdirSync(snapDir, { recursive: true });

  const files = {
    'package.json': false,
    'cordis.patch.yml': false,
    'state.json': false,
  };

  for (const fileName of SNAPSHOT_FILES) {
    const srcPath = targets[fileName];
    if (fs.existsSync(srcPath) && fs.statSync(srcPath).isFile()) {
      fs.copyFileSync(srcPath, path.join(snapDir, fileName));
      files[fileName] = true;
    }
  }

  const meta = {
    id,
    action: typeof action === 'string' ? action : String(action ?? 'manual'),
    summary: typeof summary === 'string' ? summary : String(summary ?? ''),
    deckId: deckId ?? null,
    profile: safeProfile,
    createdAt,
    files,
  };

  writeFileAtomicSync(path.join(snapDir, 'meta.json'), JSON.stringify(meta, null, 2) + '\n');

  return { id, snapDir, meta };
}

/**
 * List valid snapshots for a profile, newest first.
 * @param {string} dshHome
 * @param {string} profileName
 * @returns {Array<object>}
 */
export function listSnapshots(dshHome, profileName) {
  const snapshotsDir = getSnapshotsDir(dshHome, profileName);
  if (!fs.existsSync(snapshotsDir)) {
    return [];
  }

  let entries;
  try {
    entries = fs.readdirSync(snapshotsDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const metas = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (!SAFE_SNAPSHOT_ID_RE.test(entry.name)) continue;
    const metaPath = path.join(snapshotsDir, entry.name, 'meta.json');
    const { data, error } = readJsonSafe(metaPath);
    if (error || !data || typeof data !== 'object' || Array.isArray(data)) continue;
    metas.push(data);
  }

  metas.sort((a, b) => {
    const ta = Date.parse(a.createdAt || '');
    const tb = Date.parse(b.createdAt || '');
    if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) {
      return tb - ta;
    }
    const ca = String(a.createdAt || '');
    const cb = String(b.createdAt || '');
    if (ca !== cb) return cb.localeCompare(ca);
    return String(b.id || '').localeCompare(String(a.id || ''));
  });

  return metas;
}

/**
 * Restore a profile's backed-up files atomically from a snapshot, removing files
 * that did not exist at snapshot time.
 * @param {{ dshHome: string, profileName: string, snapshotId: string }} options
 */
export function rollbackSnapshot({ dshHome, profileName, snapshotId }) {
  const safeSnapshotId = assertSafeSnapshotId(snapshotId);
  const resolvedHome = resolveDshHome(dshHome);
  const safeProfile = assertSafeProfileName(profileName);
  const snapshotsDir = getSnapshotsDir(resolvedHome, safeProfile);
  const snapDir = assertWithinDir(snapshotsDir, path.join(snapshotsDir, safeSnapshotId), 'snapshot ID');

  if (!fs.existsSync(snapDir) || !fs.statSync(snapDir).isDirectory()) {
    throw new Error(`Snapshot not found: ${safeSnapshotId}`);
  }

  const metaPath = path.join(snapDir, 'meta.json');
  const { data: meta, error } = readJsonSafe(metaPath);
  if (error || !meta || typeof meta !== 'object' || !meta.files || typeof meta.files !== 'object') {
    throw new Error(`Snapshot metadata is missing or invalid: ${safeSnapshotId}`);
  }

  const targets = getTargetFileMap(resolvedHome, safeProfile);

  // Preflight backup bytes before mutating any live file.
  const toRestore = [];
  for (const fileName of SNAPSHOT_FILES) {
    if (meta.files[fileName] === true) {
      const backupPath = path.join(snapDir, fileName);
      if (!fs.existsSync(backupPath) || !fs.statSync(backupPath).isFile()) {
        throw new Error(`Snapshot backup file is missing: ${fileName} (${safeSnapshotId})`);
      }
      toRestore.push({ fileName, targetPath: targets[fileName], bytes: fs.readFileSync(backupPath) });
    }
  }

  const restoredFiles = [];
  for (const item of toRestore) {
    writeFileAtomicSync(item.targetPath, item.bytes);
    restoredFiles.push(item.fileName);
  }

  const removedFiles = [];
  for (const fileName of SNAPSHOT_FILES) {
    if (meta.files[fileName] === false) {
      const targetPath = targets[fileName];
      if (fs.existsSync(targetPath)) {
        fs.rmSync(targetPath, { force: true });
        removedFiles.push(fileName);
      }
    }
  }

  return {
    snapshotId: safeSnapshotId,
    restoredFiles,
    removedFiles,
    summary: typeof meta.summary === 'string' ? meta.summary : '',
  };
}
