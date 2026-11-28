// DriveShare functions. Bytes never pass through here: uploads go from the browser straight to
// Google (a resumable session opened with the owner's token). Folders shared inside DriveShare
// (grants) are served by the gateway (gateway/, a Cloudflare Worker), which asks gatewayGrant for
// the grant and the owner's token about every five minutes per person.
import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { HttpsError, onCall, onSchedule } from '@panth977/icebase-server/functions';
import { getAdminAuth, getAdminFirestore, initializeAdminApp } from '@panth977/icebase-server/admin';
import {
  collection, deleteDoc, deleteField, doc, getDoc, getDocs, increment, limit, query, runTransaction, serverTimestamp, setDoc, Timestamp, updateDoc, where, writeBatch,
} from '@panth977/icebase/firestore';
import config from '../../icebase.config.ts';
import { api } from '../../icebase/api.ts';
import { caps, drive, grants, shares, tvLogins, uploads, users } from '../../icebase/schema.ts';
import { ORIGINS, REGION, deployment } from '../../deployment.ts';
import { DRIVE_FULL_SCOPE, FOLDER_MIME, RESERVE_MS, ROOT_FOLDER, cleanName, formatBytes, room } from '../../shared.ts';
import { Drive, DriveError, folderUrl, sizeOf } from './drive.ts';

const app = initializeAdminApp(config, (process.env.ICEBASE_ENV ?? 'prod') as 'local' | 'prod');
const db = getAdminFirestore(app);
const auth = getAdminAuth(app);

const SECRETS = ['GOOGLE_CLIENT_SECRET', 'TOKEN_KEY', 'GATEWAY_KEY'];
// Small, mostly-waiting calls: a fraction of a CPU each (billed far below a full vCPU).
const opts = { secrets: SECRETS, cors: ORIGINS, region: REGION, cpu: 'gcf_gen1' as const, memory: '256MiB' as const };
const ADMINS = (process.env.ADMIN_EMAILS ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);

// ─── Google tokens ────────────────────────────────────────────────────────────

interface TokenResponse { access_token?: string; expires_in?: number; refresh_token?: string; scope?: string; id_token?: string; error?: string; error_description?: string }

async function googleToken(params: Record<string, string>): Promise<TokenResponse> {
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: deployment.googleClientId, client_secret: process.env.GOOGLE_CLIENT_SECRET ?? '', ...params }),
  });
  return (await res.json()) as TokenResponse;
}

/** Read straight from Google's token endpoint over TLS, so no signature check is needed. */
function idClaims(idToken: string): { sub: string; email: string; email_verified?: boolean; name?: string; picture?: string; aud: string } {
  return JSON.parse(Buffer.from(idToken.split('.')[1] ?? '', 'base64url').toString('utf8'));
}

function key(): Buffer {
  const k = Buffer.from(process.env.TOKEN_KEY ?? '', 'base64');
  if (k.length !== 32) throw new HttpsError('internal', 'TOKEN_KEY is not set');
  return k;
}
function encrypt(text: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key(), iv);
  const body = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), body].map((b) => b.toString('base64url')).join('.');
}
function decrypt(blob: string): string {
  const [iv, tag, body] = blob.split('.').map((s) => Buffer.from(s, 'base64url'));
  const d = createDecipheriv('aes-256-gcm', key(), iv!);
  d.setAuthTag(tag!);
  return Buffer.concat([d.update(body!), d.final()]).toString('utf8');
}

const driveDoc = (uid: string) => doc(collection(db, drive, uid), 'drive');
const userRef = (uid: string) => doc(collection(db, users), uid);
const shareRef = (id: string) => doc(collection(db, shares), id);

/** A fresh Google access token for this account (refresh token → access token). */
async function accessFor(uid: string): Promise<{ token: string; expiresIn: number; scope: string }> {
  const stored = (await getDoc(driveDoc(uid))).data() as { refreshToken?: string; scope?: string } | undefined;
  if (!stored?.refreshToken) throw new HttpsError('failed-precondition', 'drive-not-connected');
  const t = await googleToken({ refresh_token: decrypt(stored.refreshToken), grant_type: 'refresh_token' });
  if (t.error === 'invalid_grant') {
    await deleteDoc(driveDoc(uid));
    throw new HttpsError('failed-precondition', 'drive-not-connected');
  }
  if (!t.access_token) throw new HttpsError('unavailable', t.error_description ?? t.error ?? 'Google token refresh failed');
  return { token: t.access_token, expiresIn: t.expires_in ?? 3600, scope: t.scope ?? stored.scope ?? '' };
}

/** A Drive client acting as this account. */
async function driveFor(uid: string): Promise<Drive> {
  return new Drive((await accessFor(uid)).token);
}

// ─── who may do what ──────────────────────────────────────────────────────────

const isAdmin = (email?: string) => !!email && ADMINS.includes(email.toLowerCase());

/** The signed-in account (anyone who got in: invite only, see googleSignIn). Drive calls fail later if it has no Drive connected. */
function admin(req: { auth?: { uid: string; token: Record<string, unknown> } }): string {
  if (!req.auth) throw new HttpsError('unauthenticated', 'Sign in first');
  return req.auth.uid;
}
const emailOf = (req: { auth?: { token: Record<string, unknown> } }) => String(req.auth?.token.email ?? '').toLowerCase();

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Share = Record<string, any>;

