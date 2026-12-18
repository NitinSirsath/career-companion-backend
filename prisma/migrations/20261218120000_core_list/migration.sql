-- The core list (owner, 18 Dec 2026): when a user joined it. Null: not on it, or left it.

-- AlterTable
ALTER TABLE "users" ADD COLUMN "coreMemberAt" TIMESTAMP(3);
