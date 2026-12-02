import {
    BadRequestException,
    ConflictException,
    GoneException,
    Injectable,
    InternalServerErrorException,
    Logger,
    NotFoundException,
} from '@nestjs/common';
import {
    CouponReservationStatus,
    InventoryReservationStatus,
    OrderStatus,
    PaymentAttemptStatus,
    PaymentMethod,
    PaymentStatus,
    Prisma,
} from '@prisma/client';
import { createHash, randomUUID } from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { CreateOrderDto } from './dto/create-order.dto';
import { GetOrdersDto } from './dto/get-orders.dto';
import { UpdateOrderStatusDto } from './dto/update-order-status.dto';
import { CancelOrderDto } from './dto/cancel-order.dto';
import { RecordCodCollectionDto } from './dto/record-cod-collection.dto';
import { UpdatePaymentStatusDto } from './dto/update-payment-status.dto';
import { calculateDiscount as calculateCouponDiscount, fromMinorUnits, toMinorUnits } from '../common/money';

type CartItemSnapshot = Prisma.CartItemGetPayload<{
    select: { id: true; userId: true; productId: true; variantId: true; quantity: true; version: true };
}>;
type LockedProduct = {
    id: string;
    name: string;
    sku: string;
    image: string | null;
    price: Prisma.Decimal;
    stock: number;
    isActive: boolean;
};
type LockedVariant = {
    id: string;
    productId: string;
    size: string;
    stock: number;
    isActive: boolean;
};
type ReservationOrder = Prisma.OrderGetPayload<{ include: { items: true } }>;

const COD_RESERVATION_MS = 48 * 60 * 60 * 1000;
const MAX_TRANSACTION_ATTEMPTS = 3;

@Injectable()
export class OrdersService {
    private readonly logger = new Logger(OrdersService.name);

    constructor(
        private readonly prisma: PrismaService,
        private readonly notificationsService: NotificationsService,
    ) { }

    async getOrderById(orderId: string) {
        const order = await this.prisma.order.findUnique({
            where: {
                id: orderId,
            },
            include: {
                user: {
                    select: {
                        id: true,
                        firstName: true,
                        lastName: true,
                        email: true,
                        phone: true,
                    },
                },
                address: true,
                items: {
                    include: {
                        product: true,
                    },
                },
            },
        });

        if (!order) {
            throw new NotFoundException('Order not found');
        }

        return {
            message: 'Order fetched successfully',
            order,
        };
    }

    async findMyOrders(userId: string) {
        const orders = await this.prisma.order.findMany({
            where: {
                userId,
            },
            include: {
                items: {
                    include: {
                        product: true,
                    },
                },
                address: true,
            },
            orderBy: {
                createdAt: 'desc',
            },
        });

        return {
            message: 'Orders fetched successfully',
            count: orders.length,
            orders,
        };
    }

    async findOne(userId: string, orderId: string) {
        const order = await this.prisma.order.findFirst({
            where: {
                id: orderId,
                userId,
            },
            include: {
                address: true,
                items: {
                    include: {
                        product: true,
                    },
                },
            },
        });

        if (!order) {
            throw new NotFoundException('Order not found');
        }

        return {
            message: 'Order fetched successfully',
            order,
        };
    }

    async updateStatus(orderId: string, dto: UpdateOrderStatusDto) {
        if (dto.status === OrderStatus.CANCELLED || dto.status === OrderStatus.EXPIRED) {
            throw new BadRequestException('Use the dedicated cancellation or expiry workflow');
        }

        const updatedOrder = await this.prisma.$transaction(async (tx) => {
            await this.lockOrder(tx, orderId);
            const order = await tx.order.findUnique({ where: { id: orderId }, include: { items: true } });
            if (!order) throw new NotFoundException('Order not found');

            const transitions: Record<OrderStatus, OrderStatus[]> = {
                [OrderStatus.PENDING]: [OrderStatus.CONFIRMED, OrderStatus.PROCESSING],
                [OrderStatus.CONFIRMED]: [OrderStatus.PROCESSING],
                [OrderStatus.PROCESSING]: [OrderStatus.SHIPPED],
                [OrderStatus.SHIPPED]: [OrderStatus.DELIVERED],
                [OrderStatus.DELIVERED]: [],
                [OrderStatus.CANCELLED]: [],
                [OrderStatus.EXPIRED]: [],
            };
            if (!transitions[order.status].includes(dto.status)) {
                throw new BadRequestException(`Order cannot transition from ${order.status} to ${dto.status}`);
            }
            if (order.paymentMethodType === PaymentMethod.RAZORPAY && order.paymentStatus !== PaymentStatus.PAID) {
                throw new BadRequestException('Unpaid online orders cannot be dispatched');
            }

            const now = new Date();
            if (dto.status === OrderStatus.SHIPPED && order.paymentMethodType === PaymentMethod.COD) {
                if (!order.reservationExpiresAt || order.reservationExpiresAt <= now) {
                    throw new ConflictException('COD inventory reservation has expired');
                }
                await this.commitInventoryReservations(tx, order, now);
            }
            return tx.order.update({
                where: { id: order.id },
                data: {
                    status: dto.status,
                    ...(dto.status === OrderStatus.SHIPPED ? { shippedAt: now } : {}),
                    ...(dto.status === OrderStatus.DELIVERED ? { deliveredAt: now } : {}),
                },
            });
        }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });

        setImmediate(() => { void (async () => {
            try {
                if (dto.status === OrderStatus.SHIPPED || dto.status === OrderStatus.DELIVERED) {
                    const orderWithUser = await this.prisma.order.findUnique({
                        where: { id: orderId },
                        include: {
                            user: {
                                select: {
                                    email: true,
                                    firstName: true,
                                },
                            },
                        },
                    });

                    if (!orderWithUser?.user) {
                        this.logger.warn(`User not found for status notification: ${orderId}`);
                        return;
                    }

                    await this.notificationsService.sendOrderStatusNotification({
                        to: orderWithUser.user.email,
                        firstName: orderWithUser.user.firstName,
                        orderNumber: updatedOrder.orderNumber,
                        status: dto.status,
                    });

                    const event = dto.status === OrderStatus.SHIPPED ? 'shipped' : 'delivered';
                    this.logger.log(`Order ${event} email sent for order ${updatedOrder.orderNumber}`);
                }
            } catch (error) {
                this.logger.error(
                    `Failed to send order status email for order ${updatedOrder.orderNumber}`,
                    error as Error,
                );
            }
        })(); });

        return {
            message: 'Order status updated successfully',
            order: updatedOrder,
        };
    }

    updatePaymentStatus(orderId: string, dto: UpdatePaymentStatusDto): Promise<never> {
        void orderId;
        void dto;
        throw new GoneException('Generic payment updates are disabled; use the COD collection workflow');
    }

    async recordCodCollection(orderId: string, adminId: string, dto: RecordCodCollectionDto) {
        const reference = dto.reference.trim();
        if (!reference) throw new BadRequestException('Collection reference is required');
        const result = await this.prisma.$transaction(async (tx) => {
            await this.lockOrder(tx, orderId);
            const order = await tx.order.findUnique({ where: { id: orderId } });
            if (!order) throw new NotFoundException('Order not found');
            if (order.paymentMethodType !== PaymentMethod.COD || order.status !== OrderStatus.DELIVERED) {
                throw new BadRequestException('COD collection can only be recorded for a delivered COD order');
            }
            if (order.paymentStatus !== PaymentStatus.PENDING) {
                throw new ConflictException('Order payment has already been recorded');
            }
            const attempt = await tx.paymentAttempt.findFirst({
                where: { orderId, method: PaymentMethod.COD, status: PaymentAttemptStatus.PENDING },
                orderBy: { attemptNumber: 'desc' },
            });
            if (!attempt || !attempt.amount.equals(order.total)) {
                throw new ConflictException('A matching pending COD payment attempt was not found');
            }
            const now = new Date();
            const changedAttempt = await tx.paymentAttempt.updateMany({
                where: { id: attempt.id, orderId, status: PaymentAttemptStatus.PENDING, collectedById: null },
                data: {
                    status: PaymentAttemptStatus.CAPTURED,
                    collectedById: adminId,
                    collectionReference: reference,
                    capturedAt: now,
                },
            });
            if (changedAttempt.count !== 1) throw new ConflictException('COD collection was already recorded');
            const changedOrder = await tx.order.updateMany({
                where: { id: orderId, paymentMethodType: PaymentMethod.COD, status: OrderStatus.DELIVERED, paymentStatus: PaymentStatus.PENDING },
                data: { paymentStatus: PaymentStatus.PAID, paidAt: now },
            });
            if (changedOrder.count !== 1) throw new ConflictException('Order payment was already recorded');
            return { order: await tx.order.findUnique({ where: { id: orderId } }), amount: attempt.amount };
        }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
        return { message: 'COD collection recorded successfully', ...result };
    }

    async expireCodReservations(batchSize = 100, now = new Date()) {
        if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 500) {
            throw new BadRequestException('Batch size must be between 1 and 500');
        }
        for (let attempt = 1; attempt <= MAX_TRANSACTION_ATTEMPTS; attempt += 1) {
            try {
                return await this.prisma.$transaction(async (tx) => {
                    const rows = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
                        SELECT "id" FROM "Order"
                        WHERE "paymentMethodType" = 'COD'::"PaymentMethod"
                          AND "status" IN ('CONFIRMED'::"OrderStatus", 'PROCESSING'::"OrderStatus")
                          AND "paymentStatus" = 'PENDING'::"PaymentStatus"
                          AND "reservationExpiresAt" <= ${now}
                        ORDER BY "reservationExpiresAt", "id"
                        LIMIT ${batchSize}
                        FOR UPDATE SKIP LOCKED
                    `);
                    const expired: string[] = [];
                    for (const { id } of rows) {
                        const order = await tx.order.findUnique({ where: { id }, include: { items: true } });
                        if (!order) continue;
                        const changed = await tx.order.updateMany({
                            where: { id, paymentStatus: PaymentStatus.PENDING, status: { in: [OrderStatus.CONFIRMED, OrderStatus.PROCESSING] }, reservationExpiresAt: { lte: now } },
                            data: { status: OrderStatus.EXPIRED },
                        });
                        if (changed.count !== 1) continue;
                        await this.releaseOrderReservations(tx, order, order.userId, InventoryReservationStatus.EXPIRED);
                        await this.reverseCommittedCoupon(tx, order.id);
                        expired.push(id);
                    }
                    return { count: expired.length, orderIds: expired };
                }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
            } catch (error) {
                if (this.prismaErrorCode(error) !== 'P2034' || attempt === MAX_TRANSACTION_ATTEMPTS) throw error;
            }
        }
        throw new ConflictException('COD expiry worker is busy; retry the batch');
    }

    async getAllOrders(dto: GetOrdersDto) {
        const page = dto.page ?? 1;
        const limit = dto.limit ?? 10;
        const skip = (page - 1) * limit;

        const where: Prisma.OrderWhereInput = {};

        if (dto.status) {
            where.status = dto.status;
        }

        if (dto.paymentStatus) {
            where.paymentStatus = dto.paymentStatus;
        }

        if (dto.search) {
            where.orderNumber = {
                contains: dto.search,
                mode: 'insensitive',
            };
        }

        const [orders, total] = await this.prisma.$transaction([
            this.prisma.order.findMany({
                where,
                include: {
                    user: {
                        select: {
                            id: true,
                            firstName: true,
                            lastName: true,
                            email: true,
                        },
                    },
                    address: true,
                    items: {
                        include: {
                            product: true,
                        },
                    },
                },
                orderBy: {
                    createdAt: 'desc',
                },
                skip,
                take: limit,
            }),
            this.prisma.order.count({
                where,
            }),
        ]);

        return {
            message: 'Orders fetched successfully',
            page,
            limit,
            total,
            totalPages: Math.ceil(total / limit),
            orders,
        };
    }

    async create(userId: string, dto: CreateOrderDto, idempotencyKey: string) {
        const key = this.normalizeIdempotencyKey(idempotencyKey);
        const requestHash = this.createCheckoutRequestHash(dto);
        const paymentKey = `cod:${createHash('sha256').update(`${userId}:${key}`).digest('hex')}`;

        for (let attempt = 1; attempt <= MAX_TRANSACTION_ATTEMPTS; attempt += 1) {
            try {
                const result = await this.prisma.$transaction(async (tx) => {
                    await this.lockUserCart(tx, userId);

                    const existing = await tx.order.findUnique({
                        where: { userId_checkoutIdempotencyKey: { userId, checkoutIdempotencyKey: key } },
                        include: { address: true, coupon: true, items: { include: { product: true } } },
                    });
                    if (existing) {
                        if (existing.checkoutRequestHash !== requestHash) {
                            throw new ConflictException('Idempotency key was already used for a different checkout request');
                        }
                        return { order: existing, created: false };
                    }

                    await this.lockOwnedAddress(tx, userId, dto.addressId);
                    const cartItems = await this.fetchCartItems(tx, userId);
                    if (!cartItems.length) throw new BadRequestException('Cart is empty');
                    for (const item of cartItems) {
                        if (!Number.isSafeInteger(item.quantity) || item.quantity < 1) {
                            throw new BadRequestException('Cart contains an invalid quantity');
                        }
                    }

                    const productIds = [...new Set(cartItems.map((item) => item.productId))].sort();
                    const lockedProducts = await tx.$queryRaw<LockedProduct[]>(Prisma.sql`
                        SELECT "id", "name", "sku", "image", "price", "stock", "isActive"
                        FROM "Product"
                        WHERE "id" IN (${Prisma.join(productIds)})
                        ORDER BY "id"
                        FOR UPDATE
                    `);
                    const productMap = new Map(lockedProducts.map((product) => [product.id, product]));
                    if (productMap.size !== productIds.length) throw new BadRequestException('A cart product is no longer available');
                    const lockedVariants = await tx.$queryRaw<LockedVariant[]>(Prisma.sql`
                        SELECT "id", "productId", "size", "stock", "isActive"
                        FROM "ProductVariant"
                        WHERE "productId" IN (${Prisma.join(productIds)})
                        ORDER BY "productId", "id"
                        FOR UPDATE
                    `);
                    const variantMap = new Map(lockedVariants.map((variant) => [variant.id, variant]));
                    const productsWithVariants = new Set(lockedVariants.map((variant) => variant.productId));

                    const now = new Date();
                    const lockedCart = [...cartItems].sort((a, b) =>
                        a.productId.localeCompare(b.productId) ||
                        (a.variantId ?? '').localeCompare(b.variantId ?? ''),
                    );
                    const pricedItems: Array<{ cart: CartItemSnapshot; product: LockedProduct; variant: LockedVariant | null }> = [];
                    const inventoryLogs: Prisma.InventoryLogCreateManyInput[] = [];
                    for (const cartItem of lockedCart) {
                        const product = productMap.get(cartItem.productId)!;
                        if (!product.isActive) throw new BadRequestException(`${product.name} is unavailable`);
                        let variant: LockedVariant | null = null;
                        let previousStock = product.stock;
                        if (cartItem.variantId) {
                            variant = variantMap.get(cartItem.variantId) ?? null;
                            if (!variant || variant.productId !== product.id || !variant.isActive) {
                                throw new BadRequestException(`${product.name} selected size is unavailable`);
                            }
                            previousStock = variant.stock;
                            const stock = await tx.productVariant.updateMany({
                                where: {
                                    id: variant.id,
                                    productId: product.id,
                                    isActive: true,
                                    stock: { gte: cartItem.quantity },
                                },
                                data: { stock: { decrement: cartItem.quantity } },
                            });
                            if (stock.count !== 1) {
                                throw new BadRequestException(`${product.name} size ${variant.size} is out of stock`);
                            }
                        } else {
                            if (productsWithVariants.has(product.id)) {
                                throw new BadRequestException(`${product.name} requires a size selection`);
                            }
                            const stock = await tx.product.updateMany({
                                where: { id: product.id, isActive: true, stock: { gte: cartItem.quantity } },
                                data: { stock: { decrement: cartItem.quantity } },
                            });
                            if (stock.count !== 1) throw new BadRequestException(`${product.name} is out of stock`);
                        }
                        inventoryLogs.push({
                            productId: product.id,
                            type: 'SALE',
                            quantity: cartItem.quantity,
                            previousQty: previousStock,
                            currentQty: previousStock - cartItem.quantity,
                            note: variant
                                ? `Stock reserved for COD checkout, size ${variant.size}`
                                : 'Stock reserved for COD checkout',
                            createdBy: userId,
                        });
                        pricedItems.push({ cart: cartItem, product, variant });
                    }
                    if (inventoryLogs.length > 0) {
                        await tx.inventoryLog.createMany({ data: inventoryLogs });
                    }

                    let subtotalMinor = 0;
                    for (const item of pricedItems) {
                        const lineMinor = toMinorUnits(item.product.price) * item.cart.quantity;
                        if (!Number.isSafeInteger(lineMinor) || !Number.isSafeInteger(subtotalMinor + lineMinor)) {
                            throw new BadRequestException('Cart total is outside the supported amount range');
                        }
                        subtotalMinor += lineMinor;
                    }
                    const subtotal = fromMinorUnits(subtotalMinor);
                    const coupon = await this.validateCoupon(tx, dto.couponCode, subtotal);
                    const discount = this.calculateDiscount(subtotal, coupon);
                    const shippingFee = 0;
                    const total = fromMinorUnits(toMinorUnits(subtotal) - toMinorUnits(discount));
                    if (coupon) await this.incrementCouponUsage(tx, coupon);

                    const reservationExpiresAt = new Date(now.getTime() + COD_RESERVATION_MS);
                    const order = await tx.order.create({
                        data: {
                            userId,
                            addressId: dto.addressId,
                            orderNumber: `ORD-${randomUUID().replace(/-/g, '').slice(0, 20).toUpperCase()}`,
                            subtotal,
                            discount,
                            shippingFee,
                            total,
                            couponId: coupon?.id,
                            status: OrderStatus.CONFIRMED,
                            paymentStatus: PaymentStatus.PENDING,
                            paymentMethod: PaymentMethod.COD,
                            paymentMethodType: PaymentMethod.COD,
                            checkoutIdempotencyKey: key,
                            checkoutRequestHash: requestHash,
                            reservationCreatedAt: now,
                            reservationExpiresAt,
                        },
                    });

                    await tx.orderItem.createMany({
                        data: pricedItems.map(({ cart, product, variant }) => ({
                            orderId: order.id,
                            productId: product.id,
                            quantity: cart.quantity,
                            unitPrice: product.price,
                            totalPrice: fromMinorUnits(toMinorUnits(product.price) * cart.quantity),
                            sizeSnapshot: variant?.size ?? null,
                            sourceCartItemId: cart.id,
                            sourceCartItemVersion: cart.version,
                            productNameSnapshot: product.name,
                            productSkuSnapshot: product.sku,
                            productImageSnapshot: product.image,
                        })),
                    });
                    await tx.inventoryReservation.createMany({
                        data: pricedItems.map(({ cart, product }) => ({
                            orderId: order.id,
                            productId: product.id,
                            variantId: cart.variantId,
                            quantity: cart.quantity,
                            status: InventoryReservationStatus.HELD,
                            expiresAt: reservationExpiresAt,
                        })),
                    });
                    if (coupon) {
                        await tx.couponReservation.create({
                            data: {
                                orderId: order.id,
                                couponId: coupon.id,
                                status: CouponReservationStatus.COMMITTED,
                                committedAt: now,
                            },
                        });
                    }
                    await tx.paymentAttempt.create({
                        data: {
                            orderId: order.id,
                            attemptNumber: 1,
                            method: PaymentMethod.COD,
                            status: PaymentAttemptStatus.PENDING,
                            amount: total,
                            idempotencyKey: paymentKey,
                        },
                    });

                    const consumed = await tx.cartItem.deleteMany({
                        where: {
                            userId,
                            OR: cartItems.map((item) => ({ id: item.id, version: item.version, quantity: item.quantity })),
                        },
                    });
                    if (consumed.count !== cartItems.length) {
                        throw new ConflictException('Cart changed during checkout; please retry');
                    }

                    const complete = await this.fetchCompleteOrder(tx, order.id);
                    if (!complete) throw new InternalServerErrorException('Created order could not be loaded');
                    return { order: complete, created: true };
                }, {
                    isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
                    timeout: 15_000,
                    maxWait: 3_000,
                });

                if (result.created) this.notifyOrderAccepted(userId, result.order);
                return {
                    message: result.created ? 'COD order accepted successfully' : 'Existing order returned for idempotent checkout',
                    order: result.order,
                };
            } catch (error) {
                if (error instanceof BadRequestException || error instanceof NotFoundException || error instanceof ConflictException) {
                    throw error;
                }
                const code = this.prismaErrorCode(error);
                if (code === 'P2034' && attempt < MAX_TRANSACTION_ATTEMPTS) continue;
                if (code === 'P2002') {
                    const existing = await this.findIdempotentOrder(userId, key, requestHash);
                    if (existing) return { message: 'Existing order returned for idempotent checkout', order: existing };
                    throw new ConflictException('Checkout conflicted with another request; retry with the same idempotency key');
                }
                if (code === 'P2034') throw new ConflictException('Checkout is busy; please retry');
                throw error;
            }
        }
        throw new ConflictException('Checkout is busy; please retry');
    }

    private normalizeIdempotencyKey(value: string): string {
        const key = value?.trim();
        if (!key || key.length < 8 || key.length > 128 || /[\r\n]/.test(key)) {
            throw new BadRequestException('A valid Idempotency-Key header between 8 and 128 characters is required');
        }
        return key;
    }

    private createCheckoutRequestHash(dto: CreateOrderDto): string {
        const normalized = {
            addressId: dto.addressId.trim(),
            couponCode: dto.couponCode?.trim().toUpperCase() || null,
        };
        return createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
    }

    private async lockUserCart(tx: Prisma.TransactionClient, userId: string): Promise<void> {
        const rows = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
            SELECT "id" FROM "User" WHERE "id" = ${userId} FOR UPDATE
        `);
        if (!rows.length) throw new NotFoundException('User not found');
    }

    private async lockOrder(tx: Prisma.TransactionClient, orderId: string): Promise<void> {
        await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "Order" WHERE "id" = ${orderId} FOR UPDATE`);
    }

    private async lockOwnedAddress(tx: Prisma.TransactionClient, userId: string, addressId: string): Promise<void> {
        const rows = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
            SELECT "id" FROM "Address"
            WHERE "id" = ${addressId} AND "userId" = ${userId}
            FOR KEY SHARE
        `);
        if (!rows.length) throw new NotFoundException('Address not found');
    }

    private async findIdempotentOrder(userId: string, key: string, requestHash: string) {
        const order = await this.prisma.order.findUnique({
            where: { userId_checkoutIdempotencyKey: { userId, checkoutIdempotencyKey: key } },
            include: { address: true, coupon: true, items: { include: { product: true } } },
        });
        if (!order) return null;
        if (order.checkoutRequestHash !== requestHash) {
            throw new ConflictException('Idempotency key was already used for a different checkout request');
        }
        return order;
    }

    private prismaErrorCode(error: unknown): string | undefined {
        return typeof error === 'object' && error !== null && 'code' in error
            ? String(error.code)
            : undefined;
    }

    private notifyOrderAccepted(userId: string, order: NonNullable<Awaited<ReturnType<OrdersService['fetchCompleteOrder']>>>): void {
        setImmediate(() => { void (async () => {
            try {
                const user = await this.prisma.user.findUnique({ where: { id: userId } });
                if (!user) return;
                await this.notificationsService.sendOrderStatusNotification({
                    to: user.email,
                    firstName: user.firstName,
                    orderNumber: order.orderNumber,
                    status: OrderStatus.CONFIRMED,
                    total: Number(order.total),
                    items: order.items.map((item) => ({
                        name: item.productNameSnapshot ?? item.product.name,
                        quantity: item.quantity,
                        price: item.unitPrice.toString(),
                    })),
                });
            } catch (error) {
                this.logger.error(`Failed to send order confirmation email for order ${order.orderNumber}`, error as Error);
            }
        })(); });
    }

    private async fetchCartItems(
        tx: Prisma.TransactionClient,
        userId: string,
    ) {
        return tx.cartItem.findMany({
            where: { userId },
            orderBy: [{ productId: 'asc' }, { id: 'asc' }],
        });
    }

    private async validateCoupon(
        tx: Prisma.TransactionClient,
        couponCode: string | undefined,
        subtotal: number,
    ) {
        if (!couponCode) {
            return null;
        }

        const coupon = await tx.coupon.findUnique({
            where: {
                code: couponCode.trim().toUpperCase(),
            },
        });

        if (!coupon) {
            throw new BadRequestException('Invalid coupon');
        }

        if (!coupon.isActive) {
            throw new BadRequestException('Coupon is inactive');
        }

        const now = new Date();

        if (now < coupon.startDate) {
            throw new BadRequestException('Coupon is not active yet');
        }

        if (now > coupon.endDate) {
            throw new BadRequestException('Coupon has expired');
        }

        if (coupon.usageLimit !== null && coupon.usedCount + coupon.reservedCount >= coupon.usageLimit) {
            throw new BadRequestException('Coupon usage limit reached');
        }

        if (
            coupon.minimumOrder !== null && coupon.minimumOrder !== undefined &&
            toMinorUnits(subtotal) < toMinorUnits(coupon.minimumOrder)
        ) {
            throw new BadRequestException(
                `Minimum order amount is ${coupon.minimumOrder.toString()}`,
            );
        }

        return coupon;
    }

    private calculateDiscount(
        subtotal: number,
        coupon: Prisma.CouponGetPayload<{ select: { discountType: true; discountValue: true; maximumDiscount: true } }> | null,
    ) {
        if (!coupon) {
            return 0;
        }

        return calculateCouponDiscount(
            subtotal,
            coupon.discountType,
            coupon.discountValue,
            coupon.maximumDiscount,
        );
    }

    private async incrementCouponUsage(
        tx: Prisma.TransactionClient,
        coupon: Pick<Prisma.CouponGetPayload<{ select: { id: true } }>, 'id'>,
    ) {
        const now = new Date();
        const result = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
            UPDATE "Coupon"
            SET "usedCount" = "usedCount" + 1, "updatedAt" = ${now}
            WHERE "id" = ${coupon.id}
              AND "isActive" = TRUE
              AND "startDate" <= ${now}
              AND "endDate" >= ${now}
              AND ("usageLimit" IS NULL OR "usedCount" + "reservedCount" < "usageLimit")
            RETURNING "id"
        `);

        if (result.length !== 1) {
            throw new BadRequestException('Coupon usage limit reached');
        }
    }

    private async commitInventoryReservations(tx: Prisma.TransactionClient, order: ReservationOrder, now: Date) {
        const reservations = await tx.inventoryReservation.findMany({ where: { orderId: order.id } });
        if (reservations.length !== order.items.length || reservations.some((row) => row.status !== InventoryReservationStatus.HELD || (row.expiresAt && row.expiresAt <= now))) {
            throw new ConflictException('Inventory reservations are missing, expired, or already transitioned');
        }
        const committed = await tx.inventoryReservation.updateMany({
            where: { orderId: order.id, status: InventoryReservationStatus.HELD, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
            data: { status: InventoryReservationStatus.COMMITTED, committedAt: now },
        });
        if (committed.count !== order.items.length) throw new ConflictException('Inventory reservation changed concurrently');
    }

    private async releaseOrderReservations(
        tx: Prisma.TransactionClient,
        order: ReservationOrder,
        actorId: string,
        terminalStatus: 'RELEASED' | 'EXPIRED',
    ) {
        const reservations = await tx.inventoryReservation.findMany({ where: { orderId: order.id } });
        if (reservations.length > 0 && reservations.length !== order.items.length) {
            throw new ConflictException('Inventory reservation set does not match the order items');
        }
        if (reservations.length) {
            const held = reservations.filter((row) => row.status === InventoryReservationStatus.HELD);
            if (held.length !== reservations.length) throw new ConflictException('Only fully held inventory reservations can be released');
            const released = await tx.inventoryReservation.updateMany({
                where: { orderId: order.id, status: InventoryReservationStatus.HELD },
                data: { status: terminalStatus, releasedAt: new Date() },
            });
            if (released.count !== reservations.length) throw new ConflictException('Inventory reservations changed concurrently');
            const orderedReservations = reservations.sort((a, b) => a.productId.localeCompare(b.productId));
            await tx.$queryRaw(Prisma.sql`
                SELECT "id" FROM "Product"
                WHERE "id" IN (${Prisma.join(orderedReservations.map((row) => row.productId))})
                ORDER BY "id" FOR UPDATE
            `);
            const variantIds = orderedReservations
                .map((row) => row.variantId)
                .filter((variantId): variantId is string => variantId !== null)
                .sort();
            if (variantIds.length > 0) {
                await tx.$queryRaw(Prisma.sql`
                    SELECT "id" FROM "ProductVariant"
                    WHERE "id" IN (${Prisma.join(variantIds)})
                    ORDER BY "id" FOR UPDATE
                `);
            }
            for (const row of orderedReservations) {
                if (row.variantId) {
                    const variant = await tx.productVariant.findUnique({ where: { id: row.variantId } });
                    if (!variant || variant.productId !== row.productId) {
                        throw new ConflictException('Reserved product size no longer exists');
                    }
                    const restored = await tx.productVariant.updateMany({
                        where: { id: row.variantId, productId: row.productId },
                        data: { stock: { increment: row.quantity } },
                    });
                    if (restored.count !== 1) throw new ConflictException('Reserved product size could not be restored');
                    await tx.inventoryLog.create({
                        data: {
                            productId: row.productId,
                            type: 'RESTOCK',
                            quantity: row.quantity,
                            previousQty: variant.stock,
                            currentQty: variant.stock + row.quantity,
                            note: terminalStatus === InventoryReservationStatus.EXPIRED
                                ? `COD reservation expired, size ${variant.size}`
                                : `COD order cancelled before dispatch, size ${variant.size}`,
                            createdBy: actorId,
                        },
                    });
                    continue;
                }
                const product = await tx.product.findUnique({ where: { id: row.productId } });
                if (!product) throw new ConflictException('Reserved product no longer exists');
                const restored = await tx.product.updateMany({ where: { id: row.productId }, data: { stock: { increment: row.quantity } } });
                if (restored.count !== 1) throw new ConflictException('Reserved product could not be restored');
                await tx.inventoryLog.create({
                    data: {
                        productId: row.productId,
                        type: 'RESTOCK',
                        quantity: row.quantity,
                        previousQty: product.stock,
                        currentQty: product.stock + row.quantity,
                        note: terminalStatus === InventoryReservationStatus.EXPIRED ? 'COD reservation expired' : 'COD order cancelled before dispatch',
                        createdBy: actorId,
                    },
                });
            }
            return;
        }

        // Preserve safe cancellation behaviour for historical orders created before reservations existed.
        const orderedItems = [...order.items].sort((a, b) => a.productId.localeCompare(b.productId));
        if (orderedItems.length) {
            await tx.$queryRaw(Prisma.sql`
                SELECT "id" FROM "Product"
                WHERE "id" IN (${Prisma.join([...new Set(orderedItems.map((item) => item.productId))])})
                ORDER BY "id" FOR UPDATE
            `);
        }
        for (const item of orderedItems) {
            const product = await tx.product.findUnique({ where: { id: item.productId } });
            if (!product) continue;
            await tx.product.update({ where: { id: item.productId }, data: { stock: { increment: item.quantity } } });
            await tx.inventoryLog.create({ data: {
                productId: item.productId, type: 'RESTOCK', quantity: item.quantity,
                previousQty: product.stock, currentQty: product.stock + item.quantity,
                note: 'Stock restored after order cancellation', createdBy: actorId,
            } });
        }
    }

    private async reverseCommittedCoupon(tx: Prisma.TransactionClient, orderId: string, legacyCouponId?: string | null) {
        const reservation = await tx.couponReservation.findUnique({ where: { orderId } });
        if (!reservation) {
            if (legacyCouponId) {
                const legacy = await tx.coupon.updateMany({ where: { id: legacyCouponId, usedCount: { gt: 0 } }, data: { usedCount: { decrement: 1 } } });
                if (legacy.count !== 1) throw new ConflictException('Legacy coupon usage could not be reversed');
            }
            return;
        }
        if (reservation.status !== CouponReservationStatus.COMMITTED) return;
        const changed = await tx.couponReservation.updateMany({
            where: { id: reservation.id, status: CouponReservationStatus.COMMITTED },
            data: { status: CouponReservationStatus.RELEASED, releasedAt: new Date() },
        });
        if (changed.count !== 1) throw new ConflictException('Coupon reservation changed concurrently');
        const coupon = await tx.coupon.updateMany({ where: { id: reservation.couponId, usedCount: { gt: 0 } }, data: { usedCount: { decrement: 1 } } });
        if (coupon.count !== 1) throw new ConflictException('Committed coupon usage could not be reversed');
    }

    private async fetchCompleteOrder(
        tx: Prisma.TransactionClient,
        orderId: string,
    ) {
        return tx.order.findUnique({
            where: { id: orderId },
            include: {
                address: true,
                coupon: true,
                items: {
                    include: {
                        product: true,
                    },
                },
            },
        });
    }

    async cancelOrder(
        userId: string,
        orderId: string,
        dto: CancelOrderDto,
    ) {
        const updatedOrder = await this.prisma.$transaction(async (tx) => {
            await this.lockOrder(tx, orderId);
            const order = await tx.order.findFirst({ where: { id: orderId, userId }, include: { items: true } });
            if (!order) throw new NotFoundException('Order not found');
            return this.processOrderCancellation(tx, order, userId);
        }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });

        setImmediate(() => { void (async () => {
            try {
                const user = await this.prisma.user.findUnique({
                    where: { id: userId },
                });

                if (!user) {
                    this.logger.warn(`User not found for cancellation notification: ${userId}`);
                    return;
                }

                await this.notificationsService.sendOrderStatusNotification({
                    to: user.email,
                    firstName: user.firstName,
                    orderNumber: updatedOrder.orderNumber,
                    status: OrderStatus.CANCELLED,
                    reason: dto.reason,
                });

                this.logger.log(`Order cancelled email sent for order ${updatedOrder.orderNumber}`);
            } catch (error) {
                this.logger.error(
                    `Failed to send order cancelled email for order ${updatedOrder.orderNumber}`,
                    error as Error,
                );
            }
        })(); });

        return {
            message: 'Order cancelled successfully',
            order: updatedOrder,
        };
    }

    async cancelOrderByAdmin(
        orderId: string,
        dto: CancelOrderDto,
    ) {
        void dto;
        const updatedOrder = await this.prisma.$transaction(async (tx) => {
            await this.lockOrder(tx, orderId);
            const order = await tx.order.findUnique({ where: { id: orderId }, include: { items: true } });
            if (!order) throw new NotFoundException('Order not found');
            return this.processOrderCancellation(tx, order, order.userId);
        }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });

        return {
            message: 'Order cancelled successfully',
            order: updatedOrder,
        };
    }

    private async processOrderCancellation(
        tx: Prisma.TransactionClient,
        order: ReservationOrder,
        createdBy: string,
    ) {
        if (order.status !== OrderStatus.PENDING && order.status !== OrderStatus.CONFIRMED && order.status !== OrderStatus.PROCESSING) {
            throw new BadRequestException(`Order cannot be cancelled because it is ${order.status}`);
        }
        if (order.paymentStatus === PaymentStatus.PAID) {
            throw new BadRequestException('Paid orders require the refund workflow before cancellation');
        }
        const changed = await tx.order.updateMany({
            where: { id: order.id, status: order.status, paymentStatus: PaymentStatus.PENDING },
            data: { status: OrderStatus.CANCELLED },
        });
        if (changed.count !== 1) throw new ConflictException('Order changed while cancellation was being processed');
        await this.releaseOrderReservations(tx, order, createdBy, InventoryReservationStatus.RELEASED);
        await this.reverseCommittedCoupon(tx, order.id, order.couponId);
        const updated = await tx.order.findUnique({
            where: { id: order.id },
            include: {
                items: true,
                coupon: true,
            },
        });
        if (!updated) throw new NotFoundException('Order not found after cancellation');
        return updated;
    }
}