const validId = (id: string) => /^[\w-]{1,64}$/.test(id);

async function ownShare(uid: string, shareId: string) {
  if (!validId(shareId)) throw new HttpsError('not-found', 'No such share');
  const snap = await getDoc(shareRef(shareId));
  const s = snap.data() as Share | undefined;
  if (!s || s.ownerUid !== uid) throw new HttpsError('not-found', 'No such share');
  return s;
}

function sameSecret(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
/** The share behind an upload link, if the link is right and on. */
async function linkShare(shareId: string, secret: string) {
  if (!validId(shareId)) throw new HttpsError('not-found', 'The link is wrong or was turned off');
  const s = (await getDoc(shareRef(shareId))).data() as Share | undefined;
  if (!s || !s.enabled || !s.uploadLink || !sameSecret(s.secret, secret)) throw new HttpsError('not-found', 'The link is wrong or was turned off');
  return s;
}

function hashPassword(pw: string): string {
  const salt = randomBytes(16);
  return `${salt.toString('base64url')}.${scryptSync(pw, salt, 32).toString('base64url')}`;
}
function checkPassword(pw: string, stored: string): boolean {
  const [salt, hash] = stored.split('.');
  return sameSecret(scryptSync(pw, Buffer.from(salt!, 'base64url'), 32).toString('base64url'), hash!);
}

const now = () => Timestamp.now();
const newSecret = () => randomBytes(18).toString('base64url');

// ─── sign-in ──────────────────────────────────────────────────────────────────

export const googleSignIn = onCall(api.googleSignIn, opts, async (req) => {
  const redirectUri = req.data.redirectUri ?? 'postmessage';
  if (redirectUri !== 'postmessage' && !ORIGINS.some((o) => redirectUri === `${o}/auth/callback`)) throw new HttpsError('invalid-argument', 'Unknown redirect URI');
  const t = await googleToken({ code: req.data.code, grant_type: 'authorization_code', redirect_uri: redirectUri });
  if (!t.id_token || !t.access_token) throw new HttpsError('invalid-argument', t.error_description ?? t.error ?? 'Google rejected the code');
  const c = idClaims(t.id_token);
  if (c.aud !== deployment.googleClientId || !c.email || c.email_verified === false) throw new HttpsError('invalid-argument', 'ID token is not for this app');
  const email = c.email.toLowerCase();

  // Invite only: the admin, and accounts that something was shared with (or that shared something).
  if (!isAdmin(email) && !(await isInvited(email))) {
    throw new HttpsError('permission-denied', 'Nothing has been shared with this Google account in DriveShare yet. Ask the person sharing to add this email, then sign in again.');
  }

  const scope = t.scope ?? '';
  const full = scope.split(' ').includes(DRIVE_FULL_SCOPE);
  const uid = `google:${c.sub}`;
  await auth.getUser(uid).catch(() => auth.createUser({ uid, email, displayName: c.name, photoURL: c.picture, emailVerified: true }));
  const existing = (await getDoc(userRef(uid))).data() as { driveScope?: string } | undefined;

  let driveConnected: boolean;
  if (t.refresh_token && full) {
    await setDoc(driveDoc(uid), { refreshToken: encrypt(t.refresh_token), scope, updatedAt: serverTimestamp() } as never);
    driveConnected = true;
  } else {
    driveConnected = (await getDoc(driveDoc(uid))).exists();
  }
  // Keep the wider scope we already hold (include_granted_scopes keeps old grants on the token).
  const driveScope = full || existing?.driveScope === 'full' ? 'full' : existing?.driveScope === 'file' ? 'file' : undefined;
  await setDoc(userRef(uid), {
    email, name: c.name ?? email, ...(c.picture ? { photo: c.picture } : {}), ...(driveScope ? { driveScope } : {}),
    lastLogin: serverTimestamp(), ...(existing ? {} : { createdAt: serverTimestamp() }),
  } as never, { merge: true });

  const token = await auth.createCustomToken(uid, {});
  return { token, driveConnected, scope };
});

// ─── My Drive: the browser talks to Drive itself ──────────────────────────────

export const driveAccess = onCall(api.driveAccess, opts, async (req) => {
  // Anyone signed in (invite only), for their own Drive only.
  if (!req.auth) throw new HttpsError('unauthenticated', 'Sign in first');
  const uid = req.auth.uid;
  const a = await accessFor(uid);
  if (!a.scope.split(' ').includes(DRIVE_FULL_SCOPE)) throw new HttpsError('failed-precondition', 'needs-full-drive');
  return { accessToken: a.token, expiresAt: Date.now() + (a.expiresIn - 120) * 1000, email: String(req.auth!.token.email ?? '') };
});

// ─── TV sign-in: show a QR code, approve on the phone ────────────────────────

const TV_MS = 10 * 60 * 1000;
const sha = (s: string) => createHash('sha256').update(s).digest('base64url');
const tvRef = (id: string) => doc(collection(db, tvLogins), id);
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export const tvStart = onCall(api.tvStart, opts, async (req) => {
  const origin = String(req.rawRequest.headers.origin ?? '');
  if (!ORIGINS.includes(origin)) throw new HttpsError('permission-denied', 'TV sign-in starts from the DriveShare site only');
  const ref = doc(collection(db, tvLogins));
  const secret = randomBytes(24).toString('base64url');
  const code = Array.from(randomBytes(4), (b) => CODE_CHARS[b % CODE_CHARS.length]).join('');
  const expiresAt = Date.now() + TV_MS;
  await setDoc(ref, {
    secretHash: sha(secret), code, state: 'waiting',
    ...(req.data.device ? { device: req.data.device.slice(0, 200) } : {}),
    createdAt: now(), expiresAt: Timestamp.fromMillis(expiresAt),
  } as never);
  return { id: ref.id, secret, code, expiresAt };
});

async function tvRequest(id: string, secret: string) {
  if (!validId(id)) return null;
  const t = (await getDoc(tvRef(id))).data() as { secretHash: string; code: string; state: string; device?: string; uid?: string; expiresAt: Timestamp } | undefined;
  if (!t || !sameSecret(t.secretHash, sha(secret))) return null;
  return t;
}

export const tvApprove = onCall(api.tvApprove, opts, async (req) => {
  // A signed-in account approves a TV for itself (the TV gets that account's own session).
  if (!req.auth) throw new HttpsError('unauthenticated', 'Sign in first');
  const uid = req.auth.uid;
  const t = await tvRequest(req.data.id, req.data.secret);
  if (!t || t.state !== 'waiting' || t.expiresAt.toMillis() < Date.now()) throw new HttpsError('not-found', 'The QR code expired or was used; show a new one on the TV');
  await updateDoc(tvRef(req.data.id), { state: 'approved', uid, email: String(req.auth!.token.email ?? '') } as never);
  return { ok: true, code: t.code, ...(t.device ? { device: t.device } : {}) };
});

export const tvClaim = onCall(api.tvClaim, opts, async (req) => {
  const t = await tvRequest(req.data.id, req.data.secret);
  if (!t || t.expiresAt.toMillis() < Date.now()) return { state: 'expired' as const };
  if (t.state !== 'approved' || !t.uid) return { state: t.state as 'waiting' | 'used' };
  let won = false;
  await runTransaction(db, async (tx) => {
    const cur = (await tx.get(tvRef(req.data.id))).data() as { state: string } | undefined;
    if (cur?.state !== 'approved') return;
    tx.update(tvRef(req.data.id), { state: 'used' } as never);
    won = true;
  });
  if (!won) return { state: 'used' as const };
  return { state: 'approved' as const, token: await auth.createCustomToken(t.uid, {}) };
});

// ─── grants: a folder shared inside DriveShare only ──────────────────────────

const grantRef = (id: string) => doc(collection(db, grants), id);
type Grant = { ownerUid: string; ownerEmail: string; ownerName: string; folderId: string; folderName: string; granteeEmail: string; role: 'admin' | 'viewer' };
type Cap = { ownerUid: string; folderId: string; folderName: string; capBytes: number; usedBytes: number; files: number; measuredAt: Timestamp };
const grantOut = (id: string, g: Grant, cap?: Cap) => ({
  id, ownerEmail: g.ownerEmail, ownerName: g.ownerName, folderId: g.folderId, folderName: g.folderName,
  granteeEmail: g.granteeEmail, role: g.role, capBytes: cap?.capBytes ?? 0, usedBytes: cap?.usedBytes ?? 0,
});
const capOut = (c: Cap) => ({ folderId: c.folderId, folderName: c.folderName, capBytes: c.capBytes, usedBytes: c.usedBytes, files: c.files ?? 0, measuredAt: c.measuredAt?.toMillis?.() ?? 0 });
const validEmail = (e: string) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e);

