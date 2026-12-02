BEGIN;

CREATE TYPE "ProductSize" AS ENUM ('S', 'M', 'L', 'XL', 'XXL');

CREATE TABLE "ProductVariant" (
    "id" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "size" "ProductSize" NOT NULL,
    "stock" INTEGER NOT NULL DEFAULT 0,
    "isActive" BOOLEAN NOT NULL DEFAULT TRUE,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "ProductVariant_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ProductVariant_stock_nonnegative_check" CHECK ("stock" >= 0)
);

ALTER TABLE "CartItem" ADD COLUMN "variantId" TEXT;
ALTER TABLE "InventoryReservation" ADD COLUMN "variantId" TEXT;
ALTER TABLE "OrderItem" ADD COLUMN "sizeSnapshot" TEXT;

DROP INDEX "CartItem_userId_productId_key";
CREATE UNIQUE INDEX "CartItem_userId_productId_variantId_key"
    ON "CartItem"("userId", "productId", "variantId");
CREATE UNIQUE INDEX "CartItem_userId_productId_null_variant_key"
    ON "CartItem"("userId", "productId")
    WHERE "variantId" IS NULL;

DROP INDEX "InventoryReservation_orderId_productId_key";
CREATE UNIQUE INDEX "InventoryReservation_orderId_productId_variantId_key"
    ON "InventoryReservation"("orderId", "productId", "variantId");
CREATE UNIQUE INDEX "InventoryReservation_orderId_productId_null_variant_key"
    ON "InventoryReservation"("orderId", "productId")
    WHERE "variantId" IS NULL;

CREATE UNIQUE INDEX "ProductVariant_productId_size_key"
    ON "ProductVariant"("productId", "size");
CREATE UNIQUE INDEX "ProductVariant_productId_id_key"
    ON "ProductVariant"("productId", "id");
CREATE INDEX "ProductVariant_productId_isActive_stock_idx"
    ON "ProductVariant"("productId", "isActive", "stock");
CREATE INDEX "CartItem_variantId_idx" ON "CartItem"("variantId");
CREATE INDEX "InventoryReservation_variantId_status_idx"
    ON "InventoryReservation"("variantId", "status");

ALTER TABLE "ProductVariant"
    ADD CONSTRAINT "ProductVariant_productId_fkey"
    FOREIGN KEY ("productId") REFERENCES "Product"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "CartItem"
    ADD CONSTRAINT "CartItem_productId_variantId_fkey"
    FOREIGN KEY ("productId", "variantId")
    REFERENCES "ProductVariant"("productId", "id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "InventoryReservation"
    ADD CONSTRAINT "InventoryReservation_productId_variantId_fkey"
    FOREIGN KEY ("productId", "variantId")
    REFERENCES "ProductVariant"("productId", "id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

COMMIT;
