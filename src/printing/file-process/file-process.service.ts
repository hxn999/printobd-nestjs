import { Injectable } from '@nestjs/common';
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

    const queueJob = await this.fileProcessQueue.add('process-file', {
      fileUrl,
      id: saved.id
    });

    return {
      id:saved.id,
      queueJobId: queueJob.id,
      fileUrl: saved.fileUrl,
      status: saved.status,
    };
  }

  findAll() {
    return this.prisma.fileProcess.findMany();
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

//  async test(name: string, a: number, b: number) {
//     const job = await this.testQueue.add('test', { name, a, b });
 
//     return job;
//   }
}