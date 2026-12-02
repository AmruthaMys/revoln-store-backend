import { createHash, timingSafeEqual } from 'node:crypto';
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from './password-policy';

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export type InitialAdminCredentials = {
  email: string;
  firstName: string;
  password: string;
};

export function validateApprovedDatabaseTarget(
  databaseUrl: string | undefined,
  approvedFingerprint: string | undefined,
): string {
  if (!databaseUrl || !approvedFingerprint) {
    throw new Error(
      'An explicit database URL and its approved fingerprint are required.',
    );
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(databaseUrl);
  } catch {
    throw new Error('The database URL is invalid.');
  }

  if (
    !['postgres:', 'postgresql:'].includes(parsedUrl.protocol) ||
    !/^[a-f0-9]{64}$/i.test(approvedFingerprint)
  ) {
    throw new Error('The database URL or approval fingerprint is invalid.');
  }

  const actualFingerprint = createHash('sha256').update(databaseUrl).digest();
  const expectedFingerprint = Buffer.from(approvedFingerprint, 'hex');
  if (!timingSafeEqual(actualFingerprint, expectedFingerprint)) {
    throw new Error(
      'The database URL does not match the explicitly approved target.',
    );
  }

  return databaseUrl;
}

export function validateInitialAdminCredentials(
  email: string | undefined,
  firstName: string | undefined,
  password: string | undefined,
): InitialAdminCredentials {
  const normalizedEmail = email?.trim().toLowerCase() ?? '';
  const normalizedFirstName = firstName?.trim() ?? '';

  if (
    normalizedEmail.length > 254 ||
    !EMAIL_PATTERN.test(normalizedEmail) ||
    normalizedFirstName.length < 2 ||
    normalizedFirstName.length > 80 ||
    !password ||
    password.length < PASSWORD_MIN_LENGTH ||
    password.length > PASSWORD_MAX_LENGTH
  ) {
    throw new Error('Bootstrap account details are missing or invalid.');
  }

  return {
    email: normalizedEmail,
    firstName: normalizedFirstName,
    password,
  };
}
