import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { OrderStatus, Prisma, RefundStatus, ReturnStatus } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { CreateReturnRequestDto } from './dto/create-return-request.dto';

@Injectable()
export class ReturnsService {
  private readonly logger = new Logger(ReturnsService.name);
  private readonly returnWindowDays = Number(process.env.RETURN_WINDOW_DAYS ?? '7');

  constructor(
    private readonly prisma: PrismaService,
    private readonly notificationsService: NotificationsService,
  ) {}

  async createReturnRequest(userId: string, dto: CreateReturnRequestDto) {
    const order = await this.prisma.order.findUnique({
      where: { id: dto.orderId, userId },
      include: { user: true },
    });

    if (!order) {
      throw new NotFoundException('Order not found');
    }

    if (order.status !== OrderStatus.DELIVERED) {
      throw new BadRequestException('Only delivered orders can be returned');
    }

    const deliveredAt = order.deliveredAt;

    if (!deliveredAt) {
      throw new BadRequestException('Delivered order does not have a delivered date');
    }

    const allowedDate = new Date(deliveredAt);
    allowedDate.setDate(allowedDate.getDate() + this.returnWindowDays);

    if (new Date() > allowedDate) {
      throw new BadRequestException('Return window has expired');
    }

    const existingReturn = await this.prisma.returnRequest.findFirst({
      where: {
        orderId: order.id,
        status: {
          in: [ReturnStatus.PENDING, ReturnStatus.APPROVED, ReturnStatus.RECEIVED],
        },
      },
    });

    if (existingReturn) {
      throw new BadRequestException('A return request already exists for this order');
    }

    const returnRequest = await this.prisma.returnRequest.create({
      data: {
        orderId: order.id,
        userId,
        reason: dto.reason,
        status: ReturnStatus.PENDING,
        refundStatus: RefundStatus.PENDING,
      },
    });

    setImmediate(async () => {
      try {
        await this.notificationsService.sendReturnRequestNotification({
          to: order.user.email,
          firstName: order.user.firstName,
          orderNumber: order.orderNumber,
          returnId: returnRequest.id,
        });
        this.logger.log(`Return request email sent for order ${order.orderNumber}`);
      } catch (error) {
        this.logger.error(
          `Failed to send return request email for order ${order.orderNumber}`,
          error as Error,
        );
      }
    });

    return {
      message: 'Return request created successfully',
      returnRequest,
    };
  }

