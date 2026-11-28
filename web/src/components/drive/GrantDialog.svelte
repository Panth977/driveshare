<script lang="ts">
  // Share a folder of your Drive with Google accounts, inside DriveShare only: nothing changes in
  // Google Drive (no permission, nothing in their "Shared with me"). You send them the link.
  import { formatBytes, parseBytes } from '@driveshare/backend/shared';
  import { onMount } from 'svelte';
  import { grants, roleHint, type GrantView, type Role } from '../../lib/grants.svelte.ts';
  import { errorText } from '../../lib/icebase.ts';
  import { isBack } from '../../lib/tv.svelte.ts';
  let { folder, onclose }: { folder: { id: string; name: string }; onclose: () => void } = $props();

  let email = $state('');
  let role = $state<Role>('viewer');
  let cap = $state('');
  let busy = $state(false);
  let error = $state('');
  let copied = $state('');
  const list = $derived(grants.on(folder.id));
  const link = (g: GrantView) => `${location.origin}/g/${g.id}`;
  const copy = (g: GrantView) => navigator.clipboard.writeText(link(g)).then(() => { copied = g.id; setTimeout(() => (copied = ''), 1500); });

  onMount(() => { void grants.load(true); });

  function capBytes(): number | undefined | null {
    if (role !== 'admin' || !cap.trim()) return role === 'admin' ? 0 : undefined;
    const n = parseBytes(cap);
    return Number.isFinite(n) ? n : null;
  }
  async function add(e: Event) {
    e.preventDefault();
    const c = capBytes();
    if (c === null) { error = 'Cap: write a size like 20 GB, or leave it empty.'; return; }
    busy = true; error = '';
    try {
      const g = await grants.save(folder.id, email, role, c);
      email = ''; cap = '';
      void copy(g);
    } catch (err) { error = errorText(err); } finally { busy = false; }
  }
  async function change(g: GrantView, r: Role) {
    try { await grants.save(folder.id, g.granteeEmail, r); } catch (err) { error = errorText(err); }
  }
  async function setCap(g: GrantView, text: string) {
    const n = text.trim() ? parseBytes(text) : 0;
    if (!Number.isFinite(n)) { error = 'Cap: write a size like 20 GB, or leave it empty.'; return; }
    try { await grants.save(folder.id, g.granteeEmail, g.role, n); } catch (err) { error = errorText(err); }
  }
  async function remove(g: GrantView) {
    try { await grants.remove(g.id); } catch (err) { error = errorText(err); }
  }
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="scrim" data-modal onkeydown={(e) => { if (isBack(e)) { e.preventDefault(); e.stopPropagation(); onclose(); } }} onpointerdown={(e) => { if (e.target === e.currentTarget) onclose(); }}>
  <div class="dialog stack grant">
    <div>
      <h2>Share in DriveShare</h2>
      <p class="muted small ellipsis" style="margin:0.3rem 0 0">{folder.name}</p>
    </div>
    <p class="small muted" style="margin:0">They sign in to DriveShare with that Google account and see this folder under <b>Shared</b>. It never shows up in their Google Drive; they work on it through your account, and uploads use your storage.</p>

    <form class="add" onsubmit={add}>
      <input type="email" required placeholder="name@gmail.com" bind:value={email} aria-label="Google account" />
      <select bind:value={role} aria-label="Role">
        <option value="viewer">Viewer</option>
        <option value="admin">Admin</option>
      </select>
      {#if role === 'admin'}<input class="cap" placeholder="Cap (optional), e.g. 20 GB" bind:value={cap} aria-label="Cap" />{/if}
      <button class="primary" disabled={busy || !email.trim()}>{busy ? 'Sharing…' : 'Share'}</button>
    </form>
    <p class="tiny faint" style="margin:-0.4rem 0 0">{roleHint(role)}.{role === 'admin' ? ' A cap limits how much they can add to your Drive.' : ''}</p>
    {#if error}<p class="error">{error}</p>{/if}

    {#if list.length}
      <div class="people">
        {#each list as g (g.id)}
          <div class="person">
            <div class="grow stack" style="gap:0.1rem; min-width:0">
              <span class="ellipsis">{g.granteeEmail}</span>
              {#if g.role === 'admin'}<span class="tiny faint num">{formatBytes(g.usedBytes)} added{g.capBytes ? ` of ${formatBytes(g.capBytes)}` : ''}</span>{/if}
            </div>
            <select value={g.role} onchange={(e) => change(g, e.currentTarget.value as Role)} aria-label="Role">
              <option value="viewer">Viewer</option>
              <option value="admin">Admin</option>
            </select>
            {#if g.role === 'admin'}<input class="cap small" placeholder="No cap" value={g.capBytes ? formatBytes(g.capBytes) : ''} onchange={(e) => setCap(g, e.currentTarget.value)} aria-label="Cap" />{/if}
            <button class="ghost small" onclick={() => copy(g)} title={link(g)}>{copied === g.id ? 'Copied' : 'Copy link'}</button>
            <button class="ghost small danger" onclick={() => remove(g)}>Remove</button>
          </div>
        {/each}
      </div>
      <p class="tiny faint" style="margin:0">Send them the link (it is copied when you share). Removing someone takes effect within five minutes.</p>
    {/if}
    <div class="row" style="justify-content:flex-end"><button class="ghost" onclick={onclose}>Done</button></div>
  </div>
</div>

<style>
  .grant { width: min(44rem, 100%); }
  .add { display: flex; gap: 0.5rem; flex-wrap: wrap; align-items: center; }
  .add input, .add select, .person select, .person input { width: auto; }
  .add input[type='email'] { flex: 1 1 14rem; min-width: 0; }
  .add .cap { width: 12rem; }
  .people { display: grid; gap: 0.2rem; border: 1px solid var(--line); border-radius: 12px; padding: 0.35rem; }
  .person { display: grid; grid-template-columns: minmax(0, 1fr) auto auto auto auto; align-items: center; gap: 0.5rem; padding: 0.45rem 0.55rem; border-radius: 9px; }
  .person:not(:has(.cap)) { grid-template-columns: minmax(0, 1fr) auto auto auto; }
  .person:hover { background: var(--panel-2); }
  .person .cap { width: 7rem; }
  .person button { white-space: nowrap; }
</style>
