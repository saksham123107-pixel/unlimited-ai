import { PrismaClient } from '@prisma/client'
const db = new PrismaClient()
const keys = await db.apiKey.findMany({ where: { revoked: false }, select: { name: true, key: true, plan: true } })
console.log(JSON.stringify(keys))
await db.$disconnect()
