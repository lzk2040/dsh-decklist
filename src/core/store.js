import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { readJsonSafe } from './dsh-env.js';
import { getDecklistProfileDir } from './snapshot.js';

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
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

function cloneSafePlainObject(value) {
  if (!isPlainObject(value)) return {};
  const out = {};
  for (const key of Object.getOwnPropertyNames(value)) {
    if (UNSAFE_KEYS.has(key)) continue;
    out[key] = structuredClone(value[key]);
  }
  return out;
}

function normalizeDeck(rawDeck) {
  if (!isPlainObject(rawDeck)) return null;
  const id = typeof rawDeck.id === 'string' ? rawDeck.id.trim() : '';
  const name = typeof rawDeck.name === 'string' ? rawDeck.name.trim() : '';
  if (id.length === 0 || name.length === 0 || !Array.isArray(rawDeck.plugins)) {
    return null;
  }
  return {
    id,
    name,
    description: typeof rawDeck.description === 'string' ? rawDeck.description : '',
    plugins: dedupeStrings(rawDeck.plugins),
    tags: dedupeStrings(rawDeck.tags),
  };
}

function normalizeState(rawState) {
  if (!isPlainObject(rawState)) {
    return createEmptyState();
  }
  const activeDeckId =
    typeof rawState.activeDeckId === 'string' && rawState.activeDeckId.trim().length > 0
      ? rawState.activeDeckId.trim()
      : null;
  const decks = [];
  const seenIds = new Set();
  if (Array.isArray(rawState.decks)) {
    for (const item of rawState.decks) {
      const normalized = normalizeDeck(item);
      if (!normalized || seenIds.has(normalized.id)) continue;
      seenIds.add(normalized.id);
      decks.push(normalized);
    }
  }
  return {
    version: 1,
    activeDeckId,
    pinned: dedupeStrings(rawState.pinned),
    decks,
    appliedDecks: cloneSafePlainObject(rawState.appliedDecks),
  };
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

/**
 * Return the path to a profile's local decklist state file.
 * @param {string} dshHome
 * @param {string} profileName
 * @returns {string}
 */
export function getStatePath(dshHome, profileName) {
  return path.join(getDecklistProfileDir(dshHome, profileName), 'state.json');
}

/**
 * Create a fresh empty `DecklistState`.
 */
export function createEmptyState() {
  return {
    version: 1,
    activeDeckId: null,
    pinned: [],
    decks: [],
    appliedDecks: {},
  };
}

/**
 * Load a profile's `state.json`, returning an empty state if missing or invalid.
 * @param {string} dshHome
 * @param {string} profileName
 */
export function loadState(dshHome, profileName) {
  const statePath = getStatePath(dshHome, profileName);
  const { data, error } = readJsonSafe(statePath);
  if (error || !isPlainObject(data)) {
    return createEmptyState();
  }
  return normalizeState(data);
}

/**
 * Atomically persist a profile's `state.json` via temp file + rename.
 * @param {string} dshHome
 * @param {string} profileName
 * @param {object} state
 */
export function saveState(dshHome, profileName, state) {
  const statePath = getStatePath(dshHome, profileName);
  const normalized = normalizeState(state);
  writeFileAtomicSync(statePath, JSON.stringify(normalized, null, 2) + '\n');
}

/**
 * Insert or replace a local deck definition by `id`, returning a new state object.
 * @param {object} state
 * @param {{ id: string, name: string, description?: string, plugins: string[], tags?: string[] }} deck
 */
export function upsertLocalDeck(state, deck) {
  const normalizedDeck = normalizeDeck(deck);
  if (!normalizedDeck) {
    throw new Error('Deck must have a non-empty id, non-empty name, and plugins array.');
  }
  const base = normalizeState(state);
  const idx = base.decks.findIndex((item) => item.id === normalizedDeck.id);
  const nextDecks = [...base.decks];
  if (idx === -1) {
    nextDecks.push(normalizedDeck);
  } else {
    nextDecks[idx] = normalizedDeck;
  }
  return {
    ...base,
    decks: nextDecks,
  };
}

/**
 * Remove a local deck by `id`, clearing `activeDeckId` if it matched.
 * @param {object} state
 * @param {string} deckId
 */
export function deleteLocalDeck(state, deckId) {
  const base = normalizeState(state);
  const targetId = typeof deckId === 'string' ? deckId.trim() : '';
  const nextDecks = base.decks.filter((item) => item.id !== targetId);
  return {
    ...base,
    activeDeckId: base.activeDeckId === targetId ? null : base.activeDeckId,
    decks: nextDecks,
  };
}

/**
 * Replace the user-pinned package list (deduplicated), returning a new state object.
 * @param {object} state
 * @param {string[]} pinned
 */
export function setPinnedPackages(state, pinned) {
  if (!Array.isArray(pinned)) {
    throw new Error('Pinned packages must be an array of package names.');
  }
  const base = normalizeState(state);
  return {
    ...base,
    pinned: dedupeStrings(pinned),
  };
}