/** Somebody shared something with this email, or this email shared something (invite only sign-in). */
async function isInvited(email: string): Promise<boolean> {
  if (!(await getDocs(query(collection(db, grants), where('granteeEmail', '==', email), limit(1)))).empty) return true;
  return !(await getDocs(query(collection(db, grants), where('ownerEmail', '==', email), limit(1)))).empty;
}

async function loadGrant(id: string): Promise<Grant> {
  if (!validId(id)) throw new HttpsError('not-found', 'No such grant');
  const g = (await getDoc(grantRef(id))).data() as Grant | undefined;
  if (!g) throw new HttpsError('not-found', 'No such grant');
  return g;
}

export const grantsList = onCall(api.grantsList, opts, async (req) => {
  const uid = admin(req);
  const email = emailOf(req);
  const [mine, withMe] = await Promise.all([
    getDocs(query(collection(db, grants), where('ownerUid', '==', uid))),
    email ? getDocs(query(collection(db, grants), where('granteeEmail', '==', email))) : Promise.resolve({ docs: [] as never[] }),
  ]);
  const myCaps = (await getDocs(query(collection(db, caps), where('ownerUid', '==', uid)))).docs.map((d) => d.data() as Cap);
  const capOn = new Map(myCaps.map((c) => [c.folderId, c]));
  // A folder shared with you shows its cap when the cap is on that folder itself.
  const theirs = await Promise.all(withMe.docs.map((d) => getDoc(capRef((d.data() as Grant).folderId)).then((c) => c.data() as Cap | undefined)));
  return {
    byMe: mine.docs.map((d) => grantOut(d.id, d.data() as Grant, capOn.get((d.data() as Grant).folderId))),
    withMe: withMe.docs.map((d, i) => grantOut(d.id, d.data() as Grant, theirs[i])),
    caps: myCaps.map(capOut),
  };
});

