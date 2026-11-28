// One-off (ORCH-85): linked accounts → grants. For every share with linkedEmails:
//   1. stop if a linked account still owns files inside the owner's folders (the old sweep has not moved them);
//   2. write an admin grant per email on the share's folder (no cap);
//   3. remove the Drive permission the old app gave that email on the folder (it leaves their Google Drive);
//   4. drop the linked-account fields from the share.
// Needs gcloud (signed in, with access to the project's Firestore and secrets). Dry run unless --apply.
import { execFileSync } from 'node:child_process';
import { createDecipheriv, createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const src = readFileSync(join(root, 'deployment.ts'), 'utf8');
const projectId = /projectId: '([^']+)'/.exec(src)[1];
const clientId = /googleClientId: '([^']+)'/.exec(src)[1];
const apply = process.argv.includes('--apply');
const gcloud = (...a) => execFileSync('gcloud', a, { encoding: 'utf8' }).trim();
const gtoken = gcloud('auth', 'print-access-token');
const secret = (name) => gcloud('secrets', 'versions', 'access', 'latest', `--secret=${name}`, `--project=${projectId}`);
const FS = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents`;

async function fs(method, path, body) {
  const res = await fetch(`${FS}${path}`, { method, headers: { authorization: `Bearer ${gtoken}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${JSON.stringify(j).slice(0, 300)}`);
  return j;
}
const val = (v) => (v == null ? null : 'stringValue' in v ? v.stringValue : 'integerValue' in v ? Number(v.integerValue) : 'arrayValue' in v ? (v.arrayValue.values ?? []).map(val) : 'booleanValue' in v ? v.booleanValue : 'timestampValue' in v ? v.timestampValue : null);
const plain = (doc) => Object.fromEntries(Object.entries(doc.fields ?? {}).map(([k, v]) => [k, val(v)]));

const key = Buffer.from(secret('TOKEN_KEY'), 'base64');
const clientSecret = secret('GOOGLE_CLIENT_SECRET');
function decrypt(blob) {
  const [iv, tag, body] = blob.split('.').map((s) => Buffer.from(s, 'base64url'));
  const d = createDecipheriv('aes-256-gcm', key, iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(body), d.final()]).toString('utf8');
}
async function driveToken(uid) {
  const doc = plain(await fs('GET', `/users/${encodeURIComponent(uid)}/private/drive`));
  const res = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, refresh_token: decrypt(doc.refreshToken), grant_type: 'refresh_token' }) });
  const t = await res.json();
  if (!t.access_token) throw new Error(`token for ${uid}: ${t.error}`);
  return t.access_token;
}
async function drive(token, method, url, body) {
  const res = await fetch(`https://www.googleapis.com/drive/v3${url}`, { method, headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  if (res.status === 204) return {};
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Drive ${method} ${url}: ${res.status} ${j.error?.message}`);
  return j;
}

const shares = (await fs('GET', '/shares?pageSize=300')).documents ?? [];
let problems = 0;
for (const d of shares) {
  const id = d.name.split('/').pop();
  const s = plain(d);
  const emails = s.linkedEmails ?? [];
  if (!emails.length) continue;
  console.log(`share ${id} “${s.name}” (folder ${s.folderId}): ${emails.join(', ')}`);
  const token = await driveToken(s.ownerUid);
  const owner = plain(await fs('GET', `/users/${encodeURIComponent(s.ownerUid)}`));
  for (const email of emails) {
    // Files of theirs the owner sees inside some folder of the owner (a share): the sweep's leftovers.
    // (Files they shared one by one have no parent the owner can see; those are not in a share.)
    const all = await drive(token, 'GET', `/files?q=${encodeURIComponent(`'${email}' in owners and trashed = false`)}&pageSize=1000&fields=files(id,name,parents)`);
    const left = { files: (all.files ?? []).filter((f) => f.parents?.length) };
    if (left.files.length) {
      problems++;
      console.log(`  ✗ ${email} still owns ${left.files.length}+ files the owner can see (e.g. ${left.files.slice(0, 3).map((f) => f.name).join(', ')}): not migrated`);
      continue;
    }
    const gid = createHash('sha256').update(`${s.ownerUid}\n${s.folderId}\n${email}`).digest('base64url').slice(0, 24);
    const now = new Date().toISOString();
    const grant = {
      ownerUid: { stringValue: s.ownerUid }, ownerEmail: { stringValue: s.ownerEmail }, ownerName: { stringValue: owner.name ?? s.ownerEmail },
      folderId: { stringValue: s.folderId }, folderName: { stringValue: s.name }, granteeEmail: { stringValue: email },
      role: { stringValue: 'admin' }, capBytes: { integerValue: '0' }, usedBytes: { integerValue: '0' },
      createdAt: { timestampValue: now }, updatedAt: { timestampValue: now },
    };
    const perms = (await drive(token, 'GET', `/files/${s.folderId}/permissions?fields=permissions(id,type,role,emailAddress)`)).permissions ?? [];
    const p = perms.find((x) => x.type === 'user' && x.emailAddress?.toLowerCase() === email && x.role !== 'owner');
    console.log(`  → grant ${gid} (admin) for ${email}; Drive permission ${p ? `${p.role} ${p.id} removed` : 'none found'}`);
    if (apply) {
      await fs('PATCH', `/grants/${gid}`, { fields: grant });
      if (p) await drive(token, 'DELETE', `/files/${s.folderId}/permissions/${p.id}`);
    }
  }
  const drop = ['linkedEmails', 'linked', 'lastSweep', 'lastError', 'sweepLeft'];
  console.log(`  → share fields removed: ${drop.join(', ')}`);
  if (apply && !problems) await fs('PATCH', `/shares/${id}?${drop.map((f) => `updateMask.fieldPaths=${f}`).join('&')}`, { fields: {} });
}
console.log(apply ? (problems ? `done with ${problems} problem(s)` : 'done') : 'dry run (add --apply)');
