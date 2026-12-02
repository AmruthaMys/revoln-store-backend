import { ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsBoolean,
  IsInt,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';

export class UpdateProductVariantDto {
  @ApiPropertyOptional({ minimum: 0 })
  @ValidateIf((_dto, value) => value !== undefined)
  @IsInt()
  @Min(0)
  @Max(2_147_483_647)
  stock?: number;

  @ApiPropertyOptional()
  @ValidateIf((_dto, value) => value !== undefined)
  @IsBoolean()
  isActive?: boolean;

  @ApiPropertyOptional({
    description: 'Required for stock changes; recorded in the inventory log.',
    maxLength: 500,
    example: 'Cycle count correction',
  })
  @ValidateIf(
    (dto: UpdateProductVariantDto) =>
      dto.stock !== undefined || dto.reason !== undefined,
  )
  @IsString()
  @MaxLength(500)
  @Matches(/\S/)
  reason?: string;
}