  async findMyReturns(userId: string) {
    const returns = await this.prisma.returnRequest.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      include: {
        order: true,
      },
    });

    return {
      message: 'Return requests fetched successfully',
      returns,
    };
  }

  async findReturnRequest(userId: string, id: string) {
    const returnRequest = await this.prisma.returnRequest.findFirst({
      where: { id, userId },
      include: { order: true },
    });

    if (!returnRequest) {
      throw new NotFoundException('Return request not found');
    }

    return {
      message: 'Return request fetched successfully',
      returnRequest,
    };
  }

  async cancelReturnRequest(userId: string, id: string) {
    const returnRequest = await this.prisma.returnRequest.findFirst({
      where: { id, userId },
    });

    if (!returnRequest) {
      throw new NotFoundException('Return request not found');
    }

    if (returnRequest.status !== ReturnStatus.PENDING) {
      throw new BadRequestException('Only pending return requests can be cancelled');
    }

    const canceled = await this.prisma.returnRequest.update({
      where: { id },
      data: { status: ReturnStatus.CANCELLED },
    });

    return {
      message: 'Return request cancelled successfully',
      returnRequest: canceled,
    };
  }

  async findAllReturnRequests() {
    const returns = await this.prisma.returnRequest.findMany({
      orderBy: { createdAt: 'desc' },
      include: {
        order: true,
        user: {
          select: { id: true, firstName: true, lastName: true, email: true },
        },
      },
    });

    return {
      message: 'Return requests fetched successfully',
      returns,
    };
  }

  async approveReturnRequest(id: string) {
    const returnRequest = await this.ensureReturnRequestExists(id);

    if (returnRequest.status !== ReturnStatus.PENDING) {
      throw new BadRequestException('Only pending requests can be approved');
    }

    const approved = await this.prisma.returnRequest.update({
      where: { id },
      data: { status: ReturnStatus.APPROVED },
    });

    setImmediate(async () => {
      try {
        await this.notificationsService.sendReturnApprovedNotification({
          to: returnRequest.user.email,
          firstName: returnRequest.user.firstName,
          orderNumber: returnRequest.order.orderNumber,
          returnId: returnRequest.id,
        });
      } catch (error) {
        this.logger.error(
          `Failed to send return approved email for request ${returnRequest.id}`,
          error as Error,
        );
      }
    });

    return {
      message: 'Return request approved successfully',
      returnRequest: approved,
    };
  }

  async rejectReturnRequest(id: string) {
    const returnRequest = await this.ensureReturnRequestExists(id);

    if (returnRequest.status !== ReturnStatus.PENDING) {
      throw new BadRequestException('Only pending requests can be rejected');
    }

    const rejected = await this.prisma.returnRequest.update({
      where: { id },
      data: { status: ReturnStatus.REJECTED },
    });

    setImmediate(async () => {
      try {
        await this.notificationsService.sendReturnRejectedNotification({
          to: returnRequest.user.email,
          firstName: returnRequest.user.firstName,
          orderNumber: returnRequest.order.orderNumber,
          returnId: returnRequest.id,
          reason: returnRequest.reason ?? 'No reason provided',
        });
      } catch (error) {
        this.logger.error(
          `Failed to send return rejected email for request ${returnRequest.id}`,
          error as Error,
        );
      }
    });

    return {
      message: 'Return request rejected successfully',
      returnRequest: rejected,
    };
  }

  async markReturnReceived(id: string) {
    const result = await this.prisma.$transaction(async (tx) => {
      // The conditional update is the single-winner transition. PostgreSQL
      // rechecks the status predicate after a concurrent updater commits.
      const transition = await tx.returnRequest.updateMany({
        where: { id, status: ReturnStatus.APPROVED },
        data: { status: ReturnStatus.RECEIVED },
      });

      if (transition.count !== 1) {
        const exists = await tx.returnRequest.findUnique({
          where: { id },
          select: { id: true },
        });
        if (!exists) throw new NotFoundException('Return request not found');
        throw new BadRequestException('Only approved requests can be marked as received');
      }

      const receivedWithContext = await tx.returnRequest.findUnique({
        where: { id },
        include: {
          order: { select: { orderNumber: true } },
          user: { select: { email: true, firstName: true } },
        },
      });
      if (!receivedWithContext)
        throw new NotFoundException('Return request not found');

      const { order, user, ...received } = receivedWithContext;

      const orderItems = await tx.orderItem.findMany({
        where: { orderId: received.orderId },
      });
      const reservations = await tx.inventoryReservation.findMany({
        where: { orderId: received.orderId },
        include: { variant: { select: { id: true, size: true } } },
      });

      for (const item of orderItems) {
        const productReservations = reservations.filter(
          (reservation) => reservation.productId === item.productId,
        );
        if (item.sizeSnapshot) {
          const reservation = productReservations.find(
            (entry) =>
              entry.variantId && entry.variant?.size === item.sizeSnapshot,
          );
          if (!reservation?.variantId) {
            throw new BadRequestException(
              'Unable to identify the returned product size',
            );
          }
          await tx.productVariant.update({
            where: { id: reservation.variantId },
            data: { stock: { increment: item.quantity } },
          });
        } else {
          if (
            productReservations.some((reservation) => reservation.variantId)
          ) {
            throw new BadRequestException(
              'Unable to identify the returned product size',
            );
          }
          await tx.product.update({
            where: { id: item.productId },
            data: { stock: { increment: item.quantity } },
          });
        }
      }

      return { received, order, user };
    });

    setImmediate(async () => {
      try {
        await this.notificationsService.sendReturnReceivedNotification({
          to: result.user.email,
          firstName: result.user.firstName,
          orderNumber: result.order.orderNumber,
          returnId: result.received.id,
        });
      } catch (error) {
        this.logger.error(
          `Failed to send return received email for request ${result.received.id}`,
          error as Error,
        );
      }
    });

    return {
      message: 'Return request marked as received successfully',
      returnRequest: result.received,
    };
  }

  async refundReturnRequest(id: string) {
    const returnRequest = await this.ensureReturnRequestExists(id);

    if (returnRequest.status !== ReturnStatus.RECEIVED) {
      throw new BadRequestException('Refund can only be processed after the return is received');
    }

    const refunded = await this.prisma.returnRequest.update({
      where: { id },
      data: { refundStatus: RefundStatus.COMPLETED },
    });

    // TODO: Integrate Razorpay refund processing here.

    setImmediate(async () => {
      try {
        await this.notificationsService.sendRefundCompletedNotification({
          to: returnRequest.user.email,
          firstName: returnRequest.user.firstName,
          orderNumber: returnRequest.order.orderNumber,
          returnId: returnRequest.id,
          refundStatus: refunded.refundStatus,
        });
      } catch (error) {
        this.logger.error(
          `Failed to send refund completed email for request ${returnRequest.id}`,
          error as Error,
        );
      }
    });

    return {
      message: 'Refund completed successfully',
      returnRequest: refunded,
    };
  }

  private async ensureReturnRequestExists(id: string) {
    const returnRequest = await this.prisma.returnRequest.findUnique({
      where: { id },
      include: {
        order: true,
        user: true,
      },
    });

    if (!returnRequest) {
      throw new NotFoundException('Return request not found');
    }

    return returnRequest;
  }
}