export const grantSave = onCall(api.grantSave, opts, async (req) => {
  const uid = admin(req);
  const me = emailOf(req);
  const email = req.data.email.trim().toLowerCase();
  if (!validEmail(email)) throw new HttpsError('invalid-argument', 'That is not an email address');
  if (email === me) throw new HttpsError('invalid-argument', 'That is your own account');
  const a = await accessFor(uid);
  if (!a.scope.split(' ').includes(DRIVE_FULL_SCOPE)) throw new HttpsError('failed-precondition', 'needs-full-drive');
  const d = new Drive(a.token);
  const folder = await d.get(req.data.folderId).catch(() => null);
  if (!folder || folder.mimeType !== FOLDER_MIME || folder.trashed) throw new HttpsError('invalid-argument', 'Not a folder in your Drive');
  const id = createHash('sha256').update(`${uid}\n${folder.id}\n${email}`).digest('base64url').slice(0, 24);
  const ref = grantRef(id);
  const old = (await getDoc(ref)).data() as Grant | undefined;
  const u = (await getDoc(userRef(uid))).data() as { name?: string } | undefined;
  const g: Grant = {
    ownerUid: uid, ownerEmail: me, ownerName: u?.name ?? me, folderId: folder.id, folderName: cleanName(folder.name, 300),
    granteeEmail: email, role: req.data.role,
  };
  await setDoc(ref, { ...g, updatedAt: serverTimestamp(), ...(old ? {} : { createdAt: serverTimestamp() }) } as never, { merge: true });
  return { grant: grantOut(id, g, (await getDoc(capRef(folder.id))).data() as Cap | undefined) };
});

export const grantDelete = onCall(api.grantDelete, opts, async (req) => {
  const uid = admin(req);
  const g = await loadGrant(req.data.grantId);
  if (g.ownerUid !== uid && g.granteeEmail !== emailOf(req)) throw new HttpsError('not-found', 'No such grant');
  await deleteDoc(grantRef(req.data.grantId));
  return { ok: true };
});

// ─── folder caps: a size limit on a folder, for every upload through DriveShare ────────────

const capRef = (folderId: string) => doc(collection(db, caps), folderId);

/** What a folder holds now: every file below it, without the ones deleted in DriveShare. Big trees take minutes. */
async function measure(d: Drive, folderId: string, ms = 480_000): Promise<{ usedBytes: number; files: number }> {
  return d.treeSize(folderId, { deadline: Date.now() + ms });
}

/**
 * An upload of `bytes` into `parentId` (a folder of `ownerUid`'s Drive) is about to start: check every
 * capped folder at or above `parentId` and count the bytes against each, or refuse. Counts are kept
 * fresh by the owner's browser (Recount in the Share dialog) and once a day (purgeDeleted); a walk
 * here would hold the upload for minutes on a big folder.
 */
async function chargeCaps(ownerUid: string, parentId: string, bytes: number): Promise<void> {
  const mine = (await getDocs(query(collection(db, caps), where('ownerUid', '==', ownerUid)))).docs.map((x) => x.data() as Cap);
  if (!mine.length || !bytes) return;
  const capped = new Set(mine.map((c) => c.folderId));
  const d = await driveFor(ownerUid);
  // The folder and its ancestors (Drive files have one parent in My Drive).
  const hit: string[] = [];
  let at: string | undefined = parentId;
  for (let i = 0; at && i < 80; i++) {
    if (capped.has(at)) hit.push(at);
    at = (await d.get(at).catch(() => null))?.parents?.[0];
  }
  if (!hit.length) return;
  const attempt = () => runTransaction(db, async (tx) => {
    const cur = await Promise.all(hit.map((id) => tx.get(capRef(id)).then((x) => x.data() as Cap | undefined)));
    const full = cur.filter((c): c is Cap => !!c && c.usedBytes + bytes > c.capBytes);
    if (full.length) return full;
    for (const c of cur) if (c) tx.update(capRef(c.folderId), { usedBytes: increment(bytes) } as never);
    return [];
  });
  const full = await attempt();
  if (full.length) {
    const c = full[0]!;
    throw new HttpsError('resource-exhausted', `“${c.folderName}” is full: ${formatBytes(c.usedBytes)} of its ${formatBytes(c.capBytes)} size limit is used`);
  }
}

