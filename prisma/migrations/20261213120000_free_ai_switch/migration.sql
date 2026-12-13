-- The owner's free AI switch on the Admin page (owner, 13 Dec 2026). One row at most, id 1.

-- CreateTable
CREATE TABLE "free_ai_switch" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "off" BOOLEAN NOT NULL,
    "changedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "free_ai_switch_pkey" PRIMARY KEY ("id")
);
