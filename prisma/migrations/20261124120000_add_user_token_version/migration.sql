-- Add per-user access-token revocation state. Existing users start at version 0.
ALTER TABLE "User"
ADD COLUMN "tokenVersion" INTEGER NOT NULL DEFAULT 0;
