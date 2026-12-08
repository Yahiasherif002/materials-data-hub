import { buildApp } from './app.ts'
import { openDb, seed } from './db.ts'

const issuer = process.env.OIDC_ISSUER
if (!issuer) throw new Error('Set OIDC_ISSUER to the URL of your OpenID Connect issuer')

const db = await openDb('materials')
if (process.argv.includes('--seed')) await seed(db)

const app = buildApp({
  db,
  issuer,
  audience: process.env.OIDC_AUDIENCE ?? 'materials-api',
  computeUrl: process.env.COMPUTE_URL ?? 'http://127.0.0.1:8000',
  logger: true,
})
await app.listen({ port: Number(process.env.PORT ?? 3000), host: '127.0.0.1' })