export const capSet = onCall(api.capSet, opts, async (req) => {
  const uid = admin(req);
  const a = await accessFor(uid);
  if (!a.scope.split(' ').includes(DRIVE_FULL_SCOPE)) throw new HttpsError('failed-precondition', 'needs-full-drive');
  const d = new Drive(a.token);
  const folder = await d.get(req.data.folderId).catch(() => null);
  if (!folder || folder.mimeType !== FOLDER_MIME || folder.trashed) throw new HttpsError('invalid-argument', 'Not a folder in your Drive');
  const old = (await getDoc(capRef(folder.id))).data() as Cap | undefined;
  if (old && old.ownerUid !== uid) throw new HttpsError('invalid-argument', 'Not a folder in your Drive');
  // An upload link on this folder has no cap of its own: the folder's size limit is the one.
  const links = await getDocs(query(collection(db, shares), where('ownerUid', '==', uid), where('folderId', '==', folder.id)));
  for (const l of links.docs) await updateDoc(l.ref, { capBytes: NO_CAP, updatedAt: serverTimestamp() } as never);
  if (!req.data.capBytes) { if (old) await deleteDoc(capRef(folder.id)); return {}; }
  // No walk here (a big folder takes minutes): the browser's size index says what it holds, or it
  // stays as it was / 0 until capRecount (or the daily count) measures it.
  const known = req.data.usedBytes !== undefined;
  const m = known ? { usedBytes: req.data.usedBytes!, files: req.data.files ?? 0 } : { usedBytes: old?.usedBytes ?? 0, files: old?.files ?? 0 };
  const c = { ownerUid: uid, folderId: folder.id, folderName: cleanName(folder.name, 300), capBytes: req.data.capBytes, ...m };
  const at = known ? Timestamp.now() : old?.measuredAt ?? Timestamp.fromMillis(0);
  await setDoc(capRef(folder.id), { ...c, measuredAt: at, updatedAt: serverTimestamp() } as never);
  const { ownerUid: _o, ...view } = c;
  return { cap: { ...view, measuredAt: at.toMillis() } };
});

export const capRecount = onCall(api.capRecount, { ...opts, timeoutSeconds: 540, memory: '512MiB' }, async (req) => {
  const uid = admin(req);
  const old = (await getDoc(capRef(req.data.folderId))).data() as Cap | undefined;
  if (!old || old.ownerUid !== uid) throw new HttpsError('not-found', 'That folder has no cap');
  const m = req.data.usedBytes !== undefined
    ? { usedBytes: req.data.usedBytes, files: req.data.files ?? 0 }
    : await measure(await driveFor(uid), old.folderId).catch((e) => {
      throw new HttpsError('deadline-exceeded', `Counting “${old.folderName}” took too long (${(e as Error).message}); the daily count will try again`);
    });
  await updateDoc(capRef(old.folderId), { ...m, measuredAt: serverTimestamp() } as never);
  return { cap: { ...capOut(old), ...m, measuredAt: Date.now() } };
});

/** Your own app (straight to Google, no gateway) asks before each upload into a capped folder. */
export const capCharge = onCall(api.capCharge, { ...opts, timeoutSeconds: 120 }, async (req) => {
  const uid = admin(req);
  await chargeCaps(uid, req.data.parentId, req.data.bytes);
  return { ok: true };
});

/**
 * The gateway's door. Called by the Cloudflare Worker with the person's own Firebase ID token (so
 * req.auth is them) and the gateway key (so a browser cannot call it and get the owner's token).
 * `charge` / `chargeParent`: an upload is about to add that many bytes there; refused when a capped
 * folder at or above it would go over (folder caps, chargeCaps).
 */
export const gatewayGrant = onCall(api.gatewayGrant, opts, async (req) => {
  const want = process.env.GATEWAY_KEY ?? '';
  if (!want || !sameSecret(req.data.key, want)) throw new HttpsError('permission-denied', 'Wrong gateway key');
  const uid = admin(req);
  const email = emailOf(req);
  const g = await loadGrant(req.data.grantId);
  const isOwner = g.ownerUid === uid;
  if (!isOwner && g.granteeEmail !== email) throw new HttpsError('permission-denied', 'This folder is not shared with you');
  const role = isOwner ? 'owner' as const : g.role;
  const charge = req.data.charge ?? 0;
  if (charge > 0) {
    if (role === 'viewer') throw new HttpsError('permission-denied', 'Viewers cannot upload');
    await chargeCaps(g.ownerUid, req.data.chargeParent || g.folderId, charge);
  }
  const capped = !(await getDocs(query(collection(db, caps), where('ownerUid', '==', g.ownerUid), limit(1)))).empty;
  const a = await accessFor(g.ownerUid);
  const u = (await getDoc(userRef(uid))).data() as { name?: string } | undefined;
  return {
    folderId: g.folderId, folderName: g.folderName, role, who: email, whoName: u?.name ?? email,
    capped, accessToken: a.token, expiresAt: Date.now() + (a.expiresIn - 120) * 1000,
  };
});

// ─── shares (owner) ───────────────────────────────────────────────────────────

/** The "DriveShare" folder at the top of the owner's Drive (made on first use). */
async function rootFolder(d: Drive): Promise<string> {
  const found = await d.list(`appProperties has { key='dsRoot' and value='1' } and trashed = false`);
  if (found[0]) return found[0].id;
  return (await d.createFolder(ROOT_FOLDER, undefined, { dsRoot: '1' })).id;
}

/** An upload link without its own cap: the folder's size limit (a folder cap) is what counts. */
const NO_CAP = 2 ** 50;

