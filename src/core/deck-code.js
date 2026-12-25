import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { MAX_DECKLIST_BYTES, validateDecklist } from './schema.js';

export const DECK_CODE_PREFIX = 'DSHDECK1:';

const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const CHECKSUM8_RE = /^[0-9a-f]{8}$/i;

function sortKeysDeterministically(value) {
  if (Array.isArray(value)) {
    return value.map(sortKeysDeterministically);
  }
  if (value !== null && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
      out[key] = sortKeysDeterministically(value[key]);
    }
    return out;
  }
  return value;
}

function compactDecklist(decklist) {
  const compact = {
    schemaVersion: decklist.schemaVersion,
    id: decklist.id,
    name: decklist.name,
  };

  if (decklist.description !== undefined) compact.description = decklist.description;
  if (decklist.author !== undefined) compact.author = decklist.author;
  if (decklist.tags !== undefined) compact.tags = [...decklist.tags];
  if (decklist.exportedAt !== undefined) compact.exportedAt = decklist.exportedAt;
  if (decklist.dshEngine !== undefined) compact.dshEngine = decklist.dshEngine;

  compact.plugins = decklist.plugins.map((plugin) => {
    const item = {
      package: plugin.package,
      version: plugin.version,
    };
    if (plugin.cordisId !== undefined) item.cordisId = plugin.cordisId;
    if (plugin.optional === true) item.optional = true;
    if (plugin.config !== undefined && Object.keys(plugin.config).length > 0) {
      item.config = sortKeysDeterministically(plugin.config);
    }
    return item;
  });

  if (decklist.extensions !== undefined && Object.keys(decklist.extensions).length > 0) {
    compact.extensions = sortKeysDeterministically(decklist.extensions);
  }

  return compact;
}

/**
 * Check whether an input string carries the `DSHDECK1:` prefix.
 * @param {string} text
 * @returns {boolean}
 */
export function isDeckCode(text) {
  return typeof text === 'string' && text.trim().startsWith(DECK_CODE_PREFIX);
}

/**
 * Validate and deterministically encode a `decklist.v1` object as `DSHDECK1:<base64url>.<sha256_8>`.
 * @param {object} decklist
 * @returns {string}
 */
export function encodeDeckCode(decklist) {
  const validation = validateDecklist(decklist);
  if (!validation.ok) {
    throw new Error(`Invalid decklist: ${validation.errors.join('; ')}`);
  }

  const compacted = compactDecklist(validation.decklist);
  const payload = Buffer.from(JSON.stringify(compacted), 'utf8');
  if (payload.length > MAX_DECKLIST_BYTES) {
    throw new Error(`Decklist payload exceeds maximum size of ${MAX_DECKLIST_BYTES} bytes`);
  }

  const compressed = zlib.deflateRawSync(payload, { level: 9 });
  const encoded = compressed.toString('base64url');
  const checksum = crypto.createHash('sha256').update(compressed).digest('hex').slice(0, 8);
  return `${DECK_CODE_PREFIX}${encoded}.${checksum}`;
}

/**
 * Decode and verify a `DSHDECK1:<base64url>.<sha256_8>` deck code with zip-bomb protection.
 * @param {string} code
 * @returns {object}
 */
export function decodeDeckCode(code) {
  if (typeof code !== 'string') {
    throw new Error('Invalid deck code: expected string');
  }

  const trimmed = code.trim();
  if (!trimmed.startsWith(DECK_CODE_PREFIX)) {
    throw new Error(`Invalid deck code: missing ${DECK_CODE_PREFIX} prefix`);
  }

  const body = trimmed.slice(DECK_CODE_PREFIX.length);
  const dotIdx = body.indexOf('.');
  if (dotIdx <= 0 || dotIdx !== body.lastIndexOf('.')) {
    throw new Error('Invalid deck code: malformed payload or checksum separator');
  }

  const b64 = body.slice(0, dotIdx);
  const checksum = body.slice(dotIdx + 1);
  if (!BASE64URL_RE.test(b64) || !CHECKSUM8_RE.test(checksum)) {
    throw new Error('Invalid deck code: malformed base64url or checksum format');
  }

  const compressed = Buffer.from(b64, 'base64url');
  if (compressed.length === 0) {
    throw new Error('Invalid deck code: empty compressed payload');
  }

  const expectedChecksum = crypto.createHash('sha256').update(compressed).digest('hex').slice(0, 8);
  if (checksum.toLowerCase() !== expectedChecksum) {
    throw new Error('Invalid deck code: checksum mismatch');
  }

  let inflated;
  try {
    inflated = zlib.inflateRawSync(compressed, { maxOutputLength: MAX_DECKLIST_BYTES });
  } catch (err) {
    if (err && (err.code === 'ERR_BUFFER_TOO_LARGE' || /output length|too large|limit/i.test(err.message))) {
      throw new Error(`Deck code payload exceeds maximum size limit of ${MAX_DECKLIST_BYTES} bytes`);
    }
    throw new Error(`Invalid deck code: decompression failed (${err instanceof Error ? err.message : String(err)})`);
  }

  if (inflated.length > MAX_DECKLIST_BYTES) {
    throw new Error(`Deck code payload exceeds maximum size limit of ${MAX_DECKLIST_BYTES} bytes`);
  }

  let parsed;
  try {
    parsed = JSON.parse(inflated.toString('utf8'));
  } catch (err) {
    throw new Error(`Invalid deck code: malformed JSON (${err instanceof Error ? err.message : String(err)})`);
  }

  const validation = validateDecklist(parsed);
  if (!validation.ok) {
    throw new Error(`Invalid decklist in deck code: ${validation.errors.join('; ')}`);
  }

  return validation.decklist;
}
