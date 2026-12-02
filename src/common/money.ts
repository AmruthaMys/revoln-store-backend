import { DiscountType } from '@prisma/client';

export type MoneyValue = number | string | { toString(): string };

export function toMinorUnits(value: MoneyValue): number {
  const amount = Number(value.toString());
  if (!Number.isFinite(amount) || Math.abs(amount) > Number.MAX_SAFE_INTEGER / 100) {
    throw new RangeError('Money value is outside the supported range.');
  }

  return Math.round(amount * 100 + Math.sign(amount) * Number.EPSILON);
}

export function fromMinorUnits(value: number): number {
  return Number((value / 100).toFixed(2));
}

export function calculateDiscount(
  subtotal: MoneyValue,
  discountType: DiscountType,
  discountValue: MoneyValue,
  maximumDiscount: MoneyValue | null | undefined,
): number {
  const subtotalCents = Math.max(0, toMinorUnits(subtotal));
  const valueCents = Math.max(0, toMinorUnits(discountValue));
  let discountCents: number;

  if (discountType === DiscountType.PERCENTAGE) {
    // Coupon percentage values are stored with two decimal places. 10000 basis
    // points represent 100%, so integer arithmetic avoids float rounding drift.
    const numerator = BigInt(subtotalCents) * BigInt(valueCents);
    discountCents = Number((numerator + 5_000n) / 10_000n);

    if (maximumDiscount !== null && maximumDiscount !== undefined) {
      discountCents = Math.min(discountCents, Math.max(0, toMinorUnits(maximumDiscount)));
    }
  } else {
    discountCents = valueCents;
  }

  return fromMinorUnits(Math.min(subtotalCents, discountCents));
}
