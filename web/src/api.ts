export type Property = { value: number; unit: string; source: string }
export type Curve = { x: string; xUnit: string; unit: string; points: [number, number][] }
export type Summary = {
  _key: string
  designation: string
  standard: string
  name: string
  category: string
  properties: Record<string, Property>
}
export type Material = Summary & { _rev: string; curves: Record<string, Curve> }
export type Equivalent = { _key: string; designation: string; standard: string; hops: number; properties: number }
export type Change = { property: string; from: Property | null; to: Property; by: string; at: string }
export type Detail = { material: Material; equivalents: Equivalent[]; changes: Change[] }
export type Session = {
  user: { name: string; role: string }
  properties: Record<string, { label: string; unit: string; max: number }>
  categories: string[]
}
export type TensileResult = { youngs_modulus_gpa: number; yield_strength_mpa: number; ultimate_tensile_strength_mpa: number }

let token = ''

export async function signIn(role: string): Promise<void> {
  const response = await fetch(`/dev-token?user=${role}-user&role=${role}`)
  if (!response.ok) throw new Error('The development issuer is not running')
  token = (await response.json()).access_token
}

export async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(`/api${path}`, { ...init, headers: { authorization: `Bearer ${token}`, ...init.headers } })
  const body = await response.json().catch(() => null)
  if (!response.ok) throw new Error(body?.message ?? `The request failed with status ${response.status}`)
  return body
}

export function send<T>(method: 'POST' | 'PUT', path: string, body: object, version?: string): Promise<T> {
  return request<T>(path, {
    method,
    headers: { 'content-type': 'application/json', ...(version ? { 'if-match': `"${version}"` } : {}) },
    body: JSON.stringify(body),
  })
}
