<script lang="ts">
  import { formatBytes, parseBytes } from '@driveshare/backend/shared';
  import { deleteShare, errorText, syncShare, updateShare } from '../lib/icebase.ts';
  import { folderUrl, uploadUrl, watchUploads, when, type ShareView } from '../lib/shares.svelte.ts';
  import Usage from './Usage.svelte';

  let { share: s }: { share: ShareView } = $props();

  let open = $state(false);
  let busy = $state('');
  let note = $state('');
  let error = $state('');
  let copied = $state(false);
  let ups = $state<Awaited<Parameters<Parameters<typeof watchUploads>[1]>[0]>>([]);

  // edit fields
  let name = $state('');
  let cap = $state('');
  let maxFile = $state('');
  let password = $state('');

  function reset() {
    name = s.name;
    cap = formatBytes(s.capBytes);
    maxFile = s.maxFileBytes ? formatBytes(s.maxFileBytes) : '';
    password = '';
  }

  $effect(() => {
    if (!open) return;
    reset();
    return watchUploads(s.id, (l) => (ups = l));
  });

  async function run(label: string, fn: () => Promise<unknown>) {
    busy = label;
    error = '';
    note = '';
    try {
      await fn();
    } catch (e) {
      error = errorText(e);
    } finally {
      busy = '';
    }
  }

  const copy = () => navigator.clipboard.writeText(uploadUrl(s)).then(() => { copied = true; setTimeout(() => (copied = false), 1500); });

  async function save() {
    const capBytes = parseBytes(cap);
    const maxFileBytes = maxFile.trim() ? parseBytes(maxFile) : 0;
    if (!(capBytes > 0) || Number.isNaN(maxFileBytes)) return void (error = 'Sizes: write them like 20 GB, 500 MB or 1 TB.');
    const input = {
      shareId: s.id,
      ...(name.trim() !== s.name ? { name: name.trim() } : {}),
      ...(capBytes !== s.capBytes ? { capBytes } : {}),
      ...(maxFileBytes !== s.maxFileBytes ? { maxFileBytes } : {}),
      ...(password.trim() ? { password: password.trim() } : {}),
    };
    await run('save', async () => {
      const r = await updateShare(input);
      note = r.warnings.length ? r.warnings.join(' · ') : 'Saved.';
      password = '';
    });
  }
</script>

<article class="card stack">
  <div class="row spread">
    <div class="stack" style="gap:4px">
      <h2>{s.name}</h2>
      <div class="row small">
        <span class="pill" class:on={s.enabled && s.uploadLink}>{s.enabled && s.uploadLink ? 'Link on' : 'Link off'}</span>
        {#if s.passwordHash}<span class="pill">Password</span>{/if}
        {#if s.publicView}<span class="pill">Folder viewable</span>{/if}
        <span class="muted">{s.fileCount} files{s.maxFileBytes ? ` · max ${formatBytes(s.maxFileBytes)} each` : ''}</span>
      </div>
    </div>
    <div class="row">
      <a class="btn" href={folderUrl(s.folderId)} target="_blank" rel="noopener">Open in Drive</a>
      <button onclick={() => (open = !open)}>{open ? 'Close' : 'Manage'}</button>
    </div>
  </div>

  <Usage cap={s.capBytes} used={s.usedBytes} held={s.reservedBytes} />

  <div class="row">
    <input class="mono" readonly value={uploadUrl(s)} style="flex:1; min-width:220px" onfocus={(e) => e.currentTarget.select()} />
    <button class="primary" onclick={copy}>{copied ? 'Copied' : 'Copy upload link'}</button>
  </div>

  {#if open}
    <hr style="border:0; border-top:1px solid var(--line); width:100%" />
    <div class="row">
      <button disabled={!!busy} onclick={() => run('link', () => updateShare({ shareId: s.id, uploadLink: !s.uploadLink }))}>{s.uploadLink ? 'Turn link off' : 'Turn link on'}</button>
      <button disabled={!!busy} onclick={() => run('rotate', () => updateShare({ shareId: s.id, rotateSecret: true }))}>New link (old one stops)</button>
      <button disabled={!!busy} onclick={() => run('view', () => updateShare({ shareId: s.id, publicView: !s.publicView }))}>{s.publicView ? 'Hide folder from link holders' : 'Let link holders view the folder'}</button>
      <button disabled={!!busy} onclick={() => run('sync', async () => { const r = await syncShare({ shareId: s.id }); note = `Counted ${r.fileCount} files, ${formatBytes(r.usedBytes)}.`; })}>{busy === 'sync' ? 'Counting…' : 'Recount usage'}</button>
    </div>

    <div class="grid2">
      <label>Name<input bind:value={name} maxlength="120" /></label>
      <label>Cap<input bind:value={cap} /></label>
      <label>Largest single file<input bind:value={maxFile} placeholder="no limit" /></label>
      <label>{s.passwordHash ? 'New password (empty = keep)' : 'Password (optional)'}<input bind:value={password} type="password" autocomplete="new-password" /></label>
    </div>
    {#if s.passwordHash}<div><button class="link small" disabled={!!busy} onclick={() => run('pw', () => updateShare({ shareId: s.id, password: '' }))}>Remove the password</button></div>{/if}

    {#if error}<p class="error">{error}</p>{/if}
    {#if note}<p class="small muted">{note}</p>{/if}
    <div class="row">
      <button class="primary" disabled={!!busy} onclick={save}>{busy === 'save' ? 'Saving…' : 'Save changes'}</button>
      <span style="flex:1"></span>
      <button class="danger" disabled={!!busy} onclick={() => { const t = confirm(`Delete “${s.name}”?\n\nOK = also move its Drive folder to the bin.\nCancel = keep it.`); if (t || confirm('Forget the share but keep the folder in Drive?')) run('delete', () => deleteShare({ shareId: s.id, trashFolder: t })); }}>Delete</button>
    </div>
    <div class="stack" style="gap:6px">
        <h3>Recent uploads</h3>
        {#if ups.length === 0}<p class="small muted">None yet.</p>{:else}
          <table><tbody>{#each ups as u (u.id)}<tr><td>{u.name}{#if u.by}<div class="small muted">by {u.by}</div>{/if}</td><td class="small">{formatBytes(u.size)}</td><td class="small muted">{u.state === 'done' ? when(u.createdAt) : u.state}</td></tr>{/each}</tbody></table>
        {/if}
    </div>
  {/if}
</article>
