import { BadRequestException, ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ProductsService } from './products.service';
import { PrismaService } from '../prisma/prisma.service';
import { StockOperation } from './dto/update-stock.dto';

describe('ProductsService size variants', () => {
  it('returns actual variants and derives public stock from active sizes only', async () => {
    const product = {
      id: 'product-1',
      stock: 50,
      variants: [
        {
          id: 'variant-s',
          productId: 'product-1',
          size: 'S',
          stock: 3,
          isActive: true,
        },
        {
          id: 'variant-m',
          productId: 'product-1',
          size: 'M',
          stock: 12,
          isActive: false,
        },
        {
          id: 'variant-l',
          productId: 'product-1',
          size: 'L',
          stock: 4,
          isActive: true,
        },
      ],
    };
    const prisma = {
      product: { findUnique: jest.fn().mockResolvedValue(product) },
    };
    const service = new ProductsService(prisma as unknown as PrismaService);

    await expect(service.findOne('product-1')).resolves.toMatchObject({
      stock: 7,
      variants: product.variants,
    });
  });

  it('rejects generic product stock updates when size variants exist', async () => {
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([{ id: 'product-1' }]),
      productVariant: { count: jest.fn().mockResolvedValue(1) },
      product: { update: jest.fn() },
    };
    const prisma = {
      product: { findUnique: jest.fn().mockResolvedValue({ id: 'product-1' }) },
      $transaction: jest.fn((callback: (transaction: typeof tx) => unknown) =>
        callback(tx),
      ),
    };
    const service = new ProductsService(prisma as unknown as PrismaService);

    await expect(
      service.update('product-1', { stock: 10 }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(tx.product.update).not.toHaveBeenCalled();
  });

  it('rejects the legacy stock adjustment endpoint for variant products', async () => {
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([{ id: 'product-1' }]),
      product: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ id: 'product-1', stock: 50, category: null }),
        update: jest.fn(),
      },
      productVariant: { count: jest.fn().mockResolvedValue(1) },
    };
    const prisma = {
      $transaction: jest.fn((callback: (transaction: typeof tx) => unknown) =>
        callback(tx),
      ),
    };
    const service = new ProductsService(prisma as unknown as PrismaService);

    await expect(
      service.updateStock('product-1', 'admin-1', {
        operation: StockOperation.INCREASE,
        quantity: 1,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(tx.product.update).not.toHaveBeenCalled();
  });

  it('uses active variant inventory instead of Product.stock in low-stock results', async () => {
    const tx = {
      $queryRaw: jest
        .fn()
        .mockResolvedValueOnce([
          { id: 'variant-product', availableStock: 0n },
          { id: 'legacy-product', availableStock: 5 },
        ])
        .mockResolvedValueOnce([{ total: 2n }]),
      product: {
        findMany: jest.fn().mockResolvedValue([
          { id: 'legacy-product', stock: 5, category: null },
          { id: 'variant-product', stock: 20, category: null },
        ]),
      },
    };
    const prisma = {
      $transaction: jest.fn((callback: (transaction: typeof tx) => unknown) =>
        callback(tx),
      ),
    };
    const service = new ProductsService(prisma as unknown as PrismaService);

    const result = await service.getLowStockProducts({
      threshold: '5',
      page: '1',
      limit: '10',
    });

    expect(
      result.products.map((product) => [product.id, product.stock]),
    ).toEqual([
      ['variant-product', 0],
      ['legacy-product', 5],
    ]);
    expect(result.total).toBe(2);
    expect(tx.$queryRaw).toHaveBeenCalledTimes(2);
  });

  it('creates a variant and records positive initial stock with its reason', async () => {
    const createdVariant = {
      id: 'variant-m',
      productId: 'product-1',
      size: 'M',
      stock: 8,
      isActive: true,
    };
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([{ id: 'product-1' }]),
      productVariant: { create: jest.fn().mockResolvedValue(createdVariant) },
      inventoryLog: { create: jest.fn().mockResolvedValue({}) },
    };
    const prisma = {
      $transaction: jest.fn((callback: (transaction: typeof tx) => unknown) =>
        callback(tx),
      ),
    };
    const service = new ProductsService(prisma as unknown as PrismaService);

    await expect(
      service.createVariant('product-1', 'admin-1', {
        size: 'M',
        stock: 8,
        reason: 'Opening inventory received',
      }),
    ).resolves.toMatchObject({ variant: createdVariant });

    expect(tx.inventoryLog.create).toHaveBeenCalledWith({
      data: {
        productId: 'product-1',
        type: 'PURCHASE',
        quantity: 8,
        previousQty: 0,
        currentQty: 8,
        note: 'Initial stock for variant variant-m (size M): Opening inventory received',
        createdBy: 'admin-1',
      },
    });
    expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
    expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), {
      isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
    });
  });

  it('requires a reason before creating a variant with positive stock', async () => {
    const prisma = { $transaction: jest.fn() };
    const service = new ProductsService(prisma as unknown as PrismaService);

    await expect(
      service.createVariant('product-1', 'admin-1', {
        size: 'M',
        stock: 1,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('prevents duplicate sizes and translates the unique constraint conflict', async () => {
    const prisma = {
      $transaction: jest.fn().mockRejectedValue({ code: 'P2002' }),
    };
    const service = new ProductsService(prisma as unknown as PrismaService);

    await expect(
      service.createVariant('product-1', 'admin-1', {
        size: 'M',
        stock: 0,
      }),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('records stock adjustments with delta, previous/resulting quantity, reason, and variant identity', async () => {
    const variant = {
      id: 'variant-m',
      productId: 'product-1',
      size: 'M',
      stock: 4,
      isActive: true,
    };
    const updatedVariant = { ...variant, stock: 7 };
    let lockQuery = '';
    const queryRaw = jest.fn((query: Prisma.Sql) => {
      lockQuery = query.sql;
      return Promise.resolve([{ id: 'product-1' }]);
    });
    const tx = {
      $queryRaw: queryRaw,
      productVariant: {
        findFirst: jest.fn().mockResolvedValue(variant),
        update: jest.fn().mockResolvedValue(updatedVariant),
      },
      inventoryLog: { create: jest.fn().mockResolvedValue({}) },
    };
    const prisma = {
      $transaction: jest.fn((callback: (transaction: typeof tx) => unknown) =>
        callback(tx),
      ),
    };
    const service = new ProductsService(prisma as unknown as PrismaService);

    await expect(
      service.updateVariant('product-1', 'variant-m', 'admin-1', {
        stock: 7,
        reason: 'Cycle count correction',
      }),
    ).resolves.toMatchObject({ variant: updatedVariant });

    expect(tx.inventoryLog.create).toHaveBeenCalledWith({
      data: {
        productId: 'product-1',
        type: 'ADJUSTMENT',
        quantity: 3,
        previousQty: 4,
        currentQty: 7,
        note: 'Variant variant-m (size M): Cycle count correction',
        createdBy: 'admin-1',
      },
    });
    expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
    expect(lockQuery).toContain('FOR UPDATE');
    expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), {
      isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
    });
  });

  it('does not log inventory when only variant active status changes', async () => {
    const variant = {
      id: 'variant-m',
      productId: 'product-1',
      size: 'M',
      stock: 4,
      isActive: true,
    };
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([{ id: 'product-1' }]),
      productVariant: {
        findFirst: jest.fn().mockResolvedValue(variant),
        update: jest.fn().mockResolvedValue({ ...variant, isActive: false }),
      },
      inventoryLog: { create: jest.fn() },
    };
    const prisma = {
      $transaction: jest.fn((callback: (transaction: typeof tx) => unknown) =>
        callback(tx),
      ),
    };
    const service = new ProductsService(prisma as unknown as PrismaService);

    await service.updateVariant('product-1', 'variant-m', 'admin-1', {
      isActive: false,
    });

    expect(tx.inventoryLog.create).not.toHaveBeenCalled();
  });

  it('rejects a stock adjustment without a reason before opening a transaction', async () => {
    const prisma = { $transaction: jest.fn() };
    const service = new ProductsService(prisma as unknown as PrismaService);

    await expect(
      service.updateVariant('product-1', 'variant-m', 'admin-1', {
        stock: 7,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('rejects a variant ID that does not belong to the requested product', async () => {
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([{ id: 'product-1' }]),
      productVariant: {
        findFirst: jest.fn().mockResolvedValue(null),
        update: jest.fn(),
      },
      inventoryLog: { create: jest.fn() },
    };
    const prisma = {
      $transaction: jest.fn((callback: (transaction: typeof tx) => unknown) =>
        callback(tx),
      ),
    };
    const service = new ProductsService(prisma as unknown as PrismaService);

    await expect(
      service.updateVariant('product-1', 'variant-from-product-2', 'admin-1', {
        isActive: false,
      }),
    ).rejects.toThrow('Product size variant not found');
    expect(tx.productVariant.findFirst).toHaveBeenCalledWith({
      where: { id: 'variant-from-product-2', productId: 'product-1' },
    });
    expect(tx.productVariant.update).not.toHaveBeenCalled();
  });
});
