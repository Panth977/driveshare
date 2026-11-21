// Keeping an open page up to date. The TV app opens the site once and keeps it for days, so a new
// release never reaches it by itself. This checks /version.json now and then (every 10 minutes and
// whenever the screen comes back), and when a newer build is out:
// - the next move to another page loads it fully (you land where you were going, on the new version);
// - refresh() reloads right here, on the same page, skipping every cache of the app itself (photos
//   and video cached for viewing are kept).
import { router } from './router.svelte.ts';

const BUILD = import.meta.env.VITE_BUILD as string | undefined;

class Updates {
  available = $state(false);
  private last = 0;

  start(): void {
    if (!BUILD || import.meta.env.DEV) return;
    void this.check();
    setInterval(() => void this.check(), 10 * 60_000);
    addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') void this.check(); });
    addEventListener('focus', () => void this.check());
  }

  async check(): Promise<boolean> {
    if (!BUILD || Date.now() - this.last < 30_000) return this.available;
    this.last = Date.now();
    try {
      const r = await fetch(`/version.json?t=${Date.now()}`, { cache: 'no-store' });
      const v = ((await r.json()) as { build?: string }).build;
      if (v && v !== BUILD) { this.available = true; router.stale = true; }
    } catch { /* offline: try again later */ }
    return this.available;
  }

  /** Load `to` (default: this page) fresh from the server, keeping the place. */
  refresh(to = location.pathname + location.search): void {
    const u = new URL(to, location.origin);
    u.searchParams.set('_v', Date.now().toString(36)); // a new address: no cached copy of the page
    void navigator.serviceWorker?.getRegistrations().then((rs) => Promise.all(rs.map((r) => r.update().catch(() => {})))).catch(() => {})
      .finally(() => location.replace(u.toString()));
    setTimeout(() => location.replace(u.toString()), 1500);
  }
}
export const updates = new Updates();

// After a refresh: take the cache-buster back out of the address.
{
  const u = new URL(location.href);
  if (u.searchParams.has('_v')) { u.searchParams.delete('_v'); history.replaceState(history.state, '', u.pathname + u.search + u.hash); }
}
