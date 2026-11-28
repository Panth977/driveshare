// The only IceBase setup in the web app.
import { initializeApp } from '@panth977/icebase/app';
import { getAuth } from '@panth977/icebase/auth';
import { getFirestore } from '@panth977/icebase/firestore';
import { callable, getFunctions } from '@panth977/icebase/functions';
import config from '@driveshare/backend/config';
import { api } from '@driveshare/backend/api';

export const app = initializeApp(config, 'prod');
export const auth = getAuth(app);
export const db = getFirestore(app);
const fns = getFunctions(app);

export const googleSignIn = callable(fns, api.googleSignIn);
export const grantsList = callable(fns, api.grantsList);
export const grantSave = callable(fns, api.grantSave);
export const grantDelete = callable(fns, api.grantDelete);
export const capSet = callable(fns, api.capSet);
export const capRecount = callable(fns, api.capRecount);
export const capCharge = callable(fns, api.capCharge);
export const createShare = callable(fns, api.createShare);
export const updateShare = callable(fns, api.updateShare);
export const deleteShare = callable(fns, api.deleteShare);
export const syncShare = callable(fns, api.syncShare);
export const shareInfo = callable(fns, api.shareInfo);
export const startUpload = callable(fns, api.startUpload);
export const finishUpload = callable(fns, api.finishUpload);
export const startUploads = callable(fns, api.startUploads);
export const finishUploads = callable(fns, api.finishUploads);
export const driveAccess = callable(fns, api.driveAccess);
export const tvStart = callable(fns, api.tvStart);
export const tvApprove = callable(fns, api.tvApprove);
export const tvClaim = callable(fns, api.tvClaim);

/**
 * A callable that may run for minutes (the SDK gives up after 70 s): same protocol, plain fetch.
 * For capRecount's server-side count of a big folder.
 */
export async function longCall<T>(name: string, data: unknown): Promise<T> {
  const token = await auth.currentUser?.getIdToken();
  const res = await fetch(`https://${config.functions?.region ?? 'us-central1'}-${config.firebase?.projectId}.cloudfunctions.net/${name}`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify({ data }),
  });
  const j = (await res.json().catch(() => null)) as { result?: T; error?: { message?: string; status?: string } } | null;
  if (!res.ok || !j || j.error || j.result === undefined) throw new Error(j?.error?.message ?? `${name}: HTTP ${res.status}`);
  return j.result;
}

/** A readable message from a callable error. */
export function errorText(e: unknown): string {
  const m = e instanceof Error ? e.message : String(e);
  return m.replace(/^(FirebaseError|IceBaseError):\s*/, '').replace(/\s*\((functions|icebase)\/[\w-]+\)\.?$/, '');
}
export const errorCode = (e: unknown): string => String((e as { code?: string }).code ?? '').replace(/^functions\//, '');
