-- Marks ordinary draft autosaves so consecutive ones by the same person can share one stored revision.
-- Existing rows stay false: they are never merged or removed by this change.
ALTER TABLE "EscalaRevision" ADD COLUMN "autosave" BOOLEAN NOT NULL DEFAULT false;
