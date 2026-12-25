const SENSITIVE_KEY_RE =
  /(?:key|token|secret|pass|passwd|pwd|auth|cookie|credential|private|webhook|bearer|session|cert)/i;

const SECRET_PREFIX_RE =
  /(?:^|[\s=:'",;([{])(?:sk-|ghp_|gho_|github_pat_|xoxb-|AIza|AKIA)[A-Za-z0-9._-]+/;
const BEARER_VALUE_RE = /(?:^|\s)Bearer\s+\S+/i;

const WIN_USER_PATH_RE = /[A-Za-z]:\\Users\\[^\\]+/i;
const MAC_USER_PATH_RE = /\/Users\/[^/\s]+/;
const LINUX_USER_PATH_RE = /\/home\/[^/\s]+/;

const EMBEDDED_URL_CREDS_RE = /[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@/;
const PRIVATE_IPV4_HOST_PATTERN =
  '(?:0\\.0\\.0\\.0|127\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}|10\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}|192\\.168\\.\\d{1,3}\\.\\d{1,3}|172\\.(?:1[6-9]|2\\d|3[01])\\.\\d{1,3}\\.\\d{1,3}|169\\.254\\.\\d{1,3}\\.\\d{1,3})';
const EMBEDDED_PRIVATE_URL_RE = new RegExp(
  `(?:https?|wss?):\\/\\/(?:(?:[a-z0-9-]+\\.)*localhost|\\[?::1\\]?|\\[::ffff:${PRIVATE_IPV4_HOST_PATTERN}\\]|${PRIVATE_IPV4_HOST_PATTERN})(?::\\d+)?(?=[/?#\\s)"',;\\]]|$)`,
  'i'
);

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_YAML_CONFIG_DEPTH = 3;

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isPrivateIpv4Octets(a, b) {
  if (a === 127 || a === 10 || a === 0) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 169 && b === 254) return true;
  return false;
}

function isPrivateOrLoopbackHost(hostname) {
  if (!hostname) return false;
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host === '::1' || host === '::') {
    return true;
  }

  const ipv4Candidate = host.startsWith('::ffff:') ? host.slice('::ffff:'.length) : host;
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ipv4Candidate);
  if (ipv4Match) {
    return isPrivateIpv4Octets(Number(ipv4Match[1]), Number(ipv4Match[2]));
  }

  if (host.startsWith('::ffff:')) {
    const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(ipv4Candidate);
    if (hexMatch) {
      const hi = Number.parseInt(hexMatch[1], 16);
      const a = (hi >> 8) & 0xff;
      const b = hi & 0xff;
      return isPrivateIpv4Octets(a, b);
    }
  }

  if (host.includes(':') && (/^(?:fc|fd)[0-9a-f]{2}:/.test(host) || host.startsWith('fe80:'))) {
    return true;
  }
  return false;
}

function detectSensitiveValueReason(value) {
  if (typeof value !== 'string' || value.length === 0) {
    return null;
  }

  if (BEARER_VALUE_RE.test(value) || SECRET_PREFIX_RE.test(value)) {
    return 'secret-value';
  }

  if (
    WIN_USER_PATH_RE.test(value) ||
    MAC_USER_PATH_RE.test(value) ||
    LINUX_USER_PATH_RE.test(value)
  ) {
    return 'local-path';
  }

  if (EMBEDDED_URL_CREDS_RE.test(value)) {
    return 'url-credentials';
  }

  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(value.trim())) {
    try {
      const parsed = new URL(value.trim());
      if (parsed.username || parsed.password) {
        return 'url-credentials';
      }
      if (isPrivateOrLoopbackHost(parsed.hostname)) {
        return 'private-url';
      }
    } catch {
      // Fall through to regex check below
    }
  }

  if (EMBEDDED_PRIVATE_URL_RE.test(value)) {
    return 'private-url';
  }

  return null;
}

/**
 * Recursively redact sensitive keys and sensitive string values from a plugin config object.
 * @param {string} pluginName
 * @param {unknown} config
 * @returns {{ config: Record<string, any>, redactions: Array<{ plugin: string, keyPath: string, reason: string }> }}
 */
