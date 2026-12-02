import { randomUUID } from 'node:crypto';
import { Prisma, type PrismaClient } from '@prisma/client';

const {
  fixtureCleanupError,
  isFixtureCleanupError,
  fixtureCleanupDiagnostic,
  fixtureLifecycleDiagnostic,
} = require('./diagnostics.cjs');

type Model = {
  create(args: any): Promise<any>;
  findFirst(args: any): Promise<any>;
  findMany(args: any): Promise<any[]>;
  deleteMany(args: any): Promise<{ count: number }>;
};

type Client = PrismaClient & Record<string, any>;
type RowIds = Map<string, Set<string>>;
type CartItemSnapshot = {
  id: string;
  userId: string;
  productId: string;
  quantity: number;
  version: number;
};
type ConsumedCartItem = CartItemSnapshot & {
  orderId: string;
  idempotencyKey: string;
};

const OWNED_MODELS = [
  'user', 'address', 'product', 'cartItem', 'coupon', 'order', 'orderItem',
  'inventoryReservation', 'couponReservation', 'paymentAttempt', 'paymentRefund',
  'paymentWebhookEvent', 'returnRequest', 'inventoryLog', 'review', 'wishlist',
] as const;

type OwnershipCheck = {
  label: string;
  table: string;
  foreignKey: string;
  parentIds: string[];
  ownedModel: (typeof OWNED_MODELS)[number];
};

function textArray(ids: string[]) {
  return ids.length
    ? Prisma.sql`ARRAY[${Prisma.join(ids)}]::text[]`
    : Prisma.sql`ARRAY[]::text[]`;
}

function hasId(ids: RowIds, model: string, id: string) {
  return ids.get(model)?.has(id) ?? false;
}

function idList(ids: RowIds, model: string) {
  return [...(ids.get(model) ?? [])];
}

export class IntegrationFixtureScope {
  readonly runId = randomUUID();
  private sequence = 0;
  private readonly rows: RowIds = new Map(OWNED_MODELS.map((name) => [name, new Set<string>()]));
  private readonly idempotencyKeys = new Set<string>();
  private readonly sharedRoleIds = new Set<string>();
  private readonly cartItemSnapshots = new Map<string, CartItemSnapshot>();
  private readonly consumedCartItems = new Map<string, ConsumedCartItem>();
  private cleanupStarted = false;

  constructor(private readonly prisma: Client) {}

  nextIdempotencyKey() {
    const key = `it-${this.runId}-${++this.sequence}`;
    this.idempotencyKeys.add(key);
    return key;
  }

  private remember(model: (typeof OWNED_MODELS)[number], row: { id: string }) {
    if (!row || typeof row.id !== 'string' || !row.id) {
      throw new Error(`Cannot register an invalid ${model} fixture.`);
    }
    this.rows.get(model)!.add(row.id);
    return row;
  }

  private requireOwned(model: (typeof OWNED_MODELS)[number], id: string) {
    if (!hasId(this.rows, model, id)) {
      throw new Error(`Refusing to create a fixture linked to an unowned ${model}.`);
    }
  }

  async getCustomerRole() {
    let role: { id: string; name: string };
    try {
      // PostgreSQL's unique constraint on Role.name makes this upsert safe when
      // separate integration scopes request the canonical role concurrently.
      role = await this.prisma.role.upsert({
        where: { name: 'CUSTOMER' },
        create: { name: 'CUSTOMER' },
        update: {},
      });
    } catch (error) {
      // Prisma may implement an upsert as a read/create sequence in some
      // configurations. If the unique insert wins elsewhere, reuse that row.
      if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') {
        throw error;
      }
      const concurrentRole = await this.prisma.role.findUnique({ where: { name: 'CUSTOMER' } });
      if (!concurrentRole) throw error;
      role = concurrentRole;
    }

