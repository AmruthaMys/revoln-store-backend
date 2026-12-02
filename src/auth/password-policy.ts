export const PASSWORD_MIN_LENGTH = 8;
export const PASSWORD_MAX_LENGTH = 128;
export const DEFAULT_BCRYPT_ROUNDS = 12;

export function getBcryptRounds(configuredRounds?: string): number {
  const rounds = Number(configuredRounds ?? DEFAULT_BCRYPT_ROUNDS);
  if (!Number.isInteger(rounds) || rounds < 10 || rounds > 15) {
    throw new Error('BCRYPT_SALT_ROUNDS must be an integer between 10 and 15.');
  }
  return rounds;
}
