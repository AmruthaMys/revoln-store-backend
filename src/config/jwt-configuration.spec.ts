import { validateJwtEnvironment } from './jwt-configuration';

const validConfiguration = {
  JWT_ACCESS_SECRET: 'access-secret-value-with-sufficient-entropy-0123456789',
  JWT_REFRESH_SECRET: 'refresh-secret-value-with-sufficient-entropy-9876543210',
};

describe('validateJwtEnvironment', () => {
  it.each(['JWT_ACCESS_SECRET', 'JWT_REFRESH_SECRET'])(
    'rejects a missing %s without printing its value',
    (name) => {
      const configuration = { ...validConfiguration, [name]: undefined };

      expect(() => validateJwtEnvironment(configuration)).toThrow(
        `${name} must be configured with a strong secret.`,
      );
    },
  );

  it.each([
    'short',
    'a'.repeat(64),
    'refresh-secret',
  ])('rejects weak secrets without echoing them', (weakSecret) => {
    expect(() => validateJwtEnvironment({
      ...validConfiguration,
      JWT_ACCESS_SECRET: weakSecret,
    })).toThrow(/JWT_ACCESS_SECRET is too weak/);
  });

  it('rejects using the same secret for both token types', () => {
    expect(() => validateJwtEnvironment({
      ...validConfiguration,
      JWT_REFRESH_SECRET: validConfiguration.JWT_ACCESS_SECRET,
    })).toThrow('JWT_ACCESS_SECRET and JWT_REFRESH_SECRET must be different.');
  });

  it('accepts distinct high-entropy secrets', () => {
    expect(validateJwtEnvironment(validConfiguration)).toBe(validConfiguration);
  });
});
