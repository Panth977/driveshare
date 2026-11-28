# DriveShare

Share capped folders of **your** Google Drive. People upload into your storage, not theirs.

You have a big Drive plan (say 5 TB) and someone else has the free 15 GB. With DriveShare you make a
folder in your Drive, give it a cap ("this folder may hold 200 GB"), and send a link. Whatever is sent
through the link lands in your Drive and counts against your storage only.

Two ways in:

| | Shared folder (grant) | Upload link |
|---|---|---|
| Who | Google accounts you name, as **viewer** or **admin** | anyone with the link (optional password) |
| Where | inside DriveShare only: nothing changes in Google Drive, nothing shows up in their own Drive | a web page: drop files, they stream from the browser straight to Google |
| Can | viewer: look, download, rename, rotate, star, comment · admin: also upload, new folders, move, delete | upload only |
| Whose storage | yours from the first byte | yours from the first byte |
| Needs | they sign in to DriveShare with that Google account (no Drive access asked) | nothing |

Shared folders are served by a small gateway (a Cloudflare Worker, `gateway/`) that works on the folder
with **your** stored credentials and checks every request against the person's role and the folder: their
browser never gets your Google token. Signing in is invite only: your account, and accounts something was
shared with.

## The app

Everyone who signs in gets the folders shared with them; connecting your own Drive (optional, one more
Google consent) adds My Drive, sharing your folders and upload links. Three tabs, made for a laptop and for a TV browser (TV mode: bigger interface, D-pad navigation; on by
default in TV browsers, a toggle in the top bar elsewhere).

- **Shared**: folders shared with you (open one: the same Finder, viewer and TV app, limited to your
  role), folders you shared (Manage: people, roles, caps, copy their link), upload links, and everything in
  your Drive shared "anyone with the link". Share a folder from My Drive: right-click › *Share…*: one dialog with the people, the folder's **size limit** (uploads through DriveShare stop when it is full: yours, theirs, the upload link's) and an optional upload link.
- **My Drive**: a Finder for your whole Drive. List, grid and column views; every folder shows its real
  size and how many files and folders it holds; right-click (or hold OK on a remote) for open, preview,
  share link, star, rename, upload into, move to bin. Drop files or whole folders to upload them.
- **Viewer**: a folder's files one by one. Arrow keys step, `Del` bins (with Undo), `C` comments (saved on
  the file in Drive), `S` makes a share link with a QR code, `I` details, `F` full screen. Videos stream.

**Send to TV.** In the viewer, **TV** makes the TV app show what you are looking at and follow as you
step through (the button turns into *On TV*); in My Drive, right-click › *Show on TV*. The phone writes
one small Firestore document under your account (`users/{uid}/remote/now`) and the TV app watches it:
no function runs.

**TV profiles.** For a TV several people use: Shares tab › *TV profiles*. Each profile says what it
may do on the TV (comment, share links, edit = star/rotate, move to bin) and may have a 4-digit PIN;
the TV asks *Who is watching?* and, for the actions you tick, the PIN (not again for an hour). Viewing
is always allowed. It is a household lock kept in your account, not account security.

**Rotate and zoom.** In the viewer, ↻ (or R) turns a picture; a moment later it is saved to Drive as a
new version of the same file. JPEG is lossless (only the orientation tag changes); PNG/WebP are
re-drawn. + / − (or the wheel, or double-click) zoom; drag or the arrows look around; 0 or Back resets.

**Signing in on a TV**: the TV shows a QR code; scan it with a phone that is signed in, check the code,
tap Approve. The TV gets its own session.

**Folder uploads that survive stopping.** Drop the same folder again and it carries on: files already in
Drive (same name, same size, same place) are skipped, and a half-sent file goes on from the last byte
Drive has (its resumable session is kept in the browser for six days).

