<script lang="ts" module>
  export function autofocus(el: HTMLElement, on: boolean = true) { if (on) setTimeout(() => el.focus(), 60); }
</script>

<script lang="ts">
  // The TV screen: a 10-foot layout for the remote. Big tiles in a grid, one focused at a time;
  // OK opens, Back goes up, holding OK (or the menu key) opens actions. Uploads and syncs stay on
  // the laptop; the TV is for looking.
  import { onMount, tick, untrack } from 'svelte';
  import { formatBytes } from '@driveshare/backend/shared';
  import { account } from '../lib/account.svelte.ts';
  import { mydrive } from '../lib/mydrive.svelte.ts';
  import { sizes } from '../lib/sizes.svelte.ts';
  import { grants } from '../lib/grants.svelte.ts';
  import { nav } from '../lib/router.svelte.ts';
  import { toast } from '../lib/toast.svelte.ts';
  import { isBack, tv, inTvApp } from '../lib/tv.svelte.ts';
  import { children as cachedChildren, folderMeta, peek } from '../lib/listcache.ts';
  import { FOLDER_MIME, turnCss, turnOf, isImage, ago, bytesOf, duration, failText, isFolder, isVideo, kindOf, sortTv, thumb, type DFile } from '../lib/gdrive.ts';
  import FileIcon from '../components/drive/FileIcon.svelte';
  import ShareDialog from '../components/drive/ShareDialog.svelte';
  import Prompt from '../components/drive/Prompt.svelte';
  import Toast from '../components/Toast.svelte';
  import Saving from '../components/Saving.svelte';
  import { activity } from '../lib/activity.svelte.ts';
  import { profiles } from '../lib/profiles.svelte.ts';
  import { updates } from '../lib/update.svelte.ts';
  import { forgetFolder, recentAsFiles, type RecentFolder } from '../lib/recent.ts';

  let { place }: { place: string } = $props();

  const PLACES: { id: string; label: string }[] = [
    { id: '', label: 'My Drive' },
    { id: 'recent', label: 'Recent' },
    { id: 'starred', label: 'Starred' },
    { id: 'shared', label: 'Shared with me' },
  ];
  const VIRTUAL = new Set(['recent', 'starred', 'shared']);
  // A profile kept to some folders: its home is those folders, and the places bar lists them.
  const allowed = $derived(profiles.folders);
  // In a folder shared with you: that folder is home; your own places (if any) are one step away.
  const inShare = $derived(!!mydrive.grant);
  const places = $derived(allowed ? [{ id: '', label: 'Home' }, ...allowed.map((f) => ({ id: f.id, label: f.name }))] : inShare ? [{ id: '', label: mydrive.rootName }] : PLACES);
  /** Folders shared with you: always on the bar (a profile kept to folders sees only its own list). */
  const sharedShown = $derived(allowed ? [] : (grants.withMe ?? []).filter((g) => g.id !== mydrive.grant?.id));
  const restrictedHome = $derived(!!allowed && !place);

  let items = $state<DFile[] | null>(null);
  let folder = $state<DFile | null>(null);
  let error = $state('');
  let limit = $state(60);
  let menuFor = $state<DFile | null>(null);
  let sharing = $state<DFile | null>(null);
  let confirmBin = $state<DFile | null>(null);
  // Select mode (hold OK › Select): OK ticks tiles instead of opening them; the bar on top acts on all.
  let selecting = $state(false);
  let picked = $state<Record<string, true>>({});
  let confirmMany = $state(false);
  const pickedFiles = $derived((items ?? []).filter((f) => picked[f.id]));
  const pickedImages = $derived(pickedFiles.length > 0 && pickedFiles.every((f) => isImage(f) && /^image\/(jpeg|jpg|png|webp)$/.test(f.mimeType)));
  function startSelect(f?: DFile) { selecting = true; picked = f ? { [f.id]: true } : {}; }
  function endSelect() { selecting = false; picked = {}; confirmMany = false; restoreFocus(); }
  function togglePick(f: DFile) {
    const { [f.id]: had, ...rest } = picked;
    picked = had ? rest : { ...picked, [f.id]: true };
  }
  function pickAll() {
    const all = (items ?? []).every((f) => picked[f.id]);
    picked = all ? {} : Object.fromEntries((items ?? []).map((f) => [f.id, true as const]));
  }
  /** Turn every picked photo a quarter right: a dsTurn label (instant; the file and its date stay). */
  async function rotatePicked() {
    if (!(await profiles.allow('edit', (t) => toast.show(t)))) return;
    const files = pickedFiles;
    const turned = new Map(files.map((f) => [f.id, (turnOf(f) + 1) % 4]));
    const apply = (back: boolean) => {
      if (items) items = items.map((x) => turned.has(x.id) ? { ...x, appProperties: { ...(x.appProperties ?? {}), dsTurn: String(back ? (turned.get(x.id)! + 3) % 4 : turned.get(x.id)!) } } : x);
    };
    apply(false);
    toast.show(`Turned ${files.length} photo${files.length === 1 ? '' : 's'}`, undefined, 1800);
    for (const f of files) {
      const k = turned.get(f.id)!;
      void activity.run(`Rotate ${f.name}`, () => drive!.update(f.id, { appProperties: { dsTurn: k ? String(k) : null }, ...(f.modifiedTime ? { modifiedTime: f.modifiedTime } : {}) }),
        () => { if (items) items = items.map((x) => (x.id === f.id ? { ...x, appProperties: { ...(x.appProperties ?? {}), dsTurn: String((k + 3) % 4) } } : x)); });
    }
  }
  async function starPicked() {
    if (!(await profiles.allow('edit', (t) => toast.show(t)))) return;
    const files = pickedFiles;
    const to = !files.every((f) => f.starred);
    const set = (ids: Set<string>, v: boolean) => { if (items) items = items.map((x) => (ids.has(x.id) ? { ...x, starred: v } : x)); };
    set(new Set(files.map((f) => f.id)), to);
    toast.show(`${to ? 'Starred' : 'Removed star from'} ${files.length}`, undefined, 1800);
    for (const f of files) void activity.run(to ? 'Star' : 'Remove star', () => drive!.update(f.id, { starred: to }), () => set(new Set([f.id]), !to));
  }
  async function askDeletePicked() {
    if (await profiles.allow('bin', (t) => toast.show(t))) confirmMany = true;
  }
  function deletePicked() {
    const files = pickedFiles;
    const before = items ?? [];
    const ids = new Set(files.map((f) => f.id));
    items = before.filter((x) => !ids.has(x.id));
    const saved = files.map((f) => activity.run(`Delete ${f.name}`, async () => { await drive!.update(f.id, { trashed: true }); sizes.local({ id: f.id, removed: true }); },
      () => { if (items && !items.some((x) => x.id === f.id)) items = [...items, f]; }));
    selecting = false; picked = {}; confirmMany = false;
    toast.show(`Deleted ${files.length} item${files.length === 1 ? '' : 's'}`, { label: 'Undo', run: () => {
      items = before;
      for (const [i, f] of files.entries()) void activity.run(`Undo delete ${f.name}`, async () => { if (await saved[i]) sizes.local(await drive!.update(f.id, { trashed: false })); });
    } });
    void tick().then(restoreFocus);
  }
  let gridEl = $state<HTMLElement | null>(null);
  /** Files whose thumbnail did not load (Docs, Sheets…): they show their icon instead. */
  let noThumb = $state<Record<string, true>>({});

  $effect(() => { void mydrive.start(); });
  const drive = $derived(mydrive.drive);
  const virtual = $derived(VIRTUAL.has(place) ? place : '');
  const folderId = $derived(virtual ? '' : place || mydrive.rootId);

  async function load() {
    const d = drive;
    if (!d) return;
    // A folder seen lately: drawn at once from memory (no empty tiles while it is asked again).
    const quick = !restrictedHome && !virtual && folderId ? (peek(folderId) ?? peek(folderId, { orderBy: 'name_natural' })) : undefined;
    items = quick ? sortTv(quick) : null;
    if (quick) folder = folderMeta.get(folderId) ?? folder;
    error = '';
    limit = 60;
    try {
      if (restrictedHome) {
        folder = { id: '', name: profiles.current?.name ?? 'Home', mimeType: FOLDER_MIME };
        items = allowed!.map((f) => ({ id: f.id, name: f.name, mimeType: FOLDER_MIME }));
        await tick();
        restoreFocus();
        return;
      }
      // Recent = folders you looked through lately (newest first), each with the photo you were on.
      if (virtual === 'recent') { folder = null; await Promise.resolve(); items = recentAsFiles(); }
      else if (virtual === 'starred') { folder = null; items = await d.query('starred = true and trashed = false', { orderBy: 'folder,name_natural' }); }
      else if (virtual === 'shared') { folder = null; items = await d.query('sharedWithMe = true and trashed = false', { orderBy: 'folder,modifiedTime desc', max: 300 }); }
      else if (folderId) {
        folder = folderId === mydrive.rootId ? { id: folderId, name: mydrive.rootName, mimeType: 'application/vnd.google-apps.folder' } : (folderMeta.get(folderId) ?? (await d.get(folderId).catch(() => null)));
        if (folder) folderMeta.set(folderId, folder);
        if (quick) { await tick(); restoreFocus(); }
        items = sortTv(await cachedChildren(d, folderId, (l) => { if (place === (folderId === mydrive.rootId ? '' : folderId)) items = sortTv(l); }));
      }
      await tick();
      restoreFocus();
    } catch (e) { error = failText(e); }
  }
  // (untrack: load() reads and sets the list right away when it is in memory; that must not
  // make this effect depend on the list it sets.)
  $effect(() => { void place; void mydrive.rootId; void allowed; if (drive) untrack(() => void load()); });


  const shown = $derived(items ? items.slice(0, limit) : null);
  const here = $derived(folderId ? sizes.of(folderId) : undefined);
  const title = $derived(virtual ? PLACES.find((p) => p.id === virtual)!.label : folder?.name ?? '');

  // Remember the focused tile per place, so Back lands where you were.
  const focusKey = () => `ds.tvfocus.${place || 'root'}`;
  function restoreFocus() {
    const id = sessionStorage.getItem(focusKey());
    // The tile may be further down than what is drawn yet (the viewer stepped far): draw up to it.
    const at = id && items ? items.findIndex((x) => x.id === id) : -1;
    if (at >= limit) { limit = Math.min(items!.length, at + 30); void tick().then(restoreFocus); return; }
    const el = (id && gridEl?.querySelector<HTMLElement>(`[data-id="${CSS.escape(id)}"]`)) || gridEl?.querySelector<HTMLElement>('[data-id]') || document.querySelector<HTMLElement>('.places button.on');
    el?.focus({ preventScroll: true });
    el?.scrollIntoView({ block: 'center' });
  }
  function remember(f: DFile) {
    sessionStorage.setItem(focusKey(), f.id);
    // Draw more tiles as you get near the end.
    const i = items?.indexOf(f) ?? 0;
    if (items && i > limit - 15 && limit < items.length) limit += 60;
  }

  const recentOf = (f: DFile) => (f as DFile & { recent?: RecentFolder }).recent;
  function open(f: DFile) {
    remember(f);
    // A recent folder carries on in the viewer where you left it.
    const r = recentOf(f);
    if (r) nav(`/view/${r.id}${r.file ? `/${r.file.id}` : ''}${r.deep ? '?deep=1' : ''}`);
    else if (isFolder(f)) nav(`/drive/${f.id}`);
    else nav(`/view/${f.parents?.[0] ?? folderId ?? 'recent'}/${f.id}`);
  }
  function previewAll(f?: DFile, deep = false) {
    const id = f ? f.id : virtual === 'recent' ? '' : virtual === 'starred' ? 'starred' : folderId;
    if (id) nav(`/view/${id}${deep ? '?deep=1' : ''}`);
  }

  // Hold OK (or press the menu key) for actions.
  let pressTimer: ReturnType<typeof setTimeout> | null = null;
  let held = false;
  function down(e: KeyboardEvent, f: DFile) {
    if (e.key === 'ContextMenu' || e.key === 'm') { e.preventDefault(); menuFor = f; return; }
    if (e.key !== 'Enter') return;
    e.preventDefault();
    // A held OK button repeats its key: the first repeat means "hold" (remotes repeat after ~0.4 s).
    if (e.repeat) { if (!held) { held = true; if (pressTimer) clearTimeout(pressTimer); menuFor = f; } return; }
    held = false;
    // In the TV app the app itself reports a held OK (window.__dsHold); a timer here could mistake a
    // slow web view for a hold. In a browser, a held key is the only way to know.
    if (!inTvApp) pressTimer = setTimeout(() => { held = true; menuFor = f; }, 400);
  }
  function up(e: KeyboardEvent, f: DFile) {
    if (e.key !== 'Enter') return;
    if (pressTimer) clearTimeout(pressTimer);
    pressTimer = null;
    if (!held) { if (selecting) togglePick(f); else open(f); }
  }

  // Star and bin show at once and save in the background (lib/activity); nothing waits for Drive.
  async function star(f: DFile) {
    if (!(await profiles.allow('edit', (t) => toast.show(t)))) return;
    const to = !(items?.find((x) => x.id === f.id)?.starred ?? f.starred);
    const set = (v: boolean) => { if (items) items = items.map((x) => (x.id === f.id ? { ...x, starred: v } : x)); };
    set(to);
    toast.show(to ? 'Starred' : 'Star removed', undefined, 1500);
    void activity.run(to ? 'Star' : 'Remove star', () => drive!.update(f.id, { starred: to }), () => set(!to));
  }
  async function bin(f: DFile) {
    const at = Math.max(0, items?.findIndex((x) => x.id === f.id) ?? 0);
    const putBack = () => { if (items && !items.some((x) => x.id === f.id)) items = [...items.slice(0, at), f, ...items.slice(at)]; };
    items = items?.filter((x) => x.id !== f.id) ?? null;
    const saved = activity.run(`Bin ${f.name}`, async () => { await drive!.update(f.id, { trashed: true }); sizes.local({ id: f.id, removed: true }); }, putBack);
    toast.show(`Deleted “${f.name}”`, { label: 'Undo', run: () => {
      putBack();
      void activity.run(`Undo bin ${f.name}`, async () => { if (await saved) sizes.local(await drive!.update(f.id, { trashed: false })); }, () => { items = items?.filter((x) => x.id !== f.id) ?? null; });
    } });
    await tick();
    gridEl?.querySelectorAll<HTMLElement>('[data-id]')[Math.min(at, (items?.length ?? 1) - 1)]?.focus();
  }

  function key(e: KeyboardEvent) {
    if (menuFor || sharing || confirmBin) return;
    // A key the viewer already used (its Back brought us here) is not ours to act on again.
    if (e.defaultPrevented) return;
    if (isBack(e) && selecting) { e.preventDefault(); endSelect(); return; }
    if (isBack(e)) {
      // Handled = preventDefault, so the TV app knows to stay open; at the top it closes.
      if (allowed && place && allowed.some((f) => f.id === place)) { e.preventDefault(); nav('/drive'); }
      else if (restrictedHome) { /* the top: the TV app closes */ }
      else if (!virtual && folder && folderId !== mydrive.rootId) {
        e.preventDefault();
        const parent = folder.parents?.[0];
        nav(parent && parent !== mydrive.rootId ? `/drive/${parent}` : '/drive');
      } else if (virtual || (place && place !== mydrive.rootId)) { e.preventDefault(); nav('/drive'); }
    }
  }

  onMount(() => {
    if (location.pathname === '/') nav('/drive', true);
    // The TV app calls this when OK is held on the remote: actions for the focused tile.
    const w = window as unknown as { __dsHold?: () => boolean };
    w.__dsHold = () => {
      const id = (document.activeElement as HTMLElement | null)?.closest<HTMLElement>('[data-id]')?.dataset.id;
      const f = id ? items?.find((x) => x.id === id) : undefined;
      if (!f || menuFor || sharing || confirmBin) return false;
      menuFor = f;
      return true;
    };
    return () => { delete w.__dsHold; };
  });
  const cols = 5;
