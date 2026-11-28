// What a person may do in a folder shared with them inside DriveShare (a grant), as pure functions
// so the tests can run them without Cloudflare or Google. index.js applies them to real requests.

/** Drive ids are letters, digits, - and _. */
export const ID = /^[A-Za-z0-9_-]{1,128}$/;

/** The one listing shape the app sends: the children of a folder, without the bin. */
const CHILDREN = /^'([A-Za-z0-9_-]{1,128})' in parents and trashed = false$/;

/** Labels a viewer may set (rotation from the photo job). Admins may also delete softly (dsDel). */
const VIEWER_LABELS = new Set(['dsTurn']);
const ADMIN_LABELS = new Set(['dsTurn', 'dsDel', 'dsDelAt']);
const VIEWER_KEYS = new Set(['name', 'starred', 'modifiedTime', 'appProperties']);
/** A viewer may rotate a photo, which saves the picture again as a new version of the same file. */
export const ROTATABLE = /^image\/(jpeg|jpg|png|webp)$/;

const deny = (why) => ({ kind: 'deny', why });

/**
 * Sort one request (method, path after /g/<grant>, query) into an operation, or a refusal.
 * Checks here need no Drive call; the subtree check (is this file inside the shared folder?) and
 * body checks come after, in index.js.
 */
export function classify(method, path, params) {
  const m = method.toUpperCase();
  let r;
  if ((r = /^\/drive\/v3\/files$/.exec(path))) {
    if (m === 'GET') {
      const q = CHILDREN.exec(params.get('q') ?? '');
      if (!q) return deny('Only folder listings are allowed in a shared folder');
      return { kind: 'list', folder: q[1] };
    }
    if (m === 'POST') return { kind: 'create', write: true };
    return deny('Method not allowed');
  }
  if ((r = /^\/drive\/v3\/files\/([^/]+)$/.exec(path))) {
    const id = decodeURIComponent(r[1]);
    if (id !== 'root' && !ID.test(id)) return deny('Bad file id');
    if (m === 'GET') return params.get('alt') === 'media' ? { kind: 'media', id } : { kind: 'get', id };
    if (m === 'PATCH') return { kind: 'patch', id };
    return deny('Method not allowed');
  }
  if ((r = /^\/drive\/v3\/files\/([^/]+)\/comments$/.exec(path))) {
    const id = decodeURIComponent(r[1]);
    if (!ID.test(id)) return deny('Bad file id');
    if (m === 'GET') return { kind: 'comments', id };
    if (m === 'POST') return { kind: 'comment', id };
    return deny('Method not allowed');
  }
  if ((r = /^\/upload\/drive\/v3\/files$/.exec(path)) && m === 'POST') {
    const t = params.get('uploadType');
    if (t !== 'resumable' && t !== 'multipart') return deny('Upload type not allowed');
    return { kind: 'upload', type: t };
  }
  if ((r = /^\/upload\/drive\/v3\/files\/([^/]+)$/.exec(path)) && m === 'PATCH') {
    const id = decodeURIComponent(r[1]);
    const t = params.get('uploadType');
    if (!ID.test(id)) return deny('Bad file id');
    if (t !== 'resumable' && t !== 'multipart') return deny('Upload type not allowed');
    return { kind: 'replace', id, type: t };
  }
  return deny('Not allowed in a shared folder');
}

/** Roles: owner (the folder's owner opening their own grant) acts as admin. */
export const canWrite = (role) => role === 'admin' || role === 'owner';

/**
 * A metadata change (PATCH files/<id>): which fields, labels and moves a role may send.
 * Returns null when allowed, else the reason.
 */
export function checkPatch(role, body, params) {
  const admin = canWrite(role);
  for (const k of Object.keys(body ?? {})) {
    if (!VIEWER_KEYS.has(k)) return `Cannot change ${k} here`;
  }
  if (body?.appProperties) {
    const ok = admin ? ADMIN_LABELS : VIEWER_LABELS;
    for (const k of Object.keys(body.appProperties)) if (!ok.has(k)) return admin ? `Cannot set the label ${k}` : 'Viewers cannot delete';
  }
  if ((params.get('addParents') || params.get('removeParents')) && !admin) return 'Viewers cannot move files';
  return null;
}

/** Parents named in a move (addParents=a,b). */
export const moveTargets = (params) => [params.get('addParents'), params.get('removeParents')].filter(Boolean).flatMap((s) => s.split(',')).filter(Boolean);

/**
 * The JSON metadata part of a multipart upload (first part), and where it sits in the body, so
 * the gateway can check its parents and add the grant label.
 */
export function multipartMeta(bytes, contentType) {
  const b = /boundary=("?)([^";]+)\1/i.exec(contentType ?? '')?.[2];
  if (!b) return null;
  // One character per byte, so string positions are byte positions.
  let head = '';
  const top = bytes.subarray(0, Math.min(bytes.length, 256 * 1024));
  for (let i = 0; i < top.length; i += 8192) head += String.fromCharCode(...top.subarray(i, i + 8192));
  const start = head.indexOf(`--${b}`);
  if (start < 0) return null;
  const bodyAt = head.indexOf('\r\n\r\n', start);
  if (bodyAt < 0) return null;
  const end = head.indexOf(`\r\n--${b}`, bodyAt + 4);
  if (end < 0) return null;
  let meta;
  try { meta = JSON.parse(new TextDecoder().decode(bytes.subarray(bodyAt + 4, end))); } catch { return null; }
  return { meta, from: bodyAt + 4, to: end };
}
