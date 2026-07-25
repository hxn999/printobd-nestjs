import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as crypto from 'crypto';
import { PrismaService } from 'src/prisma/prisma.service';
import { calculateCostWithCoverages, PLATFORM_FEE } from 'src/lib/cost';
import { CreatePrintOrderDto } from './dto/create-print-order.dto';
import { PaymentsService } from 'src/payments/payments.service';
import { BulkUpdateOrderStatusDto } from './dto/update-order-status.dto';
import { ForbiddenException } from '@nestjs/common';

@Injectable()
export class PrintOrderService {
  private readonly logger = new Logger(PrintOrderService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService,
    private readonly paymentsService: PaymentsService,
  ) {}

  async create(dto: CreatePrintOrderDto) {
    // ─── 1. Fetch & validate all FileProcess records ──────────────────────────
    const fileProcessIds = dto.prints.map((p) => p.fileProcessId);

    const fileProcesses = await this.prisma.fileProcess.findMany({
      where: { id: { in: fileProcessIds } },
    });

    if (fileProcesses.length !== fileProcessIds.length) {
      const foundIds = fileProcesses.map((fp) => fp.id);
      const missing = fileProcessIds.filter((id) => !foundIds.includes(id));
      throw new NotFoundException(
        `FileProcess records not found: ${missing.join(', ')}`,
      );
    }

    // Index by id for quick lookup
    const fpMap = new Map(fileProcesses.map((fp) => [fp.id, fp]));

    // Check if all files are done processing
    const notDone = fileProcesses.filter((fp) => fp.status !== 'DONE');
    if (notDone.length > 0) {
      throw new BadRequestException('file is still processing');
    }

    // ─── 2. Calculate cost per print ──────────────────────────────────────────
    let totalCost = 0;
    const printsWithCost = dto.prints.map((p) => {
      const fp = fpMap.get(p.fileProcessId)!;

      const cost = calculateCostWithCoverages({
        totalPages: fp.totalPages,
        copies: p.copies ?? 1,
        sides: p.sides ?? 'SINGLE_SIDED',
        printColor: p.printColor ?? 'B_W',
        printPages: p.printPages ?? 'ALL',
        pagesPerSlide: p.pagesPerSlide ?? 1,
        pageRange: p.pageRange ?? null,
        coverages: fp.inkCoveragePct,
      });

      totalCost += cost;
      return { ...p, cost: Math.round(cost) };
    });

    const totalWithFee = totalCost + PLATFORM_FEE;

    this.logger.log(
      `Calculated total cost: ${totalCost} Tk + ${PLATFORM_FEE} Tk platform fee = ${totalWithFee} Tk for ${dto.prints.length} print(s)`,
    );

    // ─── 3. Atomically create PrintOrder + all Prints ─────────────────────────
    const order = await this.prisma.$transaction(async (tx) => {
      const createdOrder = await tx.printOrder.create({
        data: {
          userId: dto.userId ?? null,
          anonId: dto.anonId ?? null,
          printerId: dto.printerId,
          name: dto.name,
          status: 'RECEIVED',
          platformFee: PLATFORM_FEE,
          prints: {
            create: printsWithCost.map((p) => ({
              fileProcessId: p.fileProcessId,
              name: p.name,
              copies: p.copies ?? 1,
              sides: p.sides ?? 'SINGLE_SIDED',
              printColor: p.printColor ?? 'B_W',
              printPages: p.printPages ?? 'ALL',
              pageRange: p.pageRange ?? null,
              pagesPerSlide: p.pagesPerSlide ?? 1,
              cost: p.cost,
            })),
          },
        },
        include: { prints: true },
      });

      return createdOrder;
    });

    this.logger.log(
      `PrintOrder #${order.id} created with ${order.prints.length} print(s)`,
    );

    // ─── 4. Initiate aamarPay payment session using PaymentsService ───────────────────────────────
    let paymentData: any = null;
    try {
      paymentData = await this.paymentsService.createPaymentSession({
        userId: dto.userId,
        printOrderId: order.id,
        amount: totalWithFee,
        kind: 'ONE_TIME',
        currency: 'BDT',
        gateway: 'AAMARPAY', // Default or could be passed from DTO
        customerInfo: {
          name: dto.name,
          email: 'customer@printobd.com', // Replace with real info if available
          phone: '01700000000',
          address: 'Dhaka',
        },
      });
      this.logger.log(
        `Payment session initiated for order #${order.id}, tran_id: ${paymentData?.tran_id} , ${paymentData}`,
      );
      console.log(paymentData);
    } catch (error) {
      this.logger.error(`Failed to initiate payment: ${error.message}`);
      throw new BadRequestException('Failed to initiate payment session');
    }

    // ─── 6. Return summary ────────────────────────────────────────────────────
    return {
      orderId: order.id,
      paymentId: paymentData.payment_id,
      tranId: paymentData.tran_id,
      gateway_url: paymentData.gateway_page_url,
    };
  }

  async findAll(page: number = 1, limit: number = 10) {
    const skip = (page - 1) * limit;
    const [data, total] = await Promise.all([
      this.prisma.printOrder.findMany({
        skip,
        take: limit,
        include: { prints: true, payments: true },
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.printOrder.count(),
    ]);

    return {
      data,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  findOne(id: number) {
    return this.prisma.printOrder.findUnique({
      where: { id },
      include: { prints: true, payments: true },
    });
  }

  async findByAnonId(anonId: string, page: number = 1, limit: number = 10) {
    const skip = (page - 1) * limit;
    const [data, total] = await Promise.all([
      this.prisma.printOrder.findMany({
        where: { anonId },
        skip,
        take: limit,
        include: { prints: true },
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.printOrder.count({ where: { anonId } }),
    ]);

    return {
      data,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  async findPrinterOrders(userId: number, page: number = 1, limit: number = 10) {
    const printer = await this.prisma.printer.findUnique({
      where: { connectedUserId: userId },
    });

    if (!printer) {
      throw new NotFoundException('No printer connected to this user');
    }

    const skip = (page - 1) * limit;
    const where = {
      printerId: printer.id,
      payments: {
        some: {
          status: 'SUCCESS' as const,
        },
      },
    };

    const [data, total] = await Promise.all([
      this.prisma.printOrder.findMany({
        where,
        skip,
        take: limit,
        include: { prints: true, payments: true },
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.printOrder.count({ where }),
    ]);

    return {
      data,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  async updateStatuses(userId: number, updates: BulkUpdateOrderStatusDto) {
    const printer = await this.prisma.printer.findUnique({
      where: { connectedUserId: userId },
    });

    if (!printer) {
      throw new NotFoundException('No printer connected to this user');
    }

    const orderIds = updates.orderStatus.map((u) => u.id);

    // Verify all orders belong to this printer
    const orders = await this.prisma.printOrder.findMany({
      where: {
        id: { in: orderIds },
      },
      select: { id: true, printerId: true },
    });

    if (orders.length !== orderIds.length) {
      throw new NotFoundException('Some orders not found');
    }

    const unowned = orders.filter((o) => o.printerId !== printer.id);
    if (unowned.length > 0) {
      throw new ForbiddenException(
        `You do not have permission to update orders: ${unowned.map((o) => o.id).join(', ')}`,
      );
    }

    // Bulk update statuses in a transaction
    await this.prisma.$transaction(
      updates.orderStatus.map((u) =>
        this.prisma.printOrder.update({
          where: { id: u.id },
          data: { status: u.status as any }, // casting to any because of enum mismatch risk, but should align with schema
        }),
      ),
    );

    return { success: true, updatedCount: orderIds.length };
  }
}
