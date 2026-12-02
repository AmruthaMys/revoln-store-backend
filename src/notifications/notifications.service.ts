import { Injectable, Logger } from '@nestjs/common';
import { OrderStatus, Prisma } from '@prisma/client';

import { EmailService } from './email.service';
import { OrderStatusNotificationDto } from './dto/order-status-notification.dto';
import { ReturnNotificationDto } from './dto/return-notification.dto';
import { SendEmailDto } from './dto/send-email.dto';
import { EmailOutboxService } from './email-outbox.service';

@Injectable()
export class NotificationsService {
  private readonly logger = new Logger(NotificationsService.name);

  constructor(
    private readonly emailService: EmailService,
    private readonly emailOutboxService: EmailOutboxService,
  ) {}

  validateOutboxConfiguration(): void {
    this.emailOutboxService.validateConfiguration();
  }

  async sendCustomEmail(dto: SendEmailDto) {
    this.logger.log(`Sending custom email to ${dto.to}`);

    return this.emailService.sendTemplateEmail(
      dto.to,
      dto.subject,
      dto.template,
      dto.context,
    );
  }

  async sendWelcomeNotification(to: string, firstName: string) {
    this.logger.log('Sending welcome notification.');

    return this.emailService.sendWelcomeEmail(to, firstName);
  }

  async sendPasswordResetNotification(
    to: string,
    firstName: string,
    resetUrl: string,
  ) {
    this.logger.log('Sending password reset notification.');

    return this.emailService.sendPasswordResetEmail(to, firstName, resetUrl);
  }

  async sendEmailVerificationNotification(
    to: string,
    firstName: string,
    verificationUrl: string,
  ) {
    return this.emailService.sendEmailVerificationEmail(
      to,
      firstName,
      verificationUrl,
    );
  }

  enqueueWelcomeNotification(
    to: string,
    firstName: string,
    transaction: Prisma.TransactionClient,
  ) {
    return this.emailOutboxService.enqueueMail(
      {
        to,
        subject: 'Welcome to REVOLN',
        template: 'welcome',
        context: { firstName },
      },
      transaction,
    );
  }

  enqueueEmailVerificationNotification(
    to: string,
    firstName: string,
    verificationUrl: string,
    expiresAt: Date,
    transaction: Prisma.TransactionClient,
  ) {
    return this.emailOutboxService.enqueueMail(
      {
        to,
        subject: 'Verify your REVOLN email',
        template: 'email-verification',
        context: { firstName, verificationUrl },
      },
      transaction,
      expiresAt,
    );
  }

  enqueuePasswordResetNotification(
    to: string,
    firstName: string,
    resetUrl: string,
    expiresAt: Date,
    transaction: Prisma.TransactionClient,
  ) {
    return this.emailOutboxService.enqueueMail(
      {
        to,
        subject: 'Reset your REVOLN password',
        template: 'password-reset',
        context: { firstName, resetUrl },
      },
      transaction,
      expiresAt,
    );
  }

  async sendOrderStatusNotification(dto: OrderStatusNotificationDto) {
    this.logger.log(
      `Sending order status notification to ${dto.to} for order ${dto.orderNumber}`,
    );

    if (dto.status === OrderStatus.SHIPPED) {
      return this.emailService.sendOrderShippedEmail(
        dto.to,
        dto.firstName,
        dto.orderNumber,
        dto.status,
      );
    }

    if (dto.status === OrderStatus.DELIVERED) {
      return this.emailService.sendOrderDeliveredEmail(
        dto.to,
        dto.firstName,
        dto.orderNumber,
        dto.status,
      );
    }

    if (dto.status === OrderStatus.CANCELLED) {
      return this.emailService.sendOrderCancelledEmail(
        dto.to,
        dto.firstName,
        dto.orderNumber,
        dto.reason,
      );
    }

    return this.emailService.sendOrderConfirmationEmail(
      dto.to,
      dto.firstName,
      dto.orderNumber,
      dto.total,
      dto.items ?? [],
    );
  }

  async sendReturnRequestNotification(dto: ReturnNotificationDto) {
    this.logger.log(`Sending return request notification to ${dto.to}`);

    return this.emailService.sendTemplateEmail(
      dto.to,
      'Return request created — REVOLN',
      'return-requested',
      dto,
    );
  }

  async sendReturnApprovedNotification(dto: ReturnNotificationDto) {
    this.logger.log(`Sending return approved notification to ${dto.to}`);

    return this.emailService.sendTemplateEmail(
      dto.to,
      'Return approved — REVOLN',
      'return-approved',
      dto,
    );
  }

  async sendReturnRejectedNotification(dto: ReturnNotificationDto) {
    this.logger.log(`Sending return rejected notification to ${dto.to}`);

    return this.emailService.sendTemplateEmail(
      dto.to,
      'Return rejected — REVOLN',
      'return-rejected',
      dto,
    );
  }

  async sendReturnReceivedNotification(dto: ReturnNotificationDto) {
    this.logger.log(`Sending return received notification to ${dto.to}`);

    return this.emailService.sendTemplateEmail(
      dto.to,
      'Return received — REVOLN',
      'return-received',
      dto,
    );
  }

  async sendRefundCompletedNotification(dto: ReturnNotificationDto) {
    this.logger.log(`Sending refund completed notification to ${dto.to}`);

    return this.emailService.sendTemplateEmail(
      dto.to,
      'Refund completed — REVOLN',
      'refund-completed',
      dto,
    );
  }
}
