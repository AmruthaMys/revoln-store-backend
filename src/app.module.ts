import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import * as fs from 'fs';
import * as path from 'path';

import { AppController } from './app.controller';

import { PrismaModule } from './prisma/prisma.module';
import { AuthModule } from './auth/auth.module';
import { UsersModule } from './users/users.module';
import { RolesModule } from './roles/roles.module';
import { AddressModule } from './address/address.module';
import { CommonModule } from './common/common.module';
import { ProductsModule } from './products/products.module';
import { CategoryModule } from './category/category.module';
import { CartModule } from './cart/cart.module';
import { OrdersModule } from './orders/orders.module';
import { WishlistModule } from './wishlist/wishlist.module';
import { ReviewsModule } from './reviews/reviews.module';
import { CouponsModule } from './coupons/coupons.module';
import { DashboardModule } from './dashboard/dashboard.module';
import { PaymentsModule } from './payments/payments.module';
import { NotificationsModule } from './notifications/notifications.module';
import { ShippingModule } from './shipping/shipping.module';
import { ReturnsModule } from './returns/returns.module';
import { validateJwtEnvironment } from './config/jwt-configuration';

const isTestEnvironment = process.env.NODE_ENV === 'test';
const isDedicatedIntegrationEnvironment =
  process.env.REVOLN_INTEGRATION_TEST === 'true';

if (isTestEnvironment && !isDedicatedIntegrationEnvironment) {
  const integrationEnvPath = path.resolve(process.cwd(), '.env.integration.local');
  if (!fs.existsSync(integrationEnvPath)) {
    throw new Error('E2E tests require backend/.env.integration.local; refusing to load the default database URL.');
  }

  const integrationEnv = fs.readFileSync(integrationEnvPath, 'utf8');
  const databaseUrlMatch = integrationEnv.match(/^\s*DATABASE_URL\s*=\s*["']?([^\r\n"']+)["']?\s*$/m);
  if (!databaseUrlMatch?.[1].trim()) {
    throw new Error('E2E tests require DATABASE_URL in backend/.env.integration.local.');
  }
  process.env.DATABASE_URL = databaseUrlMatch[1].trim();
}

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: ['.env'],
      ignoreEnvFile: isDedicatedIntegrationEnvironment,
      validate: validateJwtEnvironment,
    }),
    PrismaModule,
    AuthModule,
    UsersModule,
    RolesModule,
    AddressModule,
    CommonModule,
    ProductsModule,
    CategoryModule,
    CartModule,
    OrdersModule,
    WishlistModule,
    ReviewsModule,
    CouponsModule,
    DashboardModule,
    PaymentsModule,
    NotificationsModule,
    ShippingModule,
    ReturnsModule,
  ],
  controllers: [AppController],
})
export class AppModule {}