export function redactConfigObject(pluginName, config) {
  const redactions = [];
  if (!isPlainObject(config)) {
    return { config: {}, redactions };
  }

  function sanitizeArray(arr, basePath) {
    const out = [];
    for (let i = 0; i < arr.length; i++) {
      const item = arr[i];
      const itemPath = `${basePath}[${i}]`;
      if (typeof item === 'string') {
        const reason = detectSensitiveValueReason(item);
        if (reason) {
          redactions.push({ plugin: pluginName, keyPath: itemPath, reason });
          continue;
        }
        out.push(item);
      } else if (Array.isArray(item)) {
        out.push(sanitizeArray(item, itemPath));
      } else if (isPlainObject(item)) {
        out.push(sanitizeObject(item, itemPath));
      } else if (item === null || typeof item === 'boolean' || (typeof item === 'number' && Number.isFinite(item))) {
        out.push(item);
      }
    }
    return out;
  }

  function sanitizeObject(obj, basePath) {
    const out = {};
    for (const [key, val] of Object.entries(obj)) {
      if (UNSAFE_KEYS.has(key)) continue;
      const keyPath = basePath ? `${basePath}.${key}` : key;

      if (SENSITIVE_KEY_RE.test(key)) {
        redactions.push({ plugin: pluginName, keyPath, reason: 'sensitive-key' });
        continue;
      }

      if (typeof val === 'string') {
        const reason = detectSensitiveValueReason(val);
        if (reason) {
          redactions.push({ plugin: pluginName, keyPath, reason });
          continue;
        }
        out[key] = val;
      } else if (Array.isArray(val)) {
        out[key] = sanitizeArray(val, keyPath);
      } else if (isPlainObject(val)) {
        out[key] = sanitizeObject(val, keyPath);
      } else if (val === null || typeof val === 'boolean' || (typeof val === 'number' && Number.isFinite(val))) {
        out[key] = val;
      }
    }
    return out;
  }

  return {
    config: sanitizeObject(config, ''),
    redactions,
  };
}

function getLeadingSpaces(line) {
  let i = 0;
  while (i < line.length && line[i] === ' ') {
    i++;
  }
  return i;
}

function parseYamlQuotedString(raw) {
  const quote = raw[0];
  let out = '';
  for (let i = 1; i < raw.length; i++) {
    const ch = raw[i];
    if (quote === '"' && ch === '\\') {
      if (i + 1 >= raw.length) {
        return { ok: false, value: null };
      }
      const next = raw[i + 1];
      if (next === 'n') out += '\n';
      else if (next === 'r') out += '\r';
      else if (next === 't') out += '\t';
      else out += next;
      i++;
      continue;
    }
    if (quote === "'" && ch === "'" && raw[i + 1] === "'") {
      out += "'";
      i++;
      continue;
    }
    if (ch === quote) {
      const trailing = raw.slice(i + 1).trim();
      if (trailing !== '' && !trailing.startsWith('#')) {
        return { ok: false, value: null };
      }
      return { ok: true, value: out };
    }
    out += ch;
  }
  return { ok: false, value: null };
}

