import { defineApi, endpoint } from '@panth977/icebase/api';
import { f } from '@panth977/icebase/schema';

const GRANT = f.map({
  id: f.string(), ownerEmail: f.string(), ownerName: f.string(), folderId: f.string(), folderName: f.string(),
  granteeEmail: f.string(), role: f.enum(['admin', 'viewer']),
  /** The size cap on this folder, if it has one (0 = none). */
  capBytes: f.number(), usedBytes: f.number(),
});

const CAP = f.map({ folderId: f.string(), folderName: f.string(), capBytes: f.number(), usedBytes: f.number(), files: f.number(), measuredAt: f.number() });

const shareInfo = f.map({
  name: f.string(),
  capBytes: f.number(),
  usedBytes: f.number(),
  reservedBytes: f.number(),
  maxFileBytes: f.number(),
  needsPassword: f.boolean(),
  open: f.boolean(),
  /** Set when the owner lets link holders open the folder in Drive. */
  folderUrl: f.optional(f.string()),
});

export const api = defineApi({
  googleSignIn: endpoint({
    tag: 'Account',
    summary: 'Exchange a Google authorization code: signs you in and keeps your Drive connection',
    input: f.map({ code: f.string({ min: 1 }), redirectUri: f.optional(f.string()) }),
    output: f.map({ token: f.string(), driveConnected: f.boolean(), scope: f.string() }),
    errors: {
      'invalid-argument': 'The code was rejected by Google',
      'permission-denied': 'Nothing was shared with this account yet (invite only)',
    },
    auth: 'none',
  }),
  driveAccess: endpoint({
    tag: 'My Drive',
    summary: 'A short-lived Google access token for your own whole Drive (the browser talks to Drive itself)',
    input: f.map({}),
    output: f.map({ accessToken: f.string(), expiresAt: f.number(), email: f.string() }),
    errors: { 'failed-precondition': 'needs-full-drive: grant full Drive access first (or drive-not-connected)' },
  }),
  tvStart: endpoint({
    tag: 'TV sign-in',
    summary: 'Start a sign-in a phone approves: returns the id and secret the TV puts in its QR code',
    input: f.map({ device: f.optional(f.string({ max: 200 })) }),
    output: f.map({ id: f.string(), secret: f.string(), code: f.string(), expiresAt: f.number() }),
    auth: 'none',
  }),
  tvApprove: endpoint({
    tag: 'TV sign-in',
    summary: 'Approve a TV sign-in from your signed-in phone',
    input: f.map({ id: f.string({ max: 64 }), secret: f.string({ max: 128 }) }),
    output: f.map({ ok: f.boolean(), code: f.string(), device: f.optional(f.string()) }),
    errors: { 'not-found': 'The QR code expired or was used; show a new one on the TV' },
  }),
  tvClaim: endpoint({
    tag: 'TV sign-in',
    summary: 'The TV trades an approved request for a session token (once)',
    input: f.map({ id: f.string({ max: 64 }), secret: f.string({ max: 128 }) }),
    output: f.map({ state: f.enum(['waiting', 'approved', 'used', 'expired']), token: f.optional(f.string()) }),
    auth: 'none',
  }),
  grantsList: endpoint({
    tag: 'Grants',
    summary: 'Folders shared with you, and folders you shared, inside DriveShare',
    input: f.map({}),
    output: f.map({ withMe: f.array(GRANT), byMe: f.array(GRANT), caps: f.array(CAP) }),
  }),
  grantSave: endpoint({
    tag: 'Grants',
    summary: 'Share one of your folders with a Google account inside DriveShare (or change its role)',
    input: f.map({
      folderId: f.string({ min: 1, max: 128 }),
      email: f.string({ min: 3, max: 254 }),
      role: f.enum(['admin', 'viewer']),
    }),
    output: f.map({ grant: GRANT }),
    errors: { 'failed-precondition': 'needs-full-drive: connect your Drive first', 'invalid-argument': 'Not a folder of yours, or not an email' },
  }),
  grantDelete: endpoint({
    tag: 'Grants',
    summary: 'Stop sharing (the owner), or leave a folder shared with you (the grantee)',
    input: f.map({ grantId: f.string({ max: 64 }) }),
    output: f.map({ ok: f.boolean() }),
    errors: { 'not-found': 'No such grant' },
  }),
  capSet: endpoint({
    tag: 'Folder caps',
    summary: 'Put a size cap on one of your folders (0 removes it). usedBytes/files: what it holds, from your browser\'s size index (else 0 until capRecount counts it)',
    input: f.map({
      folderId: f.string({ min: 1, max: 128 }), capBytes: f.number({ int: true, min: 0 }),
      usedBytes: f.optional(f.number({ int: true, min: 0 })), files: f.optional(f.number({ int: true, min: 0 })),
    }),
    output: f.map({ cap: f.optional(CAP) }),
    errors: { 'invalid-argument': 'Not a folder of yours', 'failed-precondition': 'needs-full-drive: connect your Drive first' },
  }),
  capRecount: endpoint({
    tag: 'Folder caps',
    summary: 'What a capped folder holds now: from your browser\'s size index (usedBytes/files), or counted here by walking the folder (big folders: minutes)',
    input: f.map({
      folderId: f.string({ min: 1, max: 128 }),
      usedBytes: f.optional(f.number({ int: true, min: 0 })), files: f.optional(f.number({ int: true, min: 0 })),
    }),
    output: f.map({ cap: CAP }),
    errors: { 'not-found': 'That folder has no cap' },
  }),
  capCharge: endpoint({
    tag: 'Folder caps',
    summary: 'Your own app is about to upload `bytes` into `parentId`: refused when a capped folder above it would go over',
    input: f.map({ parentId: f.string({ min: 1, max: 128 }), bytes: f.number({ int: true, min: 0 }) }),
    output: f.map({ ok: f.boolean() }),
    errors: { 'resource-exhausted': 'The folder is full (its cap)' },
  }),
  gatewayGrant: endpoint({
    tag: 'Gateway',
    summary: 'For the gateway only (needs its key): the grant behind a request, and the owner\'s access token',
    input: f.map({
      grantId: f.string({ max: 64 }), key: f.string({ max: 200 }),
      /** An upload of `charge` bytes into `chargeParent` is about to start: check and count it against folder caps. */
      charge: f.optional(f.number({ int: true, min: 0 })), chargeParent: f.optional(f.string({ max: 128 })),
    }),
    output: f.map({
      folderId: f.string(), folderName: f.string(), role: f.enum(['admin', 'viewer', 'owner']), who: f.string(), whoName: f.string(),
      /** The owner has folder caps somewhere (else uploads need no charge call). */
      capped: f.boolean(), accessToken: f.string(), expiresAt: f.number(),
    }),
    errors: { 'permission-denied': 'Wrong key, or the grant is not yours', 'not-found': 'No such grant', 'resource-exhausted': 'The folder is full (its cap)' },
  }),
  createShare: endpoint({
    tag: 'Shares',
    summary: 'An upload link: for one of your folders (folderId), or a new folder in DriveShare/ (name)',
    input: f.map({
      name: f.optional(f.string({ min: 1, max: 120 })),
      /** Put the link on this existing folder (its size limit is the folder cap). */
      folderId: f.optional(f.string({ min: 1, max: 128 })),
      capBytes: f.optional(f.number({ int: true, min: 1 })),
      maxFileBytes: f.optional(f.number({ int: true, min: 0 })),
      password: f.optional(f.string({ max: 200 })),
    }),
    output: f.map({ shareId: f.string(), folderId: f.string() }),
    errors: { 'failed-precondition': 'Drive is not connected' },
  }),
  updateShare: endpoint({
    tag: 'Shares',
    summary: 'Change a share: name, cap, link, password, Drive view',
    input: f.map({
      shareId: f.string(),
      name: f.optional(f.string({ min: 1, max: 120 })),
      capBytes: f.optional(f.number({ int: true, min: 1 })),
      maxFileBytes: f.optional(f.number({ int: true, min: 0 })),
      enabled: f.optional(f.boolean()),
      uploadLink: f.optional(f.boolean()),
      /** '' removes the password. */
      password: f.optional(f.string({ max: 200 })),
      rotateSecret: f.optional(f.boolean()),
      publicView: f.optional(f.boolean()),
    }),
    output: f.map({ ok: f.boolean(), warnings: f.array(f.string()) }),
    errors: { 'not-found': 'No such share' },
  }),
  deleteShare: endpoint({
    tag: 'Shares',
    summary: 'Forget a share; optionally move its Drive folder to the bin',
    input: f.map({ shareId: f.string(), trashFolder: f.boolean() }),
    output: f.map({ ok: f.boolean() }),
    errors: { 'not-found': 'No such share' },
  }),
  syncShare: endpoint({
    tag: 'Shares',
    summary: 'Count what is really in the folder now (and drop stale upload reservations)',
    input: f.map({ shareId: f.string() }),
    output: f.map({ usedBytes: f.number(), fileCount: f.number(), reservedBytes: f.number() }),
    errors: { 'not-found': 'No such share' },
  }),
  shareInfo: endpoint({
    tag: 'Upload link',
    summary: 'What an upload link points at: name, cap, room left',
    input: f.map({ shareId: f.string(), secret: f.string() }),
    output: shareInfo,
    errors: { 'not-found': 'The link is wrong or was turned off' },
    auth: 'none',
  }),
  startUpload: endpoint({
    tag: 'Upload link',
    summary: 'Hold room under the cap and open a Drive upload the browser sends the bytes to',
    input: f.map({
      shareId: f.string(),
      secret: f.string(),
      password: f.optional(f.string({ max: 200 })),
      name: f.string({ min: 1, max: 500 }),
      size: f.number({ int: true, min: 0 }),
      mime: f.optional(f.string({ max: 200 })),
      by: f.optional(f.string({ max: 80 })),
    }),
    output: f.map({ uploadId: f.string(), url: f.string() }),
    errors: {
      'not-found': 'The link is wrong or was turned off',
      unauthenticated: 'Wrong password',
      'resource-exhausted': 'Not enough room left under the cap',
      'out-of-range': 'The file is larger than this link allows',
    },
    auth: 'none',
  }),
  startUploads: endpoint({
    tag: 'Upload link',
    summary: 'startUpload for up to 20 files in one call (each gets its own Drive session, or an error)',
    input: f.map({
      shareId: f.string(),
      secret: f.string(),
      password: f.optional(f.string({ max: 200 })),
      by: f.optional(f.string({ max: 80 })),
      files: f.array(f.map({ name: f.string({ min: 1, max: 500 }), size: f.number({ int: true, min: 0 }), mime: f.optional(f.string({ max: 200 })) }), { max: 20 }),
    }),
    output: f.map({ uploads: f.array(f.map({ uploadId: f.optional(f.string()), url: f.optional(f.string()), error: f.optional(f.string()), code: f.optional(f.string()) })) }),
    errors: { 'not-found': 'The link is wrong or was turned off', unauthenticated: 'Wrong password' },
    auth: 'none',
  }),
  finishUploads: endpoint({
    tag: 'Upload link',
    summary: 'finishUpload for up to 50 files in one call; returns the share\'s usage after',
    input: f.map({ shareId: f.string(), secret: f.string(), items: f.array(f.map({ uploadId: f.string(), fileId: f.optional(f.string()) }), { max: 50 }) }),
    output: f.map({
      results: f.array(f.map({ uploadId: f.string(), ok: f.boolean(), error: f.optional(f.string()) })),
      usedBytes: f.number(), reservedBytes: f.number(), capBytes: f.number(),
    }),
    errors: { 'not-found': 'The link is wrong or was turned off' },
    auth: 'none',
  }),
  finishUpload: endpoint({
    tag: 'Upload link',
    summary: 'Count a finished upload against the cap',
    input: f.map({ shareId: f.string(), secret: f.string(), uploadId: f.string(), fileId: f.optional(f.string()) }),
    output: f.map({ ok: f.boolean(), usedBytes: f.number() }),
    errors: { 'not-found': 'Unknown upload', 'failed-precondition': 'The upload has not reached Drive' },
    auth: 'none',
  }),
});
