/*
  Warnings:

  - You are about to drop the column `name` on the `User` table. All the data in the column will be lost.
  - Added the required column `fullName` to the `User` table without a default value. This is not possible if the table is not empty.
  - Added the required column `password` to the `User` table without a default value. This is not possible if the table is not empty.
  - Added the required column `updatedAt` to the `User` table without a default value. This is not possible if the table is not empty.

*/
-- CreateEnum
CREATE TYPE "PrintOrderStatus" AS ENUM ('RECEIVED', 'PRINTED', 'SENT');

-- CreateEnum
CREATE TYPE "PrintSides" AS ENUM ('SINGLE_SIDED', 'DOUBLE_SIDED');

-- CreateEnum
CREATE TYPE "PrintColor" AS ENUM ('B_W', 'COLOR');

-- CreateEnum
CREATE TYPE "PrintPages" AS ENUM ('ALL', 'CUSTOM');

-- CreateEnum
CREATE TYPE "PaymentStatus" AS ENUM ('INITIATED', 'PENDING', 'SUCCESS', 'FAILED', 'CANCELLED', 'INVALID', 'REFUNDED');

-- CreateEnum
CREATE TYPE "PaymentKind" AS ENUM ('ONE_TIME', 'SUBSCRIPTION');

-- AlterTable
ALTER TABLE "User" DROP COLUMN "name",
ADD COLUMN     "fullName" TEXT NOT NULL,
ADD COLUMN     "isActive" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "password" TEXT NOT NULL,
ADD COLUMN     "updatedAt" TIMESTAMP(3) NOT NULL;

-- CreateTable
CREATE TABLE "Role" (
    "name" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "description" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Role_pkey" PRIMARY KEY ("name")
);

