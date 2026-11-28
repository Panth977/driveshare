<script lang="ts">
  import { account } from '../lib/account.svelte.ts';
  import { router, nav } from '../lib/router.svelte.ts';
  import { watchSends } from '../lib/remote.svelte.ts';
  import { toast } from '../lib/toast.svelte.ts';
  import { profiles } from '../lib/profiles.svelte.ts';
  import ProfilePicker from '../components/profiles/ProfilePicker.svelte';
  import PinPad from '../components/profiles/PinPad.svelte';
  import { grants } from '../lib/grants.svelte.ts';
  import { demoMode, mydrive } from '../lib/mydrive.svelte.ts';
  import TopBar from '../components/TopBar.svelte';
  import SignIn from '../components/SignIn.svelte';
  import Shares from './Shares.svelte';
  import MyDrive from './MyDrive.svelte';
  import Viewer from './Viewer.svelte';
  import TvBrowse from './TvBrowse.svelte';
  import ProfilesEditor from '../components/profiles/ProfilesEditor.svelte';
  import { tv } from '../lib/tv.svelte.ts';

  // Folders shared with you (and by you) inside DriveShare.
  $effect(() => { if (account.user) void grants.load(); });

  // /g/<grant>/… is a folder shared with you: the same Finder, viewer and TV, on that folder.
  const space = $derived(/^\/g\/([\w-]+)(\/.*)?$/.exec(router.path));
  const grantId = $derived(space?.[1] ?? '');
  const rest = $derived(space ? (space[2] && space[2] !== '/' ? space[2] : '/drive') : router.path);
  const grant = $derived(mydrive.grant);

  // Household profiles (who may do what on a shared TV).
  $effect(() => { if (account.user) profiles.watch(); });

  // On the TV: open whatever a phone sends ("Send to TV").
  $effect(() => {
    if (!tv.on || !account.user) return;
    return watchSends((i) => {
      toast.show(`From your phone: ${i.name}`, undefined, 3000);
      if (i.kind === 'folder') nav(`/drive/${i.folderId}`);
      else if (i.kind === 'show') nav(`/view/${i.folderId}`);
      else nav(`/view/${i.folderId}/${i.fileId}`);
    });
  });

  const view = $derived(/^\/view(?:\/([\w-]+))?(?:\/([\w-]+))?/.exec(rest));
  const drive = $derived(/^\/drive(?:\/([\w-]+))?/.exec(rest));
  // A TV profile kept to some folders: anything else (a link, Send to TV, Back past its folder) is refused.
  const target = $derived(view ? (view[1] ?? '') : drive ? (drive[1] ?? '') : '');
  let gate = $state<{ key: string; ok: boolean } | null>(null);
  const gateKey = $derived(`${profiles.currentId}:${target}`);
  const kept = $derived(tv.on && !!profiles.folders && !!target && !grantId);
  $effect(() => {
    if (!kept) return;
    const key = gateKey;
    void mydrive.start();
    const d = mydrive.drive;
    if (!d) return;
    void profiles.canSee(target, d).then((ok) => { if (key === gateKey) gate = { key, ok }; });
  });
  const focusMe = (el: HTMLElement) => { setTimeout(() => el.focus(), 60); };
</script>

{#if !demoMode && !account.known}
  <div class="center muted"><span class="spin"></span></div>
{:else if !demoMode && !account.user}
  <SignIn level="none" title="DriveShare" qr>
    <p class="muted">Folders of a Google Drive, shared on your terms: a Finder, a fast viewer and the TV app. What is shared with you here never shows up in your own Google Drive.</p>
    <p class="small faint">Invite only: sign in with the Google account something was shared with.</p>
  </SignIn>
{:else if grantId && !grant}
  {#if grants.withMe === null && !grants.error}
    <div class="center muted"><span class="spin"></span></div>
  {:else}
    <div class="center stack" style="gap:1rem;text-align:center">
      <p>This folder is not shared with {account.user?.email} (any more).</p>
      <div><button class="primary" onclick={() => nav('/', false, true)}>Shared folders</button></div>
    </div>
  {/if}
{:else if profiles.needsPick}
  <ProfilePicker />
{:else if kept && gate?.key !== gateKey}
  <div class="center muted"><span class="spin"></span></div>
{:else if kept && !gate?.ok}
  <div class="center stack" style="gap:1rem;text-align:center">
    <p>This folder is not on {profiles.current?.name}'s list.</p>
    <div class="row" style="justify-content:center"><button class="primary" use:focusMe onclick={() => nav('/drive')}>Home</button><button onclick={() => profiles.leave()}>Switch profile</button></div>
  </div>
{:else if view}
  <Viewer folderId={view[1] ?? ''} fileId={view[2] ?? ''} />
{:else if tv.on}
  <TvBrowse place={drive?.[1] ?? ''} />
{:else}
  <TopBar tabs />
  {#if rest.startsWith('/tv-profiles')}
    <main class="page" style="max-width:62rem;margin:0 auto;padding:1.4rem 1.2rem 3rem"><ProfilesEditor /></main>
  {:else if drive}
    <MyDrive folderId={drive[1] ?? ''} />
  {:else}
    <Shares />
  {/if}
{/if}

{#if profiles.ask}<PinPad />{/if}
