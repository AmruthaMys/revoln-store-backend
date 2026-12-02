export type JwtEnvironment = Record<string, unknown>;

const MIN_SECRET_BYTES = 32;
const MIN_DISTINCT_CHARACTERS = 16;
const KNOWN_WEAK_SECRETS = new Set([
  'secret',
  'password',
  'changeme',
  'development',
  'test',
  'jwt-secret',
  'access-secret',
  'refresh-secret',
]);

function validateSecret(configuration: JwtEnvironment, name: string): string {
  const value = configuration[name];
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${name} must be configured with a strong secret.`);
  }

  const secret = value.trim();
  const normalized = secret.toLowerCase();
  const distinctCharacters = new Set(secret).size;
  if (
    Buffer.byteLength(secret, 'utf8') < MIN_SECRET_BYTES ||
    distinctCharacters < MIN_DISTINCT_CHARACTERS ||
    KNOWN_WEAK_SECRETS.has(normalized)
  ) {
    throw new Error(`${name} is too weak; configure a high-entropy secret of at least 32 bytes.`);
  }

  return secret;
}

export function validateJwtEnvironment(configuration: JwtEnvironment) {
  const accessSecret = validateSecret(configuration, 'JWT_ACCESS_SECRET');
  const refreshSecret = validateSecret(configuration, 'JWT_REFRESH_SECRET');

  if (accessSecret === refreshSecret) {
    throw new Error('JWT_ACCESS_SECRET and JWT_REFRESH_SECRET must be different.');
  }

  return configuration;
}
