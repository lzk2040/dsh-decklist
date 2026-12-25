import {
  applyDecklist,
  createEmptyState,
  deleteLocalDeck,
  detectDshCli,
  exportDecklist,
  getBuiltInPresets,
  getDecklistProfileDir,
  listProfiles,
  listSnapshots,
  loadProfileContext,
  loadState,
  planDecklist,
  resolveDshHome,
  rollbackSnapshot,
  saveState,
  selectDefaultProfile,
  setPinnedPackages,
  switchDeck,
  uninstallDeck,
  upsertLocalDeck,
} from '../core/index.js';

export const name = 'dsh-decklist';
export const ROUTE_PREFIX = '/api/dsh-decklist';
export const WRITE_INTENT_HEADER = 'x-dsh-decklist-intent';
export const WRITE_INTENT_VALUE = 'write';

const LOOPBACK_ADDRS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const MAX_BODY_BYTES = 256 * 1024;

function createHttpError(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function getHeader(req, lowerName) {
  const headers = req?.headers;
  if (!headers || typeof headers !== 'object') return undefined;
  if (Object.prototype.hasOwnProperty.call(headers, lowerName)) {
    return headers[lowerName];
  }
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lowerName) {
      return value;
    }
  }
  return undefined;
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Enforce loopback-only access, cross-site/origin checks, and write-intent CSRF header for POST.
 * @param {object} req
 * @param {{ requireWriteIntent?: boolean }} [options]
 * @returns {{ ok: boolean, status?: number, reason?: string }}
 */
