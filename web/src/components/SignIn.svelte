<script lang="ts">
  import type { ScopeLevel } from '@driveshare/backend/shared';
  import { account } from '../lib/account.svelte.ts';
  import { tv, inTvApp } from '../lib/tv.svelte.ts';
  import TvLogin from './TvLogin.svelte';
  let { level, title, children, qr = false }: { level: ScopeLevel; title: string; children?: import('svelte').Snippet; qr?: boolean } = $props();
  // On a TV the phone is the easy way in; elsewhere Google first, the QR code one click away.
  let showQr = $state(tv.on);
</script>

<div class="center">
  <div class="signin" class:wide={qr && showQr}>
    <div class="glow"></div>
    <div class="head">
      <img src="/icon.svg" alt="" class="logo" />
      <h1>{title}</h1>
      {@render children?.()}
    </div>
    {#if qr && showQr}
      <TvLogin />
      {#if !inTvApp}<div class="or"><span>or</span></div>{/if}
      <div class="row" style="justify-content:center" class:hidden={inTvApp}>
        <button class="big" disabled={account.busy} onclick={() => account.signIn(level)}><img src="/google.svg" alt="" class="g" />{account.busy ? 'Signing in…' : 'Sign in with Google on this screen'}</button>
        {#if !tv.on}<button class="ghost" onclick={() => (showQr = false)}>Hide QR code</button>{/if}
      </div>
    {:else}
      <div class="stack" style="justify-items:center">
        <button class="big gbtn" disabled={account.busy} onclick={() => account.signIn(level)}><img src="/google.svg" alt="" class="g" />{account.busy ? 'Signing in…' : 'Sign in with Google'}</button>
        {#if qr}<button class="ghost" onclick={() => (showQr = true)}>On a TV? Sign in with your phone</button>{/if}
      </div>
    {/if}
    {#if account.error}<p class="error" style="text-align:center">{account.error}</p>{/if}
  </div>
</div>

<style>
  .signin { position: relative; width: min(30rem, 100%); padding: 2.4rem 2rem; border-radius: 22px; background: linear-gradient(180deg, var(--panel-2), var(--panel)); border: 1px solid var(--line-2); box-shadow: 0 40px 120px -40px rgb(0 0 0 / 0.9); display: grid; gap: 1.6rem; overflow: hidden; }
  .signin.wide { width: min(50rem, 100%); gap: 1.2rem; padding: 2rem; }
  .signin.wide .head :global(p.muted) { display: none; }
  .signin.wide .logo { width: 2.6rem; height: 2.6rem; }
  .glow { position: absolute; inset: -40% -20% auto; height: 70%; background: radial-gradient(closest-side, rgb(124 156 255 / 0.18), transparent); pointer-events: none; }
  .head { position: relative; text-align: center; display: grid; gap: 0.5rem; justify-items: center; }
  .head :global(p) { margin: 0; }
  .logo { width: 3.4rem; height: 3.4rem; }
  .big { padding: 0.8rem 1.3rem; font-size: 1rem; border-radius: 12px; }
  .gbtn { background: #fff; color: #1f1f1f; border-color: #fff; }
  .gbtn:hover { background: #e8ecf5; border-color: #e8ecf5; }
  .g { width: 1.1rem; height: 1.1rem; }
  .hidden { display: none !important; }
  .or { display: flex; align-items: center; gap: 0.8rem; color: var(--faint); font-size: 0.8rem; }
  .or::before, .or::after { content: ''; flex: 1; border-top: 1px solid var(--line); }
</style>
