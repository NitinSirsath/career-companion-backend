-- One push alert per mail that needs the user, decided when the AI first reads it (owner, 1 Dec 2026),
-- and a count of refusals in a row per device: the third removes the device.

-- CreateEnum
CREATE TYPE "MailAlertKind" AS ENUM ('STEP', 'FOLLOW_UP');

-- CreateEnum
CREATE TYPE "MailAlertStatus" AS ENUM ('PENDING', 'SENT', 'SKIPPED', 'FAILED');

-- AlterTable
ALTER TABLE "push_devices" ADD COLUMN     "failCount" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "mail_alerts" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "emailId" UUID NOT NULL,
    "kind" "MailAlertKind" NOT NULL,
    "dueAt" TIMESTAMP(3) NOT NULL,
    "status" "MailAlertStatus" NOT NULL DEFAULT 'PENDING',
    "sentDeviceIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "attemptCount" INTEGER NOT NULL DEFAULT 0,
    "claimedAt" TIMESTAMP(3),
    "sentAt" TIMESTAMP(3),
    "reason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "mail_alerts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "mail_alerts_emailId_key" ON "mail_alerts"("emailId");

-- CreateIndex
CREATE INDEX "mail_alerts_userId_status_dueAt_idx" ON "mail_alerts"("userId", "status", "dueAt");

-- AddForeignKey
ALTER TABLE "mail_alerts" ADD CONSTRAINT "mail_alerts_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "mail_alerts" ADD CONSTRAINT "mail_alerts_emailId_fkey" FOREIGN KEY ("emailId") REFERENCES "emails"("id") ON DELETE CASCADE ON UPDATE CASCADE;

