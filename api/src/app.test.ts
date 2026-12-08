import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, test } from 'node:test'
import type { Database } from 'arangojs'
import { buildApp } from './app.ts'
import { listQuery, openDb, seed } from './db.ts'
import { startDevIssuer } from './dev-issuer.ts'

type Call = { as?: string; headers?: Record<string, string>; body?: string | object }

let db: Database
let app: ReturnType<typeof buildApp>
let issuer: Awaited<ReturnType<typeof startDevIssuer>>
let stranger: Awaited<ReturnType<typeof startDevIssuer>>
let computeReply = { status: 200, body: {} as object }
const tokens: Record<string, string> = {}

const compute = createServer((request, response) => {
  request.resume()
  response.writeHead(computeReply.status, { 'content-type': 'application/json' }).end(JSON.stringify(computeReply.body))
})

function call(method: 'GET' | 'POST' | 'PUT', url: string, { as = 'viewer', headers = {}, body }: Call = {}) {
  return app.inject({ method, url, headers: { authorization: `Bearer ${tokens[as]}`, ...headers }, payload: body })
}

before(async () => {
  db = await openDb('materials_test')
  for (const collection of ['materials', 'changes', 'equivalent_to']) await db.collection(collection).truncate()
  await seed(db)
  issuer = await startDevIssuer()
  stranger = await startDevIssuer()
  await new Promise<void>((resolve) => compute.listen(0, '127.0.0.1', resolve))
  for (const role of ['viewer', 'editor', 'admin']) tokens[role] = await issuer.mint(`${role}-user`, [role])
  tokens.norole = await issuer.mint('nobody', [])
  tokens.expired = await issuer.mint('late', ['admin'], Math.floor(Date.now() / 1000) - 60)
  tokens.forged = await stranger.mint('mallory', ['admin'])
  app = buildApp({ db, issuer: issuer.issuer, audience: 'materials-api', computeUrl: `http://127.0.0.1:${(compute.address() as AddressInfo).port}` })
})

after(async () => {
  await app.close()
  issuer.close()
  stranger.close()
  compute.close()
  db.close()
})

test('only tokens from the configured issuer get in', async () => {
  assert.equal((await app.inject({ url: '/api/materials' })).statusCode, 401)
  assert.equal((await call('GET', '/api/materials', { as: 'forged' })).statusCode, 401)
  assert.equal((await call('GET', '/api/materials', { as: 'expired' })).statusCode, 401)
  assert.equal((await call('GET', '/api/materials', { as: 'norole' })).statusCode, 403)
  assert.equal((await call('GET', '/api/materials')).statusCode, 200)
})

test('each write needs its role', async () => {
  const material = { designation: 'X', standard: 'Y', name: 'Z', category: 'Test' }
  assert.equal((await call('PUT', '/api/materials/aisi-304/properties/density', { body: { value: 1 } })).statusCode, 403)
  assert.equal((await call('POST', '/api/materials', { as: 'editor', body: material })).statusCode, 403)
  assert.equal((await call('GET', '/api/session', { as: 'editor' })).json().user.role, 'editor')
})

test('the density range filter is answered from the index', async () => {
  const response = await call('GET', '/api/materials?minDensity=2000&maxDensity=5000')
  assert.deepEqual(
    response.json().map((material: { _key: string }) => material._key),
    ['aa-6061-t6', 'astm-ti-6al-4v'],
  )
  const { plan } = await db.explain(listQuery(db, { minDensity: 2000, maxDensity: 5000 }))
  assert.ok(plan.nodes.some((node) => node.type === 'IndexNode'))
  assert.ok(!plan.nodes.some((node) => node.type === 'EnumerateCollectionNode'))
})

test('search and category filters narrow the list', async () => {
  const copper = (await call('GET', '/api/materials?category=Copper')).json()
  assert.equal(copper.length, 3)
  const found = (await call('GET', '/api/materials?q=sus316')).json()
  assert.deepEqual(
    found.map((material: { _key: string }) => material._key),
    ['jis-sus316l'],
  )
})

test('equivalents are found across standards by graph traversal', async () => {
  const { equivalents } = (await call('GET', '/api/materials/jis-sus304')).json()
  assert.deepEqual(
    equivalents.map((material: { _key: string; hops: number }) => [material._key, material.hops]),
    [
      ['en-1.4301', 1],
      ['aisi-304', 2],
      ['uns-s30400', 3],
    ],
  )
  assert.deepEqual((await call('GET', '/api/materials/en-s355jr')).json().equivalents, [])
  assert.equal((await call('GET', '/api/materials/missing')).statusCode, 404)
})

