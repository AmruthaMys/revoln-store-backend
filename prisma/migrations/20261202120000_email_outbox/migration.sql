BEGIN;

CREATE TABLE "EmailOutbox" (
    "id" TEXT NOT NULL,
    "operation" TEXT NOT NULL,
    "payloadCiphertext" TEXT,
    "payloadIv" TEXT,
    "payloadAuthTag" TEXT,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "availableAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lockedAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3),
    "lastErrorCategory" TEXT,
    "sentAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "EmailOutbox_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "EmailOutbox_status_check"
        CHECK ("status" IN ('PENDING', 'PROCESSING', 'SENT', 'FAILED')),
    CONSTRAINT "EmailOutbox_attempts_check"
        CHECK ("attempts" >= 0),
    CONSTRAINT "EmailOutbox_payload_state_check"
        CHECK (
            (
                "status" IN ('PENDING', 'PROCESSING')
                AND "payloadCiphertext" IS NOT NULL
                AND "payloadIv" IS NOT NULL
                AND "payloadAuthTag" IS NOT NULL
            )
            OR (
                "status" IN ('SENT', 'FAILED')
                AND "payloadCiphertext" IS NULL
                AND "payloadIv" IS NULL
                AND "payloadAuthTag" IS NULL
            )
        )
);

CREATE INDEX "EmailOutbox_status_availableAt_createdAt_idx"
    ON "EmailOutbox"("status", "availableAt", "createdAt");
CREATE INDEX "EmailOutbox_status_lockedAt_idx"
    ON "EmailOutbox"("status", "lockedAt");
CREATE INDEX "EmailOutbox_status_expiresAt_idx"
    ON "EmailOutbox"("status", "expiresAt");

COMMIT;
