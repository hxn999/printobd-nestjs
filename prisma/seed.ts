import { PrismaClient } from "src/generated/prisma/client"
import { PrismaPg } from "@prisma/adapter-pg"

const adapter = new PrismaPg({
  connectionString: process.env.DATABASE_URL,
})
const prisma = new PrismaClient({ adapter })

async function main() {
  console.log("Seeding database...")

  // `skipDuplicates` keeps the seed idempotent — `code` is unique, so without it
  // a second `prisma db seed` (or a redeploy that reseeds) fails on P2002.
  await prisma.permission.createMany({
    skipDuplicates: true,
    data: [
  { "code": "PRINTING_POINT_READ", "description": "Read printing points", "module": "Printing Point" },
  { "code": "PRINTING_POINT_WRITE", "description": "Write printing points", "module": "Printing Point" },
  { "code": "PRINTING_POINT_READ_WRITE", "description": "Read and write printing points", "module": "Printing Point" },

  { "code": "PRINTER_READ", "description": "Read printers", "module": "Printer" },
  { "code": "PRINTER_WRITE", "description": "Write printers", "module": "Printer" },
  { "code": "PRINTER_READ_WRITE", "description": "Read and write printers", "module": "Printer" },

  { "code": "VARSITY_READ", "description": "Read varsity", "module": "Varsity" },
  { "code": "VARSITY_WRITE", "description": "Write varsity", "module": "Varsity" },
  { "code": "VARSITY_READ_WRITE", "description": "Read and write varsity", "module": "Varsity" },

  { "code": "PAYMENT_READ", "description": "Read payments", "module": "Payment" },
  { "code": "PAYMENT_WRITE", "description": "Write payments", "module": "Payment" },
  { "code": "PAYMENT_READ_WRITE", "description": "Read and write payments", "module": "Payment" },

  { "code": "USER_READ", "description": "Read users", "module": "User" },
  { "code": "USER_WRITE", "description": "Write users", "module": "User" },
  { "code": "USER_READ_WRITE", "description": "Read and write users", "module": "User" },

  { "code": "PRINT_ORDER_READ", "description": "Read print orders", "module": "Print Order" },
  { "code": "PRINT_ORDER_WRITE", "description": "Write print orders", "module": "Print Order" },
  { "code": "PRINT_ORDER_READ_WRITE", "description": "Read and write print orders", "module": "Print Order" },

  { "code": "PRINT_READ", "description": "Read prints", "module": "Print" },
  { "code": "PRINT_WRITE", "description": "Write prints", "module": "Print" },
  { "code": "PRINT_READ_WRITE", "description": "Read and write prints", "module": "Print" },

  { "code": "ROLE_READ", "description": "Read roles", "module": "Role" },
  { "code": "ROLE_WRITE", "description": "Write roles", "module": "Role" },
  { "code": "ROLE_READ_WRITE", "description": "Read and write roles", "module": "Role" },

  // Originally PR_R/PR_W, the same codes PrinterController used — anyone granted
  // printer management could also manage permissions (hardening-plan #21).
  { "code": "PERMISSION_READ", "description": "Read permissions", "module": "Permission" },
  { "code": "PERMISSION_WRITE", "description": "Write permissions", "module": "Permission" },
  { "code": "PERMISSION_READ_WRITE", "description": "Read and write permissions", "module": "Permission" },

  // Cross-tenant access to uploaded documents. Grant sparingly: FILE_PROCESS_READ is the
  // whole corpus of customer files, not one user's.
  { "code": "FILE_PROCESS_READ", "description": "Read all file processes (cross-tenant)", "module": "File Process" },
  { "code": "FILE_PROCESS_WRITE", "description": "Write all file processes (cross-tenant)", "module": "File Process" },
  { "code": "FILE_PROCESS_READ_WRITE", "description": "Read and write all file processes (cross-tenant)", "module": "File Process" },

  // Fleet software distribution. RELEASE_WRITE promotes a registered build to a
  // channel — i.e. it decides which code the unattended machines run next, so it
  // is closer to deploy access than to a data permission. CI registers releases
  // with its own bearer token and deliberately cannot hold this.
  { "code": "RELEASE_READ", "description": "Read device releases and fleet inventory", "module": "Release" },
  { "code": "RELEASE_WRITE", "description": "Promote releases to a channel or rollout percentage", "module": "Release" },
  { "code": "RELEASE_READ_WRITE", "description": "Read and promote device releases", "module": "Release" }
],
  })

  // Fleet-wide update controls, exactly one row. `update: {}` is what keeps the
  // seed idempotent here: a redeploy must never reset a kill switch someone
  // turned on during an incident.
  await prisma.fleetControl.upsert({
    where: { id: 1 },
    update: {},
    create: { id: 1 },
  })

  // Super Admin holds every permission that exists, seeded or added later —
  // re-run this seed after adding new permissions to keep it in sync.
  const superAdminRole = await prisma.role.upsert({
    where: { name: "Super Admin" },
    update: {},
    create: {
      name: "Super Admin",
      code: "SUPER_ADMIN",
      description: "Full access to every permission in the system",
    },
  })

  const allPermissions = await prisma.permission.findMany({ select: { id: true } })

  await prisma.rolePermission.createMany({
    skipDuplicates: true,
    data: allPermissions.map((permission) => ({
      roleId: superAdminRole.name,
      permissionId: permission.id,
    })),
  })
}

main()
  .catch((e) => {
    console.error(e)
    process.exit(1)
  })
  .finally(async () => {
    await prisma.$disconnect()
  })