-- CreateTable
CREATE TABLE "Permission" (
    "id" SERIAL NOT NULL,
    "code" TEXT NOT NULL,
    "module" TEXT NOT NULL,
    "description" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Permission_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "UserRole" (
    "userId" INTEGER NOT NULL,
    "roleId" TEXT NOT NULL,

    CONSTRAINT "UserRole_pkey" PRIMARY KEY ("userId","roleId")
);

-- CreateTable
CREATE TABLE "RolePermission" (
    "roleId" TEXT NOT NULL,
    "permissionId" INTEGER NOT NULL,

    CONSTRAINT "RolePermission_pkey" PRIMARY KEY ("roleId","permissionId")
);

-- CreateTable
CREATE TABLE "Varsity" (
    "id" SERIAL NOT NULL,
    "name" TEXT NOT NULL,

    CONSTRAINT "Varsity_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PrintingPoint" (
    "id" SERIAL NOT NULL,
    "varsityId" INTEGER NOT NULL,
    "name" TEXT NOT NULL,

    CONSTRAINT "PrintingPoint_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Printer" (
    "id" SERIAL NOT NULL,
    "printingPointId" INTEGER NOT NULL,
    "name" TEXT NOT NULL,
    "connectedUserId" INTEGER,

    CONSTRAINT "Printer_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PrintOrder" (
    "id" SERIAL NOT NULL,
    "userId" INTEGER,
    "anonId" TEXT,
    "printerId" INTEGER NOT NULL,
    "name" TEXT NOT NULL,
    "status" "PrintOrderStatus" NOT NULL DEFAULT 'RECEIVED',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PrintOrder_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Print" (
    "id" SERIAL NOT NULL,
    "printOrderId" INTEGER NOT NULL,
    "name" TEXT NOT NULL,
    "fileUrl" TEXT NOT NULL,
    "copies" INTEGER NOT NULL DEFAULT 1,
    "sides" "PrintSides" NOT NULL DEFAULT 'SINGLE_SIDED',
    "printColor" "PrintColor" NOT NULL DEFAULT 'B_W',
    "printPages" "PrintPages" NOT NULL DEFAULT 'ALL',
    "pageRange" TEXT,
    "pagesPerSlide" INTEGER NOT NULL DEFAULT 1,
    "totalPages" INTEGER NOT NULL DEFAULT 0,
    "remainingPrintingOptions" INTEGER,
    "cost" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "Print_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "payment_transaction" (
    "id" SERIAL NOT NULL,
    "userId" INTEGER,
    "printOrderId" INTEGER,
    "kind" "PaymentKind" NOT NULL,
    "gateway" TEXT NOT NULL DEFAULT 'SSLCOMMERZ',
    "amount" DECIMAL(12,2) NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'BDT',
    "tran_id" TEXT NOT NULL,
    "sessionkey" TEXT,
    "gateway_page_url" TEXT,
    "status" "PaymentStatus" NOT NULL DEFAULT 'INITIATED',
    "val_id" TEXT,
    "bank_tran_id" TEXT,
    "cardType" TEXT,
    "store_amount" TEXT,
    "verify_sign" TEXT,
    "verify_sign_sha2" TEXT,
    "risk_level" TEXT,
    "risk_title" TEXT,
    "init_response" JSONB,
    "callback_payload" JSONB,
    "validation_response" JSONB,
    "meta" JSONB NOT NULL DEFAULT '{}',
    "paid_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "payment_transaction_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Role_name_key" ON "Role"("name");

-- CreateIndex
CREATE UNIQUE INDEX "Role_code_key" ON "Role"("code");

-- CreateIndex
CREATE UNIQUE INDEX "Permission_code_key" ON "Permission"("code");

-- CreateIndex
CREATE UNIQUE INDEX "Printer_printingPointId_key" ON "Printer"("printingPointId");

-- CreateIndex
CREATE UNIQUE INDEX "Printer_connectedUserId_key" ON "Printer"("connectedUserId");

-- CreateIndex
CREATE UNIQUE INDEX "payment_transaction_tran_id_key" ON "payment_transaction"("tran_id");

-- CreateIndex
CREATE INDEX "payment_transaction_userId_idx" ON "payment_transaction"("userId");

-- CreateIndex
CREATE INDEX "payment_transaction_printOrderId_idx" ON "payment_transaction"("printOrderId");

-- AddForeignKey
ALTER TABLE "UserRole" ADD CONSTRAINT "UserRole_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UserRole" ADD CONSTRAINT "UserRole_roleId_fkey" FOREIGN KEY ("roleId") REFERENCES "Role"("name") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RolePermission" ADD CONSTRAINT "RolePermission_roleId_fkey" FOREIGN KEY ("roleId") REFERENCES "Role"("name") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RolePermission" ADD CONSTRAINT "RolePermission_permissionId_fkey" FOREIGN KEY ("permissionId") REFERENCES "Permission"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PrintingPoint" ADD CONSTRAINT "PrintingPoint_varsityId_fkey" FOREIGN KEY ("varsityId") REFERENCES "Varsity"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Printer" ADD CONSTRAINT "Printer_printingPointId_fkey" FOREIGN KEY ("printingPointId") REFERENCES "PrintingPoint"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Printer" ADD CONSTRAINT "Printer_connectedUserId_fkey" FOREIGN KEY ("connectedUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PrintOrder" ADD CONSTRAINT "PrintOrder_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PrintOrder" ADD CONSTRAINT "PrintOrder_printerId_fkey" FOREIGN KEY ("printerId") REFERENCES "Printer"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Print" ADD CONSTRAINT "Print_printOrderId_fkey" FOREIGN KEY ("printOrderId") REFERENCES "PrintOrder"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payment_transaction" ADD CONSTRAINT "payment_transaction_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payment_transaction" ADD CONSTRAINT "payment_transaction_printOrderId_fkey" FOREIGN KEY ("printOrderId") REFERENCES "PrintOrder"("id") ON DELETE SET NULL ON UPDATE CASCADE;
