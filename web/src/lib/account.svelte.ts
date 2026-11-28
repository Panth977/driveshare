import { onAuthStateChanged, signInWithCustomToken, signOut } from '@panth977/icebase/auth';
import type { ScopeLevel } from '@driveshare/backend/shared';
import { auth, errorCode, errorText, googleSignIn } from './icebase.ts';
import { redirectForCode, requestCode, takeRedirectCode, type CodeOptions } from './google.ts';

export interface Account { uid: string; email: string; name: string; photo?: string }

/**
 * The signed-in Google account. Signing in only proves who you are (enough for folders shared with
 * you); connecting your own Drive is a second, optional consent (signIn('full')).
 */
class AccountState {
  user = $state<Account | null>(null);
  known = $state(false);
  busy = $state(false);
  error = $state('');
  /** Your own Drive is connected (known after a sign-in on this screen; My Drive finds out by itself). */
  driveConnected = $state<boolean | null>(null);

  constructor() {
    onAuthStateChanged(auth, async (u) => {
      if (!u) { this.user = null; this.known = true; return; }
      this.user = { uid: u.uid, email: u.email ?? '', name: u.displayName ?? u.email ?? 'You', photo: u.photoURL ?? undefined };
      this.known = true;
    });
    void this.finishRedirect();
  }

  private async exchange(code: string, redirectUri?: string): Promise<{ driveConnected: boolean }> {
    const r = await googleSignIn({ code, ...(redirectUri ? { redirectUri } : {}) });
    await signInWithCustomToken(auth, r.token);
    this.driveConnected = r.driveConnected;
    return r;
  }

  private async finishRedirect(): Promise<void> {
    const r = takeRedirectCode();
    if (!r) return;
    if ('error' in r) { this.error = r.error; return; }
    this.busy = true;
    try {
      await this.exchange(r.code, r.redirectUri);
    } catch (e) {
      this.error = errorText(e);
    } finally {
      this.busy = false;
    }
  }

  /** Sign in ('none'), or connect your Drive ('full'): asks for consent again when Google sent no refresh token. */
  async signIn(level: ScopeLevel): Promise<boolean> {
    this.busy = true;
    this.error = '';
    const o: CodeOptions = { level, ...(this.user?.email ? { hint: this.user.email } : {}) };
    try {
      const r = await this.exchange(await requestCode(o));
      if (level === 'full' && !r.driveConnected) await this.exchange(await requestCode({ ...o, consent: true }));
      return true;
    } catch (e) {
      if ((e as Error).name === 'SignInCancelled') return false;
      if (/popup/i.test(String((e as Error).message))) await redirectForCode(o);
      this.error = errorCode(e) === 'permission-denied' || errorText(e) ? errorText(e) : 'Sign-in failed';
      return false;
    } finally {
      this.busy = false;
    }
  }

  /** Sign in with a session token from the backend (a TV approved from a phone). */
  async signInWithToken(token: string): Promise<void> {
    await signInWithCustomToken(auth, token);
  }

  async signOut(): Promise<void> {
    // Leave nothing of the Drive behind on this screen (a TV is often shared).
    for (const k of ['ds.driveToken', 'ds.recentFolders', 'ds.v.recent', `ds.grants.${this.user?.uid ?? ''}`]) localStorage.removeItem(k);
    await Promise.all(['ds-thumb-v1', 'ds-orig-v1'].map((c) => caches?.delete(c).catch(() => false)));
    for (const db of ['driveshare-index', 'driveshare-cache']) indexedDB.deleteDatabase(db);
    await signOut(auth);
  }
}

export const account = new AccountState();
