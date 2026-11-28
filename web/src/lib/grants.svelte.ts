// Folders shared inside DriveShare (grants): the ones shared with you, and the ones you shared.
// One function call per session (kept in localStorage, so the Shared tab shows at once).
import { account } from './account.svelte.ts';
import { capCharge, capRecount, capSet, errorCode, errorText, grantDelete, grantSave, grantsList, longCall } from './icebase.ts';
import { sizes } from './sizes.svelte.ts';
import { DriveFail, type DriveApi } from './gdrive.ts';

export type Role = 'admin' | 'viewer';
export interface GrantView {
  id: string; ownerEmail: string; ownerName: string; folderId: string; folderName: string;
  granteeEmail: string; role: Role;
  /** The folder's size limit (0 = none). */
  capBytes: number; usedBytes: number;
}
/** A size limit on one of your folders. */
export interface CapView { folderId: string; folderName: string; capBytes: number; usedBytes: number; files: number; measuredAt: number }

class Grants {
  withMe = $state<GrantView[] | null>(null);
  byMe = $state<GrantView[] | null>(null);
  /** Your folders with a size limit. */
  caps = $state<CapView[] | null>(null);
  error = $state('');
  private loadedFor = '';
  private pending: Promise<void> | null = null;

  private get key() { return `ds.grants.${account.user?.uid ?? ''}`; }

  load(force = false): Promise<void> {
    const u = account.user;
    if (!u) return Promise.resolve();
    if (!force && this.loadedFor === u.uid) return this.pending ?? Promise.resolve();
    if (this.loadedFor !== u.uid) {
      try {
        const c = JSON.parse(localStorage.getItem(this.key) ?? 'null') as { withMe: GrantView[]; byMe: GrantView[]; caps?: CapView[] } | null;
        if (c) { this.withMe = c.withMe; this.byMe = c.byMe; this.caps = c.caps ?? []; }
      } catch { /* none */ }
    }
    this.loadedFor = u.uid;
    this.pending = grantsList({}).then((r) => {
      this.withMe = r.withMe;
      this.byMe = r.byMe;
      this.caps = r.caps;
      this.error = '';
      localStorage.setItem(this.key, JSON.stringify(r));
    }, (e) => { this.error = (e as Error).message; }).finally(() => { this.pending = null; });
    return this.pending;
  }

  byId(id: string): GrantView | undefined {
    return this.withMe?.find((g) => g.id === id) ?? this.byMe?.find((g) => g.id === id);
  }

  /** Grants you made on one folder. */
  on(folderId: string): GrantView[] {
    return (this.byMe ?? []).filter((g) => g.folderId === folderId);
  }

  capOf(folderId: string): CapView | undefined { return this.caps?.find((c) => c.folderId === folderId); }

  /**
   * Set (or with 0, remove) a folder's size limit. What the folder holds comes from this browser's
   * size index (instant); without one, `counted` is false and recountCap() should count it.
   */
  async setCap(folderId: string, capBytes: number): Promise<{ counted: boolean }> {
    const known = indexed(folderId);
    const r = await capSet({ folderId, capBytes, ...(known ?? {}) });
    this.caps = [...(this.caps ?? []).filter((c) => c.folderId !== folderId), ...(r.cap ? [r.cap] : [])];
    limitCache.clear();
    void this.load(true);
    return { counted: !!known };
  }

  /** Count what a limited folder holds: from the size index, else on the server (a minute or two for 100k files). */
  async recountCap(folderId: string): Promise<void> {
    const known = indexed(folderId);
    const r = known ? await capRecount({ folderId, ...known }) : await longCall<{ cap: CapView }>('capRecount', { folderId });
    this.caps = (this.caps ?? []).map((c) => (c.folderId === folderId ? r.cap : c));
  }

  async save(folderId: string, email: string, role: Role): Promise<GrantView> {
    const r = await grantSave({ folderId, email, role });
    this.byMe = [...(this.byMe ?? []).filter((g) => g.id !== r.grant.id), r.grant];
    void this.load(true);
    return r.grant;
  }

  async remove(id: string): Promise<void> {
    await grantDelete({ grantId: id });
    this.byMe = this.byMe?.filter((g) => g.id !== id) ?? null;
    this.withMe = this.withMe?.filter((g) => g.id !== id) ?? null;
    void this.load(true);
  }

}

export const grants = new Grants();

/** What this browser's size index (My Drive's folder sizes) says a folder holds, when it is built. */
function indexed(folderId: string): { usedBytes: number; files: number } | null {
  if (sizes.state !== 'ready' && sizes.state !== 'updating') return null;
  const t = sizes.of(folderId);
  return t && sizes.count ? { usedBytes: Math.round(t.bytes), files: t.files } : null;
}

/** folder id → is it a limited folder or inside one (your own Drive)? Walked once per folder. */
const limitCache = new Map<string, Promise<boolean>>();
function underLimit(drive: DriveApi, folderId: string): Promise<boolean> {
  const capped = new Set((grants.caps ?? []).map((c) => c.folderId));
  if (!capped.size) return Promise.resolve(false);
  let p = limitCache.get(folderId);
  if (!p) {
    p = (async () => {
      let at: string | undefined = folderId;
      for (let i = 0; at && i < 80; i++) {
        if (capped.has(at)) return true;
        const known = limitCache.get(at);
        if (known && at !== folderId) return known;
        at = (await drive.get(at).catch(() => null))?.parents?.[0];
      }
      return false;
    })();
    limitCache.set(folderId, p);
  }
  return p;
}

/**
 * Your own app is about to put `bytes` into `folderId`: when that folder has a size limit (or is
 * inside one), ask the backend, which counts it or refuses (DriveFail reason 'folderFull').
 * Shared folders (through the gateway) and the demo need nothing here.
 */
export async function checkLimit(drive: DriveApi, folderId: string, bytes: number): Promise<void> {
  if (drive.demo || (drive as { grant?: string }).grant || !bytes) return;
  if (!(await underLimit(drive, folderId))) return;
  try {
    await capCharge({ parentId: folderId, bytes });
  } catch (e) {
    if (errorCode(e) === 'resource-exhausted') throw new DriveFail(403, errorText(e), 'folderFull');
    throw e;
  }
}

/** What each role may do (D6: viewers may also star and comment; nobody but the owner shares further). */
export function roleCan(role: Role | 'owner', action: 'comment' | 'share' | 'edit' | 'bin' | 'upload' | 'move'): boolean {
  if (role === 'owner') return true;
  if (action === 'share') return false;
  if (role === 'admin') return true;
  return action === 'comment' || action === 'edit';
}
export const roleLabel = (r: Role) => (r === 'admin' ? 'Admin' : 'Viewer');
export const roleHint = (r: Role) => (r === 'admin' ? 'View, upload, rename, move, delete' : 'View, download, rename, rotate, star, comment');
