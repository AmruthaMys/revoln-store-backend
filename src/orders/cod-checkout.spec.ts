import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { OrdersService } from './orders.service';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';

describe('COD checkout foundation', () => {
  const userId = 'customer-1';
  const idempotencyKey = 'checkout-key-0001';
  const dto = { addressId: 'address-1' };
  const cartRow = {
    id: 'cart-item-1', userId, productId: 'product-1', variantId: null, quantity: 2, version: 4,
    product: { id: 'product-1', name: 'Classic Polo', sku: 'POLO-1', image: '/polo.jpg', price: new Prisma.Decimal('1299.00'), stock: 5, isActive: true },
  };
  const lockedProduct = { ...cartRow.product, stock: 5 };
  const savedOrder = { id: 'order-1', orderNumber: 'ORD-1', total: new Prisma.Decimal('2598.00'), items: [{ productNameSnapshot: 'Classic Polo', product: lockedProduct, quantity: 2, unitPrice: new Prisma.Decimal('1299.00') }] };

  const makeHarness = (overrides: Record<string, unknown> = {}) => {
    const tx: any = {
      $queryRaw: jest.fn()
        .mockResolvedValueOnce([{ id: userId }])
        .mockResolvedValueOnce([{ id: dto.addressId }])
        .mockResolvedValueOnce([lockedProduct])
        .mockResolvedValueOnce([]),
      order: {
        findUnique: jest.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(savedOrder),
        create: jest.fn().mockResolvedValue({ id: 'order-1', orderNumber: 'ORD-1' }),
      },
      cartItem: { findMany: jest.fn().mockResolvedValue([cartRow]), deleteMany: jest.fn().mockResolvedValue({ count: 1 }) },
      product: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      productVariant: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn(),
      },
      inventoryLog: {
        create: jest.fn().mockResolvedValue({}),
        createMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      orderItem: { createMany: jest.fn().mockResolvedValue({ count: 1 }) },
      inventoryReservation: { createMany: jest.fn().mockResolvedValue({ count: 1 }) },
      couponReservation: { create: jest.fn() },
      paymentAttempt: { create: jest.fn().mockResolvedValue({}) },
      coupon: { findUnique: jest.fn() },
    };
    Object.assign(tx, overrides);
    const prisma: any = {
      $transaction: jest.fn((callback: (transaction: any) => unknown) => callback(tx)),
      order: { findUnique: jest.fn().mockResolvedValue(null) },
      user: { findUnique: jest.fn().mockResolvedValue(null) },
    };
    const service = new OrdersService(prisma as PrismaService, { sendOrderStatusNotification: jest.fn() } as unknown as NotificationsService);
    return { service, prisma, tx };
  };

  it('creates a COD order from locked cart and product data and consumes only the snapshotted cart row', async () => {
    const { service, tx } = makeHarness();
    const response = await service.create(userId, dto as any, idempotencyKey);

    expect(response.order.id).toBe('order-1');
    expect(tx.order.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({
      status: 'CONFIRMED', paymentStatus: 'PENDING', paymentMethodType: 'COD', total: 2598,
      checkoutIdempotencyKey: idempotencyKey,
    }) }));
    expect(tx.orderItem.createMany).toHaveBeenCalledWith(expect.objectContaining({ data: [expect.objectContaining({
      sourceCartItemId: cartRow.id,
      sourceCartItemVersion: cartRow.version,
      productNameSnapshot: 'Classic Polo',
      sizeSnapshot: null,
    })] }));
    expect(tx.inventoryReservation.createMany).toHaveBeenCalledWith(expect.objectContaining({ data: [expect.objectContaining({
      productId: 'product-1', quantity: 2, status: 'HELD',
    })] }));
    expect(tx.paymentAttempt.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ method: 'COD', status: 'PENDING' }) }));
    expect(tx.cartItem.deleteMany).toHaveBeenCalledWith({ where: { userId, OR: [{ id: cartRow.id, version: 4, quantity: 2 }] } });
    expect(tx.inventoryLog.createMany).toHaveBeenCalledWith({ data: [{
      productId: 'product-1', type: 'SALE', quantity: 2, previousQty: 5, currentQty: 3,
      note: 'Stock reserved for COD checkout', createdBy: userId,
    }] });
    expect(tx.inventoryLog.create).not.toHaveBeenCalled();
  });

  it('rejects an empty cart before creating an order', async () => {
    const { service, tx } = makeHarness({ cartItem: { findMany: jest.fn().mockResolvedValue([]) } });
    await expect(service.create(userId, dto as any, idempotencyKey)).rejects.toBeInstanceOf(BadRequestException);
    expect(tx.order.create).not.toHaveBeenCalled();
  });

  it('rolls back when the cart snapshot rows no longer match at consumption time', async () => {
    const { service, tx } = makeHarness({ cartItem: {
      findMany: jest.fn().mockResolvedValue([cartRow]), deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
    } });
    await expect(service.create(userId, dto as any, idempotencyKey)).rejects.toBeInstanceOf(ConflictException);
    expect(tx.order.create).toHaveBeenCalledTimes(1);
    expect(tx.cartItem.deleteMany).toHaveBeenCalledTimes(1);
  });

  it('rejects an address that is not owned by the authenticated user', async () => {
    const { service } = makeHarness({ $queryRaw: jest.fn().mockResolvedValueOnce([{ id: userId }]).mockResolvedValueOnce([]) });
    await expect(service.create(userId, dto as any, idempotencyKey)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('rejects inactive products and insufficient stock before order creation', async () => {
    const inactive = makeHarness({
      $queryRaw: jest.fn()
        .mockResolvedValueOnce([{ id: userId }])
        .mockResolvedValueOnce([{ id: dto.addressId }])
        .mockResolvedValueOnce([{ ...lockedProduct, isActive: false }])
        .mockResolvedValueOnce([]),
    });
    await expect(inactive.service.create(userId, dto as any, idempotencyKey)).rejects.toThrow('unavailable');
    expect(inactive.tx.order.create).not.toHaveBeenCalled();

    const outOfStock = makeHarness({ product: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) } });
    await expect(outOfStock.service.create(userId, dto as any, idempotencyKey)).rejects.toThrow('out of stock');
    expect(outOfStock.tx.order.create).not.toHaveBeenCalled();
  });

  it('reserves the selected size stock and persists its order-item size snapshot', async () => {
    const cartRows = [
      { ...cartRow, id: 'cart-s', variantId: 'variant-s', quantity: 1 },
      { ...cartRow, id: 'cart-m', variantId: 'variant-m', quantity: 2 },
    ];
    const { service, tx } = makeHarness({
      $queryRaw: jest.fn()
        .mockResolvedValueOnce([{ id: userId }])
        .mockResolvedValueOnce([{ id: dto.addressId }])
        .mockResolvedValueOnce([lockedProduct])
        .mockResolvedValueOnce([
          { id: 'variant-m', productId: 'product-1', size: 'M', stock: 5, isActive: true },
          { id: 'variant-s', productId: 'product-1', size: 'S', stock: 4, isActive: true },
        ]),
      cartItem: {
        findMany: jest.fn().mockResolvedValue(cartRows),
        deleteMany: jest.fn().mockResolvedValue({ count: 2 }),
      },
      productVariant: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    });

    await service.create(userId, dto as any, idempotencyKey);

    expect(tx.product.updateMany).not.toHaveBeenCalled();
    expect(tx.productVariant.updateMany).toHaveBeenCalledTimes(2);
    expect(tx.orderItem.createMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.arrayContaining([
        expect.objectContaining({ sizeSnapshot: 'S' }),
        expect.objectContaining({ sizeSnapshot: 'M' }),
      ]),
    }));
    expect(tx.inventoryReservation.createMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.arrayContaining([
        expect.objectContaining({ variantId: 'variant-s' }),
        expect.objectContaining({ variantId: 'variant-m' }),
      ]),
    }));
  });

  it('rejects variant checkout when the selected size is inactive or insufficiently stocked', async () => {
    const inactive = makeHarness({
      $queryRaw: jest.fn()
        .mockResolvedValueOnce([{ id: userId }])
        .mockResolvedValueOnce([{ id: dto.addressId }])
        .mockResolvedValueOnce([lockedProduct])
        .mockResolvedValueOnce([
          { id: 'variant-m', productId: 'product-1', size: 'M', stock: 5, isActive: false },
        ]),
      cartItem: {
        findMany: jest.fn().mockResolvedValue([{ ...cartRow, variantId: 'variant-m' }]),
        deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    });
    await expect(inactive.service.create(userId, dto as any, idempotencyKey))
      .rejects.toThrow('selected size is unavailable');
    expect(inactive.tx.order.create).not.toHaveBeenCalled();

    const insufficient = makeHarness({
      $queryRaw: jest.fn()
        .mockResolvedValueOnce([{ id: userId }])
        .mockResolvedValueOnce([{ id: dto.addressId }])
        .mockResolvedValueOnce([lockedProduct])
        .mockResolvedValueOnce([
          { id: 'variant-m', productId: 'product-1', size: 'M', stock: 1, isActive: true },
        ]),
      cartItem: {
        findMany: jest.fn().mockResolvedValue([{ ...cartRow, variantId: 'variant-m', quantity: 2 }]),
        deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      productVariant: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
    });
    await expect(insufficient.service.create(userId, dto as any, idempotencyKey))
      .rejects.toThrow('size M is out of stock');
    expect(insufficient.tx.order.create).not.toHaveBeenCalled();
  });

  it('rejects invalid coupons and atomically fails when coupon capacity is consumed', async () => {
    const invalid = makeHarness({ coupon: { findUnique: jest.fn().mockResolvedValue(null) } });
    await expect(invalid.service.create(userId, { ...dto, couponCode: 'BAD' } as any, idempotencyKey)).rejects.toThrow('Invalid coupon');

    const atCapacity = makeHarness({ coupon: { findUnique: jest.fn().mockResolvedValue({
      id: 'coupon-1', code: 'LIMITED', isActive: true, startDate: new Date(Date.now() - 1000), endDate: new Date(Date.now() + 60_000),
      usageLimit: 1, usedCount: 0, reservedCount: 0, minimumOrder: null, discountType: 'FIXED', discountValue: new Prisma.Decimal('1.00'), maximumDiscount: null,
    }) } });
    atCapacity.tx.$queryRaw.mockResolvedValueOnce([]);
    await expect(atCapacity.service.create(userId, { ...dto, couponCode: 'LIMITED' } as any, idempotencyKey)).rejects.toThrow('Coupon usage limit reached');
    expect(atCapacity.tx.order.create).not.toHaveBeenCalled();
  });

  it('returns an existing order for a repeated key and rejects key reuse with a different request', async () => {
    const { service, tx } = makeHarness({
      order: { findUnique: jest.fn().mockResolvedValue({ ...savedOrder, checkoutRequestHash: (serviceHash(dto as any)) }) },
    });
    const replay = await service.create(userId, dto as any, idempotencyKey);
    expect(replay.order.id).toBe('order-1');
    expect(tx.cartItem.findMany).not.toHaveBeenCalled();
    await expect(service.create(userId, { addressId: 'other-address' } as any, idempotencyKey)).rejects.toBeInstanceOf(ConflictException);
  });

  it('retries the complete checkout after P2034 and rereads the cart and locked product', async () => {
    const { service, prisma, tx } = makeHarness({
      $queryRaw: jest.fn()
        .mockResolvedValueOnce([{ id: userId }])
        .mockResolvedValueOnce([{ id: dto.addressId }])
        .mockResolvedValueOnce([{ ...lockedProduct, stock: 5 }])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ id: userId }])
        .mockResolvedValueOnce([{ id: dto.addressId }])
        .mockResolvedValueOnce([{ ...lockedProduct, stock: 7 }])
        .mockResolvedValueOnce([]),
      order: {
        findUnique: jest.fn()
          .mockResolvedValueOnce(null).mockResolvedValueOnce(savedOrder)
          .mockResolvedValueOnce(null).mockResolvedValueOnce(savedOrder),
        create: jest.fn().mockResolvedValue({ id: 'order-1', orderNumber: 'ORD-1' }),
      },
      cartItem: {
        findMany: jest.fn().mockResolvedValueOnce([cartRow]).mockResolvedValueOnce([{ ...cartRow, version: 5 }]),
        deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    });
    let transactionAttempt = 0;
    prisma.$transaction.mockImplementation(async (callback: (transaction: any) => Promise<unknown>, options: unknown) => {
      transactionAttempt += 1;
      const result = await callback(tx);
      expect(options).toEqual({ isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 15_000, maxWait: 3_000 });
      if (transactionAttempt === 1) throw Object.assign(new Error('serialization conflict'), { code: 'P2034' });
      return result;
    });

    const response = await service.create(userId, dto as any, idempotencyKey);

    expect(response.order.id).toBe('order-1');
    expect(prisma.$transaction).toHaveBeenCalledTimes(2);
    expect(tx.cartItem.findMany).toHaveBeenCalledTimes(2);
    expect(tx.$queryRaw).toHaveBeenCalledTimes(8);
    expect(tx.product.updateMany).toHaveBeenCalledTimes(2);
    expect(tx.inventoryLog.createMany).toHaveBeenNthCalledWith(1, { data: [expect.objectContaining({ previousQty: 5, currentQty: 3 })] });
    expect(tx.inventoryLog.createMany).toHaveBeenNthCalledWith(2, { data: [expect.objectContaining({ previousQty: 7, currentQty: 5 })] });
    expect(tx.order.create).toHaveBeenCalledTimes(2);
    expect(tx.order.create.mock.calls[0][0].data.checkoutIdempotencyKey).toBe(idempotencyKey);
    expect(tx.order.create.mock.calls[1][0].data.checkoutIdempotencyKey).toBe(idempotencyKey);
    const firstRequestHash = tx.order.create.mock.calls[0][0].data.checkoutRequestHash;
    const secondRequestHash = tx.order.create.mock.calls[1][0].data.checkoutRequestHash;
    expect(firstRequestHash).toMatch(/^[a-f0-9]{64}$/);
    expect(secondRequestHash).toBe(firstRequestHash);
    expect(tx.orderItem.createMany.mock.calls[1][0].data[0].sourceCartItemVersion).toBe(5);
  });

  it('does not retry or misreport a P2028 transaction expiry', async () => {
    const { service, prisma, tx } = makeHarness();
    const expired = Object.assign(new Error('Transaction already closed'), { code: 'P2028' });
    prisma.$transaction.mockRejectedValue(expired);

    await expect(service.create(userId, dto as any, idempotencyKey)).rejects.toBe(expired);

    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(tx.product.updateMany).not.toHaveBeenCalled();
  });

  it('preserves the checkout-busy response after three P2034 failures', async () => {
    const { service, prisma } = makeHarness();
    prisma.$transaction.mockRejectedValue(Object.assign(new Error('serialization conflict'), { code: 'P2034' }));

    await expect(service.create(userId, dto as any, idempotencyKey)).rejects.toThrow('Checkout is busy; please retry');

    expect(prisma.$transaction).toHaveBeenCalledTimes(3);
  });

  it('requires a valid idempotency key', async () => {
    const { service } = makeHarness();
    await expect(service.create(userId, dto as any, ' ')).rejects.toBeInstanceOf(BadRequestException);
  });

  it('commits held reservations without charging product stock a second time', async () => {
    const { service } = makeHarness();
    const tx: any = {
      inventoryReservation: {
        findMany: jest.fn().mockResolvedValue([{ orderId: 'order-1', productId: 'product-1', status: 'HELD', expiresAt: new Date(Date.now() + 60_000) }]),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      product: { update: jest.fn(), updateMany: jest.fn() },
    };
    await (service as any).commitInventoryReservations(tx, { id: 'order-1', items: [{ productId: 'product-1' }] }, new Date());
    expect(tx.inventoryReservation.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: 'COMMITTED' }) }));
    expect(tx.product.update).not.toHaveBeenCalled();
    expect(tx.product.updateMany).not.toHaveBeenCalled();
  });

  it('records COD collection only for a delivered pending COD order and uses the persisted amount', async () => {
    const delivered = { id: 'order-1', status: 'DELIVERED', paymentMethodType: 'COD', paymentStatus: 'PENDING', total: new Prisma.Decimal('2598.00') };
    const { service, prisma, tx } = makeHarness({
      $queryRaw: jest.fn().mockResolvedValue([{ id: 'order-1' }]),
      order: { findUnique: jest.fn().mockResolvedValue(delivered), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      paymentAttempt: {
        findFirst: jest.fn().mockResolvedValue({ id: 'attempt-1', amount: new Prisma.Decimal('2598.00') }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    });
    prisma.$transaction.mockImplementation((callback: (transaction: any) => unknown) => callback(tx));
    const result = await service.recordCodCollection('order-1', 'admin-1', { reference: 'cash receipt' } as any);
    expect(result.amount.toString()).toBe('2598');
    expect(tx.paymentAttempt.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({
      collectedById: 'admin-1', collectionReference: 'cash receipt', status: 'CAPTURED',
    }) }));
    expect(tx.order.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ paymentStatus: 'PAID' }) }));
  });

  it('rejects duplicate COD collection after payment is already recorded', async () => {
    const { service, prisma, tx } = makeHarness({
      $queryRaw: jest.fn().mockResolvedValue([{ id: 'order-1' }]),
      order: { findUnique: jest.fn().mockResolvedValue({ id: 'order-1', status: 'DELIVERED', paymentMethodType: 'COD', paymentStatus: 'PAID' }) },
      paymentAttempt: { findFirst: jest.fn() },
    });
    prisma.$transaction.mockImplementation((callback: (transaction: any) => unknown) => callback(tx));
    await expect(service.recordCodCollection('order-1', 'admin-1', { reference: 'receipt' } as any)).rejects.toBeInstanceOf(ConflictException);
    expect(tx.paymentAttempt.findFirst).not.toHaveBeenCalled();
  });

  it('cancels pre-dispatch COD reservations and restores stock once', async () => {
    const { service, tx } = makeHarness({
      $queryRaw: jest.fn().mockResolvedValue([{ id: 'order-1' }]),
      order: {
        findFirst: jest.fn().mockResolvedValue({ id: 'order-1', userId, status: 'CONFIRMED', paymentStatus: 'PENDING', couponId: null, items: [{ productId: 'product-1', quantity: 2 }] }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({ id: 'order-1', status: 'CANCELLED' }),
      },
      inventoryReservation: {
        findMany: jest.fn().mockResolvedValue([{ id: 'reservation-1', orderId: 'order-1', productId: 'product-1', quantity: 2, status: 'HELD' }]),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      couponReservation: { findUnique: jest.fn().mockResolvedValue(null) },
      product: { findUnique: jest.fn().mockResolvedValue({ id: 'product-1', stock: 3 }), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      inventoryLog: {
        create: jest.fn().mockResolvedValue({}),
        createMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    });
    const result = await service.cancelOrder(userId, 'order-1', { reason: 'customer request' } as any);
    expect(result.order.status).toBe('CANCELLED');
    expect(tx.inventoryReservation.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: 'RELEASED' }) }));
    expect(tx.product.updateMany).toHaveBeenCalledTimes(1);
  });

  it('restores reserved size stock exactly once when a variant order is cancelled', async () => {
    const { service, tx } = makeHarness({
      $queryRaw: jest.fn()
        .mockResolvedValueOnce([{ id: 'order-1' }])
        .mockResolvedValueOnce([{ id: 'product-1' }])
        .mockResolvedValueOnce([{ id: 'variant-m' }]),
      order: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'order-1',
          userId,
          status: 'CONFIRMED',
          paymentStatus: 'PENDING',
          couponId: null,
          items: [{ productId: 'product-1', quantity: 2 }],
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({ id: 'order-1', status: 'CANCELLED' }),
      },
      inventoryReservation: {
        findMany: jest.fn().mockResolvedValue([{
          id: 'reservation-1',
          orderId: 'order-1',
          productId: 'product-1',
          variantId: 'variant-m',
          quantity: 2,
          status: 'HELD',
        }]),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      couponReservation: { findUnique: jest.fn().mockResolvedValue(null) },
      productVariant: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'variant-m', productId: 'product-1', size: 'M', stock: 1,
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      product: { findUnique: jest.fn(), updateMany: jest.fn() },
      inventoryLog: {
        create: jest.fn().mockResolvedValue({}),
        createMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    });

    await service.cancelOrder(userId, 'order-1', { reason: 'customer request' } as any);

    expect(tx.productVariant.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'variant-m', productId: 'product-1' },
      data: { stock: { increment: 2 } },
    }));
    expect(tx.product.updateMany).not.toHaveBeenCalled();
    expect(tx.inventoryLog.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ productId: 'product-1', note: expect.stringContaining('size M') }),
    }));
  });
});

function serviceHash(value: { addressId: string }) {
  return require('crypto').createHash('sha256').update(JSON.stringify({ addressId: value.addressId.trim(), couponCode: null })).digest('hex');
}
