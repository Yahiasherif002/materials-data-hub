import Fastify from 'fastify'
import type { FastifyRequest } from 'fastify'
import type { Database } from 'arangojs'
import { isArangoError } from 'arangojs/errors'
import { allows, tokenVerifier } from './auth.ts'
import type { Role, User } from './auth.ts'
import { PROPERTIES, createMaterial, getMaterial, linkEquivalent, listCategories, listMaterials, property, setProperties } from './db.ts'
import type { ListFilter, NewMaterial } from './db.ts'

declare module 'fastify' {
  interface FastifyRequest {
    user: User
  }
  interface FastifyContextConfig {
    role?: Role
  }
}

type Options = { db: Database; issuer: string; audience: string; computeUrl: string; logger?: boolean }
type KeyParams = { key: string }
type TensileResult = { youngs_modulus_gpa: number; yield_strength_mpa: number; ultimate_tensile_strength_mpa: number }

const ARANGO_ERRORS: Record<number, [status: number, message: string]> = {
  1202: [404, 'Material not found'],
  1200: [412, 'The material changed since you loaded it. Reload and try again'],
  1210: [409, 'That already exists'],
}

const text = { type: 'string', minLength: 1, maxLength: 120 }
const key = { type: 'string', pattern: '^[a-z0-9][a-z0-9.-]*$', maxLength: 120 }
const params = { type: 'object', properties: { key } }

function fail(statusCode: number, message: string) {
  return Object.assign(new Error(message), { statusCode })
}

function revision(request: FastifyRequest): string {
  const header = request.headers['if-match']
  if (!header) throw fail(428, 'Send an If-Match header with the version you loaded')
  return header.replace(/^"|"$/g, '')
}

export function parseTensileCsv(csv: string) {
  const [header, ...lines] = csv.trim().split(/\r?\n/)
  if (header.replace(/\s/g, '').toLowerCase() !== 'strain,stress') throw fail(400, 'The first line must be "strain,stress"')
  const strain: number[] = []
  const stress: number[] = []
  for (const [index, line] of lines.entries()) {
    const cells = line.split(',').map((cell) => cell.trim())
    const values = cells.map(Number)
    if (cells.length !== 2 || cells.includes('') || !values.every(Number.isFinite)) throw fail(400, `Line ${index + 2} is not two numbers`)
    strain.push(values[0])
    stress.push(values[1])
  }
  return { strain, stress }
}

