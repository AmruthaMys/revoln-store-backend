import { IntegrationFixtureScope } from '../../test/integration/fixtures';

function createPrismaMock() {
  const emptyModel = () => ({
    findMany: jest.fn().mockResolvedValue([]),
    deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
  });
  const prisma: any = {
    role: {
      upsert: jest.fn(),
      findUnique: jest.fn(),
    },
    user: {
      ...emptyModel(),
      create: jest.fn().mockResolvedValue({ id: 'owned-user' }),
    },
    $queryRaw: jest.fn().mockResolvedValue([{ id: 'owned-user' }]),
    $transaction: jest.fn(async (callback: (tx: any) => Promise<unknown>) => callback(prisma)),
  };

  for (const model of [
    'address', 'product', 'cartItem', 'coupon', 'order', 'orderItem',
    'inventoryReservation', 'couponReservation', 'paymentAttempt', 'paymentRefund',
    'paymentWebhookEvent', 'returnRequest', 'inventoryLog', 'review', 'wishlist',
  ]) prisma[model] = emptyModel();

  return prisma;
}

describe('IntegrationFixtureScope shared role ownership', () => {
  it('reuses the existing canonical CUSTOMER role without registering it for cleanup', async () => {
    const prisma = createPrismaMock();
    const role = { id: 'shared-customer-role', name: 'CUSTOMER' };
    prisma.role.upsert.mockResolvedValue(role);
    const fixtures = new IntegrationFixtureScope(prisma);

    await expect(fixtures.getCustomerRole()).resolves.toEqual(role);
    const user = await fixtures.createUser({ roleId: role.id });
    await fixtures.cleanup();

    expect(user.id).toBe('owned-user');
    expect(prisma.role.upsert).toHaveBeenCalledWith({
      where: { name: 'CUSTOMER' },
      create: { name: 'CUSTOMER' },
      update: {},
    });
    expect(prisma.user.deleteMany).toHaveBeenCalledWith({ where: { id: { in: ['owned-user'] } } });
    expect(prisma.role.deleteMany).toBeUndefined();
  });

  it('creates the missing canonical role through a unique-key upsert and reuses it across requests', async () => {
    const prisma = createPrismaMock();
    const createdRole = { id: 'created-customer-role', name: 'CUSTOMER' };
    prisma.role.upsert.mockResolvedValue(createdRole);
    const fixtures = new IntegrationFixtureScope(prisma);

    const [first, second] = await Promise.all([
      fixtures.getCustomerRole(),
      fixtures.getCustomerRole(),
    ]);

    expect(first).toEqual(createdRole);
    expect(second).toEqual(createdRole);
    expect(prisma.role.upsert).toHaveBeenCalledTimes(2);
    expect(prisma.role.findUnique).not.toHaveBeenCalled();
    await expect(fixtures.createUser({ roleId: createdRole.id })).resolves.toMatchObject({ id: 'owned-user' });
  });

  it('does not permit users to reference a role that was not obtained as shared canonical data', async () => {
    const prisma = createPrismaMock();
    const fixtures = new IntegrationFixtureScope(prisma);

    await expect(fixtures.createUser({ roleId: 'unverified-role' })).rejects.toThrow(
      'Refusing to create a fixture user linked to a role not obtained as shared reference data.',
    );
    expect(prisma.user.create).not.toHaveBeenCalled();
  });
});
