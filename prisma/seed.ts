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
  { "code": "RELEASE_READ_WRITE", "description": "Read and promote device releases", "module": "Release" },

  // What every customer is charged. PRICING_WRITE is not a data permission —
  // activating a rate card changes the price of every subsequent order — so it
  // belongs with RELEASE_WRITE above, granted to about as few people.
  { "code": "PRICING_READ", "description": "Read rate cards and pricing history", "module": "Pricing" },
  { "code": "PRICING_WRITE", "description": "Create, edit and activate rate cards", "module": "Pricing" },
  { "code": "PRICING_READ_WRITE", "description": "Read and manage rate cards", "module": "Pricing" },

  // Customer feedback, which is every customer's own words about their orders —
  // FEEDBACK_READ is the whole corpus, not one person's, so it belongs with
  // FILE_PROCESS_READ above rather than with the ordinary data permissions.
  // FEEDBACK_WRITE grants nothing today: customers submit through
  // PublicAuthGuard, not through a permission. It is seeded because
  // RequirePermissionGuard derives X_READ/X_WRITE from a held X_READ_WRITE by
  // splitting on the last underscore, so a triad with a hole in it is a triad
  // that behaves oddly the first time someone grants the combined code.
  { "code": "FEEDBACK_READ", "description": "Read all customer feedback (cross-tenant)", "module": "Feedback" },
  { "code": "FEEDBACK_WRITE", "description": "Manage customer feedback", "module": "Feedback" },
  { "code": "FEEDBACK_READ_WRITE", "description": "Read and manage customer feedback", "module": "Feedback" }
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

  // The prices printing started with, as rate card #1. Guarded on "is there an
  // active card at all" rather than upserted by id: this seed reruns on every
  // deploy, and an upsert would quietly reset prices someone set through
  // /api/pricing back to these defaults. Same reasoning as fleetControl's
  // `update: {}` above — a redeploy must not undo an operator's decision.
  const activeRateCard = await prisma.rateCard.findFirst({ where: { active: true } })

  if (!activeRateCard) {
    const rates = (["B_W", "COLOR"] as const).flatMap((printColor) =>
      (["SINGLE_SIDED", "DOUBLE_SIDED"] as const).flatMap((sides) =>
        [0, 1, 2].map((tier) => ({
          printColor,
          sides,
          tier,
          // Flat across the three tiers, which is what the hardcoded card in
          // src/lib/cost.ts had collapsed to. Coverage-based pricing is now a
          // matter of editing tier 1 and 2 through the API, not a deploy.
          //
          // Flat across `sides` too, which has a second consequence now: an
          // odd-length double-sided job bills its last side from the
          // SINGLE_SIDED row, and while these two rates are equal that rule
          // cannot change any price. Left alone deliberately — this seeds only
          // when there is no active card, and inventing a duplex discount here
          // would be a pricing decision, not a default. To give the rule effect,
          // activate a card through /api/pricing whose SINGLE_SIDED rates are
          // higher than its DOUBLE_SIDED ones.
          rate: printColor === "COLOR" ? 3.0 : 2.0,
        })),
      ),
    )

    const seeded = await prisma.rateCard.create({
      data: {
        active: true,
        activatedAt: new Date(),
        platformFee: 1,
        tier0MaxPct: 10,
        tier1MaxPct: 50,
        note: "Initial card, seeded from the constants previously in src/lib/cost.ts",
        rates: { create: rates },
      },
    })
    console.log(`Seeded rate card #${seeded.id} as the active one`)
  }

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

  // Seeded super admin account. Password hash is pre-generated bcrypt — never
  // reset on redeploy, matching the `update: {}` pattern used elsewhere in
  // this seed so an operator's later changes (e.g. a password reset) survive.
  const superAdminUser = await prisma.user.upsert({
    where: { id: 1 },
    update: {},
    create: {
      id: 1,
      email: "hasibul@admin.com",
      fullName: "Hasibul",
      password: "$2b$10$7kfogK8knmSz2RpR6y2wKOq0kshRhEJjHuclZNKYADatqwoNH6NAq",
    },
  })

  await prisma.userRole.upsert({
    where: { userId_roleId: { userId: superAdminUser.id, roleId: superAdminRole.name } },
    update: {},
    create: { userId: superAdminUser.id, roleId: superAdminRole.name },
  })

  const buet = await prisma.varsity.upsert({
    where: { name: "BUET" },
    update: {},
    create: { name: "BUET" },
  })

  const swadhinotaHall = await prisma.printingPoint.upsert({
    where: { name: "Swadhinota Hall" },
    update: {},
    create: { name: "Swadhinota Hall", varsityId: buet.id },
  })

  await prisma.printer.upsert({
    where: { printingPointId: swadhinotaHall.id },
    update: {},
    create: {
      printingPointId: swadhinotaHall.id,
      name: "Swadhinota Printer",
      connectedUserId: superAdminUser.id,
    },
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