export const createShare = onCall(api.createShare, opts, async (req) => {
  const uid = admin(req);
  const d = await driveFor(uid);
  const ref = doc(collection(db, shares));
  let folder: { id: string; name: string };
  if (req.data.folderId) {
    const f = await d.get(req.data.folderId).catch(() => null);
    if (!f || f.mimeType !== FOLDER_MIME || f.trashed) throw new HttpsError('invalid-argument', 'Not a folder in your Drive');
    const has = await getDocs(query(collection(db, shares), where('ownerUid', '==', uid), where('folderId', '==', f.id), limit(1)));
    if (!has.empty) return { shareId: has.docs[0]!.id, folderId: f.id };
    folder = f;
  } else {
    if (!req.data.name || !req.data.capBytes) throw new HttpsError('invalid-argument', 'A name and a cap are needed');
    folder = await d.createFolder(cleanName(req.data.name), await rootFolder(d), { dsShare: ref.id });
  }
  const pw = req.data.password?.trim();
  await setDoc(ref, {
    ownerUid: uid,
    ownerEmail: String(req.auth!.token.email).toLowerCase(),
    name: cleanName(req.data.name ?? folder.name),
    folderId: folder.id,
    capBytes: req.data.capBytes ?? NO_CAP,
    maxFileBytes: req.data.maxFileBytes ?? 0,
    usedBytes: 0, reservedBytes: 0, fileCount: 0,
    enabled: true, uploadLink: true, secret: newSecret(),
    ...(pw ? { passwordHash: hashPassword(pw) } : {}),
    publicView: false,
    createdAt: serverTimestamp(), updatedAt: serverTimestamp(),
  } as never);
  return { shareId: ref.id, folderId: folder.id };
});

export const updateShare = onCall(api.updateShare, opts, async (req) => {
  const uid = admin(req);
  const s = await ownShare(uid, req.data.shareId);
  const x = req.data;
  const patch: Record<string, unknown> = { updatedAt: serverTimestamp() };
  const warnings: string[] = [];
  if (x.name !== undefined) patch.name = cleanName(x.name);
  if (x.capBytes !== undefined) patch.capBytes = x.capBytes;
  if (x.maxFileBytes !== undefined) patch.maxFileBytes = x.maxFileBytes;
  if (x.enabled !== undefined) patch.enabled = x.enabled;
  if (x.uploadLink !== undefined) patch.uploadLink = x.uploadLink;
  if (x.rotateSecret) patch.secret = newSecret();
  if (x.password !== undefined) patch.passwordHash = x.password.trim() ? hashPassword(x.password.trim()) : deleteField();

  const needsDrive = x.name !== undefined || x.publicView !== undefined;
  const d = needsDrive ? await driveFor(uid) : null;
  if (x.name !== undefined) await d!.update(s.folderId, { name: cleanName(x.name) }).catch((e) => warnings.push(`Folder not renamed: ${e.message}`));

  if (x.publicView !== undefined && x.publicView !== s.publicView) {
    const perms = await d!.permissions(s.folderId);
    const anyone = perms.find((p) => p.type === 'anyone');
    if (x.publicView && !anyone) await d!.addPermission(s.folderId, { type: 'anyone', role: 'reader', allowFileDiscovery: false });
    if (!x.publicView && anyone) await d!.deletePermission(s.folderId, anyone.id);
    patch.publicView = x.publicView;
  }

  await updateDoc(shareRef(x.shareId), patch as never);
  return { ok: true, warnings };
});

async function deleteAll(c: ReturnType<typeof collection<any>>) {
  for (;;) {
    const snap = await getDocs(query(c as any, limit(400)) as any);
    if (snap.empty) return;
    const b = writeBatch(db);
    for (const d of snap.docs) b.delete(d.ref);
    await b.commit();
  }
}

export const deleteShare = onCall(api.deleteShare, opts, async (req) => {
  const uid = admin(req);
  const s = await ownShare(uid, req.data.shareId);
  if (req.data.trashFolder) await (await driveFor(uid)).update(s.folderId, { trashed: true }).catch(() => {});
  await deleteAll(collection(db, uploads, req.data.shareId) as any);
  await deleteDoc(shareRef(req.data.shareId));
  return { ok: true };
});

/** Release reservations of uploads that never finished. */
async function expireStale(shareId: string): Promise<void> {
  const stale = await getDocs(query(collection(db, uploads, shareId), where('state', '==', 'started'), where('expiresAt', '<', now()), limit(50)));
  for (const u of stale.docs) {
    await runTransaction(db, async (tx) => {
      const cur = (await tx.get(u.ref)).data() as { state: string; size: number } | undefined;
      if (cur?.state !== 'started') return;
      tx.update(u.ref, { state: 'expired' } as never);
      tx.update(shareRef(shareId), { reservedBytes: increment(-cur.size) } as never);
    });
  }
}

