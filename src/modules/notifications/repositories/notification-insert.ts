import { NotificationType, Prisma } from '@prisma/client';
import type { NotificationWithActor } from './notification.repository';

export const notificationActorInclude = {
  actor: { include: { profile: true } },
} as const;

export type NotificationInsertInput = {
  id: string;
  recipientId: string;
  actorId?: string | null;
  type: NotificationType;
  title: string;
  body?: string;
  payload?: Prisma.InputJsonValue;
  dedupeKey?: string | null;
};

/**
 * Insert one notification inside an open transaction. With a dedupeKey, a
 * concurrent duplicate is skipped and the existing row is returned — never by
 * catching P2002, which would abort the interactive transaction.
 */
export async function insertNotificationOnce(
  tx: Prisma.TransactionClient,
  input: NotificationInsertInput,
): Promise<NotificationWithActor> {
  const data = {
    id: input.id,
    recipientId: input.recipientId,
    actorId: input.actorId ?? null,
    type: input.type,
    title: input.title,
    body: input.body ?? '',
    payload: input.payload ?? {},
    dedupeKey: input.dedupeKey ?? null,
  };

  if (!input.dedupeKey) {
    return tx.notification.create({
      data,
      include: notificationActorInclude,
    });
  }

  await tx.notification.createMany({
    data: [data],
    skipDuplicates: true,
  });
  const existing = await tx.notification.findFirst({
    where: {
      recipientId: input.recipientId,
      dedupeKey: input.dedupeKey,
    },
    include: notificationActorInclude,
  });
  if (!existing) {
    throw new Error('Notification insert did not leave a readable row');
  }
  return existing;
}
