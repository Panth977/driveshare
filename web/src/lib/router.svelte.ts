// A tiny history router: the path is state; nav() pushes and every view re-reads it.
class Router {
  path = $state(location.pathname);
  search = $state(location.search);
  constructor() {
    addEventListener('popstate', () => { this.path = location.pathname; this.search = location.search; });
  }
  /** Set by lib/update: a newer build is out, so the next page change loads it fully. */
  stale = false;
  /**
   * Go to `to`. Inside a shared folder (/g/<grant>/…), /drive… and /view… stay inside it, so the
   * Finder, viewer and TV need not know which space they are in. `raw`: take the path as it is.
   */
  nav(to: string, replace = false, raw = false) {
    const space = /^\/g\/[\w-]+/.exec(this.path)?.[0];
    if (!raw && space && /^\/(drive|view)(\/|\?|$)/.test(to)) to = space + to;
    if (to === location.pathname + location.search) return;
    if (this.stale) { const u = new URL(to, location.origin); u.searchParams.set('_v', Date.now().toString(36)); location[replace ? 'replace' : 'assign'](u.toString()); return; }
    history[replace ? 'replaceState' : 'pushState'](null, '', to);
    const u = new URL(to, location.origin);
    this.path = u.pathname;
    this.search = u.search;
  }
}
export const router = new Router();
export const nav = (to: string, replace = false, raw = false) => router.nav(to, replace, raw);
