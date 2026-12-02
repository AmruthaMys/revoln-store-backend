import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { Test, TestingModule } from '@nestjs/testing';
import { CartService } from './cart.service';
import { PrismaService } from '../prisma/prisma.service';

describe('CartService', () => {
  let service: CartService;
  let prisma: any;
  let tx: any;

  const product = { id: 'product-1', name: 'Beige Polo', stock: 20, isActive: true, price: '19.99', variants: [] };

  beforeEach(async () => {
    tx = {
      $queryRaw: jest.fn().mockResolvedValue([{ id: 'user-1' }]),
      product: { findUnique: jest.fn().mockResolvedValue(product) },
      cartItem: {
        findMany: jest.fn(),
        findUnique: jest.fn().mockResolvedValue(null),
        findFirst: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
        delete: jest.fn(),
      },
      productVariant: { findMany: jest.fn().mockResolvedValue([]) },
      coupon: { findUnique: jest.fn() },
    };
    prisma = {
      product: tx.product,
      cartItem: {
        ...tx.cartItem,
        deleteMany: jest.fn(),
      },
      coupon: tx.coupon,
      $transaction: jest.fn(async (operation: (transaction: unknown) => unknown) => operation(tx)),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [CartService, { provide: PrismaService, useValue: prisma }],
    }).compile();

    service = module.get<CartService>(CartService);
  });

  it('creates a new cart item when the requested quantity is in stock', async () => {
    const created = { id: 'cart-1', productId: product.id, quantity: 2 };
    tx.cartItem.create.mockResolvedValue(created);

    await expect(service.addToCart('user-1', { productId: product.id, quantity: 2 })).resolves.toBe(created);
    expect(tx.cartItem.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ quantity: 2 }),
    }));
    expect(prisma.$transaction.mock.calls[0][1]).toEqual({
      isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
    });
  });

  it('rejects adding an inactive product', async () => {
    tx.product.findUnique.mockResolvedValue({ ...product, isActive: false });

    await expect(service.addToCart('user-1', { productId: product.id, quantity: 1 }))
      .rejects.toBeInstanceOf(BadRequestException);
    expect(tx.cartItem.create).not.toHaveBeenCalled();
  });

  it('increments an existing cart item atomically when the combined quantity is in stock', async () => {
    tx.cartItem.findFirst.mockResolvedValue({ id: 'cart-1', quantity: 18 });
    const updated = { id: 'cart-1', productId: product.id, quantity: 20 };
    tx.cartItem.update.mockResolvedValue(updated);

    await expect(service.addToCart('user-1', { productId: product.id, quantity: 2 })).resolves.toBe(updated);
    expect(tx.cartItem.update).toHaveBeenCalledWith(expect.objectContaining({
      data: { quantity: { increment: 2 }, version: { increment: 1 } },
    }));
  });

  it('rejects an existing item when the requested addition exceeds stock', async () => {
    tx.cartItem.findFirst.mockResolvedValue({ id: 'cart-1', quantity: 19 });

    await expect(service.addToCart('user-1', { productId: product.id, quantity: 2 }))
      .rejects.toBeInstanceOf(BadRequestException);
    expect(tx.cartItem.update).not.toHaveBeenCalled();
  });

  it('rejects additions to an item already above stock without changing its quantity', async () => {
    tx.cartItem.findFirst.mockResolvedValue({ id: 'cart-1', quantity: 23 });

    await expect(service.addToCart('user-1', { productId: product.id, quantity: 1 }))
      .rejects.toBeInstanceOf(BadRequestException);
    expect(tx.cartItem.update).not.toHaveBeenCalled();
  });

  it('retries a duplicate-item conflict and increments the newly visible row', async () => {
    const duplicateConflict = Object.assign(new Error('unique conflict'), { code: 'P2002' });
    prisma.$transaction
      .mockRejectedValueOnce(duplicateConflict)
      .mockImplementationOnce((operation: (transaction: unknown) => unknown) => operation(tx));
    tx.cartItem.findFirst.mockResolvedValue({ id: 'cart-1', quantity: 1 });
    tx.cartItem.update.mockResolvedValue({ id: 'cart-1', quantity: 3 });

    await expect(service.addToCart('user-1', { productId: product.id, quantity: 2 }))
      .resolves.toMatchObject({ quantity: 3 });
    expect(prisma.$transaction).toHaveBeenCalledTimes(2);
    expect(tx.cartItem.update).toHaveBeenCalledWith(expect.objectContaining({
      data: { quantity: { increment: 2 }, version: { increment: 1 } },
    }));
  });

  it('retries a serialization conflict during a concurrent addition', async () => {
    const serializationConflict = Object.assign(new Error('serialization conflict'), { code: 'P2034' });
    prisma.$transaction
      .mockRejectedValueOnce(serializationConflict)
      .mockImplementationOnce((operation: (transaction: unknown) => unknown) => operation(tx));
    tx.cartItem.findFirst.mockResolvedValue({ id: 'cart-1', quantity: 1 });
    tx.cartItem.update.mockResolvedValue({ id: 'cart-1', quantity: 2 });

    await service.addToCart('user-1', { productId: product.id, quantity: 1 });

    expect(prisma.$transaction).toHaveBeenCalledTimes(2);
    expect(prisma.$transaction.mock.calls[0][1].isolationLevel)
      .toBe(Prisma.TransactionIsolationLevel.Serializable);
  });

  it('rechecks quantity updates after a serialization conflict', async () => {
    prisma.$transaction.mockClear();
    prisma.$transaction
      .mockRejectedValueOnce(Object.assign(new Error('serialization conflict'), { code: 'P2034' }))
      .mockImplementationOnce((operation: (transaction: unknown) => unknown) => operation(tx));
    tx.cartItem.findFirst.mockResolvedValue({ id: 'cart-1', quantity: 2, product, variant: null });
    tx.cartItem.update.mockResolvedValue({ id: 'cart-1', quantity: 3 });

    await expect(service.updateCartItem('user-1', 'cart-1', { quantity: 3 }))
      .resolves.toMatchObject({ quantity: 3 });

    expect(prisma.$transaction).toHaveBeenCalledTimes(2);
    expect(tx.cartItem.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'cart-1', userId: 'user-1' },
    }));
  });

  it('returns a retryable conflict after the bounded retry limit', async () => {
    prisma.$transaction.mockRejectedValue(Object.assign(new Error('serialization conflict'), { code: 'P2034' }));

    await expect(service.addToCart('user-1', { productId: product.id, quantity: 1 }))
      .rejects.toBeInstanceOf(ConflictException);
    expect(prisma.$transaction).toHaveBeenCalledTimes(3);
  });

  it('rejects invalid quantities before opening a transaction', async () => {
    await expect(service.addToCart('user-1', { productId: product.id, quantity: 1.5 }))
      .rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('updates an active cart item to an available quantity', async () => {
    tx.cartItem.findFirst.mockResolvedValue({ id: 'cart-1', quantity: 23, product });
    tx.cartItem.update.mockResolvedValue({ id: 'cart-1', quantity: 20 });

    await expect(service.updateCartItem('user-1', 'cart-1', { quantity: 20 }))
      .resolves.toMatchObject({ quantity: 20 });
    expect(tx.cartItem.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'cart-1', userId: 'user-1' },
    }));
    expect(tx.cartItem.update).toHaveBeenCalledWith(expect.objectContaining({ data: { quantity: 20, version: { increment: 1 } } }));
  });

  it('rejects updating an inactive cart item but leaves removal available', async () => {
    tx.cartItem.findFirst.mockResolvedValue({ id: 'cart-1', quantity: 2, product: { ...product, isActive: false } });

    await expect(service.updateCartItem('user-1', 'cart-1', { quantity: 1 }))
      .rejects.toBeInstanceOf(BadRequestException);
    expect(tx.cartItem.update).not.toHaveBeenCalled();

    prisma.cartItem.findFirst.mockResolvedValue({ id: 'cart-1', userId: 'user-1' });
    prisma.cartItem.delete.mockResolvedValue({});
    await expect(service.removeCartItem('user-1', 'cart-1'))
      .resolves.toEqual({ message: 'Cart item removed successfully' });
    expect(prisma.cartItem.delete).toHaveBeenCalledWith({ where: { id: 'cart-1' } });
  });

  it('rejects updating an item to a quantity above stock', async () => {
    tx.cartItem.findFirst.mockResolvedValue({ id: 'cart-1', quantity: 2, product, variant: null });

    await expect(service.updateCartItem('user-1', 'cart-1', { quantity: 21 }))
      .rejects.toBeInstanceOf(BadRequestException);
    expect(tx.cartItem.update).not.toHaveBeenCalled();
  });

  it('preserves an over-stock item until explicitly removed', async () => {
    prisma.cartItem.findFirst.mockResolvedValue({
      id: 'cart-1',
      userId: 'user-1',
      quantity: 23,
      product: { ...product, stock: 20, isActive: true, variants: [] },
    });
    prisma.cartItem.delete.mockResolvedValue({});

    await expect(service.removeCartItem('user-1', 'cart-1'))
      .resolves.toEqual({ message: 'Cart item removed successfully' });
    expect(prisma.cartItem.delete).toHaveBeenCalledWith({ where: { id: 'cart-1' } });
  });

  it('keeps item removal scoped to the authenticated owner', async () => {
    prisma.cartItem.findFirst.mockResolvedValue(null);

    await expect(service.removeCartItem('user-1', 'other-users-item'))
      .rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.cartItem.delete).not.toHaveBeenCalled();
  });

  it('returns over-stock items unchanged for display', async () => {
    prisma.cartItem.findMany.mockResolvedValue([{
      id: 'cart-1', quantity: 23, variant: null, product: { ...product, stock: 20, category: null, variants: [] },
    }]);

    const result = await service.getMyCart('user-1', true);

    expect(result.items[0].quantity).toBe(23);
    expect(result.items[0].itemTotal).toBe(459.77);
    expect(result.summary.subtotal).toBe(459.77);
    expect(prisma.cartItem.update).not.toHaveBeenCalled();
  });

  it('rejects coupon application for invalid, expired, or exhausted coupons', async () => {
    prisma.cartItem.findMany.mockResolvedValue([{
      id: 'cart-1', quantity: 1, variant: null, product: { ...product, category: null, variants: [] },
    }]);

    tx.coupon.findUnique.mockResolvedValue(null);
    await expect(service.applyCoupon('user-1', { code: 'MISSING' }))
      .rejects.toBeInstanceOf(NotFoundException);

    tx.coupon.findUnique.mockResolvedValue({
      id: 'coupon-1', code: 'EXPIRED', discountType: 'FIXED', discountValue: '1.00',
      maximumDiscount: null, minimumOrder: null, usageLimit: null, usedCount: 0,
      isActive: true, startDate: new Date(Date.now() - 86_400_000), endDate: new Date(Date.now() - 1),
    });
    await expect(service.applyCoupon('user-1', { code: 'EXPIRED' }))
      .rejects.toThrow('Coupon has expired');

    tx.coupon.findUnique.mockResolvedValue({
      id: 'coupon-1', code: 'LIMITED', discountType: 'FIXED', discountValue: '1.00',
      maximumDiscount: null, minimumOrder: null, usageLimit: 1, usedCount: 1,
      isActive: true, startDate: new Date(Date.now() - 1), endDate: new Date(Date.now() + 86_400_000),
    });
    await expect(service.applyCoupon('user-1', { code: 'LIMITED' }))
      .rejects.toThrow('Coupon usage limit reached');
  });

  it('enforces minimum order value using rounded paisa totals', async () => {
    prisma.cartItem.findMany.mockResolvedValue([{
      id: 'cart-1', quantity: 1, variant: null, product: { ...product, category: null, variants: [] },
    }]);
    tx.coupon.findUnique.mockResolvedValue({
      id: 'coupon-1', code: 'MINIMUM', discountType: 'FIXED', discountValue: '1.00',
      maximumDiscount: null, minimumOrder: '20.00', usageLimit: null, usedCount: 0,
      isActive: true, startDate: new Date(Date.now() - 1), endDate: new Date(Date.now() + 86_400_000),
    });

    await expect(service.applyCoupon('user-1', { code: 'MINIMUM' }))
      .rejects.toThrow('Minimum order amount of 20.00 is required');

    prisma.cartItem.findMany.mockResolvedValue([{
      id: 'cart-1', quantity: 2, variant: null, product: { ...product, category: null, variants: [] },
    }]);
    await expect(service.applyCoupon('user-1', { code: 'MINIMUM' }))
      .resolves.toMatchObject({ summary: { subtotal: '39.98', discount: '1.00', total: '38.98' } });
  });

  it('creates separate cart lines for different sizes of the same product', async () => {
    tx.productVariant.findMany.mockResolvedValue([
      { id: 'variant-s', size: 'S', stock: 4, isActive: true },
      { id: 'variant-m', size: 'M', stock: 3, isActive: true },
    ]);
    tx.cartItem.findFirst.mockResolvedValue(null);
    tx.cartItem.create.mockResolvedValue({ id: 'cart-item', productId: product.id });

    await service.addToCart('user-1', { productId: product.id, variantId: 'variant-s', quantity: 1 });
    await service.addToCart('user-1', { productId: product.id, variantId: 'variant-m', quantity: 1 });

    expect(tx.cartItem.findFirst).toHaveBeenNthCalledWith(1, {
      where: { userId: 'user-1', productId: product.id, variantId: 'variant-s' },
    });
    expect(tx.cartItem.findFirst).toHaveBeenNthCalledWith(2, {
      where: { userId: 'user-1', productId: product.id, variantId: 'variant-m' },
    });
    expect(tx.cartItem.create).toHaveBeenCalledTimes(2);
  });

  it('merges repeated additions for the same size and validates that size stock', async () => {
    tx.productVariant.findMany.mockResolvedValue([
      { id: 'variant-l', size: 'L', stock: 3, isActive: true },
    ]);
    tx.cartItem.findFirst.mockResolvedValue({ id: 'cart-l', quantity: 1 });
    tx.cartItem.update.mockResolvedValue({ id: 'cart-l', quantity: 3 });

    await expect(service.addToCart('user-1', {
      productId: product.id,
      variantId: 'variant-l',
      quantity: 2,
    })).resolves.toMatchObject({ quantity: 3 });

    expect(tx.cartItem.update).toHaveBeenCalledWith(expect.objectContaining({
      data: { quantity: { increment: 2 }, version: { increment: 1 } },
    }));

    tx.cartItem.findFirst.mockResolvedValue({ id: 'cart-l', quantity: 2 });
    await expect(service.addToCart('user-1', {
      productId: product.id,
      variantId: 'variant-l',
      quantity: 2,
    })).rejects.toThrow('Insufficient stock');
  });

  it('requires an active, stocked variant for products with size variants', async () => {
    tx.productVariant.findMany.mockResolvedValue([
      { id: 'variant-xl', size: 'XL', stock: 0, isActive: true },
      { id: 'variant-xxl', size: 'XXL', stock: 5, isActive: false },
    ]);

    await expect(service.addToCart('user-1', { productId: product.id, quantity: 1 }))
      .rejects.toThrow('Select a size');
    await expect(service.addToCart('user-1', { productId: product.id, variantId: 'variant-xl', quantity: 1 }))
      .rejects.toThrow('Insufficient stock');
    await expect(service.addToCart('user-1', { productId: product.id, variantId: 'variant-xxl', quantity: 1 }))
      .rejects.toThrow('size is unavailable');
    expect(tx.cartItem.create).not.toHaveBeenCalled();
  });

  it('validates cart quantity changes against the selected size stock', async () => {
    tx.cartItem.findFirst.mockResolvedValue({
      id: 'cart-item',
      quantity: 1,
      product: { ...product, variants: [{ id: 'variant-s' }] },
      variant: { id: 'variant-s', size: 'S', stock: 2, isActive: true },
    });

    await expect(service.updateCartItem('user-1', 'cart-item', { quantity: 3 }))
      .rejects.toThrow('Insufficient stock');
    expect(tx.cartItem.update).not.toHaveBeenCalled();
  });

  it('does not use product stock for a variant-managed item missing its variant', async () => {
    tx.cartItem.findFirst.mockResolvedValue({
      id: 'cart-item',
      quantity: 1,
      product: { ...product, stock: 20, variants: [{ id: 'variant-s' }] },
      variant: null,
    });

    await expect(
      service.updateCartItem('user-1', 'cart-item', { quantity: 1 }),
    ).rejects.toThrow('needs a size selection');
    expect(tx.cartItem.update).not.toHaveBeenCalled();
  });
});
