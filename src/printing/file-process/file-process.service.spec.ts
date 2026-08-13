import { Test, TestingModule } from '@nestjs/testing';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { getQueueToken } from '@nestjs/bullmq';
import { FileProcessService } from './file-process.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { R2Service } from 'src/r2/r2.service';

/**
 * Guards docs/hardening-plan.md #1: every read/write path is scoped to the
 * caller. The assertions are about the `where` clause Prisma is handed, because
 * that clause is the whole security control — a missing owner filter is exactly
 * how the table became world-readable.
 */
describe('FileProcessService (ownership scoping)', () => {
  let service: FileProcessService;
  let prisma: {
    fileProcess: {
      findFirst: jest.Mock;
      findUnique: jest.Mock;
      findMany: jest.Mock;
      count: jest.Mock;
      create: jest.Mock;
      delete: jest.Mock;
      update: jest.Mock;
    };
    print: { findFirst: jest.Mock; findUnique: jest.Mock };
  };
  let r2: {
    uploadFile: jest.Mock;
    getSignedDownloadUrl: jest.Mock;
    deleteObject: jest.Mock;
  };

  beforeEach(async () => {
    prisma = {
      fileProcess: {
        findFirst: jest.fn(),
        findUnique: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
        create: jest.fn().mockResolvedValue({ id: 1, status: 'PROCESSING' }),
        delete: jest.fn().mockResolvedValue({ id: 1 }),
        update: jest.fn().mockResolvedValue({ id: 1 }),
      },
      print: {
        findFirst: jest.fn().mockResolvedValue(null),
        // Not part of any order unless a test says otherwise.
        findUnique: jest.fn().mockResolvedValue(null),
      },
    };
    r2 = {
      uploadFile: jest.fn().mockResolvedValue('uploads/uuid-a.pdf'),
      getSignedDownloadUrl: jest.fn().mockResolvedValue('https://r2/signed?sig=x'),
      deleteObject: jest.fn().mockResolvedValue(true),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        FileProcessService,
        { provide: PrismaService, useValue: prisma },
        { provide: R2Service, useValue: r2 },
        {
          provide: getQueueToken('file-process'),
          useValue: { add: jest.fn().mockResolvedValue({ id: 'job-1' }) },
        },
      ],
    }).compile();

    service = module.get(FileProcessService);
  });

  // A real %PDF signature: create() now verifies the bytes match the extension,
  // so a placeholder buffer is correctly rejected.
  const file = {
    originalname: 'a.pdf',
    buffer: Buffer.from('%PDF-1.7\ncontent'),
    mimetype: 'application/pdf',
  } as Express.Multer.File;

  describe('a caller with no identity is refused, never served unfiltered', () => {
    it.each([
      ['findOne', () => service.findOne(1, {})],
      ['remove', () => service.remove(1, {})],
      ['findMine', () => service.findMine({})],
      ['create', () => service.create(file, {})],
    ])('%s', async (_name, call) => {
      await expect(call()).rejects.toThrow(ForbiddenException);
      expect(prisma.fileProcess.findMany).not.toHaveBeenCalled();
      expect(prisma.fileProcess.create).not.toHaveBeenCalled();
    });

    it('findManyByIds', () => {
      expect(() => service.findManyByIds([1, 2], {})).toThrow(ForbiddenException);
    });
  });

  it('scopes an authenticated read to that user and ignores a supplied anonId', async () => {
    prisma.fileProcess.findFirst.mockResolvedValue({ id: 7 });

    await service.findOne(7, { userId: 42, anonId: 'someone-elses-anon-id' });

    expect(prisma.fileProcess.findFirst).toHaveBeenCalledWith({
      where: { id: 7, userId: 42 },
    });
  });

  it('scopes a guest read to unclaimed rows carrying that anonId', async () => {
    prisma.fileProcess.findFirst.mockResolvedValue({ id: 7 });

    await service.findOne(7, { anonId: 'anon-abc' });

    expect(prisma.fileProcess.findFirst).toHaveBeenCalledWith({
      where: { id: 7, userId: null, anonId: 'anon-abc' },
    });
  });

  it('404s a row the caller does not own rather than 403 (no existence oracle)', async () => {
    prisma.fileProcess.findFirst.mockResolvedValue(null);

    await expect(service.findOne(7, { userId: 42 })).rejects.toThrow(
      NotFoundException,
    );
  });

  it('does not delete a row the caller does not own', async () => {
    prisma.fileProcess.findFirst.mockResolvedValue(null);

    await expect(service.remove(7, { userId: 42 })).rejects.toThrow(
      NotFoundException,
    );
    expect(prisma.fileProcess.delete).not.toHaveBeenCalled();
  });

  describe('remove', () => {
    beforeEach(() => {
      prisma.fileProcess.findFirst.mockResolvedValue({
        id: 1,
        userId: 42,
        fileKey: 'uploads/uuid-a.pdf',
      });
    });

    /**
     * `Print.fileProcess` declares no `onDelete`, so Prisma's default `Restrict`
     * turned this into a P2003 and a 500 — on ordinary input, for a file the
     * shop may be about to print.
     */
    it('refuses a file that belongs to an order, as a 400', async () => {
      prisma.print.findUnique.mockResolvedValue({ printOrderId: 17 });

      await expect(service.remove(1, { userId: 42 })).rejects.toThrow(
        BadRequestException,
      );
      expect(prisma.fileProcess.delete).not.toHaveBeenCalled();
      expect(r2.deleteObject).not.toHaveBeenCalled();
    });

    it('deletes the object behind the row, not just the row', async () => {
      await service.remove(1, { userId: 42 });

      expect(prisma.fileProcess.delete).toHaveBeenCalledWith({
        where: { id: 1 },
      });
      expect(r2.deleteObject).toHaveBeenCalledWith('uploads/uuid-a.pdf');
    });

    it('still reports success when the bucket delete fails', async () => {
      // The row is already gone; the customer cannot observe the orphan, and a
      // 500 here would say their delete failed when it did not.
      r2.deleteObject.mockResolvedValue(false);

      await expect(service.remove(1, { userId: 42 })).resolves.toBeDefined();
    });

    it('has nothing to delete for a legacy row with no key', async () => {
      prisma.fileProcess.findFirst.mockResolvedValue({
        id: 1,
        userId: 42,
        fileKey: null,
      });

      await service.remove(1, { userId: 42 });

      expect(r2.deleteObject).not.toHaveBeenCalled();
    });

    // An office or image upload leaves two objects behind — the original and
    // the converted printable — and dropping only the first leaks the second
    // exactly as the original bug leaked the whole document.
    it('deletes the converted printable as well as the original', async () => {
      prisma.fileProcess.findFirst.mockResolvedValue({
        id: 1,
        userId: 42,
        fileKey: 'uploads/uuid-a.docx',
        printableKey: 'prints/uuid-a.pdf',
      });

      await service.remove(1, { userId: 42 });

      expect(r2.deleteObject).toHaveBeenCalledWith('uploads/uuid-a.docx');
      expect(r2.deleteObject).toHaveBeenCalledWith('prints/uuid-a.pdf');
      expect(r2.deleteObject).toHaveBeenCalledTimes(2);
    });

    // A PDF upload has one object referenced by both columns, because
    // `printableKey` is set to `fileKey` for it.
    it('deletes a PDF upload once, not twice', async () => {
      prisma.fileProcess.findFirst.mockResolvedValue({
        id: 1,
        userId: 42,
        fileKey: 'uploads/uuid-a.pdf',
        printableKey: 'uploads/uuid-a.pdf',
      });

      await service.remove(1, { userId: 42 });

      expect(r2.deleteObject).toHaveBeenCalledTimes(1);
      expect(r2.deleteObject).toHaveBeenCalledWith('uploads/uuid-a.pdf');
    });
  });

  it('owner-scopes the batch status poll so ids cannot be enumerated', () => {
    service.findManyByIds([1, 2, 3], { userId: 42 });

    expect(prisma.fileProcess.findMany).toHaveBeenCalledWith({
      where: { id: { in: [1, 2, 3] }, userId: 42 },
    });
  });

  it('stamps the authenticated owner on create and never trusts an anonId alongside it', async () => {
    await service.create(file, { userId: 42, anonId: 'attacker-anon' });

    expect(prisma.fileProcess.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ userId: 42, anonId: null }),
      }),
    );
  });

  it('stores the object key and no public URL, and never returns a URL from create', async () => {
    const result = await service.create(file, { userId: 42 });

    expect(prisma.fileProcess.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ fileKey: 'uploads/uuid-a.pdf' }),
      }),
    );
    const written = prisma.fileProcess.create.mock.calls[0][0].data;
    expect(written.fileUrl).toBeUndefined();
    expect(result).not.toHaveProperty('fileUrl');
  });

  it('builds the R2 key from a UUID and the extension only, never the filename', async () => {
    const hostile = {
      originalname: '../../../etc/cron.d/evil.pdf',
      buffer: Buffer.from('%PDF-1.7\ncontent'),
      mimetype: 'application/pdf',
    } as Express.Multer.File;

    await service.create(hostile, { userId: 42 });

    const key = r2.uploadFile.mock.calls[0][1] as string;
    expect(key).toMatch(
      /^uploads\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.pdf$/,
    );
    expect(key).not.toContain('..');
    expect(key).not.toContain('etc');
  });

  it('stores a sanitised display name', async () => {
    const hostile = {
      originalname: '../../secret\n.pdf',
      buffer: Buffer.from('%PDF-1.7\ncontent'),
      mimetype: 'application/pdf',
    } as Express.Multer.File;

    await service.create(hostile, { userId: 42 });

    expect(prisma.fileProcess.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ fileName: 'secret.pdf' }),
      }),
    );
  });

  it('refuses a disallowed extension before touching R2', async () => {
    const bad = {
      originalname: 'payload.exe',
      buffer: Buffer.from('%PDF-1.7\ncontent'),
      mimetype: 'application/octet-stream',
    } as Express.Multer.File;

    await expect(service.create(bad, { userId: 42 })).rejects.toThrow(
      BadRequestException,
    );
    expect(r2.uploadFile).not.toHaveBeenCalled();
  });

  it('refuses content that does not match its extension before touching R2', async () => {
    const disguised = {
      originalname: 'invoice.pdf',
      buffer: Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02]), // ELF
      mimetype: 'application/pdf',
    } as Express.Multer.File;

    await expect(service.create(disguised, { userId: 42 })).rejects.toThrow(
      BadRequestException,
    );
    expect(r2.uploadFile).not.toHaveBeenCalled();
    expect(prisma.fileProcess.create).not.toHaveBeenCalled();
  });

  it('rejects a missing file with a 400, not a 500 on file.originalname', async () => {
    // A missing `file` part is a malformed request, not an absent resource. This
    // used to dereference `file.originalname` and surface as a 500 (#3).
    await expect(
      service.create(undefined as unknown as Express.Multer.File, {
        userId: 42,
      }),
    ).rejects.toThrow(BadRequestException);
    expect(r2.uploadFile).not.toHaveBeenCalled();
    expect(prisma.fileProcess.create).not.toHaveBeenCalled();
  });

  it('clamps an absurd page size instead of dumping the table', async () => {
    await service.findMine({ userId: 42 }, 1, 1_000_000);

    expect(prisma.fileProcess.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ take: 100 }),
    );
  });

  // ── Tier 5: hostile filenames, seen from the service ─────────────────────────
  // The parsing rules themselves are covered exhaustively in
  // upload-validation.spec.ts. What only this level can show is that the rules
  // are actually *wired* into create() — and on which side of the R2 PUT.

  describe('hostile originalname', () => {
    const pdf = () => Buffer.from('%PDF-1.7\ncontent');

    const upload = (originalname: string, buffer = pdf()) =>
      service.create({ originalname, buffer } as Express.Multer.File, {
        userId: 42,
      });

    it.each([
      ['traversal', '../../etc/passwd.pdf'],
      ['absolute-looking path', '/etc/cron.d/evil.pdf'],
      ['windows separators', String.raw`..\..\windows\system32\a.pdf`],
      ['a newline that could forge a log line', 'a\nb.pdf'],
      ['a carriage return', 'a\rb.pdf'],
      ['a NUL byte', 'a\u0000b.pdf'],
      ['a bidi override disguising the extension', 'invoice\u202Egnp.pdf'],
      ['300 characters', `${'a'.repeat(296)}.pdf`],
      ['a double extension whose final part is allowed', 'payload.exe.pdf'],
      ['uppercase', 'X.PDF'],
      ['mixed case', 'Report.PdF'],
    ])('accepts %s but never lets it reach the object key', async (_l, name) => {
      await expect(upload(name)).resolves.toMatchObject({ id: 1 });

      const key = r2.uploadFile.mock.calls[0][1] as string;
      // Only a server-generated UUID and the allowlisted extension.
      expect(key).toMatch(
        /^uploads\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.pdf$/,
      );

      const stored = prisma.fileProcess.create.mock.calls[0][0].data
        .fileName as string;
      expect(stored).not.toMatch(/[\\/\u0000-\u001f\u202a-\u202e]/);
      expect(stored.length).toBeLessThanOrEqual(200);
    });

    it.each([
      ['a double extension ending in .exe', 'invoice.pdf.exe'],
      ['no extension at all', 'invoice'],
      ['a trailing dot', 'invoice.'],
      ['svg, which is script-bearing', 'diagram.svg'],
      ['a zip', 'bundle.zip'],
      ['a shell script', 'run.sh'],
      ['an extension smuggled before a NUL', 'invoice.pdf\u0000.exe'],
    ])('refuses %s before spending an R2 PUT', async (_l, name) => {
      await expect(upload(name)).rejects.toThrow(BadRequestException);
      expect(r2.uploadFile).not.toHaveBeenCalled();
      expect(prisma.fileProcess.create).not.toHaveBeenCalled();
    });

    it.each([
      ['ELF', Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02])],
      ['a Windows PE', Buffer.from([0x4d, 0x5a, 0x90, 0x00])],
      ['plain text', Buffer.from('just some text')],
      ['an empty buffer', Buffer.alloc(0)],
      ['a buffer shorter than the signature', Buffer.from([0x25, 0x50])],
      ['%PDF at the wrong offset', Buffer.concat([Buffer.from('AA'), pdf()])],
    ])('refuses %s named .pdf, before the upload', async (_l, buffer) => {
      await expect(upload('invoice.pdf', buffer)).rejects.toThrow(
        BadRequestException,
      );
      expect(r2.uploadFile).not.toHaveBeenCalled();
      expect(prisma.fileProcess.create).not.toHaveBeenCalled();
    });
  });

  /**
   * Tier 5's durability half. Every failure between "accepted" and "queued" must
   * leave either no row or a row a client can see is dead — never one parked in
   * PROCESSING forever, which is indistinguishable from a job still running.
   */
  describe('failure between accept and enqueue', () => {
    let queue: { add: jest.Mock };

    beforeEach(async () => {
      queue = { add: jest.fn().mockResolvedValue({ id: 'job-1' }) };
      const module: TestingModule = await Test.createTestingModule({
        providers: [
          FileProcessService,
          { provide: PrismaService, useValue: prisma },
          { provide: R2Service, useValue: r2 },
          { provide: getQueueToken('file-process'), useValue: queue },
        ],
      }).compile();
      service = module.get(FileProcessService);
    });

    it('writes no row when the R2 upload fails', async () => {
      r2.uploadFile.mockRejectedValue(new Error('R2 unreachable'));

      await expect(service.create(file, { userId: 42 })).rejects.toThrow(
        'R2 unreachable',
      );
      // No row at all — nothing to leave stranded in PROCESSING.
      expect(prisma.fileProcess.create).not.toHaveBeenCalled();
      expect(queue.add).not.toHaveBeenCalled();
    });

    it('marks the row FAILED and returns a retryable error when the enqueue fails', async () => {
      queue.add.mockRejectedValue(new Error('Redis down'));

      await expect(service.create(file, { userId: 42 })).rejects.toThrow(
        ServiceUnavailableException,
      );

      expect(prisma.fileProcess.update).toHaveBeenCalledWith({
        where: { id: 1 },
        data: { status: 'FAILED' },
      });
    });

    it('still surfaces 503 if even the FAILED write cannot land', async () => {
      // The client must not get a 2xx for a job that will never run, and must not
      // get the DB error either — the queue failure is the retryable one.
      queue.add.mockRejectedValue(new Error('Redis down'));
      prisma.fileProcess.update.mockRejectedValue(new Error('DB gone'));

      await expect(service.create(file, { userId: 42 })).rejects.toThrow(
        ServiceUnavailableException,
      );
    });

    it('enqueues the object key and the row id, and nothing else', async () => {
      await service.create(file, { userId: 42 });

      expect(queue.add).toHaveBeenCalledWith(
        'process-file',
        { fileKey: 'uploads/uuid-a.pdf', id: 1 },
        expect.anything(),
      );
    });

    // The job had no retry policy at all, so one transient Redis or R2 blip
    // left a paid-for upload permanently FAILED. Retrying is only safe because
    // the job is idempotent — it writes the printable to a key derived from
    // this row's UUID — so the policy and that property have to stay together.
    it('retries the job rather than failing an upload on one transient blip', async () => {
      await service.create(file, { userId: 42 });

      expect(queue.add).toHaveBeenCalledWith(
        'process-file',
        expect.anything(),
        expect.objectContaining({
          attempts: 3,
          backoff: { type: 'exponential', delay: 2000 },
        }),
      );
    });
  });

  /**
   * #37's per-owner cap. The route throttle (#13) bounds requests per IP; this
   * bounds jobs per identity however many IPs a caller spreads them across.
   */
  describe('upload quota', () => {
    it('counts only the caller’s own uploads in the last 24h', async () => {
      const before = Date.now();
      await service.create(file, { userId: 42 });
      const where = prisma.fileProcess.count.mock.calls[0][0].where;

      expect(where.userId).toBe(42);
      expect(where.anonId).toBeNull();
      const since = (where.createdAt.gte as Date).getTime();
      expect(before - since).toBeGreaterThanOrEqual(24 * 60 * 60 * 1000);
      expect(before - since).toBeLessThan(24 * 60 * 60 * 1000 + 5_000);
    });

    it('scopes the count to a guest’s unclaimed rows', async () => {
      await service.create(file, { anonId: 'anon-abc' });

      const where = prisma.fileProcess.count.mock.calls[0][0].where;
      expect(where.userId).toBeNull();
      expect(where.anonId).toBe('anon-abc');
    });

    it('refuses with 429 once the daily cap is reached, before touching R2', async () => {
      prisma.fileProcess.count.mockResolvedValue(50);

      await expect(service.create(file, { userId: 42 })).rejects.toMatchObject({
        status: 429,
      });
      expect(r2.uploadFile).not.toHaveBeenCalled();
      expect(prisma.fileProcess.create).not.toHaveBeenCalled();
    });

    it('still accepts the upload one below the cap', async () => {
      prisma.fileProcess.count.mockResolvedValue(49);

      await expect(service.create(file, { userId: 42 })).resolves.toMatchObject({
        id: 1,
      });
    });
  });
});

