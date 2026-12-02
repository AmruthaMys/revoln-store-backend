import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreateProductVariantDto } from './create-product-variant.dto';
import { UpdateProductVariantDto } from './update-product-variant.dto';

describe('product variant DTO validation', () => {
  it('rejects unsupported sizes and negative stock', async () => {
    const invalid = plainToInstance(CreateProductVariantDto, {
      size: '3XL',
      stock: -1,
    });

    const errors = await validate(invalid);
    expect(errors.map((error) => error.property)).toEqual(
      expect.arrayContaining(['size', 'stock']),
    );
  });

  it('requires a reason when stock is adjusted', async () => {
    const invalid = plainToInstance(UpdateProductVariantDto, { stock: 5 });
    const errors = await validate(invalid);

    expect(errors.map((error) => error.property)).toContain('reason');
  });

  it('allows status-only changes without an inventory reason', async () => {
    const valid = plainToInstance(UpdateProductVariantDto, {
      isActive: false,
    });

    await expect(validate(valid)).resolves.toHaveLength(0);
  });

  it('rejects whitespace-only reasons for stock changes', async () => {
    const invalid = plainToInstance(UpdateProductVariantDto, {
      stock: 5,
      reason: '   ',
    });
    const errors = await validate(invalid);

    expect(errors.map((error) => error.property)).toContain('reason');
  });

  it('rejects null stock or active status instead of treating them as omitted', async () => {
    const invalid = plainToInstance(UpdateProductVariantDto, {
      stock: null,
      isActive: null,
    });
    const errors = await validate(invalid);

    expect(errors.map((error) => error.property)).toEqual(
      expect.arrayContaining(['stock', 'isActive']),
    );
  });
});
