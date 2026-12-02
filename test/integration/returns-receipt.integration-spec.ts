import { BadRequestException } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import type { NotificationsService } from '../../src/notifications/notifications.service';
import type { PrismaService } from '../../src/prisma/prisma.service';
import { ReturnsService } from '../../src/returns/returns.service';
import { withIntegrationFixtures, type IntegrationFixtureScope } from './fixtures';

describe('PostgreSQL return receipt concurrency', () => {
  let prisma: PrismaClient;
  let service: ReturnsService;
  const notifications = {
    sendReturnReceivedNotification: jest.fn().mockResolvedValue(undefined),
  };

  beforeAll(() => {
    prisma = new PrismaClient();
    service = new ReturnsService(
      prisma as unknown as PrismaService,
      notifications as unknown as NotificationsService,
    );
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  async function createApprovedReturn(fixtures: IntegrationFixtureScope, stock = 5, quantity = 2) {
    const role = await fixtures.getCustomerRole();
    const user = await fixtures.createUser({ roleId: role.id });
    const address = await fixtures.createAddress({ userId: user.id });
    const product = await fixtures.createProduct({ overrides: { stock } });
    const order = await fixtures.createDeliveredOrder({ userId: user.id, addressId: address.id });
    await fixtures.createOrderItem({ orderId: order.id, productId: product.id, quantity });
    const returnRequest = await fixtures.createApprovedReturnRequest({
      orderId: order.id,
      userId: user.id,
    });

    return { orderId: order.id, productId: product.id, returnId: returnRequest.id, stock, quantity };
  }

  it('receives an approved return and restores stock exactly once', async () => {
    await withIntegrationFixtures(prisma, async (fixtures) => {
      const testData = await createApprovedReturn(fixtures);
      const secondStock = 11;
      const secondQuantity = 3;
      const secondProduct = await fixtures.createProduct({ overrides: { stock: secondStock } });
      await fixtures.createOrderItem({
        orderId: testData.orderId,
        productId: secondProduct.id,
        quantity: secondQuantity,
      });

      const result = await service.markReturnReceived(testData.returnId);
      const [returnRequest, product, secondPersistedProduct] = await Promise.all([
        prisma.returnRequest.findUniqueOrThrow({ where: { id: testData.returnId } }),
        prisma.product.findUniqueOrThrow({ where: { id: testData.productId } }),
        prisma.product.findUniqueOrThrow({ where: { id: secondProduct.id } }),
      ]);

      expect(result).toMatchObject({
        message: 'Return request marked as received successfully',
        returnRequest: { id: testData.returnId, status: 'RECEIVED' },
      });
      expect(returnRequest.status).toBe('RECEIVED');
      expect(product.stock).toBe(testData.stock + testData.quantity);
      expect(secondPersistedProduct.stock).toBe(secondStock + secondQuantity);
    });
  });

  it('rejects a repeated receipt request without restoring stock again', async () => {
    await withIntegrationFixtures(prisma, async (fixtures) => {
      const testData = await createApprovedReturn(fixtures);
      await service.markReturnReceived(testData.returnId);

      await expect(service.markReturnReceived(testData.returnId)).rejects.toBeInstanceOf(
        BadRequestException,
      );
      const product = await prisma.product.findUniqueOrThrow({ where: { id: testData.productId } });
      expect(product.stock).toBe(testData.stock + testData.quantity);
    });
  });

  it('allows only one of two concurrent receipt requests to restore stock', async () => {
    await withIntegrationFixtures(prisma, async (fixtures) => {
      const testData = await createApprovedReturn(fixtures);
      let release!: () => void;
      const start = new Promise<void>((resolve) => { release = resolve; });
      let readyCount = 0;
      const runReceipt = async () => {
        readyCount += 1;
        if (readyCount === 2) release();
        await start;
        return service.markReturnReceived(testData.returnId);
      };

      const results = await Promise.allSettled([runReceipt(), runReceipt()]);
      const successes = results.filter((result) => result.status === 'fulfilled');
      const failures = results.filter((result) => result.status === 'rejected');
      const [returnRequest, product] = await Promise.all([
        prisma.returnRequest.findUniqueOrThrow({ where: { id: testData.returnId } }),
        prisma.product.findUniqueOrThrow({ where: { id: testData.productId } }),
      ]);

      expect(successes).toHaveLength(1);
      expect(failures).toHaveLength(1);
      expect((failures[0] as PromiseRejectedResult).reason).toBeInstanceOf(BadRequestException);
      expect(returnRequest.status).toBe('RECEIVED');
      expect(product.stock).toBe(testData.stock + testData.quantity);
    });
  });

  it('rolls back the received state when stock restoration fails', async () => {
    await withIntegrationFixtures(prisma, async (fixtures) => {
      const testData = await createApprovedReturn(fixtures, 2_147_483_647, 1);

      await expect(service.markReturnReceived(testData.returnId)).rejects.toThrow();
      const [returnRequest, product] = await Promise.all([
        prisma.returnRequest.findUniqueOrThrow({ where: { id: testData.returnId } }),
        prisma.product.findUniqueOrThrow({ where: { id: testData.productId } }),
      ]);

      expect(returnRequest.status).toBe('APPROVED');
      expect(product.stock).toBe(2_147_483_647);
    });
  });
});