export const syncShare = onCall(api.syncShare, opts, async (req) => {
  const uid = admin(req);
  const s = await ownShare(uid, req.data.shareId);
  await expireStale(req.data.shareId);
  const files = await (await driveFor(uid)).walk(s.folderId, { deadline: Date.now() + 50_000 });
  const mine = files.filter((f) => f.owners?.[0]?.emailAddress?.toLowerCase() === s.ownerEmail && !f.mimeType.endsWith('.folder'));
  const usedBytes = mine.reduce((n, f) => n + sizeOf(f), 0);
  const active = await getDocs(query(collection(db, uploads, req.data.shareId), where('state', '==', 'started'), where('expiresAt', '>=', now())));
  const reservedBytes = active.docs.reduce((n, d) => n + (d.data() as { size: number }).size, 0);
  await updateDoc(shareRef(req.data.shareId), { usedBytes, fileCount: mine.length, reservedBytes, lastSync: serverTimestamp() } as never);
  return { usedBytes, fileCount: mine.length, reservedBytes };
});

// ─── upload link (anyone with the link) ───────────────────────────────────────

export const shareInfo = onCall(api.shareInfo, opts, async (req) => {
  const s = await linkShare(req.data.shareId, req.data.secret);
  return {
    name: s.name, ...(await linkUsage(s)), maxFileBytes: s.maxFileBytes,
    needsPassword: !!s.passwordHash, open: true, ...(s.publicView ? { folderUrl: folderUrl(s.folderId) } : {}),
  };
});

/** What the upload page shows: the folder's size limit (capBytes 0 = none) when it has one, else the link's own cap. */
async function linkUsage(s: Share): Promise<{ capBytes: number; usedBytes: number; reservedBytes: number }> {
  const cap = (await getDoc(capRef(s.folderId))).data() as Cap | undefined;
  if (cap) return { capBytes: cap.capBytes, usedBytes: cap.usedBytes, reservedBytes: 0 };
  return s.capBytes >= NO_CAP ? { capBytes: 0, usedBytes: s.usedBytes, reservedBytes: 0 } : { capBytes: s.capBytes, usedBytes: s.usedBytes, reservedBytes: s.reservedBytes };
}

/** Hold room for one file under the cap and open its Drive upload session (owner token, caller's Origin). */
async function startOne(s0: Share, shareId: string, origin: string, d: Drive, f: { name: string; size: number; mime?: string }, by?: string) {
  if (s0.maxFileBytes && f.size > s0.maxFileBytes) throw new HttpsError('out-of-range', 'The file is larger than this link allows');
  // The folder's size limit (and any capped folder above it) counts uploads through the link too.
  await chargeCaps(s0.ownerUid, s0.folderId, f.size);
  const upRef = doc(collection(db, uploads, shareId));
  await runTransaction(db, async (tx) => {
    const s = (await tx.get(shareRef(shareId))).data() as Share | undefined;
    if (!s) throw new HttpsError('not-found', 'The link is wrong or was turned off');
    if (f.size > room(s.capBytes, s.usedBytes, s.reservedBytes)) throw new HttpsError('resource-exhausted', 'Not enough room left under the cap');
    tx.update(shareRef(shareId), { reservedBytes: increment(f.size) } as never);
    tx.set(upRef, {
      name: cleanName(f.name, 500), size: f.size, mime: f.mime || 'application/octet-stream',
      ...(by ? { by } : {}),
      state: 'started', createdAt: now(), expiresAt: Timestamp.fromMillis(Date.now() + RESERVE_MS),
    } as never);
  });
  try {
    const url = await d.startResumable({
      name: cleanName(f.name, 500),
      parents: [s0.folderId],
      ...(f.mime ? { mimeType: f.mime } : {}),
      description: `Uploaded with DriveShare${by ? ` by ${by}` : ''}`,
      appProperties: { dsUpload: upRef.id, dsShare: shareId },
    }, f.size, origin);
    return { uploadId: upRef.id, url };
  } catch (e) {
    await runTransaction(db, async (tx) => {
      tx.update(upRef, { state: 'expired' } as never);
      tx.update(shareRef(shareId), { reservedBytes: increment(-f.size) } as never);
    });
    if (e instanceof HttpsError) throw e;
    throw new HttpsError('unavailable', `Drive did not open the upload: ${(e as Error).message}`);
  }
}

/** The share behind a link, checked for origin and password, before any upload starts. */
async function openLink(req: { rawRequest: { headers: Record<string, unknown> } }, shareId: string, secret: string, password?: string) {
  const origin = String(req.rawRequest.headers.origin ?? '');
  if (!ORIGINS.includes(origin)) throw new HttpsError('permission-denied', 'Uploads start from the DriveShare site only');
  const s0 = await linkShare(shareId, secret);
  if (s0.passwordHash && !checkPassword(password ?? '', s0.passwordHash)) throw new HttpsError('unauthenticated', 'Wrong password');
  await expireStale(shareId);
  return { s0, origin };
}

export const startUpload = onCall(api.startUpload, opts, async (req) => {
  const { s0, origin } = await openLink(req, req.data.shareId, req.data.secret, req.data.password);
  const d = await driveFor(s0.ownerUid);
  return startOne(s0, req.data.shareId, origin, d, req.data, req.data.by?.trim() || undefined);
});

