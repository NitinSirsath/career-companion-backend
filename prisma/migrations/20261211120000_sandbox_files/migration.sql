-- Files on sandbox mail sent from the app (owner, 11 Dec 2026). Dev mode only, as all sandbox mail.

-- CreateTable
CREATE TABLE "sandbox_files" (
    "messageId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "filename" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "size" INTEGER NOT NULL,
    "data" BYTEA NOT NULL,

    CONSTRAINT "sandbox_files_pkey" PRIMARY KEY ("messageId","position")
);

-- AddForeignKey
ALTER TABLE "sandbox_files" ADD CONSTRAINT "sandbox_files_messageId_fkey" FOREIGN KEY ("messageId") REFERENCES "sandbox_messages"("id") ON DELETE CASCADE ON UPDATE CASCADE;

