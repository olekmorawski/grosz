import { createHash, createHmac, generateKeyPairSync, sign } from 'node:crypto'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { type Address, encodeDeployData, getAddress, keccak256, toHex } from 'viem'
import { type Case, type Reply, type World, freePort, once } from '../../src/index.ts'
import { EvmChain, type Token, privateKeyToAccount } from '../../src/chains/evm.ts'
import { Mongo } from '../../src/services/mongo.ts'
import { type Built, HOSTS, built } from './prepare.ts'
import { FakeStripe } from './stripe.ts'

const MINUTE = 60_000
const PRIVY_APP = 'grosz'
const secret = (name: string) => keccak256(toHex(`grosz ticketconnect ${name}`)).slice(2)
export const HOT = privateKeyToAccount(`0x${secret('hot')}`)
/** Where a new organization's payouts go. */
export const SAFE = privateKeyToAccount(`0x${secret('safe')}`)
/** The platform's cut, as the contract is deployed with it. */
export const FEE_BPS = 800n

export interface Event {
  id: string
  tier: string
  price: number
  currency: string
  supply: number
}
export interface Shop {
  stripe: FakeStripe
  url: string
  chain: EvmChain
  usdc: Token
  contract: Address
  abi: Built['contract']['abi']
  /** The backend's own database, read behind its back. */
  db: any
  /** Signs in as the organizer. */
  organizer: () => string
  customerToken: (did: string) => string
  event: (e: { price: number; currency?: string; supply?: number; refunds?: boolean; days?: number; steps?: { startsAt: string; price: number }[]; resale?: boolean }) => Promise<Event>
  events: { usd: Event; pln: Event }
  /** A partner who sells tickets on their own site through /v1. */
  partner: { token: string; event: Event }
}

const b64 = (x: object | Buffer) => (Buffer.isBuffer(x) ? x : Buffer.from(JSON.stringify(x))).toString('base64url')
const jwt = (header: object, claims: object, by: (data: string) => Buffer): string => {
  const data = `${b64(header)}.${b64(claims)}`
  return `${data}.${b64(by(data))}`
}

export interface Answer<T = any> {
  status: number
  body: T
}
/** One request; a network failure throws. */
export async function call<T = any>(shop: Shop, path: string, o: { body?: object; token?: string; ip?: string; method?: string } = {}): Promise<Answer<T>> {
  const headers: Record<string, string> = { 'content-type': 'application/json', 'x-api-key': secret('api') }
  if (o.token) headers.authorization = `Bearer ${o.token}`
  if (o.ip) headers['x-forwarded-for'] = o.ip
  const r = await fetch(shop.url + path, { method: o.method ?? (o.body ? 'POST' : 'GET'), headers, body: o.body && JSON.stringify(o.body), signal: AbortSignal.timeout(60_000) })
  return { status: r.status, body: (await r.json().catch(() => ({}))) as T }
}
/** Asks until the server is back; for questions, not for payments. */
export async function insist<T = any>(shop: Shop, path: string, o: Parameters<typeof call>[2] = {}, tries = 100): Promise<Answer<T>> {
  let last = ''
  for (let i = 0; ; i++) {
    const r = await call<T>(shop, path, o).catch((e) => ({ status: 599, body: { error: String(e) } as T }))
    if (r.status < 500 && r.status !== 429) return r
    if (r.status !== 429) last = `HTTP ${r.status} ${JSON.stringify(r.body).slice(0, 300)}`
    if (i >= tries) throw new Error(`${path}: ${last}`)
    await new Promise((r) => setTimeout(r, 300))
  }
}

