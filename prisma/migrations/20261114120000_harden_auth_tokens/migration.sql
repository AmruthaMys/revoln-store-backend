BEGIN;

ALTER TABLE "User" RENAME COLUMN "refreshToken" TO "refreshTokenHash";
ALTER TABLE "User" RENAME COLUMN "resetPasswordToken" TO "resetPasswordTokenHash";
ALTER TABLE "User" RENAME COLUMN "verificationToken" TO "verificationTokenHash";

UPDATE "User"
SET
  "refreshTokenHash" = NULL,
  "resetPasswordTokenHash" = NULL,
  "verificationTokenHash" = NULL;

ALTER TABLE "User"
ADD COLUMN "verificationTokenExpires" TIMESTAMP(3);

COMMIT;