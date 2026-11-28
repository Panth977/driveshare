// Folders shared inside DriveShare (grants): the ones shared with you, and the ones you shared.
// One function call per session (kept in localStorage, so the Shared tab shows at once).
import { account } from './account.svelte.ts';
import { grantDelete, grantRecount, grantSave, grantsList } from './icebase.ts';

export type Role = 'admin' | 'viewer';
export interface GrantView {
  id: string; ownerEmail: string; ownerName: string; folderId: string; folderName: string;
  granteeEmail: string; role: Role; capBytes: number; usedBytes: number;
}

class Grants {
  withMe = $state<GrantView[] | null>(null);
  byMe = $state<GrantView[] | null>(null);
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
        const c = JSON.parse(localStorage.getItem(this.key) ?? 'null') as { withMe: GrantView[]; byMe: GrantView[] } | null;
        if (c) { this.withMe = c.withMe; this.byMe = c.byMe; }
      } catch { /* none */ }
    }
    this.loadedFor = u.uid;
    this.pending = grantsList({}).then((r) => {
      this.withMe = r.withMe;
      this.byMe = r.byMe;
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

  async save(folderId: string, email: string, role: Role, capBytes?: number): Promise<GrantView> {
    const r = await grantSave({ folderId, email, role, ...(capBytes !== undefined ? { capBytes } : {}) });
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

  async recount(id: string): Promise<void> {
    const r = await grantRecount({ grantId: id });
    this.byMe = this.byMe?.map((g) => (g.id === id ? { ...g, usedBytes: r.usedBytes } : g)) ?? null;
  }
}

export const grants = new Grants();

/** What each role may do (D6: viewers may also star and comment; nobody but the owner shares further). */
export function roleCan(role: Role | 'owner', action: 'comment' | 'share' | 'edit' | 'bin' | 'upload' | 'move'): boolean {
  if (role === 'owner') return true;
  if (action === 'share') return false;
  if (role === 'admin') return true;
  return action === 'comment' || action === 'edit';
}
export const roleLabel = (r: Role) => (r === 'admin' ? 'Admin' : 'Viewer');
export const roleHint = (r: Role) => (r === 'admin' ? 'View, upload, rename, move, delete' : 'View, download, rename, rotate, star, comment');
