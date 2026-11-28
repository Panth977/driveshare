// The Drive session the Finder, viewer and TV work on: your own Drive ("My Drive": its root, the
// storage quota, whether you still have to connect it), or a folder shared with you inside
// DriveShare (a grant, through the gateway). The URL says which: /drive, /view… is yours,
// /g/<grant>/drive, /g/<grant>/view… is the shared folder (router.nav keeps you in it).
import { untrack } from 'svelte';
import { RestDrive, failText, startMediaWorker, type DriveApi, type Quota } from './gdrive.ts';
import { grants, roleCan, type GrantView } from './grants.svelte.ts';
import { router } from './router.svelte.ts';
import { errorText } from './icebase.ts';
import { sizes } from './sizes.svelte.ts';
import { tv } from './tv.svelte.ts';

export const demoMode = import.meta.env.DEV && new URLSearchParams(location.search).has('demo');

type State = 'off' | 'loading' | 'ready' | 'needs-full' | 'error';

class MyDrive {
  private own = $state<DriveApi | null>(null);
  private ownRoot = $state('');
  private ownState = $state<State>('off');
  /** The shared folder being looked at (null: your own Drive): from the URL, /g/<grant>/…. */
  get grant(): GrantView | null {
    const m = /^\/g\/([\w-]+)/.exec(router.path);
    return m ? grants.byId(m[1]!) ?? null : null;
  }
  private shared = new Map<string, DriveApi>();
  email = $state('');
  quota = $state<Quota>({});
  error = $state('');

  get drive(): DriveApi | null {
    const g = this.grant;
    if (!g) return this.own;
    let d = this.shared.get(g.id);
    if (!d) { d = new RestDrive(g.id); this.shared.set(g.id, d); }
    return d;
  }
  get rootId(): string { return this.grant ? this.grant.folderId : this.ownRoot; }
  /** Name of the top of the space: My Drive, or the shared folder's name. */
  get rootName(): string { return this.grant ? this.grant.folderName : 'My Drive'; }
  get state(): State { return this.grant ? 'ready' : this.ownState; }
  /** URL prefix of the space ('' for your own Drive). */
  get prefix(): string { return this.grant ? `/g/${this.grant.id}` : ''; }
  /** What you may do here (your own Drive: everything). */
  can(action: Parameters<typeof roleCan>[1]): boolean { return !this.grant || roleCan(this.grant.role, action); }

  /** Called from effects: reads nothing reactively (else a state change would call it again, in a loop). */
  start(): Promise<void> { return untrack(() => this.open()); }

  private async open(): Promise<void> {
    if (this.grant) { void startMediaWorker(); return; }
    // needs-full stays until you connect your Drive (reset() then start() tries again).
    if (this.ownState === 'loading' || this.ownState === 'ready' || this.ownState === 'needs-full') return;
    this.ownState = 'loading';
    this.error = '';
    try {
      const d: DriveApi = demoMode ? new (await import('./demo.ts')).DemoDrive() : new RestDrive();
      await startMediaWorker();
      await d.token();
      const [about, root] = await Promise.all([d.about(), d.get('root')]);
      this.own = d;
      this.email = about.email;
      this.quota = about.quota;
      this.ownRoot = root.id;
      this.ownState = 'ready';
      // Folder sizes need a listing of the whole Drive: worth it on a computer, too heavy for a TV's
      // CPU (the TV layout shows folders without sizes).
      if (!tv.on) void sizes.start(d, about.email);
    } catch (e) {
      const t = errorText(e);
      if (/needs-full-drive|drive-not-connected/.test(t)) { this.ownState = 'needs-full'; return; }
      this.ownState = 'error';
      this.error = failText(e);
    }
  }

  async refreshQuota() {
    if (this.own && !this.grant) this.quota = (await this.own.about().catch(() => ({ quota: this.quota }))).quota;
  }

  reset() { this.ownState = 'off'; }
}

export const mydrive = new MyDrive();

// Dev-only load test: window.__dsStress(files, { latency, rateLimit }) syncs a synthetic folder into
// an in-memory Drive (twice in a row shows the "already in Drive" path).
if (demoMode) {
  (window as unknown as Record<string, unknown>).__dsStress = async (files: number, o: { latency?: number; rateLimit?: number; again?: boolean } = {}) => {
    const [{ StressDrive, synthDir }, { transfers }] = await Promise.all([import('./stress.ts'), import('./transfer.svelte.ts')]);
    const w = window as unknown as { __dsStressDrive?: InstanceType<typeof StressDrive> };
    const d = o.again && w.__dsStressDrive ? w.__dsStressDrive : (w.__dsStressDrive = new StressDrive(o.latency ?? 3, o.rateLimit ?? 0));
    d.latency = o.latency ?? d.latency; d.rateLimit = o.rateLimit ?? 0;
    transfers.sync(d, 'root', 'Stress Drive', synthDir(files));
  };
}
