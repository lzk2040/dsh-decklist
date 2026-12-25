export {
  SELF_PACKAGE_NAMES,
  resolveDshHome,
  readJsonSafe,
  listProfiles,
  selectDefaultProfile,
  isOfficialPackage,
  isSelfPackage,
  getBarePackageName,
  resolvePluginDir,
  parseCordisPatchContent,
  parseCordisPatch,
  resolvePluginCordisIds,
  loadProfileContext,
} from './dsh-env.js';

export {
  MAX_DECKLIST_BYTES,
  MAX_DECKLIST_PLUGINS,
  isValidNpmPackageName,
  isValidVersionSpec,
  validateDecklist,
} from './schema.js';

export {
  redactConfigObject,
  extractSimpleYamlConfig,
} from './redact.js';

export {
  DECK_CODE_PREFIX,
  isDeckCode,
  encodeDeckCode,
  decodeDeckCode,
} from './deck-code.js';

export {
  MANAGED_START,
  MANAGED_END,
  applyPatchMutations,
} from './patch-editor.js';

export {
  getDecklistProfileDir,
  getSnapshotsDir,
  createSnapshot,
  listSnapshots,
  rollbackSnapshot,
} from './snapshot.js';

export {
  getStatePath,
  createEmptyState,
  loadState,
  saveState,
  upsertLocalDeck,
  deleteLocalDeck,
  setPinnedPackages,
} from './store.js';

export {
  getBuiltInPresets,
} from './presets.js';

export {
  switchDeck,
} from './switcher.js';

export {
  exportDecklist,
} from './exporter.js';

export {
  isPrivateIp,
  fetchRemoteDecklist,
} from './remote-fetch.js';

export {
  resolveDecklistInput,
  planDecklist,
} from './planner.js';

export {
  detectDshCli,
  applyDecklist,
  uninstallDeck,
} from './applier.js';
