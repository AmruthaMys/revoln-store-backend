import {
    Injectable,
    NotFoundException,
    BadRequestException,
    ConflictException,
} from '@nestjs/common';

import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { AddToCartDto } from './dto/add-to-cart.dto';
import { UpdateCartDto } from './dto/update-cart.dto';
import { ApplyCouponDto } from './dto/apply-coupon.dto';
import { calculateDiscount, fromMinorUnits, toMinorUnits } from '../common/money';

@Injectable()
export class CartService {
    constructor(
        private readonly prisma: PrismaService,
    ) { }

    private async lockUserCart(tx: Prisma.TransactionClient, userId: string) {
        const users = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
            SELECT "id" FROM "User" WHERE "id" = ${userId} FOR UPDATE
        `);
        if (!users.length) throw new NotFoundException('User not found');
    }

    private async withSerializableRetry<T>(
        operation: (tx: Prisma.TransactionClient) => Promise<T>,
    ): Promise<T> {
        const maxAttempts = 3;

        for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
            try {
                return await this.prisma.$transaction(operation, {
                    isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
                });
            } catch (error) {
                const code = typeof error === 'object' && error !== null && 'code' in error
                    ? (error as { code?: unknown }).code
                    : undefined;
                const retryable = code === 'P2034' || code === 'P2002';

                if (!retryable) throw error;
                if (attempt === maxAttempts) {
                    throw new ConflictException('The cart changed while processing. Please retry.');
                }
            }
        }

        throw new ConflictException('The cart changed while processing. Please retry.');
    }

    async addToCart(
        userId: string,
        addToCartDto: AddToCartDto,
    ) {
        if (!Number.isSafeInteger(addToCartDto.quantity) || addToCartDto.quantity < 1) {
            throw new BadRequestException('Quantity must be a positive integer');
        }

        return this.withSerializableRetry(async (tx) => {
            await this.lockUserCart(tx, userId);
            const product = await tx.product.findUnique({
                where: { id: addToCartDto.productId },
            });

            if (!product) throw new NotFoundException('Product not found');
            if (!product.isActive) throw new BadRequestException('Product is inactive');

            const variants = await tx.productVariant.findMany({
                where: { productId: product.id },
                select: { id: true, size: true, stock: true, isActive: true },
            });
            let variant: (typeof variants)[number] | null = null;
            if (variants.length > 0 && !addToCartDto.variantId) {
                throw new BadRequestException('Select a size before adding this product to your cart');
            }
            if (addToCartDto.variantId) {
                variant = variants.find((item) => item.id === addToCartDto.variantId) ?? null;
                if (!variant || !variant.isActive) {
                    throw new BadRequestException('This product size is unavailable');
                }
            }

            const availableStock = variants.length > 0
                ? variant?.stock ?? 0
                : product.stock;
            const existingCartItem = await tx.cartItem.findFirst({
                where: {
                    userId,
                    productId: addToCartDto.productId,
                    variantId: variant?.id ?? null,
                },
            });

            if (existingCartItem) {
                const resultingQuantity = existingCartItem.quantity + addToCartDto.quantity;
                if (existingCartItem.quantity > availableStock || resultingQuantity > availableStock) {
                    throw new BadRequestException('Insufficient stock');
                }

                return tx.cartItem.update({
                    where: { id: existingCartItem.id },
                    data: { quantity: { increment: addToCartDto.quantity }, version: { increment: 1 } },
                    include: { product: true, variant: true },
                });
            }

            if (availableStock < addToCartDto.quantity) {
                throw new BadRequestException('Insufficient stock');
            }

            return tx.cartItem.create({
                data: {
                    quantity: addToCartDto.quantity,
                    ...(variant ? { variant: { connect: { id: variant.id } } } : {}),
                    user: { connect: { id: userId } },
                    product: { connect: { id: addToCartDto.productId } },
                },
                include: { product: true, variant: true },
            });
        });
    }

    async getMyCart(userId: string, includeUnavailable = false) {

        const cartItems = await this.prisma.cartItem.findMany({
            where: {
                userId,
            },
            include: {
                product: {
                    include: {
                        category: {
                            select: {
                                id: true,
                                name: true,
                            },
                        },
                        variants: true,
                    },
                },
                variant: true,
            },
            orderBy: {
                createdAt: 'desc',
            },
        });
        const inactive = cartItems.find((item) =>
            !item.product.isActive || (item.variant && !item.variant.isActive),
        );

        if (inactive && !includeUnavailable) {
            throw new BadRequestException(
                inactive.variant
                    ? `${inactive.product.name} in size ${inactive.variant.size} is no longer available`
                    : `${inactive.product.name} is no longer available`,
            );
        }
        let subtotalCents = 0;
        let totalItems = 0;

        const missingVariant = cartItems.find((item) =>
            item.product.variants.length > 0 && !item.variant,
        );
        if (missingVariant && !includeUnavailable) {
            throw new BadRequestException(
                `${missingVariant.product.name} needs a size selection. Remove it and add the product again.`,
            );
        }

        const outOfStock = cartItems.find((item) => {
            const availableStock = item.product.variants.length > 0
                ? item.variant?.stock ?? 0
                : item.product.stock;
            return item.quantity > availableStock;
        });
        if (outOfStock && !includeUnavailable) {
            throw new BadRequestException(
                outOfStock.variant
                    ? `${outOfStock.product.name} in size ${outOfStock.variant.size} has insufficient stock`
                    : `${outOfStock.product.name} has insufficient stock`,
            );
        }

        const items = cartItems.map((item) => {
            const itemTotalCents = toMinorUnits(item.product.price) * item.quantity;
            const itemTotal = fromMinorUnits(itemTotalCents);

            subtotalCents += itemTotalCents;
            totalItems += item.quantity;

            return {
                id: item.id,
                quantity: item.quantity,
                itemTotal,
                variant: item.variant,
                product: item.product.variants.length > 0
                    ? {
                        ...item.product,
                        stock: item.product.variants.reduce(
                            (total, variant) => total + (variant.isActive ? variant.stock : 0),
                            0,
                        ),
                    }
                    : item.product,
            };
        });

        return {
            items,
            summary: {
                totalItems,
                subtotal: fromMinorUnits(subtotalCents),
            },
        };
    }

    async updateCartItem(
        userId: string,
        cartItemId: string,
        updateCartDto: UpdateCartDto,
    ) {
        if (!Number.isSafeInteger(updateCartDto.quantity) || updateCartDto.quantity < 1) {
            throw new BadRequestException('Quantity must be a positive integer');
        }

        return this.withSerializableRetry(async (tx) => {
            await this.lockUserCart(tx, userId);
            const cartItem = await tx.cartItem.findFirst({
                where: { id: cartItemId, userId },
                include: { product: { include: { variants: { select: { id: true } } } }, variant: true },
            });

            if (!cartItem) throw new NotFoundException('Cart item not found');
            if (!cartItem.product.isActive) throw new BadRequestException('Product is inactive');
            if (cartItem.product.variants.length > 0 && !cartItem.variant) {
                throw new BadRequestException('This cart item needs a size selection. Remove it and add the product again.');
            }
            if (cartItem.variant && !cartItem.variant.isActive) {
                throw new BadRequestException(`Size ${cartItem.variant.size} is no longer available`);
            }
            const availableStock = cartItem.product.variants.length > 0
                ? cartItem.variant?.stock ?? 0
                : cartItem.product.stock;
            if (updateCartDto.quantity > availableStock) {
                throw new BadRequestException('Insufficient stock');
            }

            return tx.cartItem.update({
                where: { id: cartItem.id },
                data: { quantity: updateCartDto.quantity, version: { increment: 1 } },
                include: { product: true, variant: true },
            });
        });
    }

    async removeCartItem(userId: string, cartItemId: string) {
        await this.withSerializableRetry(async (tx) => {
            await this.lockUserCart(tx, userId);
            const cartItem = await tx.cartItem.findFirst({ where: { id: cartItemId, userId } });
            if (!cartItem) throw new NotFoundException('Cart item not found');
            await tx.cartItem.delete({ where: { id: cartItem.id } });
        });

        return {
            message: 'Cart item removed successfully',
        };
    }

    async clearCart(userId: string) {
        await this.withSerializableRetry(async (tx) => {
            await this.lockUserCart(tx, userId);
            await tx.cartItem.deleteMany({ where: { userId } });
        });

        return {
            message: 'Cart cleared successfully',
        };
    }

    async applyCoupon(userId: string, dto: ApplyCouponDto) {
        const cart = await this.getMyCart(userId);

        if (cart.items.length === 0) {
            throw new BadRequestException('Cart is empty');
        }

        const normalizedCode = dto.code.trim().toUpperCase();

        const coupon = await this.prisma.coupon.findUnique({
            where: { code: normalizedCode },
        });

        if (!coupon) {
            throw new NotFoundException('Coupon not found');
        }

        if (!coupon.isActive) {
            throw new BadRequestException('Coupon is not active');
        }

        const now = new Date();
        if (now < coupon.startDate) {
            throw new BadRequestException('Coupon is not yet valid');
        }

        if (now > coupon.endDate) {
            throw new BadRequestException('Coupon has expired');
        }

        if (coupon.usageLimit !== null && coupon.usedCount + (coupon.reservedCount ?? 0) >= coupon.usageLimit) {
            throw new BadRequestException('Coupon usage limit reached');
        }

        if (
            coupon.minimumOrder !== null && coupon.minimumOrder !== undefined &&
            toMinorUnits(cart.summary.subtotal) < toMinorUnits(coupon.minimumOrder)
        ) {
            throw new BadRequestException(
                `Minimum order amount of ${coupon.minimumOrder} is required`,
            );
        }

        const discount = calculateDiscount(
            cart.summary.subtotal,
            coupon.discountType,
            coupon.discountValue,
            coupon.maximumDiscount,
        );
        const total = fromMinorUnits(
            toMinorUnits(cart.summary.subtotal) - toMinorUnits(discount),
        );

        return {
            message: 'Coupon applied successfully',

            coupon: {
                id: coupon.id,
                code: coupon.code,
                description: coupon.description,
                discountType: coupon.discountType,
                discountValue: coupon.discountValue.toString(),
            },

            items: cart.items,

            summary: {
                totalItems: cart.summary.totalItems,
                subtotal: cart.summary.subtotal.toFixed(2),
                discount: discount.toFixed(2),
                shippingFee: '0.00',
                total: total.toFixed(2),
            },
        };
    }
}
