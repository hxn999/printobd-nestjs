import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import { R2Service } from 'src/r2/r2.service';
import { randomUUID } from 'crypto';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { Prisma } from 'src/generated/prisma/client';
import { OwnerContext } from 'src/common/owner-context';
import {
  assertContentMatchesExtension,
  resolveUploadExtension,
  sanitizeUploadFilename,
} from './upload-validation';

/** Hard ceiling on page size so `?limit=1000000` cannot dump the table. */
const MAX_PAGE_SIZE = 100;

/**
 * Whether a stored reference points at a PDF.
 *
 * Only used on the pre-`printableKey` paths, where the extension in the key is
 * the sole surviving record of the format — those rows carry no mime type and
 * never had a printable derived for them. New rows never reach this: they are
 * answered by `printableKey`, which is authoritative.
 */
function isPdfKey(ref: string | null | undefined): boolean {
  return !!ref && ref.split('?')[0].toLowerCase().endsWith('.pdf');
}

/**
 * The display name to hand back with a printable PDF.
 *
 * Everything is served as a PDF now, including uploads that arrived as
 * `.docx`, so the stored display name would otherwise put PDF bytes behind a
 * `.docx` filename and nothing would open it.
 */
function printableFilename(fileName: string | null | undefined): string {
  const base = (fileName || 'document').replace(/\.[^./\\]*$/, '');
  return `${base || 'document'}.pdf`;
}

/**
 * Per-owner upload cap over a rolling 24h window (docs/hardening-plan.md
 * #37). The route-level throttle (#13, 10/min) bounds request rate per IP;
 * this bounds total jobs per account/anonId regardless of how many IPs a
 * caller spreads uploads across.
 */
const UPLOAD_QUOTA_PER_DAY = Number(process.env.UPLOAD_QUOTA_PER_DAY) || 50;

@Injectable()
export class FileProcessService {
  constructor(
    private prisma: PrismaService,
    private r2Service: R2Service,
    @InjectQueue('file-process') private fileProcessQueue: Queue,
  ) {}

  /**
   * Every owner-scoped query ANDs this in. An authenticated caller sees only
   * their own rows; a guest sees only unclaimed rows carrying their `anonId`
   * (the `userId: null` clause stops a guest who learns another user's anonId
   * history from reaching rows that have since been claimed by an account).
   * No identity at all is a refusal, never an unfiltered query.
   */
  private ownerFilter(owner: OwnerContext): Prisma.FileProcessWhereInput {
    if (owner.userId) {
      return { userId: owner.userId };
    }
    if (owner.anonId) {
      return { userId: null, anonId: owner.anonId };
    }
    throw new ForbiddenException(
      'Sign in or supply an anonId to access uploads',
    );
  }

  /**
   * The owner columns to write on a new row. An authenticated caller wins and
   * clears `anonId`, so a client cannot smuggle a second identity onto a row and
   * later read it back through the guest path.
   */
  private ownershipToStamp(owner: OwnerContext) {
    if (owner.userId) {
      return { userId: owner.userId, anonId: null };
    }
    if (owner.anonId) {
      return { userId: null, anonId: owner.anonId };
    }
    throw new ForbiddenException('Sign in or supply an anonId to upload');
  }

