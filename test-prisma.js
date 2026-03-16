const { PrismaClient } = require('@prisma/client');
try {
  const prisma = new PrismaClient();
  console.log("Prisma instance created successfully", !!prisma);
} catch (e) {
  console.error("Failed to create Prisma instance:", e);
}
