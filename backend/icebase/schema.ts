import { collection, defineSchema, f, index } from '@panth977/icebase/schema';

/** One doc per Google account that signed in: the owner (admin) or a linked account. */
export const users = collection('users', {
  fields: {
    email: f.string(),
    name: f.string(),
    photo: f.optional(f.string()),
    role: f.enum(['admin', 'linked']),
    /** Drive access we hold for this account: 'file' (drive.file) or 'full' (drive). */
    driveScope: f.optional(f.enum(['file', 'full'])),
    createdAt: f.timestamp(),
    lastLogin: f.timestamp(),
  },
  indexes: [index('email')],
});

/** The Drive connection: an encrypted refresh token. Only functions read or write it. */
export const drive = collection('users/{uid}/private', {
  fields: {
    refreshToken: f.string(), scope: f.string(), updatedAt: f.timestamp(),
    /** Drive change-feed position of a linked account: the sweep walks its shares only when it has new files. */
    feedToken: f.optional(f.string()),
    /** The owner's change-feed position for finding files removed from a share in Google Drive (orphans). */
    orphanFeed: f.optional(f.string()),
  },
  indexes: [],
});

/**
 * Send to TV: what a phone (or laptop) asks the account's TV app to show. One doc, `now`, written by
 * the account's own browsers (rules check the shape) and watched by its TV. No function involved.
 */
export const remote = collection('users/{uid}/remote', {
  fields: {
    /** folder: open it; show: show its photos one by one; file: show this file. */
    kind: f.enum(['folder', 'show', 'file']),
    folderId: f.string({ max: 128 }),
    fileId: f.optional(f.string({ max: 128 })),
    name: f.string({ max: 300 }),
    /** A random id per send, so the same item sent twice still counts. */
    nonce: f.string({ max: 40 }),
    at: f.timestamp(),
  },
  indexes: [],
});

/**
 * Household profiles for shared screens (the TV): who may comment, share, edit or bin, and an
 * optional PIN (salted SHA-256). `profiles` is JSON; written by the account's own browsers.
 * A convenience lock for one family TV, not account security: anyone holding the account's
 * session can edit it.
 */
export const settings = collection('users/{uid}/settings', {
  fields: { profiles: f.string({ max: 20000 }), updatedAt: f.timestamp() },
  indexes: [],
});

/**
 * A shared folder in the owner's Drive with a size cap. Written only by functions;
 * the owner reads it (rules). `secret` is the upload link's key.
 */
export const shares = collection('shares', {
  fields: {
    ownerUid: f.string(),
    ownerEmail: f.string(),
    name: f.string({ max: 120 }),
    folderId: f.string(),
    /** The cap for everything in the folder, bytes. */
    capBytes: f.number({ int: true, min: 0 }),
    /** Largest single file, bytes (0 = no limit beyond the cap). */
    maxFileBytes: f.number({ int: true, min: 0 }),
    /** Bytes counted against the cap (finished uploads + files moved over + what sync found). */
    usedBytes: f.number({ int: true }),
    /** Bytes held by uploads in progress. */
    reservedBytes: f.number({ int: true }),
    fileCount: f.number({ int: true }),
    enabled: f.boolean(),
    /** Upload link on (anyone with the link may upload). */
    uploadLink: f.boolean(),
    secret: f.string(),
    /** scrypt hash of the optional link password: salt.hash (base64url). */
    passwordHash: f.optional(f.string()),
    /** Anyone with the link may also open the folder in Drive (read-only). */
    publicView: f.boolean(),
    /** Google accounts that drop files straight into the Drive folder; the sweep moves them to the owner. */
    linkedEmails: f.array(f.string(), { max: 50 }),
    /** Some linked email is set (so the scheduled sweep can find the shares it has work for). */
    linked: f.boolean(),
    createdAt: f.timestamp(),
    updatedAt: f.timestamp(),
    lastSync: f.optional(f.timestamp()),
    lastSweep: f.optional(f.timestamp()),
    lastError: f.optional(f.string()),
    /** Files from linked accounts still waiting after the last run (it ran out of time; the next run goes on). */
    sweepLeft: f.optional(f.number({ int: true, min: 0 })),
  },
  indexes: [index('ownerUid'), index('linkedEmails'), index('linked')],
});

/** One file sent through the upload link. */
export const uploads = collection('shares/{shareId}/uploads', {
  fields: {
    name: f.string(),
    size: f.number({ int: true, min: 0 }),
    mime: f.string(),
    /** Who sent it, as they typed it (optional). */
    by: f.optional(f.string({ max: 80 })),
    state: f.enum(['started', 'done', 'expired']),
    fileId: f.optional(f.string()),
    createdAt: f.timestamp(),
    /** The reservation lapses at this time if the upload never finishes. */
    expiresAt: f.timestamp(),
    finishedAt: f.optional(f.timestamp()),
  },
  indexes: [index('state', 'expiresAt'), index('createdAt')],
});

/** A file a linked account dropped into the folder, and what the sweep did with it. */
export const transfers = collection('shares/{shareId}/transfers', {
  fields: {
    name: f.string(),
    size: f.number({ int: true, min: 0 }),
    from: f.string(),
    /** 'deleted': someone removed it from the shared folder in Google Drive, so it went to the owner's bin. */
    state: f.enum(['moved', 'over-cap', 'failed', 'deleted']),
    error: f.optional(f.string()),
    at: f.timestamp(),
  },
  indexes: [index('at')],
});

/**
 * A TV (or any browser) asking to be signed in from a phone. The TV shows a QR code with the id and a
 * secret; the owner opens it on the phone and approves; the TV then trades id + secret for a session.
 * Anyone may read one by id (it holds no secret, only its state), so the TV can watch it.
 */
export const tvLogins = collection('tvLogins', {
  fields: {
    /** sha256 of the secret in the QR code (base64url). */
    secretHash: f.string(),
    /** Short code shown on both screens, so you can tell you approve the right TV. */
    code: f.string(),
    state: f.enum(['waiting', 'approved', 'used']),
    /** Browser of the TV, as it said (user agent, shortened). */
    device: f.optional(f.string({ max: 200 })),
    uid: f.optional(f.string()),
    email: f.optional(f.string()),
    createdAt: f.timestamp(),
    expiresAt: f.timestamp(),
  },
  indexes: [],
});

export const schema = defineSchema({ users, drive, remote, settings, shares, uploads, transfers, tvLogins });