</script>

<svelte:window onkeydown={key} />

<div class="tvroot">
  <header class="top">
    <div class="brand"><img src="/icon.svg" alt="" />DriveShare</div>
    <nav class="places" aria-label="Places">
      {#each places as p}
        <button class:on={allowed ? p.id === place : (p.id === '' && !virtual && (!place || place === mydrive.rootId)) || p.id === virtual} onclick={() => nav(p.id ? `/drive/${p.id}` : '/drive')}>{p.label}</button>
      {/each}
      {#each sharedShown as g (g.id)}
        <button onclick={() => nav(`/g/${g.id}/drive`, false, true)}>{g.folderName}</button>
      {/each}
      {#if inShare && !allowed}<button onclick={() => nav('/drive', false, true)}>My Drive</button>{/if}
    </nav>
    <span class="grow"></span>
    <button class="refresh" class:new={updates.available} title="Refresh the app (stays on this page)" aria-label="Refresh the app" onclick={() => updates.refresh()}>⟳{#if updates.available}<span>Update ready</span>{/if}</button>
    <button class="me" onclick={() => (menuFor = { id: '__me', name: account.user?.email ?? '', mimeType: '' })} aria-label="Account">
      {#if account.user?.photo}<img src={account.user.photo} alt="" referrerpolicy="no-referrer" />{:else}<span>{(account.user?.email ?? 'D')[0]?.toUpperCase()}</span>{/if}
    </button>
  </header>

  <section class="head">
    <div>
      <h1>{title}</h1>
      <div class="sub num">
        {#if here}{formatBytes(here.bytes)} · {here.files.toLocaleString()} files{here.folders ? ` · ${here.folders.toLocaleString()} folders` : ''}{:else if items}{items.length.toLocaleString()} items{/if}
        {#if !virtual && folder && folderId !== mydrive.rootId}<span class="hint">· <kbd>Back</kbd> to go up</span>{/if}
      </div>
    </div>
    <div class="plays">
      {#if items?.some((f) => !isFolder(f))}
        <button class="play" onclick={() => previewAll()}>
          <svg viewBox="0 0 24 24" width="1em" height="1em"><path d="M8 5v14l11-7z" fill="currentColor" /></svg> Show all
        </button>
      {/if}
      {#if !virtual && !restrictedHome && items?.some((f) => isFolder(f))}
        <button class="play alt" onclick={() => previewAll(undefined, true)}>With subfolders</button>
      {/if}
    </div>
  </section>

  {#if selecting}
    <div class="selbar" role="toolbar" aria-label="Selection">
      <b>{pickedFiles.length} selected</b>
      <button onclick={pickAll}>{(items ?? []).length && (items ?? []).every((f) => picked[f.id]) ? 'Select none' : 'Select all'}</button>
      {#if pickedImages && profiles.can('edit')}<button onclick={() => void rotatePicked()}>↻ Rotate</button>{/if}
      {#if pickedFiles.length && profiles.can('edit')}<button onclick={() => void starPicked()}>{pickedFiles.every((f) => f.starred) ? '☆ Remove star' : '★ Star'}</button>{/if}
      {#if pickedFiles.length && profiles.can('bin')}<button class="danger" onclick={() => void askDeletePicked()}>Delete</button>{/if}
      <span class="grow"></span>
      <button onclick={endSelect}>Done</button>
    </div>
  {/if}

  {#if mydrive.state === 'needs-full'}
    <div class="msg">{grants.withMe?.length ? 'Pick a shared folder above.' : 'Nothing is shared with this account yet. To see your own Drive here, connect it once in DriveShare on your laptop.'}</div>
  {:else if error}
    <div class="msg error">{error}</div>
  {:else if !shown}
    <div class="grid" style:--cols={cols}>{#each Array(10) as _}<div class="tile skel"><div class="art skeleton"></div></div>{/each}</div>
  {:else if shown.length === 0}
    <div class="msg">{virtual === 'recent' ? 'Folders you look through show up here, so you can carry on where you left off.' : 'Nothing here.'}</div>
  {:else}
    <div class="grid" bind:this={gridEl} style:--cols={cols}>
      {#each shown as f (f.id)}
        {@const t = isFolder(f) ? sizes.of(f.id) : undefined}
        {@const r = recentOf(f)}
        <button class="tile" data-id={f.id}
          onfocus={() => remember(f)}
          onkeydown={(e) => down(e, f)} onkeyup={(e) => up(e, f)}
          class:picked={!!picked[f.id]}
          onclick={(e) => { if (e.detail > 0) { if (selecting) togglePick(f); else open(f); } }}
          oncontextmenu={(e) => { e.preventDefault(); menuFor = f; }}>
          <div class="art" class:folder={isFolder(f) && !r?.file}>
            {#if r?.file && !noThumb[r.file.id] && thumb(r.file as DFile, 520)}<img src={thumb(r.file as DFile, 520)} alt="" loading="lazy" referrerpolicy="no-referrer" onerror={() => (noThumb = { ...noThumb, [r.file!.id]: true })} /><span class="badge">▶ Carry on</span>
            {:else if !isFolder(f) && !noThumb[f.id] && thumb(f, 520)}<img src={thumb(f, 520)} style:transform={turnCss(f, 1.6)} alt="" loading="lazy" referrerpolicy="no-referrer" onerror={() => (noThumb = { ...noThumb, [f.id]: true })} />
            {:else}<FileIcon file={f} size={4} shared={f.shared} />{/if}
            {#if isVideo(f)}<span class="badge">▶ {duration(f.videoMediaMetadata?.durationMillis)}</span>{/if}
            {#if f.starred}<span class="star">★</span>{/if}
            {#if selecting}<span class="tick" aria-hidden="true">{picked[f.id] ? '✓' : ''}</span>{/if}
          </div>
          <div class="name">{f.name}</div>
          <div class="meta num">{r ? `${t && t.files ? `${t.files.toLocaleString()} files · ` : ''}viewed ${ago(new Date(r.at).toISOString())}` : isFolder(f) ? (t && t.files ? `${t.files.toLocaleString()} files · ${formatBytes(t.bytes)}` : 'Folder') : `${kindOf(f)} · ${formatBytes(bytesOf(f))} · ${ago(f.modifiedTime)}`}</div>
        </button>
      {/each}
    </div>
    {#if items && items.length > limit}<div class="more">{(items.length - limit).toLocaleString()} more below</div>{/if}
  {/if}

  <footer class="keys">
    {#if selecting}<span><kbd>OK</kbd> select</span><span><kbd>↑</kbd> actions for the selection</span><span><kbd>Back</kbd> stop selecting</span>
    {:else}<span><kbd>OK</kbd> open</span><span><kbd>hold OK</kbd> actions · select</span><span><kbd>Back</kbd> up</span>{/if}
  </footer>
</div>

{#if menuFor}
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div class="scrim" data-modal onkeydown={(e) => { if (isBack(e)) { e.preventDefault(); e.stopPropagation(); menuFor = null; restoreFocus(); } }}>
    <div class="sheet">
      {#if menuFor.id === '__me'}
        <h2>{profiles.current ? `${profiles.current.name} · ` : ''}{account.user?.email}</h2>
        {#if profiles.active}<button use:autofocus onclick={() => { menuFor = null; profiles.leave(); }}>Switch profile</button>{/if}
        <button use:autofocus={!profiles.active} onclick={() => { menuFor = null; void account.signOut(); }}>Sign out</button>
        <button onclick={() => updates.refresh()}>{updates.available ? 'Update now (stays on this page)' : 'Refresh the app'}</button>
        {#if !inTvApp}<button onclick={() => { menuFor = null; tv.toggle(); }}>Leave TV mode</button>{/if}
        <button onclick={() => { menuFor = null; restoreFocus(); }}>Close</button>
      {:else}
        {@const f = menuFor}
        <h2 class="ellipsis">{f.name}</h2>
        {@const r = recentOf(f)}
        <button use:autofocus onclick={() => { menuFor = null; open(f); }}>{r ? (r.file ? `Carry on from ${r.file.name}` : 'Show everything, one by one') : isFolder(f) ? 'Open' : 'View'}</button>
        {#if r}<button onclick={() => { menuFor = null; nav(`/drive/${f.id}`); }}>Open folder</button>
          <button onclick={() => { menuFor = null; previewAll(f); }}>Start from the first</button>
          <button onclick={() => { menuFor = null; forgetFolder(f.id); items = items?.filter((x) => x.id !== f.id) ?? null; restoreFocus(); }}>Remove from Recent</button>
        {:else if isFolder(f)}<button onclick={() => { menuFor = null; previewAll(f); }}>Show everything, one by one</button>
          <button onclick={() => { menuFor = null; previewAll(f, true); }}>Show everything, with subfolders</button>{/if}
        {#if !r && !restrictedHome}<button onclick={() => { const g = f; menuFor = null; if (selecting) togglePick(g); else startSelect(g); restoreFocus(); }}>{selecting ? (picked[f.id] ? 'Unselect' : 'Select') : 'Select (pick several)'}</button>{/if}
        {#if profiles.can('share')}<button onclick={async () => { menuFor = null; if (await profiles.allow('share', (t) => toast.show(t))) sharing = f; }}>Share link (QR code)</button>{/if}
        {#if profiles.can('edit') && !r}<button onclick={() => { menuFor = null; void star(f); restoreFocus(); }}>{f.starred ? 'Remove star' : 'Star'}</button>{/if}
        {#if profiles.can('bin') && !r}<button class="danger" onclick={async () => { menuFor = null; if (await profiles.allow('bin', (t) => toast.show(t))) confirmBin = f; else restoreFocus(); }}>Delete</button>{/if}
        <button onclick={() => { menuFor = null; restoreFocus(); }}>Close</button>
      {/if}
    </div>
  </div>
{/if}
{#if sharing && drive}<ShareDialog {drive} file={sharing} onclose={() => { sharing = null; restoreFocus(); }} />{/if}
{#if confirmMany}
  <Prompt title={`Delete ${pickedFiles.length} item${pickedFiles.length === 1 ? '' : 's'}?`} ok="Delete" danger text="They stay in Google Drive for 7 days (restore them under Deleted on a computer), then go to Drive's bin."
    onok={deletePicked} oncancel={() => { confirmMany = false; restoreFocus(); }} />
{/if}
{#if confirmBin}
  <Prompt title={`Delete “${confirmBin.name}”?`} ok="Delete" danger text="It stays in Google Drive for 7 days (restore it under Deleted on a computer), then goes to Drive's bin."
    onok={() => { const f = confirmBin!; confirmBin = null; void bin(f); }} oncancel={() => { confirmBin = null; restoreFocus(); }} />
{/if}
<Toast />
<Saving />

<style>
  .tvroot { min-height: 100vh; padding: 0 2.4rem 3rem; background: radial-gradient(60rem 30rem at 0 0, rgb(124 156 255 / 0.12), transparent 60%), var(--bg); }
  .top { position: sticky; top: 0; z-index: 5; display: flex; align-items: center; gap: 1.4rem; padding: 1.1rem 0 0.9rem; background: linear-gradient(var(--bg) 70%, transparent); }
  .brand { display: flex; align-items: center; gap: 0.6rem; font-weight: 750; font-size: 1.1rem; }
  .brand img { width: 1.8rem; height: 1.8rem; }
  .places { display: flex; gap: 0.4rem; overflow: hidden; min-width: 0; flex: 1 1 auto; }
  .places button { border: 0; background: transparent; color: var(--muted); font-size: 0.95rem; font-weight: 650; padding: 0.45rem 1rem; border-radius: 99px; white-space: nowrap; max-width: 14rem; overflow: hidden; text-overflow: ellipsis; display: inline-block; }
  .places button.on { background: var(--raise); color: var(--ink); }
  .places button:focus { background: #fff; color: #0d0f12; }
  .refresh { display: inline-flex; align-items: center; gap: 0.5rem; height: 2.4rem; min-width: 2.4rem; justify-content: center; border-radius: 99px; border: 0; background: var(--raise); color: var(--ink); font-size: 1.2rem; font-weight: 700; padding: 0 0.7rem; }
  .refresh span { font-size: 0.85rem; }
  .refresh.new { background: var(--acc, #7c9cff); color: #0d0f12; }
  .refresh:focus { background: #fff; color: #0d0f12; }
  .me { width: 2.4rem; height: 2.4rem; border-radius: 50%; padding: 0; overflow: hidden; border: 0; background: var(--raise); display: grid; place-items: center; }
  .me img { width: 100%; height: 100%; }
  .head { display: flex; align-items: flex-end; justify-content: space-between; gap: 1rem; margin: 0.6rem 0 1.2rem; }
  h1 { font-size: 2rem; letter-spacing: -0.02em; }
  .sub { color: var(--muted); font-size: 0.9rem; margin-top: 0.25rem; }
  .hint { color: var(--faint); }
  kbd { font-family: inherit; font-size: 0.75em; padding: 0.05em 0.45em; border-radius: 0.3em; border: 1px solid var(--line-2); background: var(--panel); color: var(--ink-2); }
  .play { font-size: 1rem; padding: 0.7rem 1.4rem; border-radius: 99px; background: var(--accent); color: var(--accent-ink); border: 0; font-weight: 700; }
  .play:focus { background: #fff; }
  .plays { display: flex; gap: 0.6rem; }
  .play.alt { background: var(--raise); color: var(--ink); }
  .play.alt:focus { background: #fff; color: #0d0f12; }
  .grid { display: grid; grid-template-columns: repeat(var(--cols), minmax(0, 1fr)); gap: 1.4rem 1.1rem; }
  .tile { min-width: 0; display: grid; gap: 0.35rem; text-align: left; padding: 0; border: 0; background: transparent; color: var(--ink); border-radius: 0.9rem; transition: transform 0.15s ease; }
  .tile:hover { background: transparent; }
  .selbar { position: sticky; top: 4.2rem; z-index: 4; display: flex; align-items: center; gap: 0.6rem; padding: 0.7rem 1rem; margin: 0 0 1rem; border-radius: 1rem; background: var(--raise); }
  .selbar b { margin-right: 0.6rem; }
  .selbar button:focus { background: #fff; color: #0d0f12; }
  .tick { position: absolute; top: 0.6rem; left: 0.6rem; width: 2rem; height: 2rem; border-radius: 50%; display: grid; place-items: center; font-weight: 800; border: 0.18rem solid #fff; background: rgb(0 0 0 / 0.35); color: #0d0f12; }
  .tile.picked .tick { background: var(--acc, #7c9cff); }
  .tile.picked .art { outline: 0.25rem solid var(--acc, #7c9cff); outline-offset: -0.25rem; }
  .tile:focus { outline: none; box-shadow: none; transform: scale(1.06); z-index: 1; }
  .tile:focus .art { box-shadow: 0 0 0 0.2rem #fff, 0 1.2rem 2.4rem -0.6rem rgb(0 0 0 / 0.8); }
  .art { position: relative; aspect-ratio: 16 / 10; border-radius: 0.8rem; overflow: hidden; background: var(--panel); display: grid; place-items: center; border: 1px solid var(--line); }
  .art.folder { background: linear-gradient(145deg, #1f2a44, #151a24); }
  .art img { width: 100%; height: 100%; object-fit: cover; }
  .badge { position: absolute; right: 0.4rem; bottom: 0.4rem; font-size: 0.65rem; font-weight: 700; background: rgb(0 0 0 / 0.7); padding: 0.15rem 0.45rem; border-radius: 0.35rem; }
  .star { position: absolute; left: 0.45rem; top: 0.3rem; color: var(--warn); font-size: 0.9rem; }
  .name { font-size: 0.85rem; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; padding: 0 0.15rem; }
  .meta { font-size: 0.65rem; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; padding: 0 0.15rem; }
  .tile:focus .name { color: #fff; }
  .skel .art { border: 0; }
  .more { text-align: center; color: var(--faint); margin-top: 1.5rem; font-size: 0.8rem; }
  .msg { margin-top: 4rem; text-align: center; color: var(--muted); font-size: 1.1rem; }
  .keys { position: fixed; left: 0; right: 0; bottom: 0; display: flex; justify-content: center; gap: 1.6rem; padding: 0.6rem; font-size: 0.7rem; color: var(--faint); background: linear-gradient(transparent, rgb(13 15 18 / 0.95) 50%); pointer-events: none; }
  .scrim { position: fixed; inset: 0; z-index: 50; background: rgb(5 6 8 / 0.7); display: grid; place-items: center; }
  .sheet { width: 26rem; max-width: 90vw; display: grid; gap: 0.5rem; background: var(--panel); border: 1px solid var(--line-2); border-radius: 1.2rem; padding: 1.4rem; }
  .sheet h2 { font-size: 1.15rem; margin-bottom: 0.4rem; }
  .sheet button { font-size: 1rem; padding: 0.8rem 1.1rem; border-radius: 0.8rem; justify-content: flex-start; }
  .sheet button:focus { background: #fff; color: #0d0f12; outline: none; box-shadow: none; }
</style>
