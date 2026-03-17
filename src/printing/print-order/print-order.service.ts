import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as crypto from 'crypto';
import { PrismaService } from 'src/prisma/prisma.service';
import { calculateCostWithCoverages } from 'src/lib/cost';
import { CreatePrintOrderDto } from './dto/create-print-order.dto';
import { PaymentsService } from 'src/payments/payments.service';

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
        coverages: fp.inkCoveragePct as number[],
      });

      totalCost += cost;
      return { ...p, cost: Math.round(cost) };
    });

    this.logger.log(
      `Calculated total cost: ${totalCost} Tk for ${dto.prints.length} print(s)`,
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

    this.logger.log(`PrintOrder #${order.id} created with ${order.prints.length} print(s)`);

    // ─── 4. Initiate SSLCommerz payment session using PaymentsService ───────────────────────────────
    let paymentData: any = null;
    try {
       paymentData = await this.paymentsService.createPaymentSession({
          userId: dto.userId,
          printOrderId: order.id,
          amount: totalCost,
          kind: 'ONE_TIME',
          currency: 'BDT',
          gateway: 'SSLCOMMERZ', // Default or could be passed from DTO
          customerInfo: {
              name: dto.name,
              email: 'customer@printobd.com', // Replace with real info if available
              phone: '01700000000',
              address: 'Dhaka',
          }
       });
       this.logger.log(`Payment session initiated for order #${order.id}, tran_id: ${paymentData?.tran_id}`);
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

  findAll() {
    return this.prisma.printOrder.findMany({
      include: { prints: true, payments: true },
    });
  }

  findOne(id: number) {
    return this.prisma.printOrder.findUnique({
      where: { id },
      include: { prints: true, payments: true },
    });
  }
}
