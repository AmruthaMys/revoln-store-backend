import { BadRequestException } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import type { NotificationsService } from '../../src/notifications/notifications.service';
import type { PrismaService } from '../../src/prisma/prisma.service';
import { OrdersService } from '../../src/orders/orders.service';
import { withIntegrationFixtures } from './fixtures';
const { safeErrorName, safePrismaCode, fixtureTestPhaseError } = require('./diagnostics.cjs');

async function runTestPhase<T>(category: string, run: () => Promise<T> | T): Promise<T> {
  try {
    return await run();
  } catch {
    throw fixtureTestPhaseError(category);
  }
}

function summarizeSettledResult(result: PromiseSettledResult<unknown>) {
  if (result.status === 'fulfilled') return { status: 'fulfilled' };

  const reason: unknown = result.reason;
  if (reason instanceof Error) {
    const code = safePrismaCode(reason);
    return {
      status: 'rejected',
      stage: 'Checkout contention test',
      category: 'TEST_FAILED',
      name: safeErrorName(reason),
      ...(code ? { prismaCode: code } : {}),
    };
  }

  return {
    status: 'rejected',
    name: 'NonErrorRejection',
    stage: 'Checkout contention test',
    category: 'TEST_FAILED',
  };
}

describe('PostgreSQL COD checkout inventory contention', () => {
  let prisma: PrismaClient;
  let service: OrdersService;
  const notifications = {
    sendOrderStatusNotification: jest.fn().mockResolvedValue(undefined),
  };

  beforeAll(() => {
    prisma = new PrismaClient();
    service = new OrdersService(
      prisma as unknown as PrismaService,
      notifications as unknown as NotificationsService,
    );
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  it('allows exactly one of two customers to buy the final unit and preserves the losing cart', async () => {
    await withIntegrationFixtures(prisma, async (fixtures) => {
      const role = await fixtures.getCustomerRole();
      const [firstCustomer, secondCustomer] = await Promise.all([
        fixtures.createUser({ roleId: role.id, firstName: 'First' }),
        fixtures.createUser({ roleId: role.id, firstName: 'Second' }),
      ]);
      const [firstAddress, secondAddress] = await Promise.all([
        fixtures.createAddress({ userId: firstCustomer.id }),
        fixtures.createAddress({ userId: secondCustomer.id }),
      ]);
      const product = await fixtures.createProduct({ overrides: { stock: 1, isActive: true } });
      const [firstCartItem, secondCartItem] = await Promise.all([
        fixtures.createCartItem({ userId: firstCustomer.id, productId: product.id, quantity: 1 }),
        fixtures.createCartItem({ userId: secondCustomer.id, productId: product.id, quantity: 1 }),
      ]);
      const requests = [
        {
          customer: firstCustomer,
          address: firstAddress,
          cartItem: firstCartItem,
          idempotencyKey: fixtures.nextIdempotencyKey(),
        },
        {
          customer: secondCustomer,
          address: secondAddress,
          cartItem: secondCartItem,
          idempotencyKey: fixtures.nextIdempotencyKey(),
        },
      ];

      let release!: () => void;
      const start = new Promise<void>((resolve) => { release = resolve; });
      let readyCount = 0;
      const submit = async (request: (typeof requests)[number]) => {
        readyCount += 1;
        if (readyCount === requests.length) release();
        await start;
        return service.create(
          request.customer.id,
          { addressId: request.address.id },
          request.idempotencyKey,
        );
      };

      const results = await Promise.allSettled(requests.map(submit));
      const successes = results
        .map((result, index) => ({ result, request: requests[index] }))
        .filter((entry) => entry.result.status === 'fulfilled');
      const failures = results.filter((result) => result.status === 'rejected');
      await runTestPhase('CHECKOUT_OUTCOME_VALIDATION_FAILED', () => {
        const diagnostics = results.map(summarizeSettledResult);
        if (successes.length !== 1 || failures.length !== 1) {
          throw new Error(
            `Expected one fulfilled and one rejected checkout; outcomes: ${JSON.stringify(diagnostics)}`,
          );
        }
        expect(successes).toHaveLength(1);
        expect(failures).toHaveLength(1);
      });

      const failure = await runTestPhase('LOSING_CHECKOUT_VALIDATION_FAILED', () =>
        (failures[0] as PromiseRejectedResult).reason,
      );
      await runTestPhase('LOSING_CHECKOUT_VALIDATION_FAILED', () => {
        expect(failure).toBeInstanceOf(BadRequestException);
        expect(failure.message).toBe(`${product.name} is out of stock`);
      });

      const winner = await runTestPhase('CHECKOUT_OUTCOME_VALIDATION_FAILED', () => {
        const winner = successes[0];
        const result = winner.result;
        if (result.status !== 'fulfilled') throw new Error('Expected one successful COD checkout.');
        return {
          request: winner.request,
          result,
        };
      });

      const winningOrder = await runTestPhase('WINNING_ORDER_REGISTRATION_FAILED', async () => {
        const winningOrder = winner.result.value.order;
        await fixtures.registerCheckoutOrder(winningOrder.id, winner.request.idempotencyKey);
        return winningOrder;
      });

      await runTestPhase('WINNING_CART_CONSUMED_REGISTRATION_FAILED', () =>
        fixtures.markCartItemConsumedByCheckout({
          cartItemId: winner.request.cartItem.id,
          userId: winner.request.customer.id,
          orderId: winningOrder.id,
          idempotencyKey: winner.request.idempotencyKey,
        }),
      );

      const loser = requests.find((request) => request.customer.id !== winner.request.customer.id)!;
      await runTestPhase('PERSISTED_STATE_ASSERTIONS_FAILED', async () => {
        const [persistedProduct, scenarioOrders] = await Promise.all([
          prisma.product.findUniqueOrThrow({ where: { id: product.id } }),
          prisma.order.findMany({
            where: { items: { some: { productId: product.id } } },
            include: { items: true },
          }),
        ]);
        const [reservations, paymentAttempts, inventoryLogs, couponReservations] = await Promise.all([
          prisma.inventoryReservation.findMany({ where: { orderId: winningOrder.id, productId: product.id } }),
          prisma.paymentAttempt.findMany({ where: { orderId: winningOrder.id } }),
          prisma.inventoryLog.findMany({ where: { productId: product.id } }),
          prisma.couponReservation.findMany({ where: { orderId: winningOrder.id } }),
        ]);

        expect(persistedProduct.stock).toBe(0);
        expect(persistedProduct.stock).toBeGreaterThanOrEqual(0);
        expect(scenarioOrders).toHaveLength(1);
        expect(scenarioOrders[0]).toMatchObject({
          id: winningOrder.id,
          userId: winner.request.customer.id,
          status: 'CONFIRMED',
          paymentStatus: 'PENDING',
          paymentMethodType: 'COD',
        });
        expect(scenarioOrders[0].items).toHaveLength(1);
        expect(scenarioOrders[0].items[0]).toMatchObject({
          productId: product.id,
          quantity: 1,
          sourceCartItemId: winner.request.cartItem.id,
          sourceCartItemVersion: winner.request.cartItem.version,
        });
        expect(reservations).toHaveLength(1);
        expect(reservations[0]).toMatchObject({
          orderId: winningOrder.id,
          productId: product.id,
          quantity: 1,
          status: 'HELD',
        });
        expect(paymentAttempts).toHaveLength(1);
        expect(paymentAttempts[0]).toMatchObject({ method: 'COD', status: 'PENDING' });
        expect(inventoryLogs).toHaveLength(1);
        expect(inventoryLogs[0]).toMatchObject({ type: 'SALE', quantity: 1, currentQty: 0 });
        expect(couponReservations).toHaveLength(0);
      });

      await runTestPhase('CART_STATE_ASSERTIONS_FAILED', async () => {
        const [winnerCartItem, loserCartItem] = await Promise.all([
          prisma.cartItem.findUnique({ where: { id: winner.request.cartItem.id } }),
          prisma.cartItem.findUnique({ where: { id: loser.cartItem.id } }),
        ]);
        expect(winnerCartItem).toBeNull();
        expect(loserCartItem).toMatchObject({
          id: loser.cartItem.id,
          userId: loser.customer.id,
          productId: product.id,
          quantity: 1,
          version: loser.cartItem.version,
        });
      });
    });
  });
});
