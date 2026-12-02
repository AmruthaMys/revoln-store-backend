import {
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { compile } from 'handlebars';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createTransport } from 'nodemailer';

interface SmtpConfiguration {
  host: string;
  port: number;
  user: string;
  password: string;
  from: string;
}

class SmtpConfigurationError extends Error {}

const NETWORK_ERROR_CODES = new Set([
  'ECONNECTION',
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'EAI_AGAIN',
  'ENOTFOUND',
  'ETIMEDOUT',
]);

function getErrorDetails(error: unknown) {
  if (typeof error !== 'object' || error === null) {
    return { code: 'UNKNOWN', responseCode: undefined };
  }

  const record = error as Record<string, unknown>;
  const code =
    typeof record.code === 'string' && /^[A-Z0-9_]{1,32}$/i.test(record.code)
      ? record.code.toUpperCase()
      : 'UNKNOWN';
  const responseCode =
    typeof record.responseCode === 'number' &&
    Number.isInteger(record.responseCode)
      ? record.responseCode
      : undefined;

  return { code, responseCode };
}

@Injectable()
export class MailerService {
  private readonly logger = new Logger(MailerService.name);

  constructor(private readonly configService: ConfigService) {}

  async sendMail(options: {
    to: string;
    subject: string;
    template: string;
    context?: Record<string, unknown>;
  }) {
    const operation = /^[a-z0-9-]{1,60}$/i.test(options.template)
      ? options.template
      : 'unknown-template';
    try {
      if (!/^[a-z0-9][a-z0-9-]*$/i.test(options.template)) {
        throw new Error('Invalid email template name.');
      }

      const smtp = this.getSmtpConfiguration();
      const templatePath = join(
        __dirname,
        'templates',
        `${options.template}.hbs`,
      );
      const source = await readFile(templatePath, 'utf8');
      const html = compile(source, { strict: true })(options.context ?? {});

      const transporter = createTransport({
        host: smtp.host,
        port: smtp.port,
        secure: smtp.port === 465,
        ...(smtp.port === 587 ? { requireTLS: true } : {}),
        tls: { minVersion: 'TLSv1.2' },
        auth: { user: smtp.user, pass: smtp.password },
      });

      const delivery = await transporter.sendMail({
        from: smtp.from,
        to: options.to,
        subject: options.subject,
        html,
      });
      if (!Array.isArray(delivery.accepted) || delivery.accepted.length === 0) {
        throw new Error('SMTP server accepted no recipients.');
      }
      return delivery;
    } catch (error) {
      this.logDeliveryFailure(operation, error);
      throw new ServiceUnavailableException('Email delivery is unavailable.', {
        cause: error,
      });
    }
  }

  private getSmtpConfiguration(): SmtpConfiguration {
    const host = this.configService.get<string>('MAIL_HOST')?.trim();
    const user = this.configService.get<string>('MAIL_USER')?.trim();
    const password = this.configService.get<string>('MAIL_PASSWORD');
    const from = this.configService.get<string>('MAIL_FROM')?.trim();
    const configuredPort = this.configService.get<string | number>('MAIL_PORT');
    const port =
      configuredPort === undefined ||
      configuredPort === null ||
      configuredPort === ''
        ? 587
        : Number(configuredPort);

    if (
      !host ||
      /\s|[/\\]/.test(host) ||
      !user ||
      !password ||
      !from ||
      !Number.isInteger(port) ||
      ![465, 587].includes(port)
    ) {
      throw new SmtpConfigurationError(
        'SMTP configuration is incomplete or uses an unsupported port.',
      );
    }

    return { host, port, user, password, from };
  }

  private logDeliveryFailure(operation: string, error: unknown) {
    const { code, responseCode } = getErrorDetails(error);
    const category =
      error instanceof SmtpConfigurationError
        ? 'configuration'
        : code === 'EAUTH' || [530, 534, 535].includes(responseCode ?? 0)
          ? 'authentication'
          : NETWORK_ERROR_CODES.has(code)
            ? 'network'
            : responseCode !== undefined && responseCode >= 400
              ? 'provider_rejection'
              : 'application';

    this.logger.error(
      `Email delivery failed. operation=${operation} category=${category} code=${code}${
        responseCode === undefined ? '' : ` responseCode=${responseCode}`
      }`,
    );
  }
}
