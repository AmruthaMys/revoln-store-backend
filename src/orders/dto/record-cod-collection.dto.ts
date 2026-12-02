import { ApiProperty } from '@nestjs/swagger';
import { IsNotEmpty, IsString, MaxLength } from 'class-validator';

export class RecordCodCollectionDto {
  @ApiProperty({ example: 'CASH-RECEIPT-1042', maxLength: 120 })
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  reference: string;
}
