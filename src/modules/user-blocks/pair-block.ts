import { ForbiddenException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

/** Shown for a refused social write or a new obligation. It does not say which person blocked. */
export const PAIR_UNAVAILABLE = 'This action is unavailable';

/**
 * Same user-row order as refuseNewObligation: sorted ids, one FOR UPDATE each.
 * The pair advisory lock comes after those row locks, including when no
 * connection or block row exists yet. Ordinary reads do not call this.
 */
export async function lockUsersThenPair(
  tx: Prisma.TransactionClient,
  userA: string,
  userB: string,
): Promise<void> {
  const ids = [userA, userB].sort();
  for (const id of ids) {
    await tx.$queryRaw`
      SELECT id FROM users WHERE id = ${id}::uuid FOR UPDATE
    `;
  }
  const [userLowId, userHighId] = ids;
  await tx.$executeRaw`
    SELECT pg_advisory_xact_lock(hashtext(${userLowId}), hashtext(${userHighId}))
  `;
}

export async function pairBlocked(
  tx: Prisma.TransactionClient,
  userA: string,
  userB: string,
): Promise<boolean> {
  const rows = await tx.$queryRaw<Array<{ blocked: boolean }>>`
    SELECT EXISTS (
      SELECT 1 FROM user_blocks
      WHERE unblocked_at IS NULL
        AND (
          (blocker_user_id = ${userA}::uuid AND blocked_user_id = ${userB}::uuid)
          OR (blocker_user_id = ${userB}::uuid AND blocked_user_id = ${userA}::uuid)
        )
    ) AS blocked
  `;
  return rows[0]?.blocked === true;
}

/** Locks the pair, then refuses when either directional block is active. */
export async function assertPairOpen(
  tx: Prisma.TransactionClient,
  userA: string,
  userB: string,
): Promise<void> {
  await lockUsersThenPair(tx, userA, userB);
  if (await pairBlocked(tx, userA, userB)) {
    throw new ForbiddenException(PAIR_UNAVAILABLE);
  }
}
