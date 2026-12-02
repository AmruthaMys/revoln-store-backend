import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { ResendVerificationDto } from './resend-verification.dto';

describe('ResendVerificationDto', () => {
  it('normalizes and validates email addresses', async () => {
    const dto = plainToInstance(ResendVerificationDto, {
      email: '  USER@example.com ',
    });

    expect(dto.email).toBe('user@example.com');
    await expect(validate(dto)).resolves.toHaveLength(0);
  });

  it('rejects invalid and overlong email addresses', async () => {
    const invalid = plainToInstance(ResendVerificationDto, {
      email: 'not-an-email',
    });
    const overlong = plainToInstance(ResendVerificationDto, {
      email: `${'a'.repeat(250)}@example.com`,
    });

    await expect(validate(invalid)).resolves.not.toHaveLength(0);
    await expect(validate(overlong)).resolves.not.toHaveLength(0);
  });
});
