import { ApiProperty } from '@nestjs/swagger';
import { IsNotEmpty, IsString, MaxLength } from 'class-validator';

export class VerifyEmailDto {
  @ApiProperty({
    example: 'verify-token-123',
    description: 'Email verification token',
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(256)
  token!: string;
}
