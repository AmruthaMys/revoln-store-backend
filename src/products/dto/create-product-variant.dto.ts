import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { ProductSize } from '@prisma/client';
import {
  IsBoolean,
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  Max,
  Min,
} from 'class-validator';

export class CreateProductVariantDto {
  @ApiProperty({ enum: ProductSize })
  @IsEnum(ProductSize)
  size: ProductSize;

  @ApiProperty({ minimum: 0, example: 8 })
  @IsInt()
  @Min(0)
  @Max(2_147_483_647)
  stock: number;

  @ApiPropertyOptional({ default: true })
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @ApiPropertyOptional({
    description: 'Required when initial stock is greater than zero.',
    maxLength: 500,
    example: 'Opening inventory received',
  })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  @Matches(/\S/)
  reason?: string;
}
