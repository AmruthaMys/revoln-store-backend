import { getBcryptRounds } from './password-policy';

describe('password hashing policy', () => {
  it('uses the established default bcrypt work factor', () => {
    expect(getBcryptRounds()).toBe(12);
  });

  it.each(['10', '15'])('accepts configured bcrypt work factor %s', (value) => {
    expect(getBcryptRounds(value)).toBe(Number(value));
  });

  it.each(['9', '16', 'invalid'])(
    'rejects invalid bcrypt work factor %s',
    (value) => {
      expect(() => getBcryptRounds(value)).toThrow(
        'BCRYPT_SALT_ROUNDS must be an integer between 10 and 15.',
      );
    },
  );
});
