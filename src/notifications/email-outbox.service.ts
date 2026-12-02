import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  randomUUID,
} from 'node:crypto';

import { PrismaService } from '../prisma/prisma.service';
import { MailerService } from './mailer.service';

type AuthEmailTemplate = 'welcome' | 'email-verification' | 'password-reset';

interface QueuedEmail {
  to: string;
  subject: string;
  template: AuthEmailTemplate;
  context?: Record<string, unknown>;
}

interface EncryptedEmail {
  ciphertext: string;
  iv: string;
  authTag: string;
}

interface ClaimedEmail {
  id: string;
  operation: string;
  payloadCiphertext: string;
  payloadIv: string;
  payloadAuthTag: string;
  attempts: number;
}

const EMAIL_OUTBOX_POLL_INTERVAL_MS = 5_000;
const EMAIL_OUTBOX_LEASE_MS = 15 * 60_000;
const EMAIL_OUTBOX_BATCH_SIZE = 10;
const EMAIL_OUTBOX_MAX_ATTEMPTS = 5;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isQueuedEmail(value: unknown): value is QueuedEmail {
  if (!isRecord(value)) return false;
  return (
    typeof value.to === 'string' &&
    typeof value.subject === 'string' &&
    ['welcome', 'email-verification', 'password-reset'].includes(
      String(value.template),
    ) &&
    (value.context === undefined || isRecord(value.context))
  );
}