  async create(file: Express.Multer.File, owner: OwnerContext) {
    // 400, not 404: the request itself is malformed (no `file` part), which is
    // nothing to do with a resource being absent. Before #3 this threw on
    // `file.originalname` and surfaced as a 500.
    if (!file) {
      throw new BadRequestException('No file was uploaded under field "file"');
    }
    // Refuse an ownerless upload outright, before spending an R2 PUT on it — an
    // unowned row is unreachable by every query below and just burns storage.
    const ownership = this.ownershipToStamp(owner);

    const recentCount = await this.prisma.fileProcess.count({
      where: {
        ...ownership,
        createdAt: { gte: new Date(Date.now() - 24 * 60 * 60 * 1000) },
      },
    });
    if (recentCount >= UPLOAD_QUOTA_PER_DAY) {
      throw new HttpException(
        `Upload limit of ${UPLOAD_QUOTA_PER_DAY} per day reached`,
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    // Extension comes from an allowlist, and the bytes must actually match it.
    // Both run before the upload so a rejected file never reaches R2.
    const ext = resolveUploadExtension(file.originalname);
    assertContentMatchesExtension(file.buffer, ext);

    const jobId = randomUUID();

    // The key is built ONLY from a server-generated UUID and an allowlisted
    // extension. `file.originalname` is attacker-controlled and used to be
    // interpolated straight in here, which allowed `../` traversal into other
    // prefixes, CRLF, and unbounded length. It now survives solely as a display
    // name, sanitised.
    const key = `uploads/${jobId}${ext}`;

    const fileKey = await this.r2Service.uploadFile(file, key);

    const saved = await this.prisma.fileProcess.create({
      data: {
        ...ownership,
        jobId,
        fileKey,
        // `fileUrl` is deliberately left NULL — the bucket is private and there
        // is no durable public link to store.
        fileName: sanitizeUploadFilename(file.originalname),
        status: 'PROCESSING',
      },
    });

    // If the enqueue fails (transient Redis blip), don't leave the row orphaned
    // in PROCESSING forever — mark it FAILED and surface a retryable error.
    try {
      const queueJob = await this.fileProcessQueue.add(
        'process-file',
        { fileKey, id: saved.id },
        {
          // The job had no retry policy, so a single transient blip — a Redis
          // hiccup, an R2 5xx while storing the printable — left a paid-for
          // upload permanently FAILED with no way back but re-uploading.
          //
          // Retrying is safe because the job is idempotent by construction: it
          // reads one immutable object and writes the printable to a key
          // derived from this row's UUID, so an attempt overwrites the previous
          // attempt's output rather than leaving an orphan behind.
          attempts: 3,
          backoff: { type: 'exponential', delay: 2000 },
        },
      );

      // No file URL in the response: the client asks for one via
      // GET /file-process/:id/download-url when it actually needs to fetch.
      return {
        id: saved.id,
        queueJobId: queueJob.id,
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

  /**
   * Unscoped, cross-tenant listing — administrative only. The caller must hold
   * FILE_PROCESS_READ; see FileProcessController.
   */
  async findAll(page: number = 1, limit: number = 10) {
    const safePage = Number.isFinite(page) && page > 0 ? Math.floor(page) : 1;
    const safeLimit =
      Number.isFinite(limit) && limit > 0
        ? Math.min(Math.floor(limit), MAX_PAGE_SIZE)
        : 10;
    const skip = (safePage - 1) * safeLimit;

    const [data, total] = await Promise.all([
      this.prisma.fileProcess.findMany({
        skip,
        take: safeLimit,
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.fileProcess.count(),
    ]);

    return {
      data,
      meta: {
        total,
        page: safePage,
        limit: safeLimit,
        totalPages: Math.ceil(total / safeLimit),
      },
    };
  }

  /** Owner-scoped listing — what a signed-in user or guest sees of their own. */
  async findMine(owner: OwnerContext, page: number = 1, limit: number = 10) {
    const safePage = Number.isFinite(page) && page > 0 ? Math.floor(page) : 1;
    const safeLimit =
      Number.isFinite(limit) && limit > 0
        ? Math.min(Math.floor(limit), MAX_PAGE_SIZE)
        : 10;
    const where = this.ownerFilter(owner);

    const [data, total] = await Promise.all([
      this.prisma.fileProcess.findMany({
        where,
        skip: (safePage - 1) * safeLimit,
        take: safeLimit,
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.fileProcess.count({ where }),
    ]);

    return {
      data,
      meta: {
        total,
        page: safePage,
        limit: safeLimit,
        totalPages: Math.ceil(total / safeLimit),
      },
    };
  }

  async findOne(id: number, owner: OwnerContext) {
    const record = await this.prisma.fileProcess.findFirst({
      where: { id, ...this.ownerFilter(owner) },
    });
    // 404 rather than 403 on a foreign id: a 403 would confirm the row exists.
    if (!record) {
      throw new NotFoundException(`FileProcess ${id} not found`);
    }
    return record;
  }

  /**
   * Delete an upload: the row, and the object behind it.
   *
   * Two things were wrong here. The delete removed only the database row, so
   * every removed upload left its document in the bucket forever with the one
   * record of its key gone (see R2Service.deleteObject). And `Print.fileProcess`
   * declares no `onDelete`, which means Prisma's default `Restrict` — so
   * deleting a file that belongs to an order came back as a raw P2003 and a
   * **500**, on ordinary input, including for a file the shop is about to print.
   */
  async remove(id: number, owner: OwnerContext) {
    // Ownership is proven by the scoped read before the delete runs.
    const record = await this.findOne(id, owner);

    // Checked here rather than left to the FK for the same reason
    // PrintOrderService pre-checks `alreadyPrinted`: a foreign-key violation
    // escaping Prisma is a 500 on a request the customer can legitimately make.
    // An order's line items are the priced record of what was bought — dropping
    // the document out from under one would leave the shop holding a job it
    // cannot fetch.
    const usedByOrder = await this.prisma.print.findUnique({
      where: { fileProcessId: id },
      select: { printOrderId: true },
    });

    if (usedByOrder) {
      throw new BadRequestException(
        `This file is part of order #${usedByOrder.printOrderId} and cannot be deleted.`,
      );
    }

    const deleted = await this.prisma.fileProcess.delete({ where: { id } });

    // After the row, never before: if the delete fails the object must still be
    // reachable through the row that still exists.
    //
    // Both keys, deduplicated. An office or image upload has two objects — the
    // original and its converted printable — and dropping only the first would
    // leak the second exactly as the original bug leaked the whole document. A
    // PDF upload has one object referenced twice, since `printableKey` is set
    // to `fileKey` for it, so the Set is what stops a pointless second call and
    // a log line claiming a delete that had already happened.
    const keys = new Set(
      [record.fileKey, record.printableKey].filter(
        (k): k is string => typeof k === 'string' && k.length > 0,
      ),
    );
    for (const key of keys) {
      await this.r2Service.deleteObject(key);
    }

    return deleted;
  }

  /**
   * Mint a short-lived download URL for one document.
   *
   * Two parties may legitimately read a file, and nothing else may:
   *   1. its owner (account or guest session);
   *   2. the operator of the printer the file was sent to, and only once that
   *      order is paid — this is the access path that lets a shop actually print
   *      the job, and it is checked against the DB rather than assumed.
   *
   * Ownership is resolved before any URL is generated.
   */
  async getDownloadUrl(id: number, owner: OwnerContext) {
    const record = await this.prisma.fileProcess.findUnique({
      where: { id },
      select: {
        id: true,
        fileKey: true,
        printableKey: true,
        fileUrl: true,
        fileName: true,
        userId: true,
        anonId: true,
      },
    });

    if (!record) {
      throw new NotFoundException(`FileProcess ${id} not found`);
    }

    const isOwner = owner.userId
      ? record.userId === owner.userId
      : !!owner.anonId && record.userId === null && record.anonId === owner.anonId;

    if (!isOwner && !(await this.isPrinterForFile(id, owner.userId))) {
      // Same shape as a missing row — do not confirm the file exists.
      throw new NotFoundException(`FileProcess ${id} not found`);
    }

    // The printable PDF is what everyone gets, printer and owner alike. One
    // variant means the print client cannot be handed the wrong bytes, and the
    // client is the caller that cannot recover from it — an unprintable
    // document does not merely fail, it stalls the device's whole queue.
    if (record.printableKey) {
      return {
        url: await this.r2Service.getSignedDownloadUrl(
          record.printableKey,
          R2Service.DOWNLOAD_URL_TTL_SECONDS,
          // The key being signed is no longer the key the file was uploaded
          // under, so the response headers have to say what it actually is.
          // Without them an owner who uploaded `report.docx` downloads PDF
          // bytes saved under the `.docx` name, which nothing will open.
          {
            contentType: 'application/pdf',
            filename: printableFilename(record.fileName),
          },
        ),
        expiresInSeconds: R2Service.DOWNLOAD_URL_TTL_SECONDS,
      };
    }

    // From here down the row predates the printable column. A PDF original is
    // still perfectly printable — for those the original always *was* the
    // printable — so they keep working untouched.
    if (isPdfKey(record.fileKey)) {
      return {
        url: await this.r2Service.getSignedDownloadUrl(record.fileKey!),
        expiresInSeconds: R2Service.DOWNLOAD_URL_TTL_SECONDS,
      };
    }

    // Anything else from that era cannot be printed by the client and there is
    // deliberately no backfill, so this is where it stops. Refusing here is the
    // point: handing over a .docx does not fail politely downstream, it gets
    // accepted by CUPS, dies in the filter, disables the queue under the
    // default ErrorPolicy=stop-printer, and stalls every order behind it.
    if (record.fileKey) {
      throw new ConflictException({
        statusCode: HttpStatus.CONFLICT,
        // Machine-readable: the print client keys on this to fail the one order
        // loudly instead of retrying something that can never succeed.
        error: 'UNPRINTABLE_LEGACY_FILE',
        message:
          'This file was uploaded before server-side PDF conversion and cannot be printed. Please upload it again.',
      });
    }

    // Legacy row uploaded before 20260728020000: no key was recorded and the
    // backfill could not derive one. Once bucket public access is disabled these
    // become unreadable, which is the correct end state — they are reported as
    // gone rather than silently handing back a dead link.
    //
    // Gated on the same rule as above, or it would be the hole that lets an
    // unprintable document back out through the older door.
    if (record.fileUrl) {
      if (!isPdfKey(record.fileUrl)) {
        throw new ConflictException({
          statusCode: HttpStatus.CONFLICT,
          error: 'UNPRINTABLE_LEGACY_FILE',
          message:
            'This file was uploaded before server-side PDF conversion and cannot be printed. Please upload it again.',
        });
      }
      return { url: record.fileUrl, expiresInSeconds: null, legacy: true };
    }

    throw new NotFoundException(
      `FileProcess ${id} has no stored object to download`,
    );
  }

  /**
   * True when `userId` operates the printer for a *paid* order containing this
   * file. Mirrors the filter in PrintOrderService.findPrinterOrders so a shop can
   * see exactly the files it can see orders for.
   */
  private async isPrinterForFile(
    fileProcessId: number,
    userId?: number | null,
  ): Promise<boolean> {
    if (!userId) return false;

    const match = await this.prisma.print.findFirst({
      where: {
        fileProcessId,
        printOrder: {
          printer: { connectedUserId: userId },
          payments: { some: { status: 'SUCCESS' } },
        },
      },
      select: { id: true },
    });

    return match !== null;
  }

  /**
   * Status poll. Silently drops ids the caller does not own — returning a 403
   * would turn this into an existence oracle for other people's uploads.
   */
  findManyByIds(ids: number[], owner: OwnerContext) {
    if (!ids.length) return [];
    return this.prisma.fileProcess.findMany({
      where: {
        id: { in: ids.slice(0, MAX_PAGE_SIZE) },
        ...this.ownerFilter(owner),
      },
    });
  }
}
