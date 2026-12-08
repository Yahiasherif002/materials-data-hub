import { Database, aql } from 'arangojs'
import { join } from 'arangojs/aql'
import seedData from './seed.json' with { type: 'json' }

export const PROPERTIES: Record<string, { label: string; unit: string; max: number }> = {
  density: { label: 'Density', unit: 'kg/m³', max: 25000 },
  youngs_modulus: { label: "Young's modulus", unit: 'GPa', max: 1500 },
  poissons_ratio: { label: "Poisson's ratio", unit: '', max: 0.5 },
  yield_strength: { label: 'Yield strength (Rp0.2)', unit: 'MPa', max: 10000 },
  ultimate_tensile_strength: { label: 'Ultimate tensile strength', unit: 'MPa', max: 10000 },
  thermal_conductivity: { label: 'Thermal conductivity', unit: 'W/(m·K)', max: 2500 },
}

export type Property = { value: number; unit: string; source: string }
export type NewMaterial = { designation: string; standard: string; name: string; category: string }
export type ListFilter = { q?: string; category?: string; minDensity?: number; maxDensity?: number }

export async function openDb(name: string): Promise<Database> {
  const system = new Database({
    url: process.env.ARANGO_URL ?? 'http://127.0.0.1:8529',
    auth: { username: 'root', password: process.env.ARANGO_PASSWORD ?? '' },
  })
  if (!(await system.listDatabases()).includes(name)) await system.createDatabase(name)
  const db = system.database(name)
  for (const collection of ['materials', 'changes']) {
    if (!(await db.collection(collection).exists())) await db.createCollection(collection)
  }
  if (!(await db.collection('equivalent_to').exists())) await db.createEdgeCollection('equivalent_to')
  await db.collection('materials').ensureIndex({ type: 'persistent', fields: ['category'] })
  await db.collection('materials').ensureIndex({ type: 'persistent', fields: ['properties.density.value'], sparse: true })
  await db.collection('changes').ensureIndex({ type: 'persistent', fields: ['material', 'at'] })
  return db
}

export function property(name: string, value: number, source: string): Property {
  return { value, unit: PROPERTIES[name].unit, source }
}

export function slug(standard: string, designation: string): string {
  return `${standard} ${designation}`.toLowerCase().replace(/[^a-z0-9.]+/g, '-').replace(/^-|-$/g, '')
}

export function edgeKey(a: string, b: string): string {
  return [a, b].sort().join(':')
}

export async function seed(db: Database): Promise<void> {
  const materials = seedData.materials.map(({ values, curves, ...material }) => ({
    ...material,
    properties: Object.fromEntries(Object.entries(values ?? {}).map(([name, value]) => [name, property(name, value, 'handbook')])),
    curves: Object.fromEntries(
      Object.entries(curves ?? {}).map(([name, points]) => [name, { x: 'Temperature', xUnit: '°C', unit: PROPERTIES[name].unit, points }]),
    ),
  }))
  const edges = seedData.equivalents.map(([a, b]) => ({ _key: edgeKey(a, b), _from: `materials/${a}`, _to: `materials/${b}` }))
  await db.collection('materials').import(materials, { onDuplicate: 'ignore' })
  await db.collection('equivalent_to').import(edges, { onDuplicate: 'ignore' })
}

export function listQuery(db: Database, { q, category, minDensity, maxDensity }: ListFilter) {
  const filters = []
  if (category) filters.push(aql`FILTER m.category == ${category}`)
  if (minDensity !== undefined) filters.push(aql`FILTER m.properties.density.value >= ${minDensity}`)
  if (maxDensity !== undefined) filters.push(aql`FILTER m.properties.density.value <= ${maxDensity}`)
  if (q) filters.push(aql`FILTER CONTAINS(LOWER(CONCAT_SEPARATOR(' ', m.designation, m.name, m.standard)), LOWER(${q}))`)
  return aql`
    FOR m IN ${db.collection('materials')}
      ${join(filters)}
      SORT m.designation
      LIMIT 200
      RETURN KEEP(m, '_key', 'designation', 'standard', 'name', 'category', 'properties')`
}

export async function listMaterials(db: Database, filter: ListFilter) {
  return (await db.query(listQuery(db, filter))).all()
}

export async function listCategories(db: Database): Promise<string[]> {
  return (await db.query(aql`FOR m IN ${db.collection('materials')} COLLECT category = m.category RETURN category`)).all()
}

export async function getMaterial(db: Database, key: string) {
  const material = await db.collection('materials').document(key)
  const equivalents = await db.query(aql`
    FOR v, e, p IN 1..3 ANY ${material._id} ${db.collection('equivalent_to')}
      OPTIONS { order: 'bfs', uniqueVertices: 'global' }
      SORT LENGTH(p.edges), v.designation
      RETURN { _key: v._key, designation: v.designation, standard: v.standard, hops: LENGTH(p.edges), properties: LENGTH(v.properties) }`)
  const changes = await db.query(aql`
    FOR c IN ${db.collection('changes')}
      FILTER c.material == ${key}
      SORT c.at DESC
      LIMIT 20
      RETURN KEEP(c, 'property', 'from', 'to', 'by', 'at')`)
  return { material, equivalents: await equivalents.all(), changes: await changes.all() }
}

export async function createMaterial(db: Database, input: NewMaterial) {
  return db
    .collection('materials')
    .save({ _key: slug(input.standard, input.designation), ...input, properties: {}, curves: {} }, { returnNew: true })
    .then((saved) => saved.new)
}

export async function setProperties(db: Database, key: string, rev: string, properties: Record<string, Property>, by: string) {
  const cursor = await db.query(aql`
    LET old = DOCUMENT(${db.collection('materials')}, ${key})
    UPDATE { _key: ${key}, _rev: ${rev} } WITH { properties: ${properties} } IN ${db.collection('materials')}
      OPTIONS { ignoreRevs: false }
    LET updated = NEW
    LET recorded = (
      FOR name IN ATTRIBUTES(${properties})
        INSERT { material: ${key}, property: name, from: old.properties[name], to: ${properties}[name], by: ${by}, at: DATE_ISO8601(DATE_NOW()) }
        INTO ${db.collection('changes')}
    )
    RETURN updated`)
  return cursor.next()
}

export async function linkEquivalent(db: Database, key: string, to: string) {
  const materials = db.collection('materials')
  if (key === to || !(await materials.documentExists(key)) || !(await materials.documentExists(to))) return false
  await db.collection('equivalent_to').save({ _key: edgeKey(key, to), _from: `materials/${key}`, _to: `materials/${to}` })
  return true
}
