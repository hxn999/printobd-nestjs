-- Google Sign-In. `googleId` is Google's stable `sub` claim from the
-- verified ID token (auth.service.ts#googleLogin) — unique per Google
-- account and never reused, unlike email. Both columns are additive and
-- nullable, so the previous image keeps running against this shape.
ALTER TABLE "User" ADD COLUMN "googleId" TEXT;
ALTER TABLE "User" ADD COLUMN "avatarUrl" TEXT;

CREATE UNIQUE INDEX "User_googleId_key" ON "User"("googleId");