    if (!role || typeof role.id !== 'string' || !role.id || role.name !== 'CUSTOMER') {
      throw new Error('Canonical CUSTOMER role lookup returned an invalid row.');
    }
    this.sharedRoleIds.add(role.id);
    return role;
  }

  async createUser(input: { roleId: string; firstName?: string; lastName?: string }) {
    if (!this.sharedRoleIds.has(input.roleId)) {
      throw new Error('Refusing to create a fixture user linked to a role not obtained as shared reference data.');
    }
    const email = `it-${this.runId}-${++this.sequence}@revoln.test`;
    return this.remember('user', await this.prisma.user.create({
      data: {
        roleId: input.roleId,
        firstName: input.firstName ?? 'Integration',
        lastName: input.lastName ?? 'Test',
        email,
      },
    }));
  }

  async createAddress(input: { userId: string; overrides?: Record<string, unknown> }) {
    this.requireOwned('user', input.userId);
    return this.remember('address', await this.prisma.address.create({
      data: {
        fullName: 'Integration Test',
        phone: `9${randomUUID().replace(/\D/g, '').slice(0, 9).padEnd(9, '0')}`,
        addressLine1: '1 Integration Test Road',
        city: 'Test City',
        state: 'Test State',
        country: 'India',
        postalCode: '000000',
        ...input.overrides,
        userId: input.userId,
      } as any,
    }));
  }

  async createProduct(input: { overrides?: Record<string, unknown> } = {}) {
    const sku = `IT-${this.runId}-${++this.sequence}`;
    const product = await this.prisma.product.create({
      data: {
        name: 'Integration Test Polo',
        price: '1299.00',
        stock: 10,
        isActive: true,
        ...input.overrides,
        sku,
      } as any,
    });
    this.remember('product', product);
    return product;
  }

  async createCartItem(input: { userId: string; productId: string; quantity?: number }) {
    this.requireOwned('user', input.userId);
    this.requireOwned('product', input.productId);
    const cartItem = await this.prisma.cartItem.create({
      data: { userId: input.userId, productId: input.productId, quantity: input.quantity ?? 1 },
    });
    this.remember('cartItem', cartItem);
    if (!Number.isInteger(cartItem.version)) {
      throw new Error('Cannot register a cart item without its persisted version.');
    }
    this.cartItemSnapshots.set(cartItem.id, {
      id: cartItem.id,
      userId: cartItem.userId,
      productId: cartItem.productId,
      quantity: cartItem.quantity,
      version: cartItem.version,
    });
    return cartItem;
  }

  async createDeliveredOrder(input: { userId: string; addressId: string }) {
    this.requireOwned('user', input.userId);
    this.requireOwned('address', input.addressId);
    const order = await this.prisma.order.create({
      data: {
        userId: input.userId,
        addressId: input.addressId,
        orderNumber: `IT-${this.runId}-${++this.sequence}`,
        status: 'DELIVERED',
        subtotal: '100.00',
        shippingFee: '0.00',
        total: '100.00',
        deliveredAt: new Date(),
      } as any,
    });
    return this.remember('order', order);
  }

  async createOrderItem(input: { orderId: string; productId: string; quantity?: number }) {
    this.requireOwned('order', input.orderId);
    this.requireOwned('product', input.productId);
    const quantity = input.quantity ?? 1;
    return this.remember('orderItem', await this.prisma.orderItem.create({
      data: {
        orderId: input.orderId,
        productId: input.productId,
        quantity,
        unitPrice: '100.00',
        totalPrice: `${(100 * quantity).toFixed(2)}`,
      },
    }));
  }

  async createApprovedReturnRequest(input: { orderId: string; userId: string }) {
    this.requireOwned('order', input.orderId);
    this.requireOwned('user', input.userId);
    return this.remember('returnRequest', await this.prisma.returnRequest.create({
      data: {
        orderId: input.orderId,
        userId: input.userId,
        status: 'APPROVED',
      } as any,
    }));
  }

  async createCoupon(input: { overrides?: Record<string, unknown> } = {}) {
    const code = `IT-${this.runId}-${++this.sequence}`;
    const now = new Date();
    return this.remember('coupon', await this.prisma.coupon.create({
      data: {
        discountType: 'FIXED',
        discountValue: '100.00',
        startDate: new Date(now.getTime() - 60_000),
        endDate: new Date(now.getTime() + 3_600_000),
        isActive: true,
        ...input.overrides,
        code,
      } as any,
    }));
  }

  async registerCheckoutOrder(orderId: string, idempotencyKey: string) {
    if (!this.idempotencyKeys.has(idempotencyKey)) {
      throw new Error('Refusing to register an order with an idempotency key not created by this scope.');
    }
    const userIds = idList(this.rows, 'user');
    if (!userIds.length) throw new Error('Refusing to register an order without an owned user.');
    const order = await this.prisma.order.findFirst({
      where: { id: orderId, userId: { in: userIds }, checkoutIdempotencyKey: idempotencyKey },
      select: { id: true },
    });
    if (!order) throw new Error('Refusing to register an order not owned by this test scope.');
    this.remember('order', order);

    const related: Array<[string, Model, any]> = [
      ['orderItem', this.prisma.orderItem, { orderId }],
      ['inventoryReservation', this.prisma.inventoryReservation, { orderId }],
      ['couponReservation', this.prisma.couponReservation, { orderId }],
      ['paymentAttempt', this.prisma.paymentAttempt, { orderId }],
      ['paymentRefund', this.prisma.paymentRefund, { orderId }],
      ['returnRequest', this.prisma.returnRequest, { orderId }],
    ];
    for (const [modelName, model, where] of related) {
      for (const row of await model.findMany({ where, select: { id: true } })) {
        this.remember(modelName as (typeof OWNED_MODELS)[number], row);
      }
    }

    const attemptIds = idList(this.rows, 'paymentAttempt');
    const webhookOr = [{ orderId }];
    if (attemptIds.length) webhookOr.push({ paymentAttemptId: { in: attemptIds } } as any);
    for (const row of await this.prisma.paymentWebhookEvent.findMany({
      where: { OR: webhookOr }, select: { id: true },
    })) this.remember('paymentWebhookEvent', row);

    const productIds = idList(this.rows, 'product');
    if (productIds.length) {
      for (const row of await this.prisma.inventoryLog.findMany({
        where: { productId: { in: productIds } }, select: { id: true },
      })) this.remember('inventoryLog', row);
    }
  }

  async markCartItemConsumedByCheckout(input: {
    cartItemId: string;
    userId: string;
    orderId: string;
    idempotencyKey: string;
  }) {
    this.requireOwned('cartItem', input.cartItemId);
    this.requireOwned('user', input.userId);
    this.requireOwned('order', input.orderId);
    if (!this.idempotencyKeys.has(input.idempotencyKey)) {
      throw new Error('Refusing to mark a cart item consumed with an idempotency key not created by this scope.');
    }
    if (this.consumedCartItems.has(input.cartItemId)) {
      throw new Error('Cart item was already registered as consumed.');
    }

    const snapshot = this.cartItemSnapshots.get(input.cartItemId);
    if (!snapshot || snapshot.userId !== input.userId) {
      throw new Error('Refusing to consume a cart item not owned by this fixture customer.');
    }

    const order = await this.prisma.order.findFirst({
      where: {
        id: input.orderId,
        userId: input.userId,
        checkoutIdempotencyKey: input.idempotencyKey,
        status: 'CONFIRMED',
        paymentStatus: 'PENDING',
        paymentMethodType: 'COD',
      },
      select: { id: true },
    });
    if (!order) throw new Error('Checkout order does not prove a successful COD order for this fixture customer.');

    const orderItem = await this.prisma.orderItem.findFirst({
      where: {
        orderId: order.id,
        sourceCartItemId: snapshot.id,
        sourceCartItemVersion: snapshot.version,
        productId: snapshot.productId,
        quantity: snapshot.quantity,
      },
      select: { id: true },
    });
    if (!orderItem || !hasId(this.rows, 'orderItem', orderItem.id)) {
      throw new Error('Checkout order has no registered order-item snapshot for this exact cart item and version.');
    }

    const remainingCartItem = await this.prisma.cartItem.findUnique({
      where: { id: snapshot.id },
      select: { id: true },
    });
    if (remainingCartItem) {
      throw new Error('Checkout cart item still exists; refusing to mark it consumed.');
    }

    this.consumedCartItems.set(snapshot.id, {
      ...snapshot,
      orderId: order.id,
      idempotencyKey: input.idempotencyKey,
    });
  }

  private async assertNoUnregisteredRelatedRows(tx: Client, checks: OwnershipCheck[]) {
    const activeChecks = checks.filter((check) => check.parentIds.length > 0);
    if (!activeChecks.length) return;

    // Table and column names below come only from the hard-coded call sites;
    // every identifier is quoted, while all row IDs remain bound parameters.
    const statements = activeChecks.map((check) => Prisma.sql`
      SELECT ${check.label}::text AS relation, COUNT(*)::int AS unregistered_count
      FROM ${Prisma.raw(`"public"."${check.table}"`)} AS child
      WHERE child.${Prisma.raw(`"${check.foreignKey}"`)} = ANY(${textArray(check.parentIds)})
        AND NOT (child."id" = ANY(${textArray(idList(this.rows, check.ownedModel))}))
      HAVING COUNT(*) > 0
    `);
    const query = statements.slice(1).reduce(
      (combined, statement) => Prisma.sql`${combined} UNION ALL ${statement}`,
      statements[0],
    );
    const violations = await tx.$queryRaw<Array<{ relation: string; unregistered_count: number }>>(query);
    if (violations.length) {
      throw fixtureCleanupError('UNREGISTERED_RELATED_ROWS');
    }
  }

  private async deleteRegisteredIds(tx: Client, modelName: string) {
    const registeredIds = idList(this.rows, modelName);
    const ids = modelName === 'cartItem'
      ? registeredIds.filter((id) => !this.consumedCartItems.has(id))
      : registeredIds;
    if (!ids.length) return;
    const model: Model = tx[modelName];
    const result = await model.deleteMany({ where: { id: { in: ids } } });
    if (result.count !== ids.length) {
      throw fixtureCleanupError('REGISTERED_DELETE_COUNT_MISMATCH');
    }
  }

  private async verifyCartItemLifecycle(tx: Client) {
    const cartItemIds = idList(this.rows, 'cartItem');
    if (!cartItemIds.length) return;

    const rows = await tx.cartItem.findMany({
      where: { id: { in: cartItemIds } },
      select: { id: true, userId: true, productId: true, quantity: true, version: true },
    });
    const currentById = new Map(rows.map((row: CartItemSnapshot) => [row.id, row]));

    for (const id of cartItemIds) {
      const original = this.cartItemSnapshots.get(id);
      if (!original) throw fixtureCleanupError('CART_ITEM_OWNERSHIP_SNAPSHOT_MISSING');
      const current = currentById.get(id);
      if (this.consumedCartItems.has(id)) {
        if (current) throw fixtureCleanupError('CONSUMED_CART_ITEM_STILL_EXISTS');
      } else if (
        !current || current.userId !== original.userId || current.productId !== original.productId ||
        current.quantity !== original.quantity || current.version !== original.version
      ) {
        throw fixtureCleanupError(
          current ? 'UNCONSUMED_CART_ITEM_CHANGED' : 'UNCONSUMED_CART_ITEM_MISSING',
        );
      }
    }

    const consumed = [...this.consumedCartItems.values()];
    if (!consumed.length) return;
    const orderItems = await tx.orderItem.findMany({
      where: {
        OR: consumed.map((item) => ({
          orderId: item.orderId,
          sourceCartItemId: item.id,
          sourceCartItemVersion: item.version,
          productId: item.productId,
          quantity: item.quantity,
          order: {
            is: {
              userId: item.userId,
              checkoutIdempotencyKey: item.idempotencyKey,
              status: 'CONFIRMED',
              paymentStatus: 'PENDING',
              paymentMethodType: 'COD',
            },
          },
        })),
      },
      select: {
        sourceCartItemId: true,
        sourceCartItemVersion: true,
        productId: true,
        quantity: true,
      },
    });
    const verifiedIds = new Set(orderItems.map((item: { sourceCartItemId: string | null }) => item.sourceCartItemId));
    if (orderItems.length !== consumed.length || consumed.some((item) => !verifiedIds.has(item.id))) {
      throw fixtureCleanupError('CONSUMED_CART_ITEM_SNAPSHOT_MISMATCH');
    }
  }

  private async lockRegisteredParents(tx: Client) {
    const ids = {
      user: idList(this.rows, 'user'),
      address: idList(this.rows, 'address'),
      product: idList(this.rows, 'product'),
      coupon: idList(this.rows, 'coupon'),
      order: idList(this.rows, 'order'),
      orderItem: idList(this.rows, 'orderItem'),
      paymentAttempt: idList(this.rows, 'paymentAttempt'),
    };
    const locked = await tx.$queryRaw<Array<Record<string, number>>>(Prisma.sql`
      WITH
      locked_users AS MATERIALIZED (
        SELECT "id" FROM "public"."User"
        WHERE "id" = ANY(${textArray(ids.user)}) ORDER BY "id" FOR UPDATE
      ),
      locked_addresses AS MATERIALIZED (
        SELECT "id" FROM "public"."Address"
        WHERE "id" = ANY(${textArray(ids.address)})
          AND (SELECT COUNT(*) FROM locked_users) >= 0
        ORDER BY "id" FOR UPDATE
      ),
      locked_products AS MATERIALIZED (
        SELECT "id" FROM "public"."Product"
        WHERE "id" = ANY(${textArray(ids.product)})
          AND (SELECT COUNT(*) FROM locked_addresses) >= 0
        ORDER BY "id" FOR UPDATE
      ),
      locked_coupons AS MATERIALIZED (
        SELECT "id" FROM "public"."Coupon"
        WHERE "id" = ANY(${textArray(ids.coupon)})
          AND (SELECT COUNT(*) FROM locked_products) >= 0
        ORDER BY "id" FOR UPDATE
      ),
      locked_orders AS MATERIALIZED (
        SELECT "id" FROM "public"."Order"
        WHERE "id" = ANY(${textArray(ids.order)})
          AND (SELECT COUNT(*) FROM locked_coupons) >= 0
        ORDER BY "id" FOR UPDATE
      ),
      locked_order_items AS MATERIALIZED (
        SELECT "id" FROM "public"."OrderItem"
        WHERE "id" = ANY(${textArray(ids.orderItem)})
          AND (SELECT COUNT(*) FROM locked_orders) >= 0
        ORDER BY "id" FOR UPDATE
      ),
      locked_payment_attempts AS MATERIALIZED (
        SELECT "id" FROM "public"."PaymentAttempt"
        WHERE "id" = ANY(${textArray(ids.paymentAttempt)})
          AND (SELECT COUNT(*) FROM locked_order_items) >= 0
        ORDER BY "id" FOR UPDATE
      )
      SELECT
        (SELECT COUNT(*)::int FROM locked_users) AS "userCount",
        (SELECT COUNT(*)::int FROM locked_addresses) AS "addressCount",
        (SELECT COUNT(*)::int FROM locked_products) AS "productCount",
        (SELECT COUNT(*)::int FROM locked_coupons) AS "couponCount",
        (SELECT COUNT(*)::int FROM locked_orders) AS "orderCount",
        (SELECT COUNT(*)::int FROM locked_order_items) AS "orderItemCount",
        (SELECT COUNT(*)::int FROM locked_payment_attempts) AS "paymentAttemptCount"
    `);
    const expected = [
      ['user', ids.user], ['address', ids.address], ['product', ids.product],
      ['coupon', ids.coupon], ['order', ids.order], ['orderItem', ids.orderItem],
      ['paymentAttempt', ids.paymentAttempt],
    ] as const;
    for (const [modelName, modelIds] of expected) {
      const count = locked[0]?.[`${modelName}Count`];
      if (count !== modelIds.length) {
        throw fixtureCleanupError('PARENT_LOCK_FAILED');
      }
    }
  }

  async cleanup() {
    if (this.cleanupStarted) throw fixtureCleanupError('TRANSACTION_FAILED');
    this.cleanupStarted = true;

    const userIds = idList(this.rows, 'user');
    const addressIds = idList(this.rows, 'address');
    const productIds = idList(this.rows, 'product');
    const couponIds = idList(this.rows, 'coupon');
    const orderIds = idList(this.rows, 'order');
    const attemptIds = idList(this.rows, 'paymentAttempt');

    try {
      await this.prisma.$transaction(async (tx: any) => {
        // SERIALIZABLE plus ordered parent row locks prevents a concurrent FK
        // insert from appearing between ownership checks and registered-ID deletes.
        await this.lockRegisteredParents(tx);
        await this.verifyCartItemLifecycle(tx);

        const checks: OwnershipCheck[] = [
        { label: 'Address.userId', table: 'Address', foreignKey: 'userId', parentIds: userIds, ownedModel: 'address' },
        { label: 'CartItem.userId', table: 'CartItem', foreignKey: 'userId', parentIds: userIds, ownedModel: 'cartItem' },
        { label: 'Order.userId', table: 'Order', foreignKey: 'userId', parentIds: userIds, ownedModel: 'order' },
        { label: 'ReturnRequest.userId', table: 'ReturnRequest', foreignKey: 'userId', parentIds: userIds, ownedModel: 'returnRequest' },
        { label: 'Review.userId', table: 'Review', foreignKey: 'userId', parentIds: userIds, ownedModel: 'review' },
        { label: 'Wishlist.userId', table: 'Wishlist', foreignKey: 'userId', parentIds: userIds, ownedModel: 'wishlist' },
        { label: 'PaymentAttempt.collectedById', table: 'PaymentAttempt', foreignKey: 'collectedById', parentIds: userIds, ownedModel: 'paymentAttempt' },
        { label: 'Order.addressId', table: 'Order', foreignKey: 'addressId', parentIds: addressIds, ownedModel: 'order' },
        { label: 'CartItem.productId', table: 'CartItem', foreignKey: 'productId', parentIds: productIds, ownedModel: 'cartItem' },
        { label: 'OrderItem.productId', table: 'OrderItem', foreignKey: 'productId', parentIds: productIds, ownedModel: 'orderItem' },
        { label: 'InventoryReservation.productId', table: 'InventoryReservation', foreignKey: 'productId', parentIds: productIds, ownedModel: 'inventoryReservation' },
        { label: 'InventoryLog.productId', table: 'InventoryLog', foreignKey: 'productId', parentIds: productIds, ownedModel: 'inventoryLog' },
        { label: 'Review.productId', table: 'Review', foreignKey: 'productId', parentIds: productIds, ownedModel: 'review' },
        { label: 'Wishlist.productId', table: 'Wishlist', foreignKey: 'productId', parentIds: productIds, ownedModel: 'wishlist' },
        { label: 'Order.couponId', table: 'Order', foreignKey: 'couponId', parentIds: couponIds, ownedModel: 'order' },
        { label: 'CouponReservation.couponId', table: 'CouponReservation', foreignKey: 'couponId', parentIds: couponIds, ownedModel: 'couponReservation' },
        { label: 'OrderItem.orderId', table: 'OrderItem', foreignKey: 'orderId', parentIds: orderIds, ownedModel: 'orderItem' },
        { label: 'InventoryReservation.orderId', table: 'InventoryReservation', foreignKey: 'orderId', parentIds: orderIds, ownedModel: 'inventoryReservation' },
        { label: 'CouponReservation.orderId', table: 'CouponReservation', foreignKey: 'orderId', parentIds: orderIds, ownedModel: 'couponReservation' },
        { label: 'PaymentAttempt.orderId', table: 'PaymentAttempt', foreignKey: 'orderId', parentIds: orderIds, ownedModel: 'paymentAttempt' },
        { label: 'PaymentRefund.orderId', table: 'PaymentRefund', foreignKey: 'orderId', parentIds: orderIds, ownedModel: 'paymentRefund' },
        { label: 'ReturnRequest.orderId', table: 'ReturnRequest', foreignKey: 'orderId', parentIds: orderIds, ownedModel: 'returnRequest' },
        { label: 'PaymentWebhookEvent.orderId', table: 'PaymentWebhookEvent', foreignKey: 'orderId', parentIds: orderIds, ownedModel: 'paymentWebhookEvent' },
        { label: 'PaymentWebhookEvent.paymentAttemptId', table: 'PaymentWebhookEvent', foreignKey: 'paymentAttemptId', parentIds: attemptIds, ownedModel: 'paymentWebhookEvent' },
        ];
        const groups = [
          checks.filter((check) => userIds.length && ['Address.userId', 'CartItem.userId', 'Order.userId', 'ReturnRequest.userId', 'Review.userId', 'Wishlist.userId', 'PaymentAttempt.collectedById'].includes(check.label)),
          checks.filter((check) => check.label === 'Order.addressId'),
          checks.filter((check) => ['CartItem.productId', 'OrderItem.productId', 'InventoryReservation.productId', 'InventoryLog.productId', 'Review.productId', 'Wishlist.productId'].includes(check.label)),
          checks.filter((check) => ['Order.couponId', 'CouponReservation.couponId'].includes(check.label)),
          checks.filter((check) => ['OrderItem.orderId', 'InventoryReservation.orderId', 'CouponReservation.orderId', 'PaymentAttempt.orderId', 'PaymentRefund.orderId', 'ReturnRequest.orderId', 'PaymentWebhookEvent.orderId', 'PaymentWebhookEvent.paymentAttemptId'].includes(check.label)),
        ];
        for (const group of groups) await this.assertNoUnregisteredRelatedRows(tx, group);

        for (const name of [
          'paymentWebhookEvent', 'paymentRefund', 'couponReservation', 'inventoryReservation',
          'paymentAttempt', 'returnRequest', 'orderItem', 'order', 'cartItem', 'inventoryLog',
          'review', 'wishlist', 'address', 'coupon', 'product', 'user',
        ]) await this.deleteRegisteredIds(tx, name);
      }, {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        maxWait: 10_000,
        timeout: 30_000,
      });
    } catch (error) {
      if (isFixtureCleanupError(error)) throw error;
      throw fixtureCleanupError('TRANSACTION_FAILED');
    }
  }
}

export async function withIntegrationFixtures<T>(
  prisma: PrismaClient,
  run: (fixtures: IntegrationFixtureScope) => Promise<T>,
): Promise<T> {
  const fixtures = new IntegrationFixtureScope(prisma as Client);
  let value: T | undefined;
  let didTestFail = false;
  let testFailure: unknown;

  try {
    value = await run(fixtures);
  } catch (error) {
    didTestFail = true;
    testFailure = error;
  }

  try {
    await fixtures.cleanup();
  } catch (cleanupFailure) {
    if (didTestFail) {
      throw fixtureLifecycleDiagnostic(testFailure, cleanupFailure);
    }
    throw fixtureCleanupDiagnostic(cleanupFailure);
  }

  if (didTestFail) throw fixtureLifecycleDiagnostic(testFailure);
  return value as T;
}
