export const MAX_DECKLIST_BYTES = 256 * 1024;
export const MAX_DECKLIST_PLUGINS = 100;

const NPM_PACKAGE_NAME_RE = /^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;
const VERSION_SPEC_RE = /^(?:latest|\*|[~^]?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)$/;
const DECK_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const CORDIS_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function validateAndCloneJsonValue(value, pathLabel, errors) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      errors.push(`${pathLabel} contains a non-finite number`);
      return null;
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item, idx) => validateAndCloneJsonValue(item, `${pathLabel}[${idx}]`, errors));
  }
  if (isPlainObject(value)) {
    const out = {};
    for (const key of Object.getOwnPropertyNames(value)) {
      if (UNSAFE_OBJECT_KEYS.has(key)) {
        errors.push(`${pathLabel} contains unsafe key "${key}"`);
        continue;
      }
      const val = value[key];
      if (val === undefined) continue;
      out[key] = validateAndCloneJsonValue(val, `${pathLabel}.${key}`, errors);
    }
    return out;
  }
  errors.push(`${pathLabel} contains non-JSON value`);
  return null;
}

/**
 * Validate strict npm package name syntax (length <= 214, no local/git/shell specs).
 * @param {string} name
 * @returns {boolean}
 */
export function isValidNpmPackageName(name) {
  return (
    typeof name === 'string' &&
    name.length > 0 &&
    name.length <= 214 &&
    !name.includes('..') &&
    NPM_PACKAGE_NAME_RE.test(name)
  );
}

/**
 * Validate strict npm semver or dist-tag (`latest`, `*`, `1.2.3`, `^1.2.3`, `~1.2.3`).
 * @param {string} ver
 * @returns {boolean}
 */
export function isValidVersionSpec(ver) {
  return typeof ver === 'string' && VERSION_SPEC_RE.test(ver);
}

/**
 * Validate an untrusted `decklist.v1` payload.
 * @param {unknown} input
 * @returns {{ ok: true, decklist: object } | { ok: false, errors: string[] }}
 */
export function validateDecklist(input) {
  if (!isPlainObject(input)) {
    return { ok: false, errors: ['Decklist must be a plain JSON object'] };
  }

  let inputSerialized;
  try {
    inputSerialized = JSON.stringify(input);
  } catch {
    return { ok: false, errors: ['Decklist must be JSON-serializable'] };
  }

  if (typeof inputSerialized !== 'string') {
    return { ok: false, errors: ['Decklist must be JSON-serializable'] };
  }

  if (Buffer.byteLength(inputSerialized, 'utf8') > MAX_DECKLIST_BYTES) {
    return {
      ok: false,
      errors: [`Decklist exceeds maximum serialized size of ${MAX_DECKLIST_BYTES} bytes`],
    };
  }

  const errors = [];

  if (input.schemaVersion !== 1) {
    errors.push('schemaVersion must equal 1');
  }

  if (typeof input.id !== 'string' || !DECK_ID_RE.test(input.id)) {
    errors.push('id must be a non-empty slug matching ^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$');
  }

  if (typeof input.name !== 'string' || input.name.trim().length === 0) {
    errors.push('name must be a non-empty string');
  }

  if (input.description !== undefined && typeof input.description !== 'string') {
    errors.push('description must be a string when provided');
  }

  if (input.author !== undefined && typeof input.author !== 'string') {
    errors.push('author must be a string when provided');
  }

  if (input.tags !== undefined) {
    if (!Array.isArray(input.tags) || input.tags.some((t) => typeof t !== 'string')) {
      errors.push('tags must be an array of strings when provided');
    }
  }

  if (input.exportedAt !== undefined && typeof input.exportedAt !== 'string') {
    errors.push('exportedAt must be a string when provided');
  }

  if (input.dshEngine !== undefined && typeof input.dshEngine !== 'string') {
    errors.push('dshEngine must be a string when provided');
  }

  let clonedExtensions;
  if (input.extensions !== undefined) {
    if (!isPlainObject(input.extensions)) {
      errors.push('extensions must be a safe plain object when provided');
    } else {
      clonedExtensions = validateAndCloneJsonValue(input.extensions, 'extensions', errors);
    }
  }

  const normalizedPlugins = [];
  if (!Array.isArray(input.plugins)) {
    errors.push('plugins must be an array');
  } else {
    if (input.plugins.length > MAX_DECKLIST_PLUGINS) {
      errors.push(`plugins array exceeds maximum of ${MAX_DECKLIST_PLUGINS} entries`);
    }

    const seenPackages = new Set();
    for (let i = 0; i < input.plugins.length; i++) {
      const item = input.plugins[i];
      if (!isPlainObject(item)) {
        errors.push(`plugins[${i}] must be a plain object`);
        continue;
      }

      if (!isValidNpmPackageName(item.package)) {
        errors.push(`plugins[${i}].package is not a valid npm package name`);
      } else if (seenPackages.has(item.package)) {
        errors.push(`plugins[${i}].package duplicates "${item.package}"`);
      } else {
        seenPackages.add(item.package);
      }

      if (!isValidVersionSpec(item.version)) {
        errors.push(`plugins[${i}].version is not a valid semver specification`);
      }

      if (item.cordisId !== undefined) {
        if (typeof item.cordisId !== 'string' || !CORDIS_ID_RE.test(item.cordisId)) {
          errors.push(`plugins[${i}].cordisId must be a safe slug`);
        }
      }

      if (item.optional !== undefined && typeof item.optional !== 'boolean') {
        errors.push(`plugins[${i}].optional must be a boolean when provided`);
      }

      let clonedConfig;
      if (item.config !== undefined) {
        if (!isPlainObject(item.config)) {
          errors.push(`plugins[${i}].config must be a safe plain object when provided`);
        } else {
          clonedConfig = validateAndCloneJsonValue(item.config, `plugins[${i}].config`, errors);
        }
      }

      const normalizedItem = {
        package: item.package,
        version: item.version,
      };
      if (item.cordisId !== undefined) normalizedItem.cordisId = item.cordisId;
      if (item.optional !== undefined) normalizedItem.optional = item.optional;
      if (clonedConfig !== undefined) normalizedItem.config = clonedConfig;
      normalizedPlugins.push(normalizedItem);
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  const decklist = {
    schemaVersion: 1,
    id: input.id,
    name: input.name,
  };
  if (input.description !== undefined) decklist.description = input.description;
  if (input.author !== undefined) decklist.author = input.author;
  if (input.tags !== undefined) decklist.tags = [...input.tags];
  if (input.exportedAt !== undefined) decklist.exportedAt = input.exportedAt;
  if (input.dshEngine !== undefined) decklist.dshEngine = input.dshEngine;
  decklist.plugins = normalizedPlugins;
  if (clonedExtensions !== undefined) decklist.extensions = clonedExtensions;

  if (Buffer.byteLength(JSON.stringify(decklist), 'utf8') > MAX_DECKLIST_BYTES) {
    return {
      ok: false,
      errors: [`Decklist exceeds maximum serialized size of ${MAX_DECKLIST_BYTES} bytes`],
    };
  }

  return { ok: true, decklist };
}