export function buildApp({ db, issuer, audience, computeUrl, logger = false }: Options) {
  const app = Fastify({ logger })
  const verify = tokenVerifier(issuer, audience)

  async function analyse(curve: { strain: number[]; stress: number[] }): Promise<TensileResult> {
    let response: Response
    try {
      response = await fetch(`${computeUrl}/tensile`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(curve),
        signal: AbortSignal.timeout(10_000),
      })
    } catch {
      throw fail(502, 'The compute service is not reachable')
    }
    const body = await response.json().catch(() => null)
    if (response.status === 422) throw fail(422, typeof body?.detail === 'string' ? body.detail : 'The compute service rejected the curve')
    const numbers = [body?.youngs_modulus_gpa, body?.yield_strength_mpa, body?.ultimate_tensile_strength_mpa]
    if (!response.ok || !numbers.every((value) => Number.isFinite(value) && value > 0)) throw fail(502, 'The compute service returned an unusable result')
    return body
  }

  app.addContentTypeParser('text/csv', { parseAs: 'string' }, (_request, body, done) => done(null, body))

  app.setErrorHandler((error: Error & { statusCode?: number }, request, reply) => {
    const [status, message] = (isArangoError(error) && ARANGO_ERRORS[error.errorNum]) || [error.statusCode ?? 500, error.message]
    if (status >= 500) request.log.error(error)
    reply.code(status).send({ message: status === 500 ? 'Something went wrong on the server' : message })
  })

  app.addHook('onRequest', async (request, reply) => {
    const token = /^Bearer (.+)$/.exec(request.headers.authorization ?? '')?.[1]
    const user = token ? await verify(token) : null
    if (!user) return reply.code(401).header('www-authenticate', 'Bearer').send({ message: 'Sign in to continue' })
    const needed = request.routeOptions.config.role ?? 'viewer'
    if (!allows(user, needed)) return reply.code(403).send({ message: `This action needs the ${needed} role` })
    request.user = user
  })

  app.get('/api/session', async (request) => ({ user: request.user, properties: PROPERTIES, categories: await listCategories(db) }))

  app.get<{ Querystring: ListFilter }>(
    '/api/materials',
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            q: { type: 'string', maxLength: 120 },
            category: { type: 'string', maxLength: 120 },
            minDensity: { type: 'number', minimum: 0 },
            maxDensity: { type: 'number', minimum: 0 },
          },
        },
      },
    },
    (request) => listMaterials(db, request.query),
  )

  app.get<{ Params: KeyParams }>('/api/materials/:key', { schema: { params } }, async (request, reply) => {
    const found = await getMaterial(db, request.params.key)
    reply.header('etag', `"${found.material._rev}"`)
    return found
  })

  app.post<{ Body: NewMaterial }>(
    '/api/materials',
    {
      config: { role: 'admin' },
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['designation', 'standard', 'name', 'category'],
          properties: { designation: text, standard: text, name: text, category: text },
        },
      },
    },
    async (request, reply) => reply.code(201).send(await createMaterial(db, request.body)),
  )

  app.put<{ Params: KeyParams & { name: string }; Body: { value: number } }>(
    '/api/materials/:key/properties/:name',
    {
      config: { role: 'editor' },
      schema: {
        params,
        body: { type: 'object', additionalProperties: false, required: ['value'], properties: { value: { type: 'number', exclusiveMinimum: 0 } } },
      },
    },
    async (request, reply) => {
      const { name } = request.params
      if (!Object.hasOwn(PROPERTIES, name)) throw fail(404, 'Unknown property')
      const { label, unit, max } = PROPERTIES[name]
      if (request.body.value > max) throw fail(422, `${label} cannot be above ${max} ${unit}`.trim())
      const material = await setProperties(
        db,
        request.params.key,
        revision(request),
        { [name]: property(name, request.body.value, 'manual entry') },
        request.user.name,
      )
      reply.header('etag', `"${material._rev}"`)
      return material
    },
  )

  app.post<{ Params: KeyParams; Body: { to: string } }>(
    '/api/materials/:key/equivalents',
    {
      config: { role: 'editor' },
      schema: { params, body: { type: 'object', additionalProperties: false, required: ['to'], properties: { to: key } } },
    },
    async (request, reply) => {
      if (!(await linkEquivalent(db, request.params.key, request.body.to))) throw fail(422, 'Both materials must exist and be different')
      return reply.code(201).send((await getMaterial(db, request.params.key)).equivalents)
    },
  )

  app.post<{ Params: KeyParams; Body: unknown }>(
    '/api/materials/:key/tensile-test',
    { config: { role: 'editor' }, schema: { params } },
    async (request, reply) => {
      if (typeof request.body !== 'string') throw fail(415, 'Send the tensile test as text/csv')
      const version = revision(request)
      const result = await analyse(parseTensileCsv(request.body))
      const material = await setProperties(
        db,
        request.params.key,
        version,
        {
          youngs_modulus: property('youngs_modulus', result.youngs_modulus_gpa, 'tensile test'),
          yield_strength: property('yield_strength', result.yield_strength_mpa, 'tensile test'),
          ultimate_tensile_strength: property('ultimate_tensile_strength', result.ultimate_tensile_strength_mpa, 'tensile test'),
        },
        request.user.name,
      )
      reply.header('etag', `"${material._rev}"`)
      return { result, material }
    },
  )

  return app
}
