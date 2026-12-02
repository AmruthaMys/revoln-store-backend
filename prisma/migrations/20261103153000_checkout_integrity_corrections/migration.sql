-- This correction is wholly transactional in PostgreSQL; failures leave the
-- schema unchanged.
BEGIN;

-- Preserve COD collector attribution: a referenced collector cannot be deleted.
ALTER TABLE "PaymentAttempt"
  DROP CONSTRAINT "PaymentAttempt_collectedById_fkey";

ALTER TABLE "PaymentAttempt"
  ADD CONSTRAINT "PaymentAttempt_collectedById_fkey"
  FOREIGN KEY ("collectedById") REFERENCES "User"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

-- Composite candidate keys used by the consistency foreign keys below.
CREATE UNIQUE INDEX "Order_id_couponId_key"
  ON "Order"("id", "couponId");

CREATE UNIQUE INDEX "PaymentAttempt_id_orderId_key"
  ON "PaymentAttempt"("id", "orderId");

CREATE UNIQUE INDEX "CouponReservation_orderId_couponId_key"
  ON "CouponReservation"("orderId", "couponId");

-- A coupon reservation can only reference the coupon selected on that order.
ALTER TABLE "CouponReservation"
  DROP CONSTRAINT "CouponReservation_orderId_fkey";

ALTER TABLE "CouponReservation"
  ADD CONSTRAINT "CouponReservation_orderId_couponId_fkey"
  FOREIGN KEY ("orderId", "couponId") REFERENCES "Order"("id", "couponId")
  ON DELETE RESTRICT ON UPDATE RESTRICT;

-- An attempt referenced by a refund must belong to the refund's order.
ALTER TABLE "PaymentRefund"
  DROP CONSTRAINT "PaymentRefund_paymentAttemptId_fkey";

ALTER TABLE "PaymentRefund"
  ADD CONSTRAINT "PaymentRefund_paymentAttemptId_orderId_fkey"
  FOREIGN KEY ("paymentAttemptId", "orderId")
  REFERENCES "PaymentAttempt"("id", "orderId")
  ON DELETE RESTRICT ON UPDATE RESTRICT;

-- Webhook attempt references must match the associated order. Keep both IDs
-- nullable for unlinked events; deleting an attempt nulls both composite keys.
ALTER TABLE "PaymentWebhookEvent"
  DROP CONSTRAINT "PaymentWebhookEvent_paymentAttemptId_fkey";

ALTER TABLE "PaymentWebhookEvent"
  ADD CONSTRAINT "PaymentWebhookEvent_attempt_requires_order_check"
  CHECK ("paymentAttemptId" IS NULL OR "orderId" IS NOT NULL);

ALTER TABLE "PaymentWebhookEvent"
  ADD CONSTRAINT "PaymentWebhookEvent_paymentAttemptId_orderId_fkey"
  FOREIGN KEY ("paymentAttemptId", "orderId")
  REFERENCES "PaymentAttempt"("id", "orderId")
  ON DELETE SET NULL ON UPDATE RESTRICT;

-- InventoryReservation stores orderId/productId for efficient lookup. Enforce
-- that each pair belongs to an OrderItem without adding a uniqueness constraint
-- that could reject duplicate historical OrderItem rows.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM "InventoryReservation" AS reservation
    WHERE NOT EXISTS (
      SELECT 1
      FROM "OrderItem" AS item
      WHERE item."orderId" = reservation."orderId"
        AND item."productId" = reservation."productId"
    )
  ) THEN
    RAISE EXCEPTION 'Existing InventoryReservation rows must match an OrderItem before this migration';
  END IF;
END;
$$;

CREATE FUNCTION "revoln_check_inventory_reservation_order_item"()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  PERFORM 1
  FROM "OrderItem"
  WHERE "orderId" = NEW."orderId"
    AND "productId" = NEW."productId"
  FOR KEY SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'InventoryReservation must match an OrderItem for the same order and product'
      USING ERRCODE = '23503', CONSTRAINT = 'InventoryReservation_order_item_fkey';
  END IF;

  RETURN NEW;
END;
$$;

CREATE FUNCTION "revoln_prevent_removing_reserved_order_item"()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'UPDATE'
    AND NEW."orderId" = OLD."orderId"
    AND NEW."productId" = OLD."productId" THEN
    RETURN NEW;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM "InventoryReservation"
    WHERE "orderId" = OLD."orderId"
      AND "productId" = OLD."productId"
  ) THEN
    RAISE EXCEPTION 'OrderItem cannot be removed while an InventoryReservation references its order and product'
      USING ERRCODE = '23503', CONSTRAINT = 'InventoryReservation_order_item_fkey';
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "InventoryReservation_order_item_check"
  BEFORE INSERT OR UPDATE ON "InventoryReservation"
  FOR EACH ROW EXECUTE FUNCTION "revoln_check_inventory_reservation_order_item"();

CREATE TRIGGER "OrderItem_reserved_inventory_check"
  BEFORE DELETE OR UPDATE ON "OrderItem"
  FOR EACH ROW EXECUTE FUNCTION "revoln_prevent_removing_reserved_order_item"();

COMMIT;
