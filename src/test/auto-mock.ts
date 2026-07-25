import type { InjectionToken } from '@nestjs/common';

/**
 * Auto-mocker for `Test.createTestingModule(...).useMocker(autoMock)`.
 *
 * The Nest CLI scaffolds every `*.spec.ts` with only the subject under test in
 * `providers`, so the moment a service gains a constructor dependency the
 * scaffold fails with "Nest can't resolve dependencies of X". Rather than
 * hand-writing a mock object per dependency in every spec, this returns a
 * lazily-populated stub whose every property is a `jest.fn()`.
 *
 * It mocks *dependencies* only — Nest still instantiates the real subject, so
 * "should be defined" keeps its (modest) meaning: the class constructs.
 */
export const autoMock = (_token?: InjectionToken) => {
  const fns = new Map<string | symbol, jest.Mock>();

  return new Proxy(
    {},
    {
      get: (_target, prop) => {
        // Never look thenable — otherwise `await`ing the mock hangs, and Nest
        // internals probe for `then` when resolving async providers.
        if (prop === 'then') return undefined;
        if (!fns.has(prop)) fns.set(prop, jest.fn());
        return fns.get(prop);
      },
    },
  );
};