function parseSimpleYamlScalar(rawRest) {
  const trimmed = rawRest.trim();
  if (trimmed === '' || trimmed.startsWith('#')) {
    return { ok: true, value: null, isEmpty: true };
  }

  if (trimmed[0] === '"' || trimmed[0] === "'") {
    const parsed = parseYamlQuotedString(trimmed);
    if (!parsed.ok) {
      return { ok: false, value: null };
    }
    return { ok: true, value: parsed.value, isEmpty: false };
  }

  const withoutComment = trimmed.replace(/\s+#.*$/, '').trim();
  if (
    withoutComment === '' ||
    withoutComment === 'null' ||
    withoutComment === '~'
  ) {
    return { ok: true, value: null, isEmpty: false };
  }

  if (/^[|>&*![]/.test(withoutComment)) {
    return { ok: false, value: null };
  }

  if (withoutComment.startsWith('{')) {
    if (withoutComment === '{}') {
      return { ok: true, value: {}, isEmpty: false };
    }
    return { ok: false, value: null };
  }

  if (withoutComment === 'true') {
    return { ok: true, value: true, isEmpty: false };
  }
  if (withoutComment === 'false') {
    return { ok: true, value: false, isEmpty: false };
  }
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(withoutComment)) {
    const num = Number(withoutComment);
    if (Number.isFinite(num)) {
      return { ok: true, value: num, isEmpty: false };
    }
  }

  return { ok: true, value: withoutComment, isEmpty: false };
}

function parseSimpleYamlKey(rawKey) {
  const trimmed = rawKey.trim();
  if (trimmed.length === 0 || trimmed === '<<') {
    return null;
  }
  if (trimmed[0] === '"' || trimmed[0] === "'") {
    const parsed = parseYamlQuotedString(trimmed);
    if (!parsed.ok || !parsed.value || UNSAFE_KEYS.has(parsed.value)) {
      return null;
    }
    return parsed.value;
  }
  if (/[[\]{}&*!#]/.test(trimmed) || UNSAFE_KEYS.has(trimmed)) {
    return null;
  }
  return trimmed;
}

function parseSimpleYamlBlock(lines, depth) {
  const items = [];
  for (const line of lines) {
    if (/^\s*\t/.test(line)) {
      return { ok: false, config: null, reason: 'complex-yaml' };
    }
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    items.push({ indent: getLeadingSpaces(line), trimmed, raw: line });
  }

  if (items.length === 0) {
    return { ok: true, config: {} };
  }

  const blockIndent = items[0].indent;
  const out = {};
  let i = 0;

  while (i < items.length) {
    const item = items[i];
    if (item.indent !== blockIndent) {
      return { ok: false, config: null, reason: 'complex-yaml' };
    }
    if (item.trimmed === '-' || item.trimmed.startsWith('- ')) {
      return { ok: false, config: null, reason: 'complex-yaml' };
    }

    const kvMatch = /^([^:]+?)\s*:\s*(.*)$/.exec(item.trimmed);
    if (!kvMatch) {
      return { ok: false, config: null, reason: 'complex-yaml' };
    }

    const key = parseSimpleYamlKey(kvMatch[1]);
    if (!key || Object.prototype.hasOwnProperty.call(out, key)) {
      return { ok: false, config: null, reason: 'complex-yaml' };
    }

    const scalar = parseSimpleYamlScalar(kvMatch[2]);
    if (!scalar.ok) {
      return { ok: false, config: null, reason: 'complex-yaml' };
    }

    const childLines = [];
    let j = i + 1;
    while (j < items.length && items[j].indent > blockIndent) {
      childLines.push(items[j].raw);
      j++;
    }

    if (childLines.length > 0) {
      if (!scalar.isEmpty || depth >= MAX_YAML_CONFIG_DEPTH) {
        return { ok: false, config: null, reason: 'complex-yaml' };
      }
      const nested = parseSimpleYamlBlock(childLines, depth + 1);
      if (!nested.ok) {
        return nested;
      }
      out[key] = nested.config;
    } else {
      out[key] = scalar.value;
    }

    i = j;
  }

  return { ok: true, config: out };
}

/**
 * Conservatively extract simple flat/shallow scalar key-value pairs under a patch entry's `config:` key.
 * Returns `{ ok: false, config: null, reason: 'complex-yaml' }` on multiline blocks, anchors/aliases,
 * custom tags, arrays, flow objects, or deeply nested structures.
 * @param {string[]} patchLines
 * @param {{ lineNo: number, endLineNo: number, indent: number }} entry
 * @returns {{ ok: boolean, config: Record<string, any> | null, reason?: string }}
 */
export function extractSimpleYamlConfig(patchLines, entry) {
  if (
    !Array.isArray(patchLines) ||
    !entry ||
    typeof entry.lineNo !== 'number' ||
    typeof entry.endLineNo !== 'number'
  ) {
    return { ok: false, config: null, reason: 'complex-yaml' };
  }

  const start = Math.max(0, entry.lineNo + 1);
  const end = Math.min(patchLines.length - 1, entry.endLineNo);
  let propIndent = null;

  for (let i = start; i <= end; i++) {
    const line = patchLines[i];
    if (/^\s*\t/.test(line)) {
      return { ok: false, config: null, reason: 'complex-yaml' };
    }
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;

    const indent = getLeadingSpaces(line);
    if (propIndent === null) {
      propIndent = indent;
    }
    if (indent !== propIndent) continue;

    const cfgMatch = /^config\s*:(.*)$/.exec(trimmed);
    if (!cfgMatch) continue;

    const afterColon = cfgMatch[1].trim();
    const afterNoComment = afterColon.replace(/\s+#.*$/, '').trim();

    if (afterColon === '' || afterColon.startsWith('#')) {
      const childLines = [];
      for (let j = i + 1; j <= end; j++) {
        const subLine = patchLines[j];
        if (/^\s*\t/.test(subLine)) {
          return { ok: false, config: null, reason: 'complex-yaml' };
        }
        const subTrimmed = subLine.trim();
        if (subTrimmed === '' || subTrimmed.startsWith('#')) continue;
        if (getLeadingSpaces(subLine) <= propIndent) break;
        childLines.push(subLine);
      }
      return parseSimpleYamlBlock(childLines, 1);
    }

    if (afterNoComment === '{}') {
      return { ok: true, config: {} };
    }

    return { ok: false, config: null, reason: 'complex-yaml' };
  }

  return { ok: true, config: {} };
}
