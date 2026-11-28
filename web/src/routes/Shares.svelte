<script lang="ts">
  import { formatBytes } from '@driveshare/backend/shared';
  import { account } from '../lib/account.svelte.ts';
  import { watchShares, type ShareView } from '../lib/shares.svelte.ts';
  import { demoMode, mydrive } from '../lib/mydrive.svelte.ts';
  import { bytesOf, driveLink, failText, isFolder, kindOf, thumb, ago, type DFile } from '../lib/gdrive.ts';
  import { nav } from '../lib/router.svelte.ts';
  import NewShare from '../components/NewShare.svelte';
  import ShareCard from '../components/ShareCard.svelte';
  import FileIcon from '../components/drive/FileIcon.svelte';
  import GrantDialog from '../components/drive/GrantDialog.svelte';
  import { grants, roleHint, roleLabel, type GrantView } from '../lib/grants.svelte.ts';

  // Your own Drive is connected (needed to share folders and make upload links).
  const isOwner = $derived(demoMode || mydrive.state === 'ready');
  const noDrive = $derived(mydrive.state === 'needs-full');
  /** Folders you shared, each with the people on it. */
  const mine = $derived.by(() => {
    const by = new Map<string, { folderId: string; folderName: string; people: GrantView[] }>();
    for (const g of grants.byMe ?? []) {
      const f = by.get(g.folderId) ?? { folderId: g.folderId, folderName: g.folderName, people: [] };
      f.people.push(g);
      by.set(g.folderId, f);
    }
    return [...by.values()].sort((a, b) => a.folderName.localeCompare(b.folderName));
  });
  let managing = $state<{ id: string; name: string } | null>(null);

  let list = $state<ShareView[] | null>(null);
  let loadError = $state('');
  let creating = $state(false);

  $effect(() => {
    const u = account.user;
    if (demoMode) { list = []; return; }
    if (!u || !isOwner) return;
    return watchShares(u.uid, (l) => (list = l), (e) => (loadError = e.message));
  });

  // Files and folders you shared with "anyone with the link" (from the viewer or Drive itself).
  let links = $state<DFile[] | null>(null);
  let linksError = $state('');
  let copied = $state('');
  $effect(() => { void mydrive.start(); });
  $effect(() => {
    const d = mydrive.drive;
    if (!d) return;
    d.query(`visibility = 'anyoneWithLink' and 'me' in owners and trashed = false`, { orderBy: 'modifiedTime desc', max: 60 })
      .then((l) => (links = l), (e) => (linksError = failText(e)));
  });

  async function stop(f: DFile) {
    try {
      await mydrive.drive!.unshareAnyone(f.id);
      links = links?.filter((x) => x.id !== f.id) ?? null;
    } catch (e) { linksError = failText(e); }
  }
  const copy = (f: DFile) => navigator.clipboard.writeText(driveLink(f)).then(() => { copied = f.id; setTimeout(() => (copied = ''), 1400); });
</script>

