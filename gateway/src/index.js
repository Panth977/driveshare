// DriveShare gateway: a Cloudflare Worker that lets people work in a folder someone shared with
// them inside DriveShare, without ever giving their browser the owner's Google token.
//
//   https://<gateway>/g/<grantId>/drive/v3/...          Drive API, the calls the app makes
//   https://<gateway>/g/<grantId>/upload/drive/v3/...   uploads (resumable sessions, small files)
//
// The browser sends its Firebase ID token. The gateway asks the gatewayGrant function (with the
// person's ID token and the gateway key) for the grant and a fresh owner access token, keeps that
// for five minutes, checks each request against the role and the shared folder, and forwards it to
// Google with the owner's token. Bytes of previews, videos and downloads stream through here
// (Cloudflare charges no egress); big uploads go from the browser to Google directly through the
// resumable session URL this opens.
import { ID, ROTATABLE, canWrite, checkPatch, classify, moveTargets, multipartMeta } from './policy.js';

const GOOGLE = 'https://www.googleapis.com';
/** Labels of DriveShare's helper folders, left out of shared listings. */
const HIDDEN = ['dsFacesHome', 'dsPreviews'];
const GRANT_TTL = 5 * 60 * 1000;
const INSIDE_TTL = 10 * 60 * 1000;

/** grant cache: sha(idToken)+grant → { at, g } (per isolate). */
const grantCache = new Map();
/** subtree cache: grantId → Map(fileId → { at, inside }). */
const insideCache = new Map();

export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get('origin') ?? '';
    const allowed = (env.ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    const cors = corsHeaders(allowed.includes(origin) ? origin : '');
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    try {
      const res = await handle(request, env, ctx, origin, allowed);
      const h = new Headers(res.headers);
      for (const [k, v] of Object.entries(cors)) h.set(k, v);
      return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
    } catch (e) {
      const status = e instanceof Fail ? e.status : 502;
      if (!(e instanceof Fail)) console.error(e);
      return json({ error: { code: status, message: e.message, errors: [{ reason: e.reason ?? 'gateway' }] } }, status, cors);
    }
  },
};

class Fail extends Error {
  constructor(status, message, reason) { super(message); this.status = status; this.reason = reason; }
}

function corsHeaders(origin) {
  return origin ? {
    'access-control-allow-origin': origin,
    'access-control-allow-methods': 'GET, POST, PATCH, OPTIONS',
    'access-control-allow-headers': 'authorization, content-type, range, x-upload-content-length, x-upload-content-type',
    'access-control-expose-headers': 'content-range, content-length, accept-ranges, location, content-type',
    'access-control-max-age': '86400',
    vary: 'origin',
  } : { vary: 'origin' };
}

const json = (body, status = 200, extra = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', ...extra } });

async function sha(text) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return btoa(String.fromCharCode(...new Uint8Array(d))).slice(0, 32);
}

/**
 * The grant for this person (and the owner's token), from the function, cached five minutes.
 * `charge` bytes into `parent`: an upload is starting; the function checks folder caps (size limits).
 */
