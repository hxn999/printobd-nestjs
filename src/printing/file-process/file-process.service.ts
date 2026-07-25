import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import { R2Service } from 'src/r2/r2.service';
import { randomUUID } from 'crypto';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';

@Injectable()
export class FileProcessService {
  constructor(
    private prisma: PrismaService,
    private r2Service: R2Service,
    @InjectQueue('file-process') private fileProcessQueue: Queue,
  ) {}

  async create(file: Express.Multer.File, anonId?: string) {
    const jobId = randomUUID();

    const key = `uploads/${jobId}-${file.originalname}`;

    const fileUrl = await this.r2Service.uploadFile(file, key);

    const saved = await this.prisma.fileProcess.create({
      data: {
        jobId,
        fileUrl,
        anonId,
        status: 'PROCESSING',
      },
    });

    // If the enqueue fails (transient Redis blip), don't leave the row orphaned
    // in PROCESSING forever — mark it FAILED and surface a retryable error.
    try {
      const queueJob = await this.fileProcessQueue.add('process-file', {
        fileUrl,
        id: saved.id,
      });

      return {
        id: saved.id,
        queueJobId: queueJob.id,
        fileUrl: saved.fileUrl,
        status: saved.status,
      };
    } catch (err) {
      await this.prisma.fileProcess
        .update({ where: { id: saved.id }, data: { status: 'FAILED' } })
        .catch(() => {});
      throw new ServiceUnavailableException(
        'Could not queue file for processing, please retry',
      );
    }
  }

  async findAll(page: number = 1, limit: number = 10) {
    const skip = (page - 1) * limit;
    const [data, total] = await Promise.all([
      this.prisma.fileProcess.findMany({
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.fileProcess.count(),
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
    return this.prisma.fileProcess.findUnique({
      where: { id },
    });
  }

  update(id: number, data: any) {
    return this.prisma.fileProcess.update({
      where: { id },
      data,
    });
  }

  remove(id: number) {
    return this.prisma.fileProcess.delete({
      where: { id },
    });
  }

  findManyByIds(ids: number[]) {
    return this.prisma.fileProcess.findMany({
      where: {
        id: { in: ids },
      },
    });
  }

  //  async test(name: string, a: number, b: number) {
  //     const job = await this.testQueue.add('test', { name, a, b });

  //     return job;
  //   }
}