<main class="wrap stack" style="gap:1.4rem">
  <section class="hero">
    <div>
      <h1>Shared with you</h1>
      <p class="muted" style="margin:0.3rem 0 0">Folders people shared with {account.user?.email ?? 'you'} in DriveShare. They are not in your Google Drive and use the owner's storage.</p>
    </div>
  </section>
  {#if grants.error && !grants.withMe}<p class="error">{grants.error}</p>{/if}
  {#if grants.withMe === null}
    <div class="skeleton" style="height:6rem"></div>
  {:else if grants.withMe.length === 0}
    <div class="card empty"><h3>Nothing shared with you yet</h3><p class="muted small">When someone shares a folder with {account.user?.email}, it shows up here.</p></div>
  {:else}
    <div class="gcards">
      {#each grants.withMe as g (g.id)}
        <button class="card gcard" onclick={() => nav(`/g/${g.id}/drive`, false, true)}>
          <FileIcon file={{ mimeType: 'application/vnd.google-apps.folder', name: '' }} size={2} />
          <span class="stack" style="gap:0.15rem; min-width:0; text-align:left">
            <b class="ellipsis">{g.folderName}</b>
            <span class="small muted ellipsis">from {g.ownerName || g.ownerEmail}</span>
            <span class="tiny faint">{roleLabel(g.role)} · {roleHint(g.role)}</span>
          </span>
        </button>
      {/each}
    </div>
  {/if}

  <section class="hero" style="margin-top:0.6rem">
    <div>
      <h2>You shared</h2>
      <p class="muted small" style="margin:0.3rem 0 0">Folders of your Drive you gave to others inside DriveShare. Nothing changes in Google Drive. Share one from <b>My Drive</b> (right-click a folder › Share in DriveShare).</p>
    </div>
  </section>
  {#if noDrive}
    <div class="card stack" style="gap:0.6rem">
      <h3>Connect your Google Drive</h3>
      <p class="muted small" style="margin:0">Optional. Only needed to share your own folders with others, make upload links, and use My Drive. Folders shared with you work without it.</p>
      <div><button class="primary" disabled={account.busy} onclick={async () => { if (await account.signIn('full')) { mydrive.reset(); void mydrive.start(); } }}>{account.busy ? 'Waiting for Google…' : 'Connect my Drive'}</button></div>
      {#if account.error}<p class="error">{account.error}</p>{/if}
    </div>
  {:else if mine.length === 0}
    <div class="card small muted">You have not shared any folder yet.</div>
  {:else}
    <div class="links card">
      {#each mine as f (f.folderId)}
        <div class="link-row">
          <div class="lt"><FileIcon file={{ mimeType: 'application/vnd.google-apps.folder', name: '' }} size={1.4} /></div>
          <div class="grow" style="min-width:0">
            <div class="ellipsis">{f.folderName}</div>
            <div class="tiny faint ellipsis">{f.people.map((p) => `${p.granteeEmail} (${roleLabel(p.role).toLowerCase()})`).join(' · ')}</div>
          </div>
          <button class="ghost small" onclick={() => nav(`/drive/${f.folderId}`, false, true)}>Open</button>
          <button class="small" onclick={() => (managing = { id: f.folderId, name: f.folderName })}>Manage</button>
        </div>
      {/each}
    </div>
  {/if}

{#if isOwner}
  <section class="hero" style="margin-top:0.6rem">
    <div>
      <h2>Upload links</h2>
      <p class="muted small" style="margin:0.3rem 0 0">Capped folders of your Drive. Anyone with the link uploads into it, without signing in; it uses your storage.</p>
    </div>
    {#if !creating}<button class="primary" onclick={() => (creating = true)}>
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M12 5v14M5 12h14"/></svg>New upload link</button>{/if}
  </section>
  {#if creating}<NewShare onclose={() => (creating = false)} />{/if}
  {#if loadError}<p class="error">{loadError}</p>{/if}
  {#if list === null}
    <div class="skeleton" style="height:9rem"></div>
  {:else if list.length === 0 && !creating}
    <div class="card small muted">No upload links.</div>
  {:else}
    {#each list as s (s.id)}<ShareCard share={s} />{/each}
  {/if}
{/if}

{#if !noDrive}
  <section class="stack" style="gap:0.8rem; margin-top:0.8rem">
    <div class="row spread">
      <div>
        <h2>Shared by link</h2>
        <p class="muted small" style="margin:0.2rem 0 0">Anyone with the link can view these. Made from the viewer, or in Google Drive.</p>
      </div>
    </div>
    {#if noDrive}
      <div class="card small muted">Connect your Drive (above) to see these here.</div>
    {:else if linksError}
      <p class="error">{linksError}</p>
    {:else if links === null}
      <div class="skeleton" style="height:4rem"></div>
    {:else if links.length === 0}
      <div class="card small muted">Nothing is shared by link.</div>
    {:else}
      <div class="links card">
        {#each links as f (f.id)}
          <div class="link-row">
            <div class="lt">
              {#if thumb(f, 96)}<img src={thumb(f, 96)} alt="" referrerpolicy="no-referrer" />{:else}<FileIcon file={f} size={1.6} />{/if}
            </div>
            <div class="grow">
              <div class="ellipsis">{f.name}</div>
              <div class="tiny faint">{kindOf(f)}{isFolder(f) ? '' : ` · ${formatBytes(bytesOf(f))}`} · {ago(f.modifiedTime)}</div>
            </div>
            <button class="ghost small" onclick={() => copy(f)}>{copied === f.id ? 'Copied' : 'Copy link'}</button>
            <a class="btn ghost small" href={driveLink(f)} target="_blank" rel="noopener">Open</a>
            <button class="ghost small danger" onclick={() => stop(f)}>Stop sharing</button>
          </div>
        {/each}
      </div>
    {/if}
  </section>
{/if}
  <p class="small muted" style="margin-top:1rem">Several people on one TV? <button class="link small" onclick={() => nav('/tv-profiles')}>Set up TV profiles and PINs</button></p>
</main>
{#if managing}<GrantDialog folder={managing} onclose={() => (managing = null)} />{/if}

<style>
  .hero { display: flex; justify-content: space-between; align-items: flex-end; gap: 1rem; flex-wrap: wrap; }
  .empty { text-align: center; padding: 2.4rem; }
  .gcards { display: grid; gap: 0.8rem; grid-template-columns: repeat(auto-fill, minmax(16rem, 1fr)); }
  .gcard { display: flex; gap: 0.9rem; align-items: center; padding: 1rem 1.1rem; text-align: left; cursor: pointer; }
  .gcard:hover { border-color: var(--line-2); background: var(--panel-2); }
  .empty p { margin: 0.3rem 0 0; }
  .links { padding: 0.35rem; display: grid; }
  .link-row { display: flex; align-items: center; gap: 0.8rem; padding: 0.5rem 0.6rem; border-radius: 10px; }
  .link-row:hover { background: var(--panel-2); }
  .lt { width: 2.4rem; height: 2.4rem; border-radius: 8px; overflow: hidden; display: grid; place-items: center; background: var(--bg-2); flex: none; }
  .lt img { width: 100%; height: 100%; object-fit: cover; }
</style>
