-- When the app made an application from a job mail by itself (owner, 27 Nov 2026). Existing rows: never.
ALTER TABLE "emails" ADD COLUMN "applicationMadeAt" TIMESTAMP(3);
