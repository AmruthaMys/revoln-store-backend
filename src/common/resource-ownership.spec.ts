import { NotFoundException } from '@nestjs/common';

import { OrdersService } from '../orders/orders.service';
import { ReturnsService } from '../returns/returns.service';
import { ReviewsService } from '../reviews/reviews.service';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';

describe('user resource ownership', () => {
  it('scopes order detail lookup to the authenticated user', async () => {
    const findFirst = jest.fn().mockResolvedValue(null);
    const service = new OrdersService(
      { order: { findFirst } } as unknown as PrismaService,
      {} as NotificationsService,
    );

    await expect(service.findOne('customer-1', 'order-2')).rejects.toThrow(NotFoundException);
    expect(findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'order-2', userId: 'customer-1' },
    }));
  });

  it('scopes return detail and cancellation lookups to the authenticated user', async () => {
    const findFirst = jest.fn().mockResolvedValue(null);
    const service = new ReturnsService(
      { returnRequest: { findFirst } } as unknown as PrismaService,
      {} as NotificationsService,
    );

    await expect(service.findReturnRequest('customer-1', 'return-2')).rejects.toThrow(NotFoundException);
    await expect(service.cancelReturnRequest('customer-1', 'return-2')).rejects.toThrow(NotFoundException);
    expect(findFirst).toHaveBeenNthCalledWith(1, expect.objectContaining({
      where: { id: 'return-2', userId: 'customer-1' },
    }));
    expect(findFirst).toHaveBeenNthCalledWith(2, {
      where: { id: 'return-2', userId: 'customer-1' },
    });
  });

  it('scopes return creation to an order owned by the authenticated user', async () => {
    const findUnique = jest.fn().mockResolvedValue(null);
    const service = new ReturnsService(
      { order: { findUnique } } as unknown as PrismaService,
      {} as NotificationsService,
    );

    await expect(service.createReturnRequest('customer-1', { orderId: 'order-2' }))
      .rejects.toThrow(NotFoundException);
    expect(findUnique).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'order-2', userId: 'customer-1' },
    }));
  });

  it('scopes review updates and deletion to the authenticated user', async () => {
    const findFirst = jest.fn().mockResolvedValue(null);
    const service = new ReviewsService(
      { review: { findFirst } } as unknown as PrismaService,
    );

    await expect(service.updateReview('customer-1', 'review-2', {}))
      .rejects.toThrow(NotFoundException);
    await expect(service.deleteReview('customer-1', 'review-2'))
      .rejects.toThrow(NotFoundException);
    expect(findFirst).toHaveBeenNthCalledWith(1, {
      where: { id: 'review-2', userId: 'customer-1' },
    });
    expect(findFirst).toHaveBeenNthCalledWith(2, {
      where: { id: 'review-2', userId: 'customer-1' },
    });
  });
});