/** Up to 20 files in one call: a folder of photos costs a handful of calls, not two per photo. */
export const startUploads = onCall(api.startUploads, opts, async (req) => {
  const { s0, origin } = await openLink(req, req.data.shareId, req.data.secret, req.data.password);
  const d = await driveFor(s0.ownerUid);
  const by = req.data.by?.trim() || undefined;
  const out: ({ uploadId: string; url: string } | { error: string; code: string })[] = [];
  for (const f of req.data.files) {
    try {
      out.push(await startOne(s0, req.data.shareId, origin, d, f, by));
    } catch (e) {
      out.push({ code: e instanceof HttpsError ? e.code : 'internal', error: (e as Error).message });
    }
  }
  return { uploads: out };
});

/** Count one finished upload against the cap (idempotent). */
async function finishOne(s: Share, shareId: string, d: Drive, uploadId: string, fileId?: string): Promise<boolean> {
  if (!validId(uploadId)) throw new HttpsError('not-found', 'Unknown upload');
  const upRef = doc(collection(db, uploads, shareId), uploadId);
  const up = (await getDoc(upRef)).data() as { state: string; size: number } | undefined;
  if (!up) throw new HttpsError('not-found', 'Unknown upload');
  if (up.state === 'done') return true;
  let file = fileId ? await d.get(fileId).catch(() => null) : null;
  if (!file || file.appProperties?.dsUpload !== uploadId) {
    file = (await d.list(`appProperties has { key='dsUpload' and value='${uploadId.replace(/[^\w-]/g, '')}' } and trashed = false`))[0] ?? null;
  }
  if (!file || !file.parents?.includes(s.folderId)) throw new HttpsError('failed-precondition', 'The upload has not reached Drive');
  const size = sizeOf(file);
  await runTransaction(db, async (tx) => {
    const cur = (await tx.get(upRef)).data() as { state: string; size: number };
    if (cur.state === 'done') return;
    tx.update(shareRef(shareId), {
      usedBytes: increment(size), fileCount: increment(1),
      ...(cur.state === 'started' ? { reservedBytes: increment(-cur.size) } : {}),
    } as never);
    tx.update(upRef, { state: 'done', fileId: file!.id, size, finishedAt: now() } as never);
  });
  return true;
}

export const finishUpload = onCall(api.finishUpload, opts, async (req) => {
  const s = await linkShare(req.data.shareId, req.data.secret);
  await finishOne(s, req.data.shareId, await driveFor(s.ownerUid), req.data.uploadId, req.data.fileId);
  const after = (await getDoc(shareRef(req.data.shareId))).data() as Share;
  return { ok: true, usedBytes: after.usedBytes };
});

export const finishUploads = onCall(api.finishUploads, opts, async (req) => {
  const s = await linkShare(req.data.shareId, req.data.secret);
  const d = await driveFor(s.ownerUid);
  const results: { uploadId: string; ok: boolean; error?: string }[] = [];
  for (const it of req.data.items) {
    try {
      await finishOne(s, req.data.shareId, d, it.uploadId, it.fileId);
      results.push({ uploadId: it.uploadId, ok: true });
    } catch (e) {
      results.push({ uploadId: it.uploadId, ok: false, error: (e as Error).message });
    }
  }
  const after = (await getDoc(shareRef(req.data.shareId))).data() as Share;
  return { results, ...(await linkUsage(after)) };
});

/**
 * Files deleted in DriveShare only get the labels dsDel=1 and dsDelAt=<ms> (the app hides them).
 * Once a day, for every account with Drive connected, the ones older than DELETE_DAYS go to Drive's
 * own bin (where Google keeps them 30 more days). One Drive query per account when nothing is due.
 */
const DELETE_DAYS = 7;
export const purgeDeleted = onSchedule({ schedule: process.env.PURGE_SCHEDULE || 'every day 03:30', timeZone: 'Asia/Kolkata', region: REGION, secrets: SECRETS, timeoutSeconds: 540, memory: '256MiB', cpu: 'gcf_gen1' }, async () => {
  const cutoff = Date.now() - DELETE_DAYS * 86_400_000;
  for (const u of (await getDocs(collection(db, users))).docs) {
    let d: Drive;
    try { d = await driveFor(u.id); } catch { continue; } // Drive not connected
    try {
      const due = (await d.list(`appProperties has { key='dsDel' and value='1' } and trashed = false`))
        .filter((f) => Number(f.appProperties?.dsDelAt || 0) < cutoff);
      let binned = 0, failed = 0;
      for (const f of due) {
        try { await d.update(f.id, { trashed: true }); binned++; } catch (e) { failed++; console.error(`purge ${f.id}:`, e instanceof DriveError ? e.message : e); }
      }
      if (due.length) console.log(`purge ${u.id}: ${binned} moved to Drive's bin, ${failed} failed`);
      // Then count every capped folder of this account again (deletes free room; files may come from outside the app).
      for (const c of (await getDocs(query(collection(db, caps), where('ownerUid', '==', u.id)))).docs) {
        try {
          const m = await measure(d, (c.data() as Cap).folderId, 240_000);
          await updateDoc(c.ref, { ...m, measuredAt: serverTimestamp() } as never);
        } catch (e) { console.error(`count ${c.id}:`, (e as Error).message); }
      }
    } catch (e) {
      console.error(`purge ${u.id}:`, e instanceof DriveError ? e.message : e);
    }
  }
});
