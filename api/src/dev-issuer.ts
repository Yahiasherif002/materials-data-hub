import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { SignJWT, exportJWK, generateKeyPair } from 'jose'

export const AUDIENCE = 'materials-api'

export async function startDevIssuer(port = 0) {
  const { publicKey, privateKey } = await generateKeyPair('RS256')
  const jwk = { ...(await exportJWK(publicKey)), kid: 'dev', alg: 'RS256', use: 'sig' }
  let issuer = ''

  const mint = (user: string, roles: string[], expiresIn: string | number = '1h', claims: Record<string, unknown> = {}) =>
    new SignJWT({ preferred_username: user, realm_access: { roles }, ...claims })
      .setProtectedHeader({ alg: 'RS256', kid: 'dev' })
      .setIssuer(issuer)
      .setAudience(AUDIENCE)
      .setSubject(user)
      .setIssuedAt()
      .setExpirationTime(expiresIn)
      .sign(privateKey)

  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', issuer)
    const body =
      url.pathname === '/.well-known/openid-configuration'
        ? { issuer, jwks_uri: `${issuer}/jwks` }
        : url.pathname === '/jwks'
          ? { keys: [jwk] }
          : url.pathname === '/token'
            ? { access_token: await mint(url.searchParams.get('user') ?? 'dev', [url.searchParams.get('role') ?? 'viewer']) }
            : null
    response.writeHead(body ? 200 : 404, { 'content-type': 'application/json' }).end(JSON.stringify(body ?? { error: 'not found' }))
  })
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve))
  issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return { issuer, mint, close: () => server.close() }
}

if (import.meta.main) {
  const { issuer } = await startDevIssuer(3001)
  console.log(`Development OpenID Connect issuer on ${issuer}. It gives a token to anyone who asks: never expose it.`)
}
