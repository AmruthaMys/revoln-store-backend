import {
    Body,
    Controller,
    Get,
    Headers,
    Param,
    Patch,
    Post,
    Query,
    Req,
    UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { OrdersService } from './orders.service';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { CreateOrderDto } from './dto/create-order.dto';
import { GetOrdersDto } from './dto/get-orders.dto';
import { UpdateOrderStatusDto } from './dto/update-order-status.dto';
import { UpdatePaymentStatusDto } from './dto/update-payment-status.dto';
import { Roles } from '../auth/roles.decorator';
import { RolesGuard } from '../auth/roles.guard';
import { RoleType } from '@prisma/client';
import { CancelOrderDto } from './dto/cancel-order.dto';
import { RecordCodCollectionDto } from './dto/record-cod-collection.dto';
import { AuthenticatedUser } from '../auth/authenticated-user';

type RequestWithAuthenticatedUser = { user: AuthenticatedUser };

@ApiTags('Orders')
@ApiBearerAuth()
@Controller('orders')
export class OrdersController {
    constructor(private readonly ordersService: OrdersService) { }

    @UseGuards(JwtAuthGuard)
    @Get()
    findMyOrders(@Req() req: RequestWithAuthenticatedUser) {
        return this.ordersService.findMyOrders(req.user.userId);
    }

    @UseGuards(JwtAuthGuard, RolesGuard)
    @Roles(RoleType.ADMIN)
    @Get('admin')
    getAllOrders(@Query() dto: GetOrdersDto) {
        return this.ordersService.getAllOrders(dto);
    }

    @UseGuards(JwtAuthGuard, RolesGuard)
    @Roles(RoleType.ADMIN)
    @Get('admin/:id')
    getOrderById(@Param('id') id: string) {
        return this.ordersService.getOrderById(id);
    }

    @UseGuards(JwtAuthGuard)
    @Get(':id')
    findOne(@Req() req: RequestWithAuthenticatedUser, @Param('id') id: string) {
        return this.ordersService.findOne(req.user.userId, id);
    }

    @UseGuards(JwtAuthGuard, RolesGuard)
    @Roles(RoleType.ADMIN)
    @Patch(':id/status')
    updateStatus(@Param('id') id: string, @Body() dto: UpdateOrderStatusDto) {
        return this.ordersService.updateStatus(id, dto);
    }

    @UseGuards(JwtAuthGuard, RolesGuard)
    @Roles(RoleType.ADMIN)
    @Patch(':id/payment')
    updatePaymentStatus(
        @Param('id') id: string,
        @Body() dto: UpdatePaymentStatusDto,
    ) {
        return this.ordersService.updatePaymentStatus(id, dto);
    }

    @UseGuards(JwtAuthGuard, RolesGuard)
    @Roles(RoleType.ADMIN)
    @Post('admin/:id/cod-collection')
    recordCodCollection(
        @Param('id') id: string,
        @Req() req: RequestWithAuthenticatedUser,
        @Body() dto: RecordCodCollectionDto,
    ) {
        return this.ordersService.recordCodCollection(id, req.user.userId, dto);
    }

    @UseGuards(JwtAuthGuard)
    @Post('checkout')
    checkout(
        @Req() req: RequestWithAuthenticatedUser,
        @Body() createOrderDto: CreateOrderDto,
        @Headers('idempotency-key') idempotencyKey: string,
    ) {
        return this.ordersService.create(
            req.user.userId,
            createOrderDto,
            idempotencyKey,
        );
    }

    // Compatibility alias: all customer purchases now use the same idempotent COD checkout.
    @UseGuards(JwtAuthGuard)
    @Post()
    create(
        @Req() req: RequestWithAuthenticatedUser,
        @Body() createOrderDto: CreateOrderDto,
        @Headers('idempotency-key') idempotencyKey: string,
    ) {
        return this.ordersService.create(req.user.userId, createOrderDto, idempotencyKey);
    }

    @UseGuards(JwtAuthGuard)
    @Patch(':id/cancel')
    cancelOrder(
        @Req() req: RequestWithAuthenticatedUser,
        @Param('id') id: string,
        @Body() dto: CancelOrderDto,
    ) {
        return this.ordersService.cancelOrder(
            req.user.userId,
            id,
            dto,
        );
    }

    @UseGuards(JwtAuthGuard, RolesGuard)
    @Roles(RoleType.ADMIN)
    @Patch('admin/:id/cancel')
    adminCancelOrder(
        @Param('id') id: string,
        @Body() dto: CancelOrderDto,
    ) {
        return this.ordersService.cancelOrderByAdmin(id, dto);
    }
}