async function grantFor(env, idToken, grantId, charge = 0, parent = '') {
  const k = `${await sha(idToken)}:${grantId}`;
  const hit = grantCache.get(k);
  if (!charge && hit && Date.now() - hit.at < GRANT_TTL && Date.now() < hit.g.expiresAt) return hit.g;
  const res = await fetch(`${env.FUNCTIONS_URL}/gatewayGrant`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${idToken}` },
    body: JSON.stringify({ data: { grantId, key: env.GATEWAY_KEY, ...(charge ? { charge, ...(parent ? { chargeParent: parent } : {}) } : {}) } }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.result) {
    grantCache.delete(k);
    const st = body.error?.status;
    const status = st === 'UNAUTHENTICATED' ? 401 : st === 'NOT_FOUND' ? 404 : st === 'RESOURCE_EXHAUSTED' ? 403 : st === 'PERMISSION_DENIED' ? 403 : 502;
    // 'folderFull', not Drive's storageQuotaExceeded: the app would take a quota reason for a rate limit and retry.
    throw new Fail(status, body.error?.message ?? `Grant check failed (${res.status})`, st === 'RESOURCE_EXHAUSTED' ? 'folderFull' : 'grant');
  }
  const g = body.result;
  grantCache.set(k, { at: Date.now(), g });
  if (grantCache.size > 2000) grantCache.delete(grantCache.keys().next().value);
  return g;
}

/** Call Google with the owner's token. */
function google(g, url, init = {}) {
  const headers = new Headers(init.headers ?? {});
  headers.set('authorization', `Bearer ${g.accessToken}`);
  return fetch(url, { ...init, headers });
}

function insideMap(grantId) {
  let m = insideCache.get(grantId);
  if (!m) { m = new Map(); insideCache.set(grantId, m); }
  if (m.size > 50000) m.clear();
  return m;
}
const learn = (grantId, ids, inside = true) => { const m = insideMap(grantId); const at = Date.now(); for (const id of ids) m.set(id, { at, inside }); };

/** Is this file (or folder) the shared folder or somewhere below it? Walks parents with the owner's token. */
async function inside(g, grantId, id, depth = 0) {
  if (id === g.folderId) return true;
  if (depth > 60) return false;
  const m = insideMap(grantId);
  const hit = m.get(id);
  if (hit && Date.now() - hit.at < INSIDE_TTL) return hit.inside;
  const res = await google(g, `${GOOGLE}/drive/v3/files/${encodeURIComponent(id)}?fields=id,parents`);
  if (!res.ok) { m.set(id, { at: Date.now(), inside: false }); return false; }
  const f = await res.json();
  let ok = false;
  for (const p of f.parents ?? []) if (await inside(g, grantId, p, depth + 1)) { ok = true; break; }
  m.set(id, { at: Date.now(), inside: ok });
  return ok;
}

async function mustBeInside(g, grantId, ids) {
  for (const id of ids) {
    if (!ID.test(id) || !(await inside(g, grantId, id))) throw new Fail(404, 'File not found in this shared folder', 'notFound');
  }
}

/** Copy Google's answer back (status, body, the headers that matter). */
function passOn(res, extra = {}) {
  const h = new Headers();
  for (const k of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'location', 'content-disposition']) {
    const v = res.headers.get(k);
    if (v) h.set(k, v);
  }
  for (const [k, v] of Object.entries(extra)) h.set(k, v);
  return new Response(res.body, { status: res.status, headers: h });
}

/** The forwarded URL: same path and query on Google, with 'root' meaning the shared folder. */
function target(g, path, params) {
  const p = new URLSearchParams(params);
  return `${GOOGLE}${path}${p.size ? `?${p}` : ''}`;
}

async function handle(request, env, ctx, origin, allowed) {
  const url = new URL(request.url);
  if (url.pathname === '/' || url.pathname === '/health') return json({ ok: true, service: 'driveshare-gateway' });
  const m = /^\/g\/([A-Za-z0-9_-]{1,64})(\/.*)$/.exec(url.pathname);
  if (!m) throw new Fail(404, 'Not found');
  if (!allowed.includes(origin)) throw new Fail(403, 'Unknown origin');
  const grantId = m[1];
  let path = m[2];
  const idToken = /^Bearer (.+)$/.exec(request.headers.get('authorization') ?? '')?.[1];
  if (!idToken) throw new Fail(401, 'Sign in first', 'authError');
  const params = url.searchParams;

  const op = classify(request.method, path, params);
  if (op.kind === 'deny') throw new Fail(403, op.why, 'forbidden');
  let g = await grantFor(env, idToken, grantId);
  if (op.id === 'root') { op.id = g.folderId; path = path.replace('/files/root', `/files/${encodeURIComponent(g.folderId)}`); }
  const write = canWrite(g.role);

  switch (op.kind) {
    case 'list': {
      await mustBeInside(g, grantId, [op.folder]);
      const res = await google(g, target(g, path, params));
      if (!res.ok) return passOn(res);
      const body = await res.json();
      // The app's own helper folders (face index, video copies) are not for the people it is shared with.
      if (body.files) body.files = body.files.filter((f) => !HIDDEN.some((k) => f.appProperties?.[k] === '1'));
      learn(grantId, (body.files ?? []).map((f) => f.id));
      return json(body);
    }
    case 'get': {
      await mustBeInside(g, grantId, [op.id]);
      return passOn(await google(g, target(g, path, params)));
    }
    case 'media': {
      await mustBeInside(g, grantId, [op.id]);
      const range = request.headers.get('range');
      return passOn(await google(g, target(g, path, params), range ? { headers: { range } } : {}), { 'cache-control': 'private, max-age=3600' });
    }
    case 'comments': {
      await mustBeInside(g, grantId, [op.id]);
      return passOn(await google(g, target(g, path, params)));
    }
    case 'comment': {
      await mustBeInside(g, grantId, [op.id]);
      const body = await request.json().catch(() => ({}));
      const content = String(body.content ?? '').slice(0, 4000);
      if (!content.trim()) throw new Fail(400, 'Empty comment');
      // Comments are written as the owner's account: say who wrote it.
      return passOn(await google(g, target(g, path, params), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ content: `${g.whoName || g.who}: ${content}` }) }));
    }
    case 'patch': {
      await mustBeInside(g, grantId, [op.id]);
      if (op.id === g.folderId && !(g.role === 'owner')) throw new Fail(403, 'The shared folder itself cannot be changed here', 'forbidden');
      const body = await request.json().catch(() => null);
      if (!body || typeof body !== 'object') throw new Fail(400, 'Bad body');
      const why = checkPatch(g.role, body, params);
      if (why) throw new Fail(403, why, 'forbidden');
      await mustBeInside(g, grantId, moveTargets(params));
      return passOn(await google(g, target(g, path, params), { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }));
    }
    case 'create': {
      if (!write) throw new Fail(403, 'Viewers cannot add files', 'forbidden');
      const body = await request.json().catch(() => null);
      if (!body?.parents?.length) throw new Fail(400, 'A parent folder is needed');
      await mustBeInside(g, grantId, body.parents);
      body.appProperties = { ...(body.appProperties ?? {}), dsGrant: grantId };
      const res = await google(g, target(g, path, params), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      if (!res.ok) return passOn(res);
      const f = await res.json();
      learn(grantId, [f.id]);
      return json(f);
    }
    case 'upload':
    case 'replace': {
      let fileMime = '';
      if (op.kind === 'replace') {
        await mustBeInside(g, grantId, [op.id]);
        if (!write) {
          // A viewer may only rotate a photo: a new version of the same picture.
          const meta = await (await google(g, `${GOOGLE}/drive/v3/files/${encodeURIComponent(op.id)}?fields=mimeType`)).json().catch(() => ({}));
          fileMime = meta.mimeType ?? '';
          if (!ROTATABLE.test(fileMime)) throw new Fail(403, 'Viewers cannot change files', 'forbidden');
        }
      } else if (!write) throw new Fail(403, 'Viewers cannot upload', 'forbidden');

      if (op.type === 'resumable') {
        const body = await request.json().catch(() => ({}));
        const size = Number(request.headers.get('x-upload-content-length') || 0);
        if (op.kind === 'upload') {
          if (!body.parents?.length) throw new Fail(400, 'A parent folder is needed');
          await mustBeInside(g, grantId, body.parents);
          body.appProperties = { ...(body.appProperties ?? {}), dsGrant: grantId };
        } else {
          for (const k of Object.keys(body)) if (k !== 'modifiedTime') delete body[k];
        }
        if (write && size && g.capped && op.kind === 'upload') g = await grantFor(env, idToken, grantId, size, body.parents[0]);
        const h = { 'content-type': 'application/json; charset=UTF-8', 'x-upload-content-length': String(size), origin };
        const t = request.headers.get('x-upload-content-type');
        if (t) h['x-upload-content-type'] = t;
        return passOn(await google(g, target(g, path, params), { method: request.method, headers: h, body: JSON.stringify(body) }));
      }

      // multipart: small files, the bytes pass through here once.
      const ct = request.headers.get('content-type') ?? '';
      const bytes = new Uint8Array(await request.arrayBuffer());
      const part = multipartMeta(bytes, ct);
      if (!part) throw new Fail(400, 'Bad multipart body');
      let meta = part.meta;
      if (op.kind === 'upload') {
        if (!meta.parents?.length) throw new Fail(400, 'A parent folder is needed');
        await mustBeInside(g, grantId, meta.parents);
        meta = { ...meta, appProperties: { ...(meta.appProperties ?? {}), dsGrant: grantId } };
      } else {
        meta = meta.modifiedTime ? { modifiedTime: meta.modifiedTime } : {};
      }
      if (write && g.capped && op.kind === 'upload') g = await grantFor(env, idToken, grantId, bytes.length, meta.parents[0]);
      const out = new Blob([bytes.subarray(0, part.from), JSON.stringify(meta), bytes.subarray(part.to)]);
      const res = await google(g, target(g, path, params), { method: request.method, headers: { 'content-type': ct }, body: out });
      if (!res.ok) return passOn(res);
      const f = await res.json();
      if (f.id) learn(grantId, [f.id]);
      return json(f);
    }
  }
  throw new Fail(403, 'Not allowed', 'forbidden');
}
