/**
 * The core list (owner, 18 Dec 2026): early users who chose to join. Their requests come first,
 * and the owner writes to them by mail himself; the app sends them nothing.
 */
import type { AdminCoreMember, CoreMembership } from '../contracts/coreList';
import { prisma } from '../db/prisma';
import { logEvent } from '../utils/log';

const membership = (coreMemberAt: Date | null): CoreMembership => ({
  member: coreMemberAt !== null,
  since: coreMemberAt?.toISOString() ?? null,
});

export async function readCoreMembership(userId: string): Promise<CoreMembership> {
  const user = await prisma.user.findUniqueOrThrow({
    where: { id: userId },
    select: { coreMemberAt: true },
  });
  return membership(user.coreMemberAt);
}

/** Joins or leaves. Joining again keeps the first date; leaving when not a member changes nothing. */
export async function setCoreMembership(userId: string, member: boolean): Promise<CoreMembership> {
  // One conditional write each way, so two clicks at once cannot move the date.
  const changed = await prisma.user.updateMany({
    where: { id: userId, coreMemberAt: member ? null : { not: null } },
    data: { coreMemberAt: member ? new Date() : null },
  });
  if (changed.count > 0) logEvent(member ? 'core_list_joined' : 'core_list_left', { userId });
  return readCoreMembership(userId);
}

/** Every member, newest first, for the Admin page. */
export async function listCoreMembers(): Promise<AdminCoreMember[]> {
  const rows = await prisma.user.findMany({
    where: { coreMemberAt: { not: null } },
    orderBy: [{ coreMemberAt: 'desc' }, { email: 'asc' }],
    select: { email: true, name: true, coreMemberAt: true },
  });
  return rows.flatMap((row) =>
    row.coreMemberAt
      ? [{ email: row.email, name: row.name, joinedAt: row.coreMemberAt.toISOString() }]
      : [],
  );
}