/** Everything the backend asks the outside world for, apart from the chain. */
function outside(world: World, jwk: object): void {
  const t0 = world.clock.now()
  /** Rates are published once a day, by each source at its own hour. */
  const usdPln = (source: string) => {
    const at = world.rng.fork(`fx ${source}`).next() * 24
    const day = Math.floor((world.clock.now() - t0) / 3_600_000 / 24 + at / 24)
    return Number((3.7 * (1 + (world.rng.fork(`fx ${source} ${day}`).next() - 0.5) * 0.02)).toFixed(4))
  }
  const rates = (source: string, from: string): Record<string, number> => {
    const usd: Record<string, number> = { USD: 1, PLN: usdPln(source), EUR: 0.86, GBP: 0.75 }
    return Object.fromEntries(Object.entries(usd).map(([c, v]) => [c, v / (usd[from] ?? 1)]))
  }
  const ok = (body: object): Reply => ({ body })
  const answers: Record<string, (req: { path: string; body: string }) => Reply> = {
    'api.pinata.cloud': (r) => ok({ IpfsHash: `Qm${createHash('sha256').update(r.body).digest('hex').slice(0, 44)}` }),
    'gateway.pinata.cloud': () => ok({}),
    'open.er-api.com': (r) => ok({ rates: rates('er', r.path.split('/').at(-1)!) }),
    'api.frankfurter.app': (r) => {
      const q = new URL(r.path, 'http://x').searchParams
      return ok({ rates: { [q.get('to')!]: rates('frankfurter', q.get('from')!)[q.get('to')!] } })
    },
    'api.nbp.pl': () => ok({ rates: [{ mid: usdPln('nbp') }] }),
    'exp.host': () => ok({ data: { status: 'ok' } }),
    'photon.komoot.io': () => ok({ features: [] }),
    'nominatim.openstreetmap.org': () => ok([]),
  }
  for (const h of HOSTS) world.gateway.route(h, answers[h])
  world.gateway.route('auth.privy.io', (r) => (r.path.endsWith('/jwks.json') ? ok({ keys: [jwk] }) : { status: 404, body: {} }))
}

