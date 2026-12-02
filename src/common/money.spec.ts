import { DiscountType } from '@prisma/client';
import { calculateDiscount } from './money';

describe('calculateDiscount', () => {
  it('calculates percentage discounts below and at the maximum cap', () => {
    expect(calculateDiscount(1_000, DiscountType.PERCENTAGE, '20.00', '500.00')).toBe(200);
    expect(calculateDiscount(2_500, DiscountType.PERCENTAGE, '20.00', '500.00')).toBe(500);
  });

  it('caps percentage discounts above the maximum', () => {
    expect(calculateDiscount(3_998, DiscountType.PERCENTAGE, '20.00', '500.00')).toBe(500);
  });

  it('treats a zero maximum discount as a zero discount', () => {
    expect(calculateDiscount(3_998, DiscountType.PERCENTAGE, '20.00', '0.00')).toBe(0);
  });

  it('applies fixed discounts and limits them to the subtotal', () => {
    expect(calculateDiscount(100, DiscountType.FIXED, '12.35', null)).toBe(12.35);
    expect(calculateDiscount(10, DiscountType.FIXED, '12.35', null)).toBe(10);
  });

  it('rounds percentage results to the nearest paisa using half-up rounding', () => {
    expect(calculateDiscount('10.05', DiscountType.PERCENTAGE, '10.00', null)).toBe(1.01);
  });
});
