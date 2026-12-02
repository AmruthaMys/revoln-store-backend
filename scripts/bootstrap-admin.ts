import { PrismaClient, RoleType } from '@prisma/client';
import * as bcrypt from 'bcrypt';

import {
  validateApprovedDatabaseTarget,
  validateInitialAdminCredentials,
} from '../src/auth/admin-bootstrap-policy';
import { getBcryptRounds } from '../src/auth/password-policy';

function getApprovedFingerprint(args: string[]): string {
  const flag = '--approve-database-fingerprint=';
  const approvals = args.filter((arg) => arg.startsWith(flag));
  if (approvals.length !== 1) {
    throw new Error('Exactly one database fingerprint approval is required.');
  }
  return approvals[0].slice(flag.length);
}

async function main() {
  if (!process.argv.includes('--confirm-create-initial-admin')) {
    throw new Error(
      'Explicit initial-admin creation confirmation is required.',
    );
  }

  const databaseUrl = validateApprovedDatabaseTarget(
    process.env.DATABASE_URL,
    getApprovedFingerprint(process.argv.slice(2)),
  );
  const password = process.env.ADMIN_BOOTSTRAP_PASSWORD;
  delete process.env.ADMIN_BOOTSTRAP_PASSWORD;
  const credentials = validateInitialAdminCredentials(
    process.env.ADMIN_BOOTSTRAP_EMAIL,
    process.env.ADMIN_BOOTSTRAP_FIRST_NAME,
    password,
  );
  const bcryptRounds = getBcryptRounds(process.env.BCRYPT_SALT_ROUNDS);
  const prisma = new PrismaClient({
    datasources: { db: { url: databaseUrl } },
  });

  try {
    await prisma.$connect();
    await prisma.$transaction(async (transaction) => {
      await transaction.$queryRaw`
        SELECT pg_advisory_xact_lock(817451, 2)
      `;

      const adminRole = await transaction.role.findUnique({
        where: { name: RoleType.ADMIN },
        select: { id: true },
      });
      if (!adminRole) {
        throw new Error('The existing ADMIN role is required.');
      }

      const existingAdmin = await transaction.user.findFirst({
        where: { roleId: adminRole.id },
        select: { id: true },
      });
      if (existingAdmin) {
        throw new Error('An ADMIN account already exists.');
      }

      const existingUser = await transaction.user.findUnique({
        where: { email: credentials.email },
        select: { id: true },
      });
      if (existingUser) {
        throw new Error('The target account already exists.');
      }

      const hashedPassword = await bcrypt.hash(
        credentials.password,
        bcryptRounds,
      );
      await transaction.user.create({
        data: {
          firstName: credentials.firstName,
          email: credentials.email,
          password: hashedPassword,
          isEmailVerified: false,
          role: { connect: { id: adminRole.id } },
        },
        select: { id: true },
      });
    });

    console.log(
      'Initial ADMIN account created in the approved database. The account remains unverified; complete the standard email-verification flow before signing in.',
    );
  } finally {
    await prisma.$disconnect();
  }
}

void main().catch(() => {
  console.error(
    'Initial ADMIN bootstrap failed. Verify the approved target and account configuration; no credential values were logged.',
  );
  process.exitCode = 1;
});