test('an edit needs the current version and is recorded', async () => {
  const url = '/api/materials/aisi-316l/properties/yield_strength'
  const loaded = await call('GET', '/api/materials/aisi-316l')
  const etag = loaded.headers.etag as string

  assert.equal((await call('PUT', url, { as: 'editor', body: { value: 180 } })).statusCode, 428)
  assert.equal((await call('PUT', url, { as: 'editor', headers: { 'if-match': etag }, body: { value: 20000 } })).statusCode, 422)
  assert.equal((await call('PUT', url, { as: 'editor', headers: { 'if-match': etag }, body: { value: -5 } })).statusCode, 400)
  assert.equal((await call('PUT', '/api/materials/aisi-316l/properties/constructor', { as: 'editor', headers: { 'if-match': etag }, body: { value: 1 } })).statusCode, 404)

  const saved = await call('PUT', url, { as: 'editor', headers: { 'if-match': etag }, body: { value: 180 } })
  assert.equal(saved.statusCode, 200)
  assert.deepEqual(saved.json().properties.yield_strength, { value: 180, unit: 'MPa', source: 'manual entry' })
  assert.equal(saved.json().properties.density.value, 8000)

  const stale = await call('PUT', url, { as: 'editor', headers: { 'if-match': etag }, body: { value: 190 } })
  assert.equal(stale.statusCode, 412)

  const { material, changes } = (await call('GET', '/api/materials/aisi-316l')).json()
  assert.equal(material.properties.yield_strength.value, 180)
  assert.equal(changes.length, 1)
  assert.equal(changes[0].by, 'editor-user')
  assert.equal(changes[0].from.value, 170)
  assert.equal(changes[0].to.value, 180)
})

test('a tensile test is analysed by the compute service and saved', async () => {
  const url = '/api/materials/aa-6061-t6/tensile-test'
  const csv = 'strain,stress\n0,0\n0.001,69\n0.002,138\n'
  const headers = { 'content-type': 'text/csv', 'if-match': (await call('GET', '/api/materials/aa-6061-t6')).headers.etag as string }

  assert.equal((await call('POST', url, { as: 'editor', headers, body: 'strain,stress\n0.001;69\n' })).statusCode, 400)
  assert.equal((await call('POST', url, { as: 'editor', headers, body: 'time,load\n1,2\n' })).statusCode, 400)

  computeReply = { status: 500, body: {} }
  assert.equal((await call('POST', url, { as: 'editor', headers, body: csv })).statusCode, 502)
  computeReply = { status: 422, body: { detail: 'The curve needs at least 20 points' } }
  const rejected = await call('POST', url, { as: 'editor', headers, body: csv })
  assert.equal(rejected.statusCode, 422)
  assert.equal(rejected.json().message, 'The curve needs at least 20 points')
  assert.equal((await call('GET', '/api/materials/aa-6061-t6')).json().changes.length, 0)

  computeReply = { status: 200, body: { youngs_modulus_gpa: 69.4, yield_strength_mpa: 281, ultimate_tensile_strength_mpa: 312 } }
  const saved = await call('POST', url, { as: 'editor', headers, body: csv })
  assert.equal(saved.statusCode, 200)
  assert.deepEqual(saved.json().material.properties.youngs_modulus, { value: 69.4, unit: 'GPa', source: 'tensile test' })
  assert.equal(saved.json().material.properties.thermal_conductivity.source, 'handbook')
  assert.equal((await call('GET', '/api/materials/aa-6061-t6')).json().changes.length, 3)
})

test('an admin adds a material and an editor links its equivalent', async () => {
  const material = { designation: 'Inconel 718', standard: 'UNS', name: 'Nickel-chromium superalloy', category: 'Nickel alloy' }
  const created = await call('POST', '/api/materials', { as: 'admin', body: material })
  assert.equal(created.statusCode, 201)
  assert.equal(created.json()._key, 'uns-inconel-718')
  assert.equal((await call('POST', '/api/materials', { as: 'admin', body: material })).statusCode, 409)
  assert.equal((await call('POST', '/api/materials', { as: 'admin', body: { ...material, name: '' } })).statusCode, 400)

  const link = '/api/materials/uns-inconel-718/equivalents'
  const linked = await call('POST', link, { as: 'editor', body: { to: 'en-s355jr' } })
  assert.equal(linked.statusCode, 201)
  assert.equal(linked.json()[0]._key, 'en-s355jr')
  assert.equal((await call('POST', '/api/materials/en-s355jr/equivalents', { as: 'editor', body: { to: 'uns-inconel-718' } })).statusCode, 409)
  assert.equal((await call('POST', link, { as: 'editor', body: { to: 'uns-inconel-718' } })).statusCode, 422)
  assert.equal((await call('POST', link, { as: 'editor', body: { to: 'missing' } })).statusCode, 422)
})
