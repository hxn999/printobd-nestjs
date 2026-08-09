import { createHash } from 'crypto';
import { InstallerScriptService } from './installer-script.service';
import { INSTALLER_CACHE_TTL_MS } from './installer.constants';
import * as r2 from '../r2/r2.client';

jest.mock('../r2/r2.client', () => ({ getR2ObjectBuffer: jest.fn() }));

const getR2ObjectBuffer = r2.getR2ObjectBuffer as jest.MockedFunction<
  typeof r2.getR2ObjectBuffer
>;

const digestOf = (s: string) => createHash('sha256').update(s).digest('hex');

describe('InstallerScriptService', () => {
  let service: InstallerScriptService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new InstallerScriptService();
  });

  it('serves the bucket bytes with a digest computed from them', async () => {
    getR2ObjectBuffer.mockResolvedValue(Buffer.from('#!/bin/sh\n'));

    const script = await service.get();

    expect(script.body.toString()).toBe('#!/bin/sh\n');
    // Computed here rather than read from the .sha256 sidecar CI also uploads:
    // two sources for one fact can disagree, and the bytes are the fact.
    expect(script.sha256).toBe(digestOf('#!/bin/sh\n'));
    expect(getR2ObjectBuffer).toHaveBeenCalledWith('installer/installer.sh');
  });

  it('serves from cache until the TTL lapses', async () => {
    getR2ObjectBuffer.mockResolvedValue(Buffer.from('v1'));
    const t0 = 1_000_000;

    await service.get(t0);
    await service.get(t0 + INSTALLER_CACHE_TTL_MS - 1);
    expect(getR2ObjectBuffer).toHaveBeenCalledTimes(1);

    getR2ObjectBuffer.mockResolvedValue(Buffer.from('v2'));
    const refreshed = await service.get(t0 + INSTALLER_CACHE_TTL_MS);

    expect(getR2ObjectBuffer).toHaveBeenCalledTimes(2);
    expect(refreshed.body.toString()).toBe('v2');
  });

  it('shares one in-flight fetch between concurrent callers', async () => {
    let release!: (buf: Buffer) => void;
    getR2ObjectBuffer.mockReturnValue(
      new Promise<Buffer>((resolve) => {
        release = resolve;
      }),
    );

    const both = Promise.all([service.get(), service.get()]);
    release(Buffer.from('#!/bin/sh\n'));
    const [a, b] = await both;

    // A TTL lapse under load must not become a stampede on the bucket.
    expect(getR2ObjectBuffer).toHaveBeenCalledTimes(1);
    expect(a).toBe(b);
  });

  /**
   * A bucket blip should degrade to a slightly stale installer, not to no
   * installs at all — a shop setting up a machine is the worst possible audience
   * for "try again later".
   */
  it('keeps serving the last good copy when a refresh fails', async () => {
    getR2ObjectBuffer.mockResolvedValue(Buffer.from('good'));
    const t0 = 1_000_000;
    await service.get(t0);

    getR2ObjectBuffer.mockRejectedValue(new Error('r2 unreachable'));
    const stale = await service.get(t0 + INSTALLER_CACHE_TTL_MS);

    expect(stale.body.toString()).toBe('good');
  });

  it('retries on the next request rather than waiting out another TTL', async () => {
    getR2ObjectBuffer.mockResolvedValue(Buffer.from('good'));
    const t0 = 1_000_000;
    await service.get(t0);

    getR2ObjectBuffer.mockRejectedValue(new Error('r2 unreachable'));
    await service.get(t0 + INSTALLER_CACHE_TTL_MS);

    getR2ObjectBuffer.mockResolvedValue(Buffer.from('fixed'));
    const next = await service.get(t0 + INSTALLER_CACHE_TTL_MS + 1);

    expect(next.body.toString()).toBe('fixed');
  });

  it('propagates the failure when there has never been a good copy', async () => {
    getR2ObjectBuffer.mockRejectedValue(new Error('r2 unreachable'));

    await expect(service.get()).rejects.toThrow('r2 unreachable');
  });

  it('starts the app even when the bucket is unreachable at boot', async () => {
    getR2ObjectBuffer.mockRejectedValue(new Error('r2 unreachable'));

    // The API must still serve orders when R2 is down; only installs suffer.
    await expect(service.onModuleInit()).resolves.toBeUndefined();
  });
});
