# DriveShare — notes for agents

Built on TaskManager ticket **ORCH-45** (ORCH board); decisions live there.

- Hosted deployment: Firebase `driveshare-p977` (asia-south1), https://driveshare-p977.web.app. Admin = `ADMIN_EMAILS` in `backend/functions/.env` (not committed; Panth's Google account only).
- Sign-in is invite only (ORCH-85): ADMIN_EMAILS plus accounts that are on a grant (as grantee or owner). Signing in asks no Drive scope; connecting your own Drive (`drive`) is optional and unlocks My Drive, sharing and upload links. The code is open source and deployable by anyone: keep every deployment-specific value in `backend/deployment.ts` (incl. `gatewayUrl`), `gateway/wrangler.toml`, or the functions `.env`/secrets.
- IceBase in Firebase mode; keep it on the latest IceBase release (`@panth977/icebase*`, all three the same version).
- Bytes never go through functions. Uploads: backend opens a Drive resumable session (owner token, `Origin` = caller's origin) and the browser PUTs chunks to it. Do not add a proxy upload path.
- Shared folders = `grants` docs (owner, folder, email, admin|viewer, cap). Nothing is shared in Google Drive. The grantee's browser talks to the gateway (`gateway/`, Cloudflare Worker `driveshare-gateway`, deploy with `npx wrangler@4 deploy`) with its Firebase ID token; the gateway gets the grant + owner token from `gatewayGrant` (needs the `GATEWAY_KEY` secret, same value in Firebase and the Worker) and checks role + subtree. Never hand the owner's token to a grantee's browser. Policy in `gateway/src/policy.js`, tests in `test/gateway-policy.test.ts`. The web app is in a shared folder when the URL is `/g/<grant>/…` (`mydrive.grant`); `router.nav` keeps /drive and /view inside it.
- Size limits are per folder (`caps`, doc id = folder id), never per person (Panth). `chargeCaps` checks every capped folder at or above the upload's parent; called by `gatewayGrant` (grantees), `startOne` (upload links) and `capCharge` (the owner's own app, `checkLimit` in web/src/lib/grants.svelte.ts). An upload link has no cap of its own any more (`capBytes` = 2^50).
- App helper folders live inside the `DriveShare` folder (dsRoot): `Faces` (dsFacesHome) and `Video previews` (dsPreviews); the gateway hides them from grantees.
- The old linked accounts + sweep (ownership hand-over) were removed in ORCH-85; `backend/scripts/migrate-grants.mjs` moved them to admin grants.
- Every Firestore write is a function; rules only allow reads of your own docs.
- Before pushing: `npm run check && npm test`. Deploy: `npm run deploy` (or `deploy:rules|functions|web`).
