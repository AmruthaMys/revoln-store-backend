import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { CreateProductDto } from './dto/create-product.dto';
import { UpdateProductDto } from './dto/update-product.dto';
import { Prisma } from '@prisma/client';
import { SearchProductsDto } from './dto/search-products.dto';
import { LowStockDto } from './dto/low-stock.dto';
import { StockOperation, UpdateStockDto } from './dto/update-stock.dto';
import { CreateProductVariantDto } from './dto/create-product-variant.dto';
import { UpdateProductVariantDto } from './dto/update-product-variant.dto';

@Injectable()
export class ProductsService {
  constructor(private readonly prisma: PrismaService) {}

  private withVariantStock<
    T extends {
      stock: number;
      variants: Array<{ stock: number; isActive: boolean }>;
    },
  >(product: T) {
    if (product.variants.length === 0) return product;
    return {
      ...product,
      stock: product.variants.reduce(
        (total, variant) => total + (variant.isActive ? variant.stock : 0),
        0,
      ),
    };
  }

  async create(createProductDto: CreateProductDto) {
    const existingProduct = await this.prisma.product.findUnique({
      where: {
        sku: createProductDto.sku,
      },
    });

    if (existingProduct) {
      throw new ConflictException('SKU already exists');
    }

    const category = await this.prisma.category.findUnique({
      where: {
        id: createProductDto.categoryId,
      },
    });

    if (!category) {
      throw new NotFoundException('Category not found');
    }

    const { categoryId, ...productData } = createProductDto;

    const product = await this.prisma.product.create({
      data: {
        ...productData,
        category: {
          connect: {
            id: categoryId,
          },
        },
      },
      include: {
        category: {
          select: {
            id: true,
            name: true,
          },
        },
      },
    });

    return {
      message: 'Product created successfully',
      product,
    };
  }

  async findAll(dto: SearchProductsDto) {
    const page = Number(dto.page ?? 1);
    const limit = Number(dto.limit ?? 12);
    const skip = (page - 1) * limit;

    const where: Prisma.ProductWhereInput = {};

    // Active filter
    if (dto.isActive !== undefined) {
      where.isActive = dto.isActive === 'true';
    } else {
      where.isActive = true;
    }

    // Search by name or SKU
    if (dto.search) {
      where.OR = [
        {
          name: {
            contains: dto.search,
            mode: 'insensitive',
          },
        },
        {
          sku: {
            contains: dto.search,
            mode: 'insensitive',
          },
        },
      ];
    }

    // Category filter
    if (dto.categoryId) {
      where.categoryId = dto.categoryId;
    }

    // Price filters
    if (dto.minPrice || dto.maxPrice) {
      where.price = {};

      if (dto.minPrice) {
        where.price.gte = new Prisma.Decimal(dto.minPrice);
      }

      if (dto.maxPrice) {
        where.price.lte = new Prisma.Decimal(dto.maxPrice);
      }
    }

    // Minimum rating
    if (dto.minRating) {
      where.averageRating = {
        gte: Number(dto.minRating),
      };
    }

    // Stock filter
    if (dto.inStock === 'true') {
      where.AND = {
        OR: [
          { variants: { some: { isActive: true, stock: { gt: 0 } } } },
          { AND: [{ variants: { none: {} } }, { stock: { gt: 0 } }] },
        ],
      };
    }

    const orderBy: Prisma.ProductOrderByWithRelationInput = {
      [dto.sortBy ?? 'createdAt']: dto.sortOrder ?? 'desc',
    };

    const [products, total] = await this.prisma.$transaction([
      this.prisma.product.findMany({
        where,
        include: {
          category: {
            select: {
              id: true,
              name: true,
            },
          },
          variants: { orderBy: { size: 'asc' } },
        },
        orderBy,
        skip,
        take: limit,
      }),

      this.prisma.product.count({
        where,
      }),
    ]);

    return {
      message: 'Products fetched successfully',
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
      products: products.map((product) => this.withVariantStock(product)),
    };
  }

