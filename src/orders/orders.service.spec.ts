import { BadRequestException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { Prisma } from '@prisma/client';
import { OrdersService } from './orders.service';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';

describe('OrdersService coupon usage', () => {
  let service: OrdersService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        OrdersService,
        { provide: PrismaService, useValue: {} },
        { provide: NotificationsService, useValue: {} },
      ],
    }).compile();

    service = module.get<OrdersService>(OrdersService);
  });

  it('increments coupon use only while its configured usage limit has capacity', async () => {
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([{ id: 'coupon-1' }]),
    };
    const coupon = { id: 'coupon-1', usageLimit: 5 } as Prisma.CouponGetPayload<{}>;

    await (service as any).incrementCouponUsage(tx, coupon);

    expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
  });

  it('aborts the surrounding order transaction when the usage limit is consumed concurrently', async () => {
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([]),
    };
    const coupon = { id: 'coupon-1', usageLimit: 1 } as Prisma.CouponGetPayload<{}>;

    await expect((service as any).incrementCouponUsage(tx, coupon))
      .rejects.toBeInstanceOf(BadRequestException);
    expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
  });

  it('uses the shared capped and rounded discount calculation for order totals', () => {
    const calculateDiscount = (service as any).calculateDiscount.bind(service);

    expect(calculateDiscount(3_998, {
      discountType: 'PERCENTAGE', discountValue: '20.00', maximumDiscount: '0.00',
    })).toBe(0);
    expect(calculateDiscount('10.05', {
      discountType: 'PERCENTAGE', discountValue: '10.00', maximumDiscount: null,
    })).toBe(1.01);
    expect(calculateDiscount(100, {
      discountType: 'FIXED', discountValue: '12.35', maximumDiscount: null,
    })).toBe(12.35);
  });
});
