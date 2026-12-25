import dns from 'node:dns/promises';
import net from 'node:net';
import { MAX_DECKLIST_BYTES } from './schema.js';

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_REDIRECTS = 3;

function stripIpFormatting(ip) {
  let clean = ip.trim();
  if (clean.startsWith('[') && clean.endsWith(']')) {
    clean = clean.slice(1, -1);
  }
  const zoneIdx = clean.indexOf('%');
  if (zoneIdx !== -1 && clean.includes(':')) {
    clean = clean.slice(0, zoneIdx);
  }
  return clean;
}

function parseIpv4Octets(str) {
  const parts = str.split('.');
  if (parts.length !== 4) return null;
  const octets = [];
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    octets.push(n);
  }
  return octets;
}

function isPrivateIpv4Octets(a, b) {
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a >= 224) return true; // multicast & reserved
  return false;
}

function expandIpv6(raw) {
  let addr = raw.toLowerCase();
  if (addr.includes('.')) {
    const lastColon = addr.lastIndexOf(':');
    if (lastColon === -1) return null;
    const octets = parseIpv4Octets(addr.slice(lastColon + 1));
    if (!octets) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const dblIdx = addr.indexOf('::');
  if (dblIdx !== -1 && addr.indexOf('::', dblIdx + 2) !== -1) {
    return null;
  }

  let leftParts;
  let rightParts;
  if (dblIdx !== -1) {
    const left = addr.slice(0, dblIdx);
    const right = addr.slice(dblIdx + 2);
    leftParts = left === '' ? [] : left.split(':');
    rightParts = right === '' ? [] : right.split(':');
  } else {
    leftParts = addr.split(':');
    rightParts = [];
  }

  const missing = 8 - (leftParts.length + rightParts.length);
  if (dblIdx === -1 ? missing !== 0 : missing < 0) {
    return null;
  }

  const allParts =
    dblIdx === -1
      ? leftParts
      : [...leftParts, ...new Array(missing).fill('0'), ...rightParts];

  if (allParts.length !== 8) return null;

  const hextets = [];
  for (const part of allParts) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
    hextets.push(Number.parseInt(part, 16));
  }
  return hextets;
}

