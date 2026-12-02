import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { PrismaModule } from '../prisma/prisma.module';

import { NotificationsController } from './notifications.controller';
import { NotificationsService } from './notifications.service';
import { EmailService } from './email.service';
import { MailerService as CustomMailerService } from './mailer.service';
import { EmailOutboxService } from './email-outbox.service';

@Module({
  imports: [ConfigModule, PrismaModule],
  controllers: [NotificationsController],
  providers: [
    NotificationsService,
    EmailService,
    CustomMailerService,
    EmailOutboxService,
  ],
  exports: [
    NotificationsService,
    EmailService,
    CustomMailerService,
    EmailOutboxService,
  ],
})
export class NotificationsModule {}