export function isAuthorizedRequest(req, { requireWriteIntent = false } = {}) {
  const remoteAddress = req?.socket?.remoteAddress || '';
  if (!LOOPBACK_ADDRS.has(remoteAddress)) {
    return { ok: false, status: 403, reason: 'Forbidden: non-loopback client' };
  }

  const secFetchSite = String(getHeader(req, 'sec-fetch-site') || '').toLowerCase();
  if (secFetchSite === 'cross-site') {
    return { ok: false, status: 403, reason: 'Forbidden: cross-site request blocked' };
  }

  const origin = getHeader(req, 'origin');
  if (origin) {
    try {
      const parsed = new URL(origin);
      const isHttpLocal =
        (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
        (parsed.hostname === 'localhost' ||
          parsed.hostname === '127.0.0.1' ||
          parsed.hostname === '[::1]');
      const isLocalOrigin = parsed.protocol === 'dsh-app:' || isHttpLocal;
      if (!isLocalOrigin) {
        return { ok: false, status: 403, reason: 'Forbidden: untrusted origin' };
      }
    } catch {
      return { ok: false, status: 403, reason: 'Forbidden: invalid origin header' };
    }
  }

  if (requireWriteIntent) {
    const intent = String(getHeader(req, WRITE_INTENT_HEADER) || '').toLowerCase();
    if (intent !== WRITE_INTENT_VALUE) {
      return { ok: false, status: 403, reason: 'Forbidden: missing write intent header' };
    }
  }

  return { ok: true };
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    if (req.body !== undefined) {
      if (!isPlainObject(req.body)) {
        reject(createHttpError(400, 'Request body must be a JSON object'));
        return;
      }
      let serialized;
      try {
        serialized = JSON.stringify(req.body);
      } catch {
        reject(createHttpError(400, 'Invalid JSON body'));
        return;
      }
      if (Buffer.byteLength(serialized, 'utf8') > MAX_BODY_BYTES) {
        reject(createHttpError(413, 'Request body too large'));
        return;
      }
      resolve(req.body);
      return;
    }

    let size = 0;
    let settled = false;
    const chunks = [];

    req.on('data', (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      size += buf.length;
      if (size > MAX_BODY_BYTES) {
        settled = true;
        chunks.length = 0;
        reject(createHttpError(413, 'Request body too large'));
        return;
      }
      chunks.push(buf);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch {
        reject(createHttpError(400, 'Invalid JSON body'));
        return;
      }
      if (!isPlainObject(parsed)) {
        reject(createHttpError(400, 'Request body must be a JSON object'));
        return;
      }
      resolve(parsed);
    });

    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function resolveValidatedProfile(dshHome, rawProfile) {
  if (rawProfile === undefined || rawProfile === null || rawProfile === '') {
    const picked = selectDefaultProfile(dshHome);
    if (!picked) return null;
    getDecklistProfileDir(dshHome, picked);
    return picked;
  }
  if (typeof rawProfile !== 'string') {
    throw new Error('Invalid profile name: expected string');
  }
  const trimmed = rawProfile.trim();
  getDecklistProfileDir(dshHome, trimmed);
  return trimmed;
}

function sanitizePlugin(plugin) {
  return {
    name: plugin.name,
    bareName: plugin.bareName,
    versionSpec: plugin.versionSpec,
    installedVersion: plugin.installedVersion,
    official: Boolean(plugin.official),
    isSelf: Boolean(plugin.isSelf),
    inBundles: Boolean(plugin.inBundles),
    cordisIds: Array.isArray(plugin.cordisIds) ? [...plugin.cordisIds] : [],
    patchDisabled: Boolean(plugin.patchDisabled),
    effectiveEnabled: Boolean(plugin.effectiveEnabled),
    isLocalSpec: Boolean(plugin.isLocalSpec),
    exists: Boolean(plugin.exists),
    keywords: Array.isArray(plugin.pkg?.keywords)
      ? plugin.pkg.keywords.filter((kw) => typeof kw === 'string')
      : [],
    description: typeof plugin.pkg?.description === 'string' ? plugin.pkg.description : '',
  };
}

/**
 * Handle `/api/dsh-decklist/*` HTTP requests.
 * Always enforces `allowLocalFile: false` for `/plan` and `/apply` over HTTP.
 *
 * @param {object} ctx
 * @param {object} req
 * @param {object} res
 * @param {{ dshHome?: string, fetchImpl?: typeof fetch, lookup?: Function, cliRunner?: Function }} [opts]
 */
export async function handleDecklistRequest(ctx, req, res, opts = {}) {
  const method = String(req?.method || 'GET').toUpperCase();
  const isWrite = method === 'POST';

  if (method !== 'GET' && method !== 'POST') {
    return sendJson(res, 405, { ok: false, error: 'Method Not Allowed' });
  }

  const auth = isAuthorizedRequest(req, { requireWriteIntent: isWrite });
  if (!auth.ok) {
    return sendJson(res, auth.status, { ok: false, error: auth.reason });
  }

  let url;
  try {
    url = new URL(req.url || '/', 'http://127.0.0.1');
  } catch {
    return sendJson(res, 400, { ok: false, error: 'Invalid request URL' });
  }

  const subPath = url.pathname.startsWith(ROUTE_PREFIX)
    ? url.pathname.slice(ROUTE_PREFIX.length) || '/'
    : url.pathname;

  try {
    const dshHome = resolveDshHome(opts?.dshHome);

    if (method === 'GET') {
      if (subPath === '/overview' || subPath === '/') {
        const profiles = listProfiles(dshHome);
        const defaultProfile = selectDefaultProfile(dshHome);
        const profile = resolveValidatedProfile(dshHome, url.searchParams.get('profile'));

        let plugins = [];
        let state = createEmptyState();
        let presets = getBuiltInPresets({ plugins: [] });

        if (profile) {
          const profileCtx = loadProfileContext(dshHome, profile);
          plugins = profileCtx.plugins.map(sanitizePlugin);
          state = loadState(dshHome, profile);
          presets = getBuiltInPresets(profileCtx);
        }

        const cliAvailable = Boolean(detectDshCli({ dshHome }));
        return sendJson(res, 200, {
          ok: true,
          dshHome,
          profiles,
          defaultProfile,
          profile,
          plugins,
          state,
          presets,
          cliAvailable,
        });
      }

      if (subPath === '/snapshots') {
        const profile = resolveValidatedProfile(dshHome, url.searchParams.get('profile'));
        const snapshots = profile ? listSnapshots(dshHome, profile) : [];
        return sendJson(res, 200, { ok: true, profile, snapshots });
      }

      return sendJson(res, 404, { ok: false, error: `Unknown endpoint: ${subPath}` });
    }

    const body = await readJsonBody(req);

    if (subPath === '/decks') {
      const profile = resolveValidatedProfile(dshHome, body.profile);
      if (!profile) {
        throw new Error('No DSH profile found.');
      }

      let state = loadState(dshHome, profile);
      if (body.op === 'upsert') {
        state = upsertLocalDeck(state, body.deck);
      } else if (body.op === 'delete') {
        if (typeof body.deckId !== 'string' || body.deckId.trim().length === 0) {
          throw new Error('deckId must be a non-empty string.');
        }
        state = deleteLocalDeck(state, body.deckId);
      } else if (body.op === 'pin') {
        state = setPinnedPackages(state, body.pinned);
      } else {
        throw new Error(`Unsupported deck operation: ${String(body.op)}`);
      }

      saveState(dshHome, profile, state);
      return sendJson(res, 200, { ok: true, profile, state });
    }

    if (subPath === '/switch') {
      const profile = resolveValidatedProfile(dshHome, body.profile);
      const result = switchDeck({
        dshHome,
        profile: profile ?? undefined,
        deckId: body.deckId,
        plugins: body.plugins,
        dryRun: Boolean(body.dryRun),
        allowBundleEdit: Boolean(body.allowBundleEdit),
      });
      return sendJson(res, 200, { ok: true, result });
    }

    if (subPath === '/export') {
      const profile = resolveValidatedProfile(dshHome, body.profile);
      const result = exportDecklist({
        dshHome,
        profile: profile ?? undefined,
        id: body.id,
        name: body.name,
        description: body.description,
        author: body.author,
        tags: body.tags,
        plugins: body.plugins,
        includeConfig: body.includeConfig !== false,
      });
      return sendJson(res, 200, { ok: true, result });
    }

    if (subPath === '/plan') {
      const profile = resolveValidatedProfile(dshHome, body.profile);
      const plan = await planDecklist({
        dshHome,
        profile: profile ?? undefined,
        source: body.source,
        allowLocalFile: false,
        lookup: opts?.lookup,
        fetchImpl: opts?.fetchImpl,
      });
      return sendJson(res, 200, { ok: true, plan });
    }

    if (subPath === '/apply') {
      const profile = resolveValidatedProfile(dshHome, body.profile);
      const result = await applyDecklist({
        dshHome,
        profile: profile ?? undefined,
        source: body.source,
        selectedPackages: body.selectedPackages,
        forceVersionPackages: body.forceVersionPackages,
        switchAfterApply: Boolean(body.switchAfterApply),
        dryRun: Boolean(body.dryRun),
        manualCommandsOnly: Boolean(body.manualCommandsOnly),
        allowLocalFile: false,
        cliRunner: opts?.cliRunner,
        lookup: opts?.lookup,
        fetchImpl: opts?.fetchImpl,
      });
      return sendJson(res, 200, { ok: true, result });
    }

    if (subPath === '/uninstall') {
      const profile = resolveValidatedProfile(dshHome, body.profile);
      const result = uninstallDeck({
        dshHome,
        profile: profile ?? undefined,
        deckId: body.deckId,
        mode: body.mode,
        dryRun: Boolean(body.dryRun),
      });
      return sendJson(res, 200, { ok: true, result });
    }

    if (subPath === '/rollback') {
      const profileName = resolveValidatedProfile(dshHome, body.profile);
      if (!profileName) {
        throw new Error('No DSH profile found.');
      }
      const result = rollbackSnapshot({
        dshHome,
        profileName,
        snapshotId: body.snapshotId,
      });
      return sendJson(res, 200, { ok: true, result });
    }

    return sendJson(res, 404, { ok: false, error: `Unknown endpoint: ${subPath}` });
  } catch (err) {
    const status = err && typeof err.statusCode === 'number' ? err.statusCode : 400;
    return sendJson(res, status, {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Cordis plugin entry point. Registers only the HTTP prefix route and zero Agent tools.
 * @param {object} ctx
 */
export function apply(ctx) {
  try {
    ctx.inject?.(['webServer'], (child) => {
      try {
        const registerRoute = () =>
          child.webServer.register({
            kind: 'prefix',
            path: ROUTE_PREFIX,
            handler: (req, res) => handleDecklistRequest(ctx, req, res),
          });

        if (typeof child.effect === 'function') {
          child.effect(registerRoute, 'dsh-decklist: http route');
        } else {
          registerRoute();
        }
      } catch (err) {
        ctx.logger?.warn?.(`dsh-decklist: route registration skipped: ${err?.message || err}`);
      }
    });
  } catch (err) {
    ctx.logger?.warn?.(`dsh-decklist: inject webServer failed: ${err?.message || err}`);
  }

  try {
    ctx.logger?.info?.('dsh-decklist: host plugin ready (0 agent tools, snapshot rollback enabled)');
  } catch {
    // Ignore logger errors.
  }
}
