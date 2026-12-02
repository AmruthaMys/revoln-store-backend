-- Add immutable purchase display fields and COD collection reference metadata.
-- Nullable columns preserve every historical order and payment attempt.
ALTER TABLE "OrderItem"
  ADD COLUMN "productNameSnapshot" TEXT,
  ADD COLUMN "productSkuSnapshot" TEXT,
  ADD COLUMN "productImageSnapshot" TEXT;

ALTER TABLE "PaymentAttempt"
  ADD COLUMN "collectionReference" TEXT;
