import { createRemoteJWKSet, jwtVerify } from 'jose'
import type { JWTPayload } from 'jose'

export const ROLES = ['viewer', 'editor', 'admin'] as const
export type Role = (typeof ROLES)[number]
export type User = { name: string; role?: Role }

export function tokenVerifier(issuer: string, audience: string) {
  let keys: ReturnType<typeof createRemoteJWKSet> | undefined

  return async (token: string): Promise<User | null> => {
    if (!keys) {
      const discovery = await fetch(`${issuer}/.well-known/openid-configuration`)
      if (!discovery.ok) throw new Error(`OpenID Connect discovery failed with status ${discovery.status}`)
      keys = createRemoteJWKSet(new URL((await discovery.json()).jwks_uri))
    }
    let claims: JWTPayload & { preferred_username?: string; realm_access?: { roles?: string[] } }
    try {
      claims = (await jwtVerify(token, keys, { issuer, audience })).payload
    } catch {
      return null
    }
    const granted = claims.realm_access?.roles ?? []
    return { name: claims.preferred_username ?? claims.sub ?? 'unknown', role: ROLES.findLast((role) => granted.includes(role)) }
  }
}

export function allows(user: User, needed: Role): boolean {
  return user.role !== undefined && ROLES.indexOf(user.role) >= ROLES.indexOf(needed)
}
