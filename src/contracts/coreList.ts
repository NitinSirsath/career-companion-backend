import { z } from 'zod';

// ─── The core list (owner, 18 Dec 2026) ──────────────────────────────────────
// Early users who chose to join: their requests come first, and the owner may write to them by
// mail. Joining is the user's own choice and can be undone.

// GET /api/core-list and POST /api/core-list answer with the session user's own membership.
export const CoreMembershipSchema = z.object({
  member: z.boolean(),
  /** When the user joined; null while not a member. */
  since: z.iso.datetime().nullable(),
});
export type CoreMembership = z.infer<typeof CoreMembershipSchema>;

// POST /api/core-list: join (`true`) or leave (`false`). Joining again keeps the first date.
export const SetCoreMembershipRequestSchema = z.strictObject({ member: z.boolean() });
export type SetCoreMembershipRequest = z.infer<typeof SetCoreMembershipRequestSchema>;

/** One member on the Admin page. */
export const AdminCoreMemberSchema = z.object({
  email: z.string(),
  name: z.string().nullable(),
  joinedAt: z.iso.datetime(),
});
export type AdminCoreMember = z.infer<typeof AdminCoreMemberSchema>;

// GET /api/admin/core-list: every member, newest first.
export const AdminCoreListResponseSchema = z.object({ members: z.array(AdminCoreMemberSchema) });
export type AdminCoreListResponse = z.infer<typeof AdminCoreListResponseSchema>;
