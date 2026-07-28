import { ExecutionContext } from '@nestjs/common';
import { ROUTE_ARGS_METADATA } from '@nestjs/common/constants';
import { Owner } from './owner.decorator';
import { OwnerContext } from '../owner-context';
import { generateAnonId, GUEST_SESSION_COOKIE } from '../guest-session';

/**
 * `@Owner()` is the single place an identity enters the system, so it is the
 * single place docs/hardening-plan.md #7 can regress. These assertions are on
 * the decorator's factory directly.
 */
describe('@Owner()', () => {
  // Nest stores a param decorator's factory in route metadata when it is
  // applied; this is the only way to reach it without booting a request.
  class Probe {
    handler(@Owner() _owner: OwnerContext) {}
  }

  const args = Reflect.getMetadata(ROUTE_ARGS_METADATA, Probe, 'handler');
  const factory: (data: unknown, ctx: ExecutionContext) => OwnerContext =
    args[Object.keys(args)[0]].factory;

  const resolve = (request: any): OwnerContext =>
    factory(null, {
      switchToHttp: () => ({ getRequest: () => request }),
    } as unknown as ExecutionContext);

  const anonId = generateAnonId();

  it('takes userId from the guard-verified request.user', () => {
    expect(resolve({ user: { id: 7 }, cookies: {} }).userId).toBe(7);
  });

  it('takes anonId from the httpOnly cookie', () => {
    expect(
      resolve({ cookies: { [GUEST_SESSION_COOKIE]: anonId } }).anonId,
    ).toBe(anonId);
  });

  it('ignores ?anonId= — a URL is not a credential', () => {
    // This query fallback *was* the vulnerability: anyone could list another
    // guest's orders by putting their id in the URL.
    const owner = resolve({ cookies: {}, query: { anonId } });

    expect(owner.anonId).toBeNull();
  });

  it('ignores a cookie that is not in the server-issued shape', () => {
    expect(
      resolve({ cookies: { [GUEST_SESSION_COOKIE]: 'guest-123' } }).anonId,
    ).toBeNull();
  });

  it('never consults the request body', () => {
    const owner = resolve({
      cookies: {},
      body: { userId: 999, anonId },
    });

    expect(owner.userId).toBeNull();
    expect(owner.anonId).toBeNull();
  });

  it('yields no identity at all when nothing is presented', () => {
    expect(resolve({ cookies: {} })).toEqual({ userId: null, anonId: null });
  });
});
