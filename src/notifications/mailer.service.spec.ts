import { Logger, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createTransport } from 'nodemailer';

import { MailerService } from './mailer.service';

interface TestSentMail {
  from: string;
  to: string;
  subject: string;
  html: string;
}

const mockSendMail = jest.fn();
let sentMessages: TestSentMail[] = [];

jest.mock('nodemailer', () => ({
  createTransport: jest.fn(() => ({ sendMail: mockSendMail })),
}));

describe('MailerService', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockSendMail.mockReset();
    sentMessages = [];
    mockSendMail.mockImplementation((message: TestSentMail) => {
      sentMessages.push(message);
      return Promise.resolve({
        messageId: 'message-1',
        accepted: ['customer@example.com'],
      });
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('renders the named Handlebars template and sends it through SMTP', async () => {
    const config = {
      get: jest.fn((key: string) => ({
        MAIL_HOST: 'smtp.example.com',
        MAIL_PORT: 587,
        MAIL_USER: 'smtp-user',
        MAIL_PASSWORD: 'smtp-password',
        MAIL_FROM: 'REVOLN <noreply@example.com>',
      })[key]),
    };
    const service = new MailerService(config as unknown as ConfigService);

    await expect(service.sendMail({
      to: 'customer@example.com',
      subject: 'Welcome',
      template: 'welcome',
      context: { firstName: 'A & B' },
    })).resolves.toEqual({
      messageId: 'message-1',
      accepted: ['customer@example.com'],
    });

    expect(createTransport).toHaveBeenCalledWith({
      host: 'smtp.example.com',
      port: 587,
      secure: false,
      requireTLS: true,
      tls: { minVersion: 'TLSv1.2' },
      auth: { user: 'smtp-user', pass: 'smtp-password' },
    });
    expect(mockSendMail).toHaveBeenCalledWith(expect.objectContaining({
      from: 'REVOLN <noreply@example.com>',
      to: 'customer@example.com',
      subject: 'Welcome',
    }));
    expect(sentMessages[0]?.html).toContain('A &amp; B');
  });

  it('uses implicit TLS for port 465', async () => {
    const configValues: Record<string, string | number> = {
      MAIL_HOST: 'smtp.example.com',
      MAIL_PORT: 465,
      MAIL_USER: 'smtp-user',
      MAIL_PASSWORD: 'smtp-password',
      MAIL_FROM: 'noreply@example.com',
    };
    const config = {
      get: jest.fn((key: string) => configValues[key]),
    };
    const service = new MailerService(config as unknown as ConfigService);

    await service.sendMail({
      to: 'customer@example.com',
      subject: 'Welcome',
      template: 'welcome',
      context: { firstName: 'Customer' },
    });

    expect(createTransport).toHaveBeenCalledWith(expect.objectContaining({
      host: 'smtp.example.com',
      port: 465,
      secure: true,
      auth: { user: 'smtp-user', pass: 'smtp-password' },
    }));
  });

  it('requires STARTTLS for port 587', async () => {
    const config = {
      get: jest.fn((key: string) => ({
        MAIL_HOST: 'smtp.example.com',
        MAIL_PORT: '587',
        MAIL_USER: 'smtp-user',
        MAIL_PASSWORD: 'smtp-password',
        MAIL_FROM: 'noreply@example.com',
      })[key]),
    };
    const service = new MailerService(config as unknown as ConfigService);

    await service.sendMail({
      to: 'customer@example.com',
      subject: 'Welcome',
      template: 'welcome',
      context: { firstName: 'Customer' },
    });

    expect(createTransport).toHaveBeenCalledWith(expect.objectContaining({
      host: 'smtp.example.com',
      port: 587,
      secure: false,
      requireTLS: true,
    }));
  });

  it('validates SMTP configuration only when sending and logs no credentials', async () => {
    const config = { get: jest.fn().mockReturnValue(undefined) };
    const service = new MailerService(config as unknown as ConfigService);
    const logger = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

    await expect(service.sendMail({
      to: 'customer@example.com',
      subject: 'Welcome',
      template: 'welcome',
    })).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(logger).toHaveBeenCalledWith(expect.stringContaining('category=configuration'));
    expect(mockSendMail).not.toHaveBeenCalled();
    expect(createTransport).not.toHaveBeenCalled();
  });

  it.each([25, 2525, 70000])(
    'rejects unsupported SMTP port %s without creating a transport',
    async (port) => {
      const config = {
        get: jest.fn((key: string) => ({
          MAIL_HOST: 'smtp.example.com',
          MAIL_PORT: String(port),
          MAIL_USER: 'smtp-user',
          MAIL_PASSWORD: 'smtp-password',
          MAIL_FROM: 'noreply@example.com',
        })[key]),
      };
      const service = new MailerService(config as unknown as ConfigService);
      const logger = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

      await expect(service.sendMail({
        to: 'customer@example.com',
        subject: 'Welcome',
        template: 'welcome',
      })).rejects.toBeInstanceOf(ServiceUnavailableException);

      expect(logger).toHaveBeenCalledWith(expect.stringContaining('category=configuration'));
      expect(createTransport).not.toHaveBeenCalled();
    },
  );

  it('does not report success when the SMTP server accepts no recipients', async () => {
    mockSendMail.mockResolvedValueOnce({
      accepted: [],
      rejected: ['customer@example.com'],
    });
    const config = {
      get: jest.fn((key: string) => ({
        MAIL_HOST: 'smtp.example.com',
        MAIL_PORT: 465,
        MAIL_USER: 'smtp-user',
        MAIL_PASSWORD: 'smtp-password',
        MAIL_FROM: 'noreply@example.com',
      })[key]),
    };
    const service = new MailerService(config as unknown as ConfigService);
    const logger = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

    await expect(service.sendMail({
      to: 'customer@example.com',
      subject: 'Welcome',
      template: 'welcome',
    })).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(logger).toHaveBeenCalledWith(expect.stringContaining('Email delivery failed.'));
  });

  it.each([
    ['EAUTH', 535, 'authentication'],
    ['ETIMEDOUT', undefined, 'network'],
    ['EENVELOPE', 550, 'provider_rejection'],
  ])('logs safe %s diagnostics and preserves the provider cause', async (code, responseCode, category) => {
    const providerError = Object.assign(new Error('sensitive provider detail'), {
      code,
      responseCode,
    });
    mockSendMail.mockRejectedValueOnce(providerError);
    const logger = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const config = {
      get: jest.fn((key: string) => ({
        MAIL_HOST: 'smtp.example.com',
        MAIL_PORT: 587,
        MAIL_USER: 'smtp-user',
        MAIL_PASSWORD: 'smtp-password',
        MAIL_FROM: 'noreply@example.com',
      })[key]),
    };
    const service = new MailerService(config as unknown as ConfigService);

    const rejection = service.sendMail({
      to: 'customer@example.com',
      subject: 'Welcome',
      template: 'welcome',
      context: { firstName: 'Customer' },
    });
    await expect(rejection).rejects.toMatchObject({
      status: 503,
      cause: providerError,
    });

    const diagnostic = logger.mock.calls.map(([message]) => String(message)).join('\n');
    expect(diagnostic).toContain(`category=${category}`);
    expect(diagnostic).toContain(`code=${code}`);
    expect(diagnostic).not.toContain('sensitive provider detail');
    expect(diagnostic).not.toContain('smtp-password');
  });

  it('rejects unsafe template names without reading files or sending mail', async () => {
    const config = {
      get: jest.fn((key: string) => ({
        MAIL_HOST: 'smtp.example.com',
        MAIL_USER: 'smtp-user',
        MAIL_PASSWORD: 'smtp-password',
        MAIL_FROM: 'noreply@example.com',
      })[key]),
    };
    const service = new MailerService(config as unknown as ConfigService);

    await expect(service.sendMail({
      to: 'customer@example.com',
      subject: 'Welcome',
      template: '../package',
    })).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(mockSendMail).not.toHaveBeenCalled();
  });
});