  async getFeaturedProducts() {
    const products = await this.prisma.product.findMany({
      where: {
        isActive: true,
        OR: [
          { variants: { some: { isActive: true, stock: { gt: 0 } } } },
          { AND: [{ variants: { none: {} } }, { stock: { gt: 0 } }] },
        ],
      },
      include: {
        category: {
          select: {
            id: true,
            name: true,
          },
        },
        variants: { orderBy: { size: 'asc' } },
      },
      orderBy: [
        {
          averageRating: 'desc',
        },
        {
          reviewCount: 'desc',
        },
        {
          createdAt: 'desc',
        },
      ],
      take: 8,
    });

    return {
      message: 'Featured products fetched successfully',
      count: products.length,
      products: products.map((product) => this.withVariantStock(product)),
    };
  }
  async getNewArrivals() {
    const products = await this.prisma.product.findMany({
      where: {
        isActive: true,
      },
      include: {
        category: {
          select: {
            id: true,
            name: true,
          },
        },
        variants: { orderBy: { size: 'asc' } },
      },
      orderBy: {
        createdAt: 'desc',
      },
      take: 8,
    });

    return {
      message: 'New arrivals fetched successfully',
      count: products.length,
      products: products.map((product) => this.withVariantStock(product)),
    };
  }
  async getBestSellers() {
    const sales = await this.prisma.orderItem.groupBy({
      by: ['productId'],
      _sum: {
        quantity: true,
      },
      orderBy: {
        _sum: {
          quantity: 'desc',
        },
      },
      take: 8,
    });

    if (sales.length === 0) {
      return {
        message: 'Best sellers fetched successfully',
        count: 0,
        products: [],
      };
    }

    const productIds = sales.map((item) => item.productId);

    const products = await this.prisma.product.findMany({
      where: {
        id: {
          in: productIds,
        },
        isActive: true,
      },
      include: {
        category: {
          select: {
            id: true,
            name: true,
          },
        },
        variants: { orderBy: { size: 'asc' } },
      },
    });

    const productsWithVariantStock = products.map((product) =>
      this.withVariantStock(product),
    );
    const rankedProducts = sales
      .map((sale) => {
        const product = productsWithVariantStock.find(
          (p) => p.id === sale.productId,
        );

        if (!product) {
          return null;
        }

        return {
          ...product,
          sold: sale._sum.quantity ?? 0,
        };
      })
      .filter(Boolean);

    return {
      message: 'Best sellers fetched successfully',
      count: rankedProducts.length,
      products: rankedProducts,
    };
  }
  async getRelatedProducts(id: string) {
    const product = await this.prisma.product.findUnique({
      where: {
        id,
      },
    });

    if (!product) {
      throw new NotFoundException('Product not found');
    }

    const products = await this.prisma.product.findMany({
      where: {
        isActive: true,
        categoryId: product.categoryId,
        NOT: {
          id,
        },
      },
      include: {
        category: {
          select: {
            id: true,
            name: true,
          },
        },
        variants: { orderBy: { size: 'asc' } },
      },
      orderBy: {
        averageRating: 'desc',
      },
      take: 8,
    });

    return {
      message: 'Related products fetched successfully',
      count: products.length,
      products: products.map((product) => this.withVariantStock(product)),
    };
  }

