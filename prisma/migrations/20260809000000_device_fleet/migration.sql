-- Device fleet: inventory, log ingestion, release registry, update telemetry
-- and live print progress. Backs the print-client repo's two Go binaries.
--
-- Purely additive: every statement below is CREATE TABLE / CREATE INDEX /
-- ADD FOREIGN KEY. No existing table is altered and no column is dropped or
-- renamed, so this satisfies the expand-only rule in prisma/MIGRATIONS.md and
-- an older application image keeps running unchanged against it.
--
-- No enum is added or extended on purpose. The device-reported vocabularies
-- (log level, client state, update result) are strings so that a value from a
-- newer Go binary lands in a row for someone to read rather than failing the
-- insert -- and so shipping a device release never needs the two-migration
-- enum dance.

-- CreateTable
CREATE TABLE "Device" (
    "id" SERIAL NOT NULL,
    "printerId" INTEGER NOT NULL,
    "deviceId" TEXT NOT NULL,
    "arch" TEXT,
    "channel" TEXT NOT NULL DEFAULT 'stable',
    "clientVersion" TEXT,
-- CreateTable
CREATE TABLE "Device" (
    "id" SERIAL NOT NULL,
    "printerId" INTEGER NOT NULL,
    "deviceId" TEXT NOT NULL,
    "arch" TEXT,
    "channel" TEXT NOT NULL DEFAULT 'stable',
    "clientVersion" TEXT,
    "updaterVersion" TEXT,
    "clientState" TEXT,
    "activeOrderId" INTEGER,
    "installedVersions" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "pendingConfirm" BOOLEAN NOT NULL DEFAULT false,
    "pinnedVersion" TEXT,
    "pinReason" TEXT,
    "held" BOOLEAN NOT NULL DEFAULT false,
    "uptimeS" INTEGER,
    "diskFreeBytes" BIGINT,
    "lastCheckInAt" TIMESTAMP(3),
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Device_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DeviceLogEvent" (
    "id" BIGSERIAL NOT NULL,
    "deviceRowId" INTEGER NOT NULL,
    "source" TEXT NOT NULL,
    "seq" BIGINT NOT NULL,
    "tsMs" BIGINT NOT NULL,
    "level" TEXT NOT NULL,
    "component" TEXT NOT NULL,
    "event" TEXT,
    "orderId" INTEGER,
    "message" VARCHAR(200) NOT NULL,
    "version" TEXT,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DeviceLogEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DeviceLogGap" (
    "id" SERIAL NOT NULL,
    "deviceRowId" INTEGER NOT NULL,
    "source" TEXT NOT NULL,
    "dropped" BIGINT NOT NULL,
    "seqLow" BIGINT,
    "seqHigh" BIGINT,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DeviceLogGap_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Release" (
    "version" TEXT NOT NULL,
    "gitSha" TEXT NOT NULL,
    "channel" TEXT NOT NULL DEFAULT 'none',
    "rolloutPercent" INTEGER NOT NULL DEFAULT 0,
    "deviceAllowlist" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "sigAlg" TEXT,
    "sigKeyId" TEXT,
    "sigValue" TEXT,
    "releasedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Release_pkey" PRIMARY KEY ("version")
);

-- CreateTable
CREATE TABLE "ReleaseArtifact" (
    "id" SERIAL NOT NULL,
    "releaseVersion" TEXT NOT NULL,
    "component" TEXT NOT NULL,
    "arch" TEXT NOT NULL,
    "sha256" TEXT NOT NULL,
    "size" BIGINT NOT NULL,
    "storageKey" TEXT NOT NULL,

    CONSTRAINT "ReleaseArtifact_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DeviceUpdateResult" (
    "id" SERIAL NOT NULL,
    "deviceRowId" INTEGER NOT NULL,
    "attemptId" TEXT NOT NULL,
    "component" TEXT NOT NULL,
    "fromVersion" TEXT NOT NULL,
    "toVersion" TEXT NOT NULL,
    "result" TEXT NOT NULL,
    "detail" VARCHAR(500),
    "logTail" TEXT,
    "startedAt" TIMESTAMP(3) NOT NULL,
    "finishedAt" TIMESTAMP(3) NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DeviceUpdateResult_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FleetControl" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "killSwitch" BOOLEAN NOT NULL DEFAULT false,
    "minSupportedClient" TEXT,
    "checkIntervalS" INTEGER NOT NULL DEFAULT 900,
    "rollbackTo" TEXT,
    "windowTz" TEXT,
    "windowStart" TEXT,
    "windowEnd" TEXT,
    "windowRequireIdle" BOOLEAN NOT NULL DEFAULT true,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FleetControl_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PrintOrderProgress" (
    "printOrderId" INTEGER NOT NULL,
    "deviceRowId" INTEGER,
    "state" TEXT NOT NULL,
    "attentionReason" TEXT,
    "chunksDone" INTEGER NOT NULL DEFAULT 0,
    "chunksTotal" INTEGER NOT NULL DEFAULT 0,
    "sheetsDone" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PrintOrderProgress_pkey" PRIMARY KEY ("printOrderId")
);

-- CreateIndex
CREATE INDEX "Device_lastCheckInAt_idx" ON "Device"("lastCheckInAt");

-- CreateIndex
CREATE INDEX "Device_pinnedVersion_idx" ON "Device"("pinnedVersion");

-- CreateIndex
CREATE UNIQUE INDEX "Device_printerId_deviceId_key" ON "Device"("printerId", "deviceId");

-- CreateIndex
CREATE INDEX "DeviceLogEvent_deviceRowId_receivedAt_idx" ON "DeviceLogEvent"("deviceRowId", "receivedAt");

-- CreateIndex
CREATE INDEX "DeviceLogEvent_level_receivedAt_idx" ON "DeviceLogEvent"("level", "receivedAt");

-- CreateIndex
CREATE UNIQUE INDEX "DeviceLogEvent_deviceRowId_source_seq_key" ON "DeviceLogEvent"("deviceRowId", "source", "seq");

-- CreateIndex
CREATE INDEX "DeviceLogGap_deviceRowId_at_idx" ON "DeviceLogGap"("deviceRowId", "at");

-- CreateIndex
CREATE INDEX "Release_channel_idx" ON "Release"("channel");

-- CreateIndex
CREATE UNIQUE INDEX "ReleaseArtifact_releaseVersion_component_arch_key" ON "ReleaseArtifact"("releaseVersion", "component", "arch");

-- CreateIndex
CREATE INDEX "DeviceUpdateResult_result_receivedAt_idx" ON "DeviceUpdateResult"("result", "receivedAt");

-- CreateIndex
CREATE UNIQUE INDEX "DeviceUpdateResult_deviceRowId_attemptId_component_key" ON "DeviceUpdateResult"("deviceRowId", "attemptId", "component");

-- CreateIndex
CREATE INDEX "PrintOrderProgress_state_idx" ON "PrintOrderProgress"("state");

-- AddForeignKey
ALTER TABLE "Device" ADD CONSTRAINT "Device_printerId_fkey" FOREIGN KEY ("printerId") REFERENCES "Printer"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DeviceLogEvent" ADD CONSTRAINT "DeviceLogEvent_deviceRowId_fkey" FOREIGN KEY ("deviceRowId") REFERENCES "Device"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DeviceLogGap" ADD CONSTRAINT "DeviceLogGap_deviceRowId_fkey" FOREIGN KEY ("deviceRowId") REFERENCES "Device"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReleaseArtifact" ADD CONSTRAINT "ReleaseArtifact_releaseVersion_fkey" FOREIGN KEY ("releaseVersion") REFERENCES "Release"("version") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DeviceUpdateResult" ADD CONSTRAINT "DeviceUpdateResult_deviceRowId_fkey" FOREIGN KEY ("deviceRowId") REFERENCES "Device"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PrintOrderProgress" ADD CONSTRAINT "PrintOrderProgress_printOrderId_fkey" FOREIGN KEY ("printOrderId") REFERENCES "PrintOrder"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PrintOrderProgress" ADD CONSTRAINT "PrintOrderProgress_deviceRowId_fkey" FOREIGN KEY ("deviceRowId") REFERENCES "Device"("id") ON DELETE SET NULL ON UPDATE CASCADE;
