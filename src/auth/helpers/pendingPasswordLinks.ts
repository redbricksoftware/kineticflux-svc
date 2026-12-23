import type { EntityManager } from 'typeorm';
import type { PasswordLinkCode } from '../utils/passwordLink.util.js';

/**
 * A link is good from before its mail is sent: the person may click at once, or this
 * process may end in between. Until the mail went out the last link stays good as well,
 * because that may be the only one that ever arrives. (svc-973-03)
 *
 * Whatever changes the user's own code locks the user first, so all of this does too.
 */
type Db = Pick<EntityManager, 'query'>;

/** Before the mail. The id says which of two was asked for later. */
export async function addPendingLink(db: Db, userId: string, { stored }: PasswordLinkCode): Promise<string> {
  await db.query(`DELETE FROM "password_link_codes_pending" WHERE "userId" = $1 AND "expiresAt" < now()`, [userId]);
  const [{ id }] = await db.query<Array<{ id: string }>>(`INSERT INTO "password_link_codes_pending" ("userId", "codeHash", "expiresAt") VALUES ($1, $2, $3) RETURNING "id"`, [userId, stored.passwordResetCodeHash, stored.passwordResetCodeExpiresAt]);
  return id;
}

/** The mail did not go out. */
export async function dropPendingLink(db: Db, id: string): Promise<void> {
  await db.query(`DELETE FROM "password_link_codes_pending" WHERE "id" = $1`, [id]);
}

/**
 * The mail went out: from now on this is the only link, except for one that was asked for
 * later. Does nothing if it was used meanwhile, or if a later one took its place.
 */
export async function settlePendingLink(em: Db, userId: string, id: string): Promise<void> {
  await em.query(`SELECT 1 FROM "users" WHERE "userId" = $1 FOR NO KEY UPDATE`, [userId]);
  await em.query(
    `WITH gone AS (DELETE FROM "password_link_codes_pending" WHERE "userId" = $1 AND "id" <= $2 AND EXISTS (SELECT 1 FROM "password_link_codes_pending" WHERE "id" = $2) RETURNING "id", "codeHash", "expiresAt")
     UPDATE "users" SET "passwordResetCodeHash" = gone."codeHash", "passwordResetCodeExpiresAt" = gone."expiresAt" FROM gone WHERE "userId" = $1 AND gone."id" = $2`,
    [userId, id],
  );
}

/** The hashes of those that are good now. */
export async function pendingLinks(db: Db, userId: string): Promise<string[]> {
  const rows = await db.query<Array<{ codeHash: string }>>(`SELECT "codeHash" FROM "password_link_codes_pending" WHERE "userId" = $1 AND "expiresAt" > now()`, [userId]);
  return rows.map((r) => r.codeHash);
}

/** A password was set, or staff took it away: no link from before is good any more. */
export async function endPendingLinks(em: Db, userId: string): Promise<void> {
  await em.query(`DELETE FROM "password_link_codes_pending" WHERE "userId" = $1`, [userId]);
}
