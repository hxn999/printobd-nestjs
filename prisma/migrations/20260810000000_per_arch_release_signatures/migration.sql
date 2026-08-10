-- Per-architecture release signatures.
--
-- The release-wide signature this replaces could never be verified by any
-- device. CI signed one string covering all four architectures; a device is
-- served a manifest holding only its own architecture's two artifacts and
-- rebuilds the signed string from those, so it produced a shorter, different
-- payload and ed25519 verification failed on every machine for every release.
-- It went unnoticed because PRINTO_REQUIRE_SIGNATURE defaults to 0 on the
-- device, which downgrades the failure to a warning and installs the binaries
-- anyway.
--
-- Purely additive, per the expand-only rule in prisma/MIGRATIONS.md: one new
-- table, nothing altered or dropped. Release.sigAlg/sigKeyId/sigValue stay
-- exactly where they are and keep serving the releases already registered
-- against them -- those signatures are unverifiable, but they always were, and
-- removing them would change what an old device is served rather than fixing
-- anything. An older application image keeps running unchanged against this.

-- CreateTable
CREATE TABLE "ReleaseSignature" (
    "id" SERIAL NOT NULL,
    "releaseVersion" TEXT NOT NULL,
    "arch" TEXT NOT NULL,
    "alg" TEXT NOT NULL,
    "keyId" TEXT NOT NULL,
    "value" TEXT NOT NULL,

    CONSTRAINT "ReleaseSignature_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ReleaseSignature_releaseVersion_arch_key" ON "ReleaseSignature"("releaseVersion", "arch");

-- AddForeignKey
ALTER TABLE "ReleaseSignature" ADD CONSTRAINT "ReleaseSignature_releaseVersion_fkey" FOREIGN KEY ("releaseVersion") REFERENCES "Release"("version") ON DELETE CASCADE ON UPDATE CASCADE;