  async getLowStockProducts(dto: LowStockDto) {
    const threshold = Number(dto.threshold ?? 10);
    const page = Number(dto.page ?? 1);
    const limit = Number(dto.limit ?? 10);
    const skip = (page - 1) * limit;

    const effectiveStock = Prisma.sql`
      SELECT
        p."id",
        CASE
          WHEN COUNT(v."id") = 0 THEN p."stock"
          ELSE COALESCE(SUM(v."stock") FILTER (WHERE v."isActive" = TRUE), 0)
        END AS "availableStock"
      FROM "Product" p
      LEFT JOIN "ProductVariant" v ON v."productId" = p."id"
      WHERE p."isActive" = TRUE
      GROUP BY p."id", p."stock"
    `;

    return this.prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<
        Array<{ id: string; availableStock: bigint | number }>
      >(Prisma.sql`
        WITH "EffectiveStock" AS (${effectiveStock})
        SELECT "id", "availableStock"
        FROM "EffectiveStock"
        WHERE "availableStock" <= ${threshold}
        ORDER BY "availableStock" ASC, "id" ASC
        LIMIT ${limit} OFFSET ${skip}
      `);
      const totalRows = await tx.$queryRaw<Array<{ total: bigint }>>(Prisma.sql`
        WITH "EffectiveStock" AS (${effectiveStock})
        SELECT COUNT(*) AS "total"
        FROM "EffectiveStock"
        WHERE "availableStock" <= ${threshold}
      `);
      const total = Number(totalRows[0]?.total ?? 0n);
      const products = rows.length
        ? await tx.product.findMany({
            where: { id: { in: rows.map((row) => row.id) } },
            include: {
              category: {
                select: {
                  id: true,
                  name: true,
                },
              },
            },
          })
        : [];
      const productsById = new Map(
        products.map((product) => [product.id, product]),
      );

      return {
        message: 'Low stock products fetched successfully',
        threshold,
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
        products: rows.flatMap((row) => {
          const product = productsById.get(row.id);
          return product
            ? [{ ...product, stock: Number(row.availableStock) }]
            : [];
        }),
      };
    });
  }

  async getInventoryHistory(productId: string) {
    const product = await this.prisma.product.findUnique({
      where: { id: productId },
      select: { id: true },
    });

    if (!product) {
      throw new NotFoundException('Product not found');
    }

    const history = await this.prisma.inventoryLog.findMany({
      where: {
        productId,
      },
      orderBy: {
        createdAt: 'desc',
      },
    });

    return {
      message: 'Inventory history fetched successfully',
      count: history.length,
      history,
    };
  }

  async updateStock(productId: string, adminId: string, dto: UpdateStockDto) {
    return this.prisma.$transaction(
      async (tx) => {
        const products = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      SELECT "id" FROM "Product" WHERE "id" = ${productId} FOR UPDATE
    `);
        if (products.length === 0)
          throw new NotFoundException('Product not found');

        const product = await tx.product.findUnique({
          where: { id: productId },
          include: {
            category: {
              select: {
                id: true,
                name: true,
              },
            },
          },
        });
        if (!product) throw new NotFoundException('Product not found');

        const variantCount = await tx.productVariant.count({
          where: { productId },
        });
        if (variantCount > 0) {
          throw new BadRequestException(
            'Update stock on the individual product size variant',
          );
        }

        let newStock = product.stock;
        if (dto.operation === StockOperation.INCREASE) {
          newStock += dto.quantity;
        } else {
          if (product.stock < dto.quantity)
            throw new ConflictException('Insufficient stock');
          newStock -= dto.quantity;
        }

        const updatedProduct = await tx.product.update({
          where: { id: productId },
          data: { stock: newStock },
          include: {
            category: {
              select: {
                id: true,
                name: true,
              },
            },
          },
        });

        return {
          message: 'Stock updated successfully',
          previousStock: product.stock,
          currentStock: updatedProduct.stock,
          operation: dto.operation,
          quantity: dto.quantity,
          product: updatedProduct,
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
  }

  async createVariant(
    productId: string,
    adminId: string,
    dto: CreateProductVariantDto,
  ) {
    const reason = typeof dto.reason === 'string' ? dto.reason.trim() : '';
    if (dto.stock > 0 && !reason) {
      throw new BadRequestException(
        'A reason is required when creating a variant with initial stock',
      );
    }

    try {
      const variant = await this.prisma.$transaction(
        async (tx) => {
          const products = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
          SELECT "id" FROM "Product" WHERE "id" = ${productId} FOR UPDATE
        `);
          if (products.length === 0)
            throw new NotFoundException('Product not found');

          const created = await tx.productVariant.create({
            data: {
              productId,
              size: dto.size,
              stock: dto.stock,
              isActive: dto.isActive ?? true,
            },
          });
          if (created.stock > 0) {
            await tx.inventoryLog.create({
              data: {
                productId,
                type: 'PURCHASE',
                quantity: created.stock,
                previousQty: 0,
                currentQty: created.stock,
                note: `Initial stock for variant ${created.id} (size ${created.size}): ${reason}`,
                createdBy: adminId,
              },
            });
          }
          return created;
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
      );
      return { message: 'Product size variant created successfully', variant };
    } catch (error) {
      const code =
        typeof error === 'object' && error !== null && 'code' in error
          ? (error as { code?: unknown }).code
          : undefined;
      if (code === 'P2002')
        throw new ConflictException('This product already has that size');
      throw error;
    }
  }

  async updateVariant(
    productId: string,
    variantId: string,
    adminId: string,
    dto: UpdateProductVariantDto,
  ) {
    if (dto.stock === undefined && dto.isActive === undefined) {
      throw new BadRequestException('Provide stock or active status to update');
    }
    const reason = typeof dto.reason === 'string' ? dto.reason.trim() : '';
    if (dto.stock !== undefined && !reason) {
      throw new BadRequestException(
        'A reason is required when adjusting variant stock',
      );
    }

    return this.prisma.$transaction(
      async (tx) => {
        const products = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
        SELECT "id" FROM "Product" WHERE "id" = ${productId} FOR UPDATE
      `);
        if (products.length === 0)
          throw new NotFoundException('Product not found');

        const variant = await tx.productVariant.findFirst({
          where: { id: variantId, productId },
        });
        if (!variant)
          throw new NotFoundException('Product size variant not found');

        const updated = await tx.productVariant.update({
          where: { id: variant.id },
          data: {
            ...(dto.stock === undefined ? {} : { stock: dto.stock }),
            ...(dto.isActive === undefined ? {} : { isActive: dto.isActive }),
          },
        });
        if (dto.stock !== undefined && dto.stock !== variant.stock) {
          await tx.inventoryLog.create({
            data: {
              productId,
              type: 'ADJUSTMENT',
              quantity: Math.abs(updated.stock - variant.stock),
              previousQty: variant.stock,
              currentQty: updated.stock,
              note: `Variant ${variant.id} (size ${variant.size}): ${reason}`,
              createdBy: adminId,
            },
          });
        }
        return {
          message: 'Product size variant updated successfully',
          variant: updated,
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
  }

  async findOne(id: string) {
    const product = await this.prisma.product.findUnique({
      where: { id },
      include: {
        category: {
          select: {
            id: true,
            name: true,
          },
        },
        variants: { orderBy: { size: 'asc' } },
      },
    });

    if (!product) {
      throw new NotFoundException('Product not found');
    }

    return this.withVariantStock(product);
  }

  async update(id: string, updateProductDto: UpdateProductDto) {
    const product = await this.prisma.product.findUnique({
      where: { id },
    });

    if (!product) {
      throw new NotFoundException('Product not found');
    }

    const { categoryId, ...productData } = updateProductDto as any;

    if (categoryId) {
      const category = await this.prisma.category.findUnique({
        where: {
          id: categoryId,
        },
      });

      if (!category) {
        throw new NotFoundException('Category not found');
      }
    }

    const data = {
      ...productData,
      ...(categoryId
        ? {
            category: {
              connect: {
                id: categoryId,
              },
            },
          }
        : {}),
    };
    const include = {
      category: {
        select: {
          id: true,
          name: true,
        },
      },
    } as const;
    const updatedProduct =
      updateProductDto.stock === undefined
        ? await this.prisma.product.update({ where: { id }, data, include })
        : await this.prisma.$transaction(
            async (tx) => {
              const products = await tx.$queryRaw<
                Array<{ id: string }>
              >(Prisma.sql`
          SELECT "id" FROM "Product" WHERE "id" = ${id} FOR UPDATE
        `);
              if (products.length === 0)
                throw new NotFoundException('Product not found');
              const variantCount = await tx.productVariant.count({
                where: { productId: id },
              });
              if (variantCount > 0) {
                throw new BadRequestException(
                  'Update stock on the individual product size variant',
                );
              }
              return tx.product.update({ where: { id }, data, include });
            },
            { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
          );

    return {
      message: 'Product updated successfully',
      product: updatedProduct,
    };
  }

  async remove(id: string) {
    const product = await this.prisma.product.findUnique({
      where: { id },
    });

    if (!product) {
      throw new NotFoundException('Product not found');
    }

    await this.prisma.product.delete({
      where: { id },
    });

    return {
      message: 'Product deleted successfully',
    };
  }
}