function isPrivateIpv6(addr) {
  const h = expandIpv6(addr);
  if (!h) return true; // Fail closed on unparseable IPv6.

  const allFirstSixZero =
    h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0;

  // :: (unspecified) and ::1 (loopback)
  if (allFirstSixZero && h[6] === 0 && (h[7] === 0 || h[7] === 1)) {
    return true;
  }

  // IPv4-mapped (::ffff:0:0/96), IPv4-compatible (::/96), IPv4-translated (::ffff:0:0:0/96),
  // and NAT64 well-known prefix (64:ff9b::/96)
  const isIpv4Mapped =
    h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0xffff;
  const isIpv4Translated =
    h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0xffff && h[5] === 0;
  const isNat64 =
    h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0;

  if (isIpv4Mapped || allFirstSixZero || isIpv4Translated || isNat64) {
    const a = (h[6] >> 8) & 0xff;
    const b = h[6] & 0xff;
    return isPrivateIpv4Octets(a, b);
  }

  if ((h[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 (unique local)
  if ((h[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 (link-local)
  if ((h[0] & 0xff00) === 0xff00) return true; // ff00::/8 (multicast)

  return false;
}

/**
 * Return true if an IPv4, IPv6, or IPv4-mapped IPv6 address (dotted or hex) is private,
 * loopback, link-local, unspecified, multicast, or invalid (fails closed).
 *
 * @param {string} ip
 * @returns {boolean}
 */
export function isPrivateIp(ip) {
  if (typeof ip !== 'string' || ip.trim().length === 0) {
    return true;
  }

  const clean = stripIpFormatting(ip);
  const family = net.isIP(clean);
  if (family === 4) {
    const octets = parseIpv4Octets(clean);
    if (!octets) return true;
    return isPrivateIpv4Octets(octets[0], octets[1]);
  }
  if (family === 6) {
    return isPrivateIpv6(clean);
  }
  return true;
}

function isLocalHostname(hostname) {
  const normalized = hostname.toLowerCase().replace(/\.$/, '');
  return normalized === 'localhost' || normalized.endsWith('.localhost');
}

async function cancelBodySafely(response) {
  try {
    await response?.body?.cancel?.();
  } catch {
    // Ignore body cancellation errors.
  }
}

async function readResponseWithCap(response, maxBytes) {
  const contentLengthHeader = response.headers?.get('content-length');
  if (typeof contentLengthHeader === 'string' && contentLengthHeader.trim().length > 0) {
    const trimmed = contentLengthHeader.trim();
    if (/^\d+$/.test(trimmed) && Number(trimmed) > maxBytes) {
      await cancelBodySafely(response);
      throw new Error(`Remote decklist exceeds maximum size of ${maxBytes} bytes`);
    }
  }

  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        const buf =
          typeof value === 'string'
            ? Buffer.from(value, 'utf8')
            : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        totalBytes += buf.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error(`Remote decklist exceeds maximum size of ${maxBytes} bytes`);
        }
        chunks.push(buf);
      }
    } finally {
      reader.releaseLock?.();
    }
    return Buffer.concat(chunks, totalBytes).toString('utf8');
  }

  if (typeof response.text === 'function') {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new Error(`Remote decklist exceeds maximum size of ${maxBytes} bytes`);
    }
    return text;
  }

  if (typeof response.arrayBuffer === 'function') {
    const ab = await response.arrayBuffer();
    if (ab.byteLength > maxBytes) {
      throw new Error(`Remote decklist exceeds maximum size of ${maxBytes} bytes`);
    }
    return Buffer.from(ab).toString('utf8');
  }

  return '';
}

/**
 * Fetch a remote decklist with SSRF defenses:
 * - HTTPS only, no embedded URL credentials
 * - DNS lookup validated on every hop; blocks all private/loopback/link-local/mapped IPs
 * - Manual redirects (max 3 hops) with full re-validation
 * - Size cap (`256 KB` default) via Content-Length and streaming accumulation
 * - Timeout (`10s` default)
 *
 * @param {string} urlString
 * @param {{
 *   lookup?: (hostname: string, options: { all: true, verbatim: true }) => Promise<Array<{ address: string, family?: number }>>,
 *   fetchImpl?: typeof fetch,
 *   timeoutMs?: number,
 *   maxBytes?: number,
 *   maxRedirects?: number,
 * }} [options]
 * @returns {Promise<string>}
 */
export async function fetchRemoteDecklist(
  urlString,
  {
    lookup = (hostname, opts) => dns.lookup(hostname, opts),
    fetchImpl = globalThis.fetch,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxBytes = MAX_DECKLIST_BYTES,
    maxRedirects = DEFAULT_MAX_REDIRECTS,
  } = {}
) {
  if (typeof urlString !== 'string' || urlString.trim().length === 0) {
    throw new Error('Remote URL must be a non-empty string');
  }

  const deadline = Date.now() + timeoutMs;
  let currentUrl = urlString.trim();

  for (let hop = 0; ; hop++) {
    let parsed;
    try {
      parsed = new URL(currentUrl);
    } catch {
      throw new Error(`Invalid remote URL: ${currentUrl}`);
    }

    if (parsed.protocol !== 'https:') {
      throw new Error(`Remote decklist URL must use https: (got ${parsed.protocol})`);
    }

    if (parsed.username || parsed.password) {
      throw new Error('Remote decklist URL must not include embedded credentials');
    }

    const hostname = stripIpFormatting(parsed.hostname);
    if (!hostname) {
      throw new Error('Remote decklist URL is missing a valid hostname');
    }

    if (isLocalHostname(hostname)) {
      throw new Error(`Refusing to fetch loopback hostname: ${hostname}`);
    }

    if (net.isIP(hostname) !== 0) {
      if (isPrivateIp(hostname)) {
        throw new Error(`Refusing to fetch private or loopback address: ${hostname}`);
      }
    } else {
      const records = await lookup(hostname, { all: true, verbatim: true });
      if (!Array.isArray(records) || records.length === 0) {
        throw new Error(`DNS lookup returned empty result for hostname: ${hostname}`);
      }
      for (const record of records) {
        const addr = record?.address;
        if (typeof addr !== 'string' || addr.length === 0 || isPrivateIp(addr)) {
          throw new Error(
            `Refusing to fetch URL resolving to private or disallowed IP address (${String(addr)})`
          );
        }
      }
    }

    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      throw new Error(`Remote decklist fetch timed out after ${timeoutMs}ms`);
    }

    const response = await fetchImpl(parsed.toString(), {
      redirect: 'manual',
      signal: AbortSignal.timeout(remainingMs),
      headers: {
        Accept: 'application/json, text/plain',
      },
    });

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers?.get('location');
      await cancelBodySafely(response);
      if (!location) {
        throw new Error(`Redirect response (${response.status}) missing Location header`);
      }
      if (hop >= maxRedirects) {
        throw new Error(`Too many redirects (maximum ${maxRedirects})`);
      }
      currentUrl = new URL(location, parsed).toString();
      continue;
    }

    if (response.status < 200 || response.status >= 300) {
      await cancelBodySafely(response);
      throw new Error(`Remote decklist fetch failed with HTTP ${response.status}`);
    }

    return await readResponseWithCap(response, maxBytes);
  }
}