export async function start(world: World): Promise<Shop> {
  const { backend, contract } = await built()
  const privy = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  outside(world, { ...privy.publicKey.export({ format: 'jwk' }), kid: 'sim', alg: 'ES256', use: 'sig' })

  const [mongo, chain] = await Promise.all([Mongo.start(world), EvmChain.start(world, { id: 84532, name: 'Base', maxReorg: 3 })])
  const usdc = await chain.token({ symbol: 'USDC', decimals: 6, usd: 1, at: '0x036CbD53842c5426634e7929541eC2318f3dCF7e' })
  await chain.give(chain.native, HOT.address, 10n ** 21n)
  const deployed = await chain.send(HOT, { data: encodeDeployData({ abi: contract.abi, bytecode: contract.code, args: [usdc.address, FEE_BPS] }), gas: 29_000_000n })
  await chain.mine()
  const address = getAddress((await chain.landed(deployed)).contractAddress!)

  const { MongoClient, ObjectId } = createRequire(join(backend, 'package.json'))('mongodb')
  const client = await new MongoClient(mongo.direct).connect()
  world.add({ name: 'mongo-client', stop: () => client.close(true) })
  const db = client.db('sim')
  const now = new Date(world.clock.now())
  const [org, member] = [new ObjectId(), new ObjectId()]
  await db.collection('organizations').insertOne({ _id: org, name: 'Klub', safeAddress: SAFE.address.toLowerCase(), safeOwners: [], safeThreshold: 1, status: 'active', operatorSuspended: false, trustTier: 'new', defaultRoyaltyBps: 500, plan: 'free', createdAt: now, updatedAt: now })
  await db.collection('org_members').insertOne({ _id: member, email: 'klub@example.com', organizationId: org, organizationName: 'Klub', role: 'owner', status: 'active', createdAt: now, updatedAt: now })

  const partnerKey = `sk_test_${secret('partner').slice(0, 43)}`
  await db.collection('tenants').insertOne({ tenantId: 'ten_partner', name: 'Partner', slug: 'partner', status: 'active', mode: 'test', liveEnabled: false, operatorEnabled: false, branding: {}, config: { currency: 'USD', defaultPrimaryFeeBps: Number(FEE_BPS), paymentProvider: { type: 'crypto' } }, createdAt: now, updatedAt: now })
  await db.collection('api_keys').insertOne({ tenantId: 'ten_partner', prefix: partnerKey.slice(0, 12), hash: createHash('sha256').update(partnerKey).digest('hex'), scopes: ['*'], mode: 'test', kind: 'secret', createdAt: now, updatedAt: now })

  const stripe = new FakeStripe(world)
  stripe.onCollected = (amount, currency) => chain.give(usdc, HOT.address, BigInt(Math.round((amount / (currency === 'pln' ? 3.6 : 1)) * 1e4)))
  const port = await freePort()
  const url = `http://127.0.0.1:${port}`
  const env = {
    NODE_ENV: 'production', PORT: String(port), MONGO_URL: mongo.url, ...world.gateway.proxyEnv(),
    TEST_BLOCKCHAIN_RPC_URL: chain.rpc, TEST_BASE_WS_RPC_URL: chain.rpc.replace('http', 'ws'), TEST_CONTRACT_ADDRESS: address, TEST_USDC_CONTRACT_ADDRESS: usdc.address,
    TEST_PRIVATE_KEY: `0x${secret('hot')}`, TEST_PAYMENT_WALLET_ADDRESS: HOT.address,
    JWT_SECRET: secret('jwt'), ORG_JWT_SECRET: secret('org'), WALLET_ENCRYPTION_SECRET: secret('wallets'), BACKEND_ENCRYPTION_KEY: secret('encryption'), BACKEND_API_KEY: secret('api'), ADMIN_API_KEY: secret('admin'),
    PRIVY_APP_ID: PRIVY_APP, PRIVY_APP_SECRET: secret('privy'), PRIVY_API_URL: world.gateway.url('auth.privy.io'),
    PINATA_JWT: 'sim', TRUSTED_PROXY_IPS: '127.0.0.1', GETTIX_BACKEND_URL: 'http://127.0.0.1:9',
    ...stripe.env, TREASURY_WALLET_ADDRESS: privateKeyToAccount(`0x${secret('treasury')}`).address,
  }
  await world.run({ name: 'backend', command: 'bun', args: ['--no-env-file', 'src/index.ts'], cwd: backend, env, restart: true, ready: async () => (await fetch(`${url}/health/ready`)).ok })
  stripe.backend = url

  const seconds = () => Math.floor(world.clock.now() / 1000)
  const shop: Omit<Shop, 'events' | 'partner'> = {
    stripe, url, chain, usdc, contract: address, abi: contract.abi, db,
    organizer: () => jwt({ alg: 'HS256' }, { sub: String(member), orgId: String(org), role: 'owner', iss: 'ticketconnect-backend', aud: 'ticketconnect-org', iat: seconds(), exp: seconds() + 7200 },
      (d) => createHmac('sha256', secret('org')).update(d).digest()),
    customerToken: (did) => jwt({ alg: 'ES256', typ: 'JWT', kid: 'sim' }, { sub: did, sid: 'session', iss: 'privy.io', aud: PRIVY_APP, iat: seconds(), exp: seconds() + 3600 },
      (d) => sign('sha256', Buffer.from(d), { key: privy.privateKey, dsaEncoding: 'ieee-p1363' })),
    event: async ({ price, currency = 'USD', supply = 500, refunds = true, days = 30, steps, resale = true }) => {
      const token = shop.organizer()
      const create = () => insist(shop as Shop, '/api/events', { token, body: { eventName: 'Koncert', eventDate: new Date(world.clock.now() + days * 24 * 60 * MINUTE).toISOString(), venue: 'Klub', city: 'Warszawa', country: 'PL', currency, refundsEnabled: refunds, isPublished: true, latitude: 52.2, longitude: 21 } })
      let made = await create()
      // a refusal while the database is away arrives as an ordinary answer, and the organizer tries again
      for (let i = 0; i < 30 && !made.body.success; i++) {
        await world.clock.sleep(MINUTE)
        made = await create()
      }
      const id = made.body.event?.eventId
      const list = () => insist(shop as Shop, `/api/events/${id}/tickets/generate`, { token: shop.organizer(), body: { count: supply, section: 'Wstęp', price, refundsEnabled: refunds, priceSteps: steps, marketplaceSettings: { resaleEnabled: resale } } }, 10)
        .then((r) => r.body, (e: Error) => ({ success: false, error: e.message }))
      let listed = await list()
      // the product tells the organizer to save the ticket type again when the chain did not answer
      for (let i = 0; i < 30 && !listed.success; i++) {
        await world.clock.sleep(MINUTE)
        listed = await list()
      }
      if (!listed.success) throw new Error(`the organizer cannot sell tickets: ${JSON.stringify([made.body, listed])}`)
      return { id, tier: 'Wstęp', price, currency, supply }
    },
  }
  const [usd, pln] = [await shop.event({ price: 25 }), await shop.event({ price: 120, currency: 'PLN' })]
  const asPartner = async (path: string, body: object) => {
    const r = await insist(shop as Shop, path, { token: partnerKey, body })
    if (r.status >= 300) throw new Error(`the partner cannot set up an event: ${path} ${JSON.stringify(r.body)}`)
    return r.body
  }
  const { id } = await asPartner('/v1/events', { name: 'Koncert partnera', date: new Date(world.clock.now() + 30 * 24 * 60 * MINUTE).toISOString(), venue: 'Klub', city: 'Warszawa', country: 'PL', currency: 'USD' })
  await asPartner(`/v1/events/${id}/tiers`, { name: 'Wstęp', price: 35, totalSupply: 500 })
  await asPartner(`/v1/events/${id}/publish`, {})
  return { ...shop, events: { usd, pln }, partner: { token: partnerKey, event: { id, tier: 'Wstęp', price: 35, currency: 'USD', supply: 500 } } }
}