/** Guards docs/hardening-plan.md #2: presigned, owner-or-printer downloads only. */
describe('FileProcessService.getDownloadUrl', () => {
  let service: FileProcessService;
  let prisma: {
    fileProcess: { findUnique: jest.Mock };
    print: { findFirst: jest.Mock };
  };
  let r2: { getSignedDownloadUrl: jest.Mock };

  beforeEach(async () => {
    prisma = {
      fileProcess: { findUnique: jest.fn() },
      print: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    r2 = {
      getSignedDownloadUrl: jest.fn().mockResolvedValue('https://r2/signed?sig=x'),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        FileProcessService,
        { provide: PrismaService, useValue: prisma },
        { provide: R2Service, useValue: r2 },
        { provide: getQueueToken('file-process'), useValue: { add: jest.fn() } },
      ],
    }).compile();

    service = module.get(FileProcessService);
  });

  // Defaults to a pre-`printableKey` PDF row: the authorisation cases below are
  // about who may read a file, not about which object is served, and a legacy
  // PDF is served straight from `fileKey` exactly as it always was. The
  // key-selection cases set `printableKey` explicitly.
  const row = (over: Record<string, unknown> = {}) => ({
    id: 7,
    fileKey: 'uploads/uuid-a.pdf',
    printableKey: null,
    fileUrl: null,
    fileName: 'report.pdf',
    userId: 42,
    anonId: null,
    ...over,
  });

  it('presigns for the owner', async () => {
    prisma.fileProcess.findUnique.mockResolvedValue(row());

    const result = await service.getDownloadUrl(7, { userId: 42 });

    expect(r2.getSignedDownloadUrl).toHaveBeenCalledWith('uploads/uuid-a.pdf');
    expect(result.url).toBe('https://r2/signed?sig=x');
    expect(result.expiresInSeconds).toBe(300);
  });

  it('refuses a signed-in stranger and mints nothing', async () => {
    prisma.fileProcess.findUnique.mockResolvedValue(row());

    await expect(service.getDownloadUrl(7, { userId: 99 })).rejects.toThrow(
      NotFoundException,
    );
    expect(r2.getSignedDownloadUrl).not.toHaveBeenCalled();
  });

  it('refuses a guest whose anonId does not match', async () => {
    prisma.fileProcess.findUnique.mockResolvedValue(
      row({ userId: null, anonId: 'anon-real' }),
    );

    await expect(
      service.getDownloadUrl(7, { anonId: 'anon-guess' }),
    ).rejects.toThrow(NotFoundException);
    expect(r2.getSignedDownloadUrl).not.toHaveBeenCalled();
  });

  it('refuses a guest anonId on a row already claimed by an account', async () => {
    prisma.fileProcess.findUnique.mockResolvedValue(
      row({ userId: 42, anonId: 'anon-real' }),
    );

    await expect(
      service.getDownloadUrl(7, { anonId: 'anon-real' }),
    ).rejects.toThrow(NotFoundException);
  });

  it('allows the printer operating a paid order for the file', async () => {
    prisma.fileProcess.findUnique.mockResolvedValue(row());
    prisma.print.findFirst.mockResolvedValue({ id: 3 });

    const result = await service.getDownloadUrl(7, { userId: 99 });

    expect(result.url).toBe('https://r2/signed?sig=x');
    // The paid-order requirement is part of the authorisation, not a nicety.
    expect(prisma.print.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          fileProcessId: 7,
          printOrder: {
            printer: { connectedUserId: 99 },
            payments: { some: { status: 'SUCCESS' } },
          },
        }),
      }),
    );
  });

  it('404s a missing row identically to an unauthorised one', async () => {
    prisma.fileProcess.findUnique.mockResolvedValue(null);

    await expect(service.getDownloadUrl(7, { userId: 42 })).rejects.toThrow(
      NotFoundException,
    );
  });

  it('does not check printer access for an unauthenticated guest', async () => {
    prisma.fileProcess.findUnique.mockResolvedValue(row());

    await expect(
      service.getDownloadUrl(7, { anonId: 'anon-x' }),
    ).rejects.toThrow(NotFoundException);
    expect(prisma.print.findFirst).not.toHaveBeenCalled();
  });

  it('falls back to the legacy URL only when no key was ever recorded', async () => {
    prisma.fileProcess.findUnique.mockResolvedValue(
      row({ fileKey: null, fileUrl: 'https://cdn.old/uploads/x.pdf' }),
    );

    const result = await service.getDownloadUrl(7, { userId: 42 });

    expect(result).toEqual({
      url: 'https://cdn.old/uploads/x.pdf',
      expiresInSeconds: null,
      legacy: true,
    });
    expect(r2.getSignedDownloadUrl).not.toHaveBeenCalled();
  });

  it('404s a row with neither key nor legacy URL', async () => {
    prisma.fileProcess.findUnique.mockResolvedValue(
      row({ fileKey: null, fileUrl: null }),
    );

    await expect(service.getDownloadUrl(7, { userId: 42 })).rejects.toThrow(
      NotFoundException,
    );
  });

  /**
   * Which object gets served.
   *
   * The print client runs `lp` on whatever it downloads and cannot render
   * anything but PDF. Handing it the original `.docx` does not fail politely:
   * CUPS accepts the job, the filter fails, and under the default
   * ErrorPolicy=stop-printer the queue is disabled with every later order stuck
   * behind it. So the rule is that a non-PDF never leaves this method.
   */
  describe('serves the printable PDF, never the original', () => {
    it('prefers printableKey over fileKey', async () => {
      prisma.fileProcess.findUnique.mockResolvedValue(
        row({
          fileKey: 'uploads/uuid-a.docx',
          printableKey: 'prints/uuid-a.pdf',
          fileName: 'report.docx',
        }),
      );

      const result = await service.getDownloadUrl(7, { userId: 42 });

      expect(r2.getSignedDownloadUrl).toHaveBeenCalledWith(
        'prints/uuid-a.pdf',
        300,
        expect.anything(),
      );
      expect(result.url).toBe('https://r2/signed?sig=x');
    });

    // The signed key is no longer the key the file was uploaded under, so the
    // response headers have to say what it really is — otherwise the customer
    // saves PDF bytes under `report.docx` and nothing opens it.
    it('labels the download as a PDF rather than by the upload name', async () => {
      prisma.fileProcess.findUnique.mockResolvedValue(
        row({
          fileKey: 'uploads/uuid-a.docx',
          printableKey: 'prints/uuid-a.pdf',
          fileName: 'Q3 report.docx',
        }),
      );

      await service.getDownloadUrl(7, { userId: 42 });

      expect(r2.getSignedDownloadUrl).toHaveBeenCalledWith(
        'prints/uuid-a.pdf',
        300,
        { contentType: 'application/pdf', filename: 'Q3 report.pdf' },
      );
    });

    it('still serves a legacy PDF row straight from fileKey', async () => {
      prisma.fileProcess.findUnique.mockResolvedValue(
        row({ fileKey: 'uploads/uuid-a.pdf', printableKey: null }),
      );

      const result = await service.getDownloadUrl(7, { userId: 42 });

      expect(r2.getSignedDownloadUrl).toHaveBeenCalledWith('uploads/uuid-a.pdf');
      expect(result.expiresInSeconds).toBe(300);
    });

    // There is deliberately no backfill, so these rows exist and must stop
    // here. 409 rather than 404 because the request is well-formed and
    // authorised — it is the row's state that cannot satisfy it — and because
    // 404 is already the "not yours" mask, which support needs to keep
    // distinguishable in the field.
    it.each(['.docx', '.jpg', '.xlsx', '.png'])(
      'refuses a legacy %s row instead of serving something unprintable',
      async (ext) => {
        prisma.fileProcess.findUnique.mockResolvedValue(
          row({ fileKey: `uploads/uuid-a${ext}`, printableKey: null }),
        );

        await expect(service.getDownloadUrl(7, { userId: 42 })).rejects.toThrow(
          ConflictException,
        );
        expect(r2.getSignedDownloadUrl).not.toHaveBeenCalled();
      },
    );

    it('names the refusal so the client can fail the order rather than retry', async () => {
      prisma.fileProcess.findUnique.mockResolvedValue(
        row({ fileKey: 'uploads/uuid-a.docx', printableKey: null }),
      );

      await expect(
        service.getDownloadUrl(7, { userId: 42 }),
      ).rejects.toMatchObject({
        response: { error: 'UNPRINTABLE_LEGACY_FILE' },
      });
    });

    // Would otherwise be the door the 409 was meant to close.
    it('applies the same rule to the legacy fileUrl path', async () => {
      prisma.fileProcess.findUnique.mockResolvedValue(
        row({
          fileKey: null,
          printableKey: null,
          fileUrl: 'https://cdn.old/uploads/x.docx',
        }),
      );

      await expect(service.getDownloadUrl(7, { userId: 42 })).rejects.toThrow(
        ConflictException,
      );
    });

    // Authorisation still runs first: an unprintable row must not become an
    // oracle telling a stranger the file exists.
    it('refuses a stranger before it ever considers printability', async () => {
      prisma.fileProcess.findUnique.mockResolvedValue(
        row({ fileKey: 'uploads/uuid-a.docx', printableKey: null }),
      );

      await expect(service.getDownloadUrl(7, { userId: 99 })).rejects.toThrow(
        NotFoundException,
      );
    });
  });
});
