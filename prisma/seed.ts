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
  { "code": "PP_R", "description": "Read printing points", "module": "Printing Point" },
  { "code": "PP_W", "description": "Write printing points", "module": "Printing Point" },
  { "code": "PP_RW", "description": "Read and write printing points", "module": "Printing Point" },

  { "code": "PR_R", "description": "Read printers", "module": "Printer" },
  { "code": "PR_W", "description": "Write printers", "module": "Printer" },
  { "code": "PR_RW", "description": "Read and write printers", "module": "Printer" },

  { "code": "VS_R", "description": "Read varsity", "module": "Varsity" },
  { "code": "VS_W", "description": "Write varsity", "module": "Varsity" },
  { "code": "VS_RW", "description": "Read and write varsity", "module": "Varsity" },

  { "code": "PM_R", "description": "Read payments", "module": "Payment" },
  { "code": "PM_W", "description": "Write payments", "module": "Payment" },
  { "code": "PM_RW", "description": "Read and write payments", "module": "Payment" },

  { "code": "US_R", "description": "Read users", "module": "User" },
  { "code": "US_W", "description": "Write users", "module": "User" },
  { "code": "US_RW", "description": "Read and write users", "module": "User" },

  { "code": "PO_R", "description": "Read print orders", "module": "Print Order" },
  { "code": "PO_W", "description": "Write print orders", "module": "Print Order" },
  { "code": "PO_RW", "description": "Read and write print orders", "module": "Print Order" },

  { "code": "PT_R", "description": "Read prints", "module": "Print" },
  { "code": "PT_W", "description": "Write prints", "module": "Print" },
  { "code": "PT_RW", "description": "Read and write prints", "module": "Print" },

  { "code": "RL_R", "description": "Read roles", "module": "Role" },
  { "code": "RL_W", "description": "Write roles", "module": "Role" },
  { "code": "RL_RW", "description": "Read and write roles", "module": "Role" },

  // Was PR_R/PR_W, the same codes PrinterController uses — anyone granted
  // printer management could also manage permissions (hardening-plan #21).
  { "code": "PN_R", "description": "Read permissions", "module": "Permission" },
  { "code": "PN_W", "description": "Write permissions", "module": "Permission" },
  { "code": "PN_RW", "description": "Read and write permissions", "module": "Permission" },

  // Cross-tenant access to uploaded documents. Grant sparingly: FP_R is the
  // whole corpus of customer files, not one user's.
  { "code": "FP_R", "description": "Read all file processes (cross-tenant)", "module": "File Process" },
  { "code": "FP_W", "description": "Write all file processes (cross-tenant)", "module": "File Process" },
  { "code": "FP_RW", "description": "Read and write all file processes (cross-tenant)", "module": "File Process" }
],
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