@Injectable()
export class EmailOutboxService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(EmailOutboxService.name);
  private poller?: NodeJS.Timeout;
  private isProcessing = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly mailerService: MailerService,
    private readonly configService: ConfigService,
  ) {}

  onModuleInit() {
    try {
      this.getEncryptionKey();
    } catch {
      this.logger.error(
        'Email outbox worker is disabled. category=configuration',
      );
      return;
    }

    this.poller = setInterval(() => {
      void this.processPendingBatch().catch(() => {
        this.logger.error('Email outbox poll failed. category=storage');
      });
    }, EMAIL_OUTBOX_POLL_INTERVAL_MS);
    this.poller.unref();
    void this.processPendingBatch().catch(() => {
      this.logger.error('Email outbox poll failed. category=storage');
    });
  }

  onModuleDestroy() {
    if (this.poller) clearInterval(this.poller);
  }

  async enqueueMail(
    email: QueuedEmail,
    transaction?: Prisma.TransactionClient,
    expiresAt?: Date,
  ): Promise<void> {
    if (!isQueuedEmail(email)) {
      throw new Error('Unsupported email outbox payload.');
    }

    const encrypted = this.encrypt(email);
    const database = transaction ?? this.prisma;
    await database.$executeRaw`
      INSERT INTO "EmailOutbox" (
        "id",
        "operation",
        "payloadCiphertext",
        "payloadIv",
        "payloadAuthTag",
        "status",
        "attempts",
        "availableAt",
        "expiresAt",
        "createdAt",
        "updatedAt"
      )
      VALUES (
        ${randomUUID()},
        ${email.template},
        ${encrypted.ciphertext},
        ${encrypted.iv},
        ${encrypted.authTag},
        'PENDING',
        0,
        NOW(),
        ${expiresAt ?? null},
        NOW(),
        NOW()
      )
    `;
  }

  validateConfiguration(): void {
    this.getEncryptionKey();
  }

  async processPendingBatch(): Promise<void> {
    if (this.isProcessing) return;
    this.isProcessing = true;

    try {
      await this.failExpiredEmails();
      await this.failExhaustedLeases();
      const emails = await this.claimBatch();
      await Promise.all(emails.map((email) => this.deliver(email)));
    } finally {
      this.isProcessing = false;
    }
  }

  private getEncryptionKey(): Buffer {
    const configuredKey = this.configService
      .get<string>('EMAIL_OUTBOX_ENCRYPTION_KEY')
      ?.trim();
    if (!configuredKey) {
      throw new Error('Email outbox encryption key is not configured.');
    }

    const key = Buffer.from(configuredKey, 'base64');
    if (key.length !== 32 || key.toString('base64') !== configuredKey) {
      throw new Error('Email outbox encryption key is invalid.');
    }
    return key;
  }

  private encrypt(email: QueuedEmail): EncryptedEmail {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.getEncryptionKey(), iv);
    const ciphertext = Buffer.concat([
      cipher.update(JSON.stringify(email), 'utf8'),
      cipher.final(),
    ]);

    return {
      ciphertext: ciphertext.toString('base64'),
      iv: iv.toString('base64'),
      authTag: cipher.getAuthTag().toString('base64'),
    };
  }

  private decrypt(email: ClaimedEmail): QueuedEmail {
    const decipher = createDecipheriv(
      'aes-256-gcm',
      this.getEncryptionKey(),
      Buffer.from(email.payloadIv, 'base64'),
    );
    decipher.setAuthTag(Buffer.from(email.payloadAuthTag, 'base64'));
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(email.payloadCiphertext, 'base64')),
      decipher.final(),
    ]).toString('utf8');
    const payload: unknown = JSON.parse(plaintext);

    if (!isQueuedEmail(payload) || payload.template !== email.operation) {
      throw new Error('Email outbox payload is invalid.');
    }
    return payload;
  }

  private async failExpiredEmails(): Promise<void> {
    await this.prisma.$executeRaw`
      UPDATE "EmailOutbox"
      SET
        "status" = 'FAILED',
        "payloadCiphertext" = NULL,
        "payloadIv" = NULL,
        "payloadAuthTag" = NULL,
        "lockedAt" = NULL,
        "lastErrorCategory" = 'expired',
        "updatedAt" = NOW()
      WHERE
        "expiresAt" <= NOW()
        AND (
          "status" = 'PENDING'
          OR (
            "status" = 'PROCESSING'
            AND "lockedAt" < NOW() - (${EMAIL_OUTBOX_LEASE_MS} * INTERVAL '1 millisecond')
          )
        )
    `;
  }

  private async failExhaustedLeases(): Promise<void> {
    await this.prisma.$executeRaw`
      UPDATE "EmailOutbox"
      SET
        "status" = 'FAILED',
        "payloadCiphertext" = NULL,
        "payloadIv" = NULL,
        "payloadAuthTag" = NULL,
        "lockedAt" = NULL,
        "lastErrorCategory" = 'retry_exhausted',
        "updatedAt" = NOW()
      WHERE
        "status" = 'PROCESSING'
        AND "attempts" >= ${EMAIL_OUTBOX_MAX_ATTEMPTS}
        AND "lockedAt" < NOW() - (${EMAIL_OUTBOX_LEASE_MS} * INTERVAL '1 millisecond')
    `;
  }

  private async claimBatch(): Promise<ClaimedEmail[]> {
    return this.prisma.$transaction(
      (transaction) =>
        transaction.$queryRaw<ClaimedEmail[]>`
        WITH candidates AS (
          SELECT "id"
          FROM "EmailOutbox"
          WHERE
            "attempts" < ${EMAIL_OUTBOX_MAX_ATTEMPTS}
            AND ("expiresAt" IS NULL OR "expiresAt" > NOW())
            AND (
              ("status" = 'PENDING' AND "availableAt" <= NOW())
              OR (
                "status" = 'PROCESSING'
                AND "lockedAt" < NOW() - (${EMAIL_OUTBOX_LEASE_MS} * INTERVAL '1 millisecond')
              )
            )
          ORDER BY "availableAt", "createdAt"
          LIMIT ${EMAIL_OUTBOX_BATCH_SIZE}
          FOR UPDATE SKIP LOCKED
        )
        UPDATE "EmailOutbox" AS job
        SET
          "status" = 'PROCESSING',
          "attempts" = job."attempts" + 1,
          "lockedAt" = NOW(),
          "updatedAt" = NOW()
        FROM candidates
        WHERE job."id" = candidates."id"
        RETURNING
          job."id",
          job."operation",
          job."payloadCiphertext",
          job."payloadIv",
          job."payloadAuthTag",
          job."attempts"
      `,
    );
  }

  private async deliver(email: ClaimedEmail): Promise<void> {
    let payload: QueuedEmail;
    try {
      payload = this.decrypt(email);
    } catch {
      await this.markFailed(email.id, 'payload_invalid');
      this.logger.error(
        `Email outbox job failed. operation=${email.operation} category=payload`,
      );
      return;
    }

    try {
      await this.mailerService.sendMail(payload);
      await this.markSent(email.id);
    } catch {
      await this.scheduleRetry(email);
      this.logger.error(
        `Email outbox delivery failed. operation=${email.operation} category=delivery attempt=${email.attempts}`,
      );
    }
  }

  private async markSent(id: string): Promise<void> {
    await this.prisma.$executeRaw`
      UPDATE "EmailOutbox"
      SET
        "status" = 'SENT',
        "payloadCiphertext" = NULL,
        "payloadIv" = NULL,
        "payloadAuthTag" = NULL,
        "lockedAt" = NULL,
        "lastErrorCategory" = NULL,
        "sentAt" = NOW(),
        "updatedAt" = NOW()
      WHERE "id" = ${id} AND "status" = 'PROCESSING'
    `;
  }

  private async markFailed(id: string, category: string): Promise<void> {
    await this.prisma.$executeRaw`
      UPDATE "EmailOutbox"
      SET
        "status" = 'FAILED',
        "payloadCiphertext" = NULL,
        "payloadIv" = NULL,
        "payloadAuthTag" = NULL,
        "lockedAt" = NULL,
        "lastErrorCategory" = ${category},
        "updatedAt" = NOW()
      WHERE "id" = ${id} AND "status" = 'PROCESSING'
    `;
  }

  private async scheduleRetry(email: ClaimedEmail): Promise<void> {
    if (email.attempts >= EMAIL_OUTBOX_MAX_ATTEMPTS) {
      await this.markFailed(email.id, 'retry_exhausted');
      return;
    }

    const delayMs = Math.min(15 * 60_000, 30_000 * 2 ** (email.attempts - 1));
    const availableAt = new Date(Date.now() + delayMs);
    await this.prisma.$executeRaw`
      UPDATE "EmailOutbox"
      SET
        "status" = 'PENDING',
        "lockedAt" = NULL,
        "availableAt" = ${availableAt},
        "lastErrorCategory" = 'delivery',
        "updatedAt" = NOW()
      WHERE "id" = ${email.id} AND "status" = 'PROCESSING'
    `;
  }
}
