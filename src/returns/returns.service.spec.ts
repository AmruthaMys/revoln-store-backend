import { BadRequestException } from '@nestjs/common';
import { ReturnsService } from './returns.service';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';

describe('ReturnsService inventory restoration', () => {
  const createService = (
    orderItems: Array<{
      productId: string;
      quantity: number;
      sizeSnapshot: string | null;
    }>,
    reservations: Array<{
      productId: string;
      variantId: string | null;
      variant: { id: string; size: string } | null;
    }>,
  ) => {
    const tx = {
      returnRequest: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'return-1',
          orderId: 'order-1',
          order: { orderNumber: 'ORD-1' },
          user: { email: 'customer@example.com', firstName: 'Customer' },
        }),
      },
      orderItem: { findMany: jest.fn().mockResolvedValue(orderItems) },
      inventoryReservation: {
        findMany: jest.fn().mockResolvedValue(reservations),
      },
      productVariant: { update: jest.fn().mockResolvedValue({}) },
      product: { update: jest.fn().mockResolvedValue({}) },
    };
    const prisma = {
      $transaction: jest.fn((callback: (transaction: typeof tx) => unknown) =>
        callback(tx),
      ),
    };
    const notifications = {
      sendReturnReceivedNotification: jest.fn().mockResolvedValue(undefined),
    };
    const service = new ReturnsService(
      prisma as unknown as PrismaService,
      notifications as unknown as NotificationsService,
    );
    return { service, tx };
  };

  it('restores a returned size to its variant inventory', async () => {
    const { service, tx } = createService(
      [{ productId: 'product-1', quantity: 2, sizeSnapshot: 'M' }],
      [
        {
          productId: 'product-1',
          variantId: 'variant-m',
          variant: { id: 'variant-m', size: 'M' },
        },
      ],
    );

    await service.markReturnReceived('return-1');

    expect(tx.productVariant.update).toHaveBeenCalledWith({
      where: { id: 'variant-m' },
      data: { stock: { increment: 2 } },
    });
    expect(tx.product.update).not.toHaveBeenCalled();
  });

  it('preserves product-level stock restoration for historical non-variant orders', async () => {
    const { service, tx } = createService(
      [{ productId: 'product-1', quantity: 2, sizeSnapshot: null }],
      [
        {
          productId: 'product-1',
          variantId: null,
          variant: null,
        },
      ],
    );

    await service.markReturnReceived('return-1');

    expect(tx.product.update).toHaveBeenCalledWith({
      where: { id: 'product-1' },
      data: { stock: { increment: 2 } },
    });
    expect(tx.productVariant.update).not.toHaveBeenCalled();
  });

  it('does not restore size stock to the product when the size reservation is missing', async () => {
    const { service, tx } = createService(
      [{ productId: 'product-1', quantity: 1, sizeSnapshot: 'XL' }],
      [],
    );

    await expect(service.markReturnReceived('return-1')).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(tx.product.update).not.toHaveBeenCalled();
    expect(tx.productVariant.update).not.toHaveBeenCalled();
  });
});