**Sync folder and uploads, for millions of files and days of work.** Pick a folder on your computer
(Chrome/Edge use the folder picker) and its contents are compared with the Drive folder you are in, one
directory at a time: new files are uploaded, files whose size changed get the new contents as a new
version of the same Drive file, files already there are left alone, and nothing in Drive is deleted.
Upload folder does the same into a folder of the same name. The folder is never listed in one go:
the engine (`web/src/lib/transfer.svelte.ts`) keeps at most 300 files waiting, sends small files in one
request and big ones as resumable uploads, slows down when Google says so, and writes down every folder
that is finished. Stopped, reloaded or crashed? **Resume** (or pick the same folder again) skips the
finished folders and carries half-sent files on. Google lets one account create only a few files a
second (about 4/s measured), so a million small files take about three days; big files go as fast as
the connection. Keep the tab open (it may be in the background; the screen is kept awake).

**How sizes work.** Drive never says how big a folder is. The browser lists the whole Drive once
(many queries in parallel; ~170,000 items take about five minutes), keeps a compact copy in IndexedDB,
and from then on reads only Drive's change feed. All of My Drive talks to Google from the browser with a
short-lived token (`driveAccess`); the functions mint one token an hour. It needs full Drive access, asked
for once, the first time you open My Drive.

**What it costs to run.** No file bytes ever pass through a function: uploads, downloads, previews,
video and thumbnails go between the browser and Google. Function calls are only for things that need
the owner's secret or the cap:

| | Function calls |
|---|---|
| Owner app (any number of reloads, tabs, folders) | `driveAccess` once an hour (the token is kept in the browser until it expires) |
| Upload link, N files | `shareInfo` once, then about N/8 `startUploads` and N/20 `finishUploads` (12 files: 5 calls) |
| Shared folder, per person | `gatewayGrant` (from the gateway) about every five minutes while they use it; bytes go through Cloudflare (no egress fee), not functions |

The browser caches the rest: folder listings (IndexedDB, refreshed in the background), the size index
(IndexedDB + Drive's change feed), thumbnails and original pictures (the media service worker's caches,
keyed by file and version). Signing out clears all of it.

## Why it works the way it does

Google Drive counts a file against its **owner's** storage. A file someone uploads into a folder you
shared with them is still theirs. Google lets only the current owner offer a file to someone else
(`pendingOwner`), and the new owner has to accept. So:

- **Upload link**: the backend opens a [resumable upload](https://developers.google.com/drive/api/guides/manage-uploads#resumable)
  in your Drive with your token, and gives the browser only the session URL. The browser sends the bytes
  straight to Google; they never touch our servers. You own the file from the start.
- **Shared folders**: nobody else's account touches the files. The gateway (`gateway/src/index.js`)
  forwards the few Drive calls the app makes (list a folder, read, stream with Range, rename, label,
  comment, start uploads) with your token, after checking the grant, the role and that the file is inside
  the shared folder (parent walk, cached). Big uploads go from their browser straight to Google through a
  resumable session the gateway opens. Files they add get the label `dsGrant` (for the cap's recount).

## Cost

Bytes never pass through Cloud Functions. An upload is two small function calls (start, finish); a
shared folder costs one `gatewayGrant` call per person per five minutes of use. The gateway runs on
Cloudflare Workers' free tier (100k requests a day). 100 people uploading
stays inside the Firebase free tier for functions; you pay for nothing but your Drive plan.

## Stack

- [IceBase](https://jsr.io/@panth977/icebase) in Firebase mode: schema, typed callables, rules, deploy.
- Firestore keeps shares, upload reservations and encrypted Google refresh tokens. Files live only in Drive.
- Web: Svelte 5 + Vite. Try the views without an account: `npm run dev`, open `http://localhost:5191/drive?demo`. Licence: Apache-2.0.

```
backend/
  deployment.ts          ← the one file that names YOUR deployment (project, OAuth client)
  shared.ts              constants + pure helpers (web and functions)
  icebase/schema.ts      collections: users, shares, uploads, grants
  icebase/api.ts         the callable API
  icebase/rules/         Firestore rules (clients read only; every write is a function)
  functions/src/         index.ts (functions), drive.ts (Drive REST)
  scripts/migrate-grants.mjs  one-off: old linked accounts → grants
gateway/                 Cloudflare Worker for shared folders (src/policy.js: what each role may do)
web/src/
  routes/Home.svelte     the app: tabs     (/, /drive, /view; a shared folder: /g/<grant>/drive, /g/<grant>/view)
  routes/Shares.svelte   Shared tab: shared with you, you shared, upload links, shared links
  lib/grants.svelte.ts   grants (shared folders) + what each role may do
  routes/MyDrive.svelte  the Finder        (/drive/<folder>)
  routes/Viewer.svelte   one-by-one viewer (/view/<folder>/<file>)
  routes/TvApprove.svelte  phone side of TV sign-in (/tv#<id>.<secret>)
  lib/gdrive.ts          Drive REST from the browser; public/media-sw.js streams video with the token
  lib/sizes.svelte.ts    folder sizes (full listing + change feed, IndexedDB)
  lib/uploader.svelte.ts resumable folder uploads
  routes/Upload.svelte   upload page       (/s/<share>#<key>)
test/                    vitest: gateway policy, helpers
```

## Deploy your own

You need a Google account, Node 22, and a Firebase project on the Blaze plan (functions need it; the
usage here stays in the free tier).

1. **Firebase project.** Create one, add a Web app, and turn on Firestore (Native mode).
   Enable the **Google Drive API** in the Cloud console for the same project.
2. **OAuth client.** Cloud console › Google Auth Platform:
   - Branding: app name, support email.
   - Audience: External. Add yourself as a test user, or publish the app (see below).
   - Data access: add the scopes `openid`, `email`, `profile`, `.../auth/drive.file` and `.../auth/drive`.
   - Clients › New client › Web application. Authorised JavaScript origins: `https://<project>.web.app`,
     `https://<project>.firebaseapp.com`, `http://localhost:5191`. Redirect URIs: the same three with
     `/auth/callback`.
3. **Fill in `backend/deployment.ts`**: project id, region, the Web app config, the client id.
4. **Who may sign in.** `cp backend/functions/.env.example backend/functions/.env` and set `ADMIN_EMAILS`
   to your Google address. Nobody else can use the admin site.
5. **Secrets.**
   ```sh
   npm install
   npx firebase login
   GOOGLE_CLIENT_SECRET='<client secret>' npm run setup
   ```
   This stores `GOOGLE_CLIENT_SECRET`, a random `TOKEN_KEY` (encrypts refresh tokens) and a random
   `GATEWAY_KEY` in Secret Manager, and prints the command that gives the gateway the same key.
6. **Custom tokens.** Firebase Auth must be on (Console › Authentication › Get started) and the functions'
   service account must be able to sign tokens:
   ```sh
   SA=<project-number>-compute@developer.gserviceaccount.com
   gcloud iam service-accounts add-iam-policy-binding $SA --member=serviceAccount:$SA --role=roles/iam.serviceAccountTokenCreator
   ```
7. **Gateway.** `cd gateway`, set `FUNCTIONS_URL` and `ORIGINS` in `wrangler.toml`, `npx wrangler deploy`,
   then `npx wrangler secret put GATEWAY_KEY` (the value setup printed). Put its URL in
   `backend/deployment.ts` › `gatewayUrl`.
8. **Deploy.** `npm run deploy` (rules + indexes, functions, web). Open `https://<project>.web.app`.

**Testing vs production.** While the OAuth app is in *Testing*, Google expires refresh tokens after
7 days: links stop working until you sign in again. Publish the app (Audience › Publish) to avoid that.
Unverified apps show a warning screen and are limited to 100 users, which is fine for a personal
deployment. `drive` (full) is a restricted scope; it is asked only when someone connects their own Drive.

## Develop

```sh
npm install
npm run dev        # web on http://localhost:5191 against your deployed functions
npm test           # vitest
npm run check      # TypeScript + svelte-check
```
