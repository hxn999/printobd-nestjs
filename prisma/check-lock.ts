import "dotenv/config"
import { PrismaClient } from "src/generated/prisma/client"
import { PrismaPg } from "@prisma/adapter-pg"

const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL })
const prisma = new PrismaClient({ adapter })

async function main() {
  const rows = await prisma.$queryRawUnsafe(`
    SELECT l.pid, a.state, a.query, a.query_start, a.state_change, a.wait_event_type, a.application_name
    FROM pg_locks l
    JOIN pg_stat_activity a ON a.pid = l.pid
    WHERE l.locktype = 'advisory' AND l.objid = 72707369;
  `)
  console.log(JSON.stringify(rows, null, 2))
}

main()
  .catch((e) => {
    console.error(e)
    process.exit(1)
  })
  .finally(async () => {
    await prisma.$disconnect()
  })
