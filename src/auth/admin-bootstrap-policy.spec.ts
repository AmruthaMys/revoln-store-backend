import { createHash } from 'node:crypto';
import {
  validateApprovedDatabaseTarget,
  validateInitialAdminCredentials,
} from './admin-bootstrap-policy';

describe('initial admin bootstrap policy', () => {
  it('requires an exact database URL fingerprint approval', () => {
    const databaseUrl =
      'postgresql://test-user:fixture@db.example.test/store?sslmode=require';
    const fingerprint = createHash('sha256').update(databaseUrl).digest('hex');

    expect(validateApprovedDatabaseTarget(databaseUrl, fingerprint)).toBe(
      databaseUrl,
    );
    expect(() =>
      validateApprovedDatabaseTarget(databaseUrl, 'a'.repeat(64)),
    ).toThrow(/does not match/i);
    expect(() =>
      validateApprovedDatabaseTarget(databaseUrl, undefined),
    ).toThrow(/fingerprint/i);
  });

  it('normalizes and validates account input without accepting weak passwords', () => {
    expect(
      validateInitialAdminCredentials(
        ' ADMIN@example.com ',
        ' Admin ',
        'long-enough-password',
      ),
    ).toEqual({
      email: 'admin@example.com',
      firstName: 'Admin',
      password: 'long-enough-password',
    });
    expect(() =>
      validateInitialAdminCredentials('admin@example.com', 'Admin', 'short'),
    ).toThrow(/invalid/i);
  });
});
