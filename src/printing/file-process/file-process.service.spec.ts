import { Test, TestingModule } from '@nestjs/testing';
import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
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
    print: { findFirst: jest.Mock };
  };
  let r2: { uploadFile: jest.Mock; getSignedDownloadUrl: jest.Mock };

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
      print: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    r2 = {
      uploadFile: jest.fn().mockResolvedValue('uploads/uuid-a.pdf'),
      getSignedDownloadUrl: jest.fn().mockResolvedValue('https://r2/signed?sig=x'),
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

  it('rejects a missing file instead of throwing on file.originalname', async () => {
    await expect(
      service.create(undefined as unknown as Express.Multer.File, {
        userId: 42,
      }),
    ).rejects.toThrow(NotFoundException);
  });

  it('clamps an absurd page size instead of dumping the table', async () => {
    await service.findMine({ userId: 42 }, 1, 1_000_000);

    expect(prisma.fileProcess.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ take: 100 }),
    );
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

  const row = (over: Record<string, unknown> = {}) => ({
    id: 7,
    fileKey: 'uploads/uuid-a.pdf',
    fileUrl: null,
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

});
