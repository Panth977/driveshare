<script lang="ts">
  // One folder of yours, two things: who it is shared with (inside DriveShare only: nothing changes
  // in Google Drive), and how big it may grow (a size limit: uploads through DriveShare stop there).
  // Plus, optionally, an upload link for people without an account.
  import { formatBytes, parseBytes } from '@driveshare/backend/shared';
  import { onMount } from 'svelte';
  import { account } from '../../lib/account.svelte.ts';
  import { grants, roleHint, type GrantView, type Role } from '../../lib/grants.svelte.ts';
  import { createShare, errorText, updateShare } from '../../lib/icebase.ts';
  import { uploadUrl, watchShares, type ShareView } from '../../lib/shares.svelte.ts';
  import { isBack } from '../../lib/tv.svelte.ts';
  import Usage from '../Usage.svelte';
  let { folder, onclose }: { folder: { id: string; name: string }; onclose: () => void } = $props();

  let email = $state('');
  let role = $state<Role>('viewer');
  let busy = $state('');
  let error = $state('');
  let copied = $state('');
  const people = $derived(grants.on(folder.id));
  const cap = $derived(grants.capOf(folder.id));
  let limit = $state('');
  let link = $state<ShareView | null>(null);
  const personLink = (g: GrantView) => `${location.origin}/g/${g.id}`;
  const copy = (key: string, text: string) => navigator.clipboard.writeText(text).then(() => { copied = key; setTimeout(() => (copied = ''), 1500); });

  onMount(() => {
    void grants.load(true).then(() => { limit = cap ? formatBytes(cap.capBytes) : ''; });
    limit = cap ? formatBytes(cap.capBytes) : '';
    const u = account.user;
    return u ? watchShares(u.uid, (l) => (link = l.find((s) => s.folderId === folder.id) ?? null), () => {}) : undefined;
  });

  async function run(what: string, fn: () => Promise<unknown>) {
    busy = what; error = '';
    try { await fn(); } catch (e) { error = errorText(e); } finally { busy = ''; }
  }
  function saveLimit(e: Event) {
    e.preventDefault();
    const n = limit.trim() ? parseBytes(limit) : 0;
    if (!Number.isFinite(n) || n < 0) { error = 'Write the limit like 200 GB or 2 TB, or leave it empty for none.'; return; }
    void run('limit', async () => {
      const r = await grants.setCap(folder.id, n);
      limit = n ? formatBytes(n) : '';
      // No size index in this browser yet: count it on the server (a minute or two for a big folder).
      if (n && !r.counted) void run('recount', () => grants.recountCap(folder.id));
    });
  }
  function add(e: Event) {
    e.preventDefault();
    void run('add', async () => { const g = await grants.save(folder.id, email, role); email = ''; void copy(g.id, personLink(g)); });
  }
  const linkOn = $derived(!!link && link.enabled && link.uploadLink);
  function toggleLink() {
    void run('link', async () => {
      if (!link) await createShare({ folderId: folder.id });
      else await updateShare({ shareId: link.id, uploadLink: !linkOn, ...(link.enabled ? {} : { enabled: true }) });
    });
  }
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="scrim" data-modal onkeydown={(e) => { if (isBack(e)) { e.preventDefault(); e.stopPropagation(); onclose(); } }} onpointerdown={(e) => { if (e.target === e.currentTarget) onclose(); }}>
  <div class="dialog stack grant">
    <div>
      <h2>Share “{folder.name}”</h2>
      <p class="muted small" style="margin:0.3rem 0 0">Only inside DriveShare: nothing changes in Google Drive, and it never shows up in their Drive. Everything stays in your storage.</p>
    </div>

    <section class="stack" style="gap:0.5rem">
      <h3>Size limit</h3>
      <form class="row-form" onsubmit={saveLimit}>
        <input class="limit" placeholder="No limit (e.g. 200 GB)" bind:value={limit} aria-label="Size limit" />
        <button disabled={!!busy}>{busy === 'limit' ? 'Saving…' : 'Save'}</button>
        {#if cap}<button type="button" class="ghost small" disabled={!!busy} onclick={() => run('recount', () => grants.recountCap(folder.id))}>{busy === 'recount' ? 'Counting… (big folders: a minute or two)' : 'Recount'}</button>{/if}
      </form>
      {#if cap}
        <Usage cap={cap.capBytes} used={cap.usedBytes} />
        <p class="tiny faint" style="margin:0">When it is full, nobody can upload more into this folder from DriveShare (you, the people below, the upload link).</p>
      {/if}
    </section>

    <section class="stack" style="gap:0.5rem">
      <h3>People</h3>
      <form class="row-form" onsubmit={add}>
        <input type="email" class="grow" required placeholder="name@gmail.com" bind:value={email} aria-label="Google account" />
        <select bind:value={role} aria-label="Role"><option value="viewer">Viewer</option><option value="admin">Admin</option></select>
        <button class="primary" disabled={!!busy || !email.trim()}>{busy === 'add' ? 'Sharing…' : 'Share'}</button>
      </form>
      <p class="tiny faint" style="margin:0">{role === 'admin' ? 'Admin' : 'Viewer'}: {roleHint(role)}. Send them the link (copied when you share).</p>
      {#if people.length}
        <div class="people">
          {#each people as g (g.id)}
            <div class="person">
              <span class="ellipsis">{g.granteeEmail}</span>
              <select value={g.role} onchange={(e) => run('role', () => grants.save(folder.id, g.granteeEmail, e.currentTarget.value as Role))} aria-label="Role">
                <option value="viewer">Viewer</option><option value="admin">Admin</option>
              </select>
              <button class="ghost small" onclick={() => copy(g.id, personLink(g))} title={personLink(g)}>{copied === g.id ? 'Copied' : 'Copy link'}</button>
              <button class="ghost small danger" onclick={() => run('remove', () => grants.remove(g.id))}>Remove</button>
            </div>
          {/each}
        </div>
      {/if}
    </section>

    <section class="stack" style="gap:0.5rem">
      <div class="row spread">
        <h3>Upload link <span class="tiny faint" style="font-weight:400">· anyone with it can upload, no account</span></h3>
        <button class="small" class:primary={!linkOn} disabled={!!busy} onclick={toggleLink}>{busy === 'link' ? '…' : linkOn ? 'Turn off' : 'Turn on'}</button>
      </div>
      {#if link && linkOn}
        <div class="row-form">
          <input class="mono grow" readonly value={uploadUrl(link)} onfocus={(e) => e.currentTarget.select()} />
          <button class="small" onclick={() => copy('link', uploadUrl(link!))}>{copied === 'link' ? 'Copied' : 'Copy'}</button>
        </div>
      {/if}
    </section>

    {#if error}<p class="error">{error}</p>{/if}
    <div class="row" style="justify-content:flex-end"><button class="ghost" onclick={onclose}>Done</button></div>
  </div>
</div>

<style>
  .grant { width: min(42rem, 100%); gap: 1.2rem; }
  h3 { margin: 0; font-size: 0.95rem; }
  .row-form { display: flex; gap: 0.5rem; align-items: center; flex-wrap: wrap; }
  .row-form input, .row-form select, .person select { width: auto; }
  .row-form .grow { flex: 1 1 14rem; min-width: 0; }
  .limit { width: 14rem; }
  .people { display: grid; gap: 0.2rem; border: 1px solid var(--line); border-radius: 12px; padding: 0.35rem; }
  .person { display: grid; grid-template-columns: minmax(0, 1fr) auto auto auto; align-items: center; gap: 0.5rem; padding: 0.45rem 0.55rem; border-radius: 9px; }
  .person:hover { background: var(--panel-2); }
  .person button { white-space: nowrap; }
</style>
