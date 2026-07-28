-- #26: track failed logins server-side so repeated bad passwords can lock
-- the account instead of being retried forever. Additive/nullable-with-default,
-- so the previous image keeps running against this shape.
ALTER TABLE "User" ADD COLUMN "failedLoginAttempts" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "User" ADD COLUMN "lockedUntil" TIMESTAMP(3);
