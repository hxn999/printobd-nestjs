/**
 * Who is asking, for resources that can be owned either by an account or by a
 * guest session.
 *
 * `userId` is only ever populated from a verified JWT; `anonId` only from the
 * guest-session source that `@Owner()` reads. Neither may come from a request
 * body — that was the bug behind the ownership-spoofing findings in
 * docs/hardening-plan.md (#1, #7).
 */
export type OwnerContext = {
  userId?: number | null;
  anonId?: string | null;
};

/** True when the caller presented no usable identity at all. */
export function isAnonymousUnidentified(owner: OwnerContext): boolean {
  return !owner.userId && !owner.anonId;
}
