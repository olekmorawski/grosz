// Peltier's world: a few real EVM chains with its contracts, the bridge, the exchange, a database, and every program that
// runs in production.
import { type Address, type Hex, pad, toHex } from 'viem'
import { EvmChain, type Token, privateKeyToAccount, sim } from '../../src/chains/evm.ts'
import { type Rng, type World, freePort } from '../../src/index.ts'
import { Across } from '../../src/services/across.ts'
import { Postgres } from '../../src/services/postgres.ts'
import { startPrices, startUniswap } from '../../src/services/uniswap.ts'
import { parts } from './parts.ts'
import { type Built, type ChainRow, HOP_FORWARDER, KEEPER, KEYS, ROUTER, STEALTH_FORWARDER, SUBSCRIPTIONS, TREASURY, built } from './prepare.ts'

export interface Merchant {
  sk: string
  pk: string
  secret: string
  appFeeBps: number
  appFeeTo: Address
  settlesTo: Record<number, Address>
}
export interface WebhookEvent {
  id: string
  type: string
  data: any
  raw: string
  signature: string
  /** Simulated unix seconds when the shop got it. */
  at: number
}
export interface Peltier {
  api: string
  built: Built
  sdk: any
  /** Where people pay. */
  chains: EvmChain[]
  /** Where money can arrive: the same chains and HyperEVM, which never takes a deposit. */
  dests: EvmChain[]
  row: Record<number, ChainRow>
  db: Postgres
  merchants: Merchant[]
  /** Every webhook a shop received, in order. */
  events: WebhookEvent[]
  /** What the watchdog wrote to Telegram. */
  alerts: string[]
  /** What the parts keep for their scenarios, by part name. */
  extra: Record<string, any>
  across: Across
}

const NATIVE: Record<number, { symbol: string; usd: number }> = { 137: { symbol: 'POL', usd: 0.4 }, 143: { symbol: 'MON', usd: 0.03 }, 999: { symbol: 'HYPE', usd: 30 } }
const BLOCK_MS: Record<number, number> = { 1: 12_000, 42161: 1_000, 143: 1_000, 999: 1_000 }
const OWNER_SLOT = '0xffffffffffffffffffffffffffffffffffffffffffffffffffffffff74873927'
/** Made-up addresses: the backend takes any token, only USDC and the wrapped coin are pinned. */
const TOKENS: Record<string, { decimals: number; usd: number; at: Address; pool: boolean; silent?: boolean }> = {
  USDT: { decimals: 6, usd: 1, at: '0x00000000000000000000000000000000DaC17f95', pool: true, silent: true },
  DAI: { decimals: 18, usd: 1, at: '0x000000000000000000000000000000006b175474', pool: true },
  LINK: { decimals: 18, usd: 14, at: '0x0000000000000000000000000000000051491077', pool: true },
  OBCY: { decimals: 18, usd: 0.02, at: '0x00000000000000000000000000000000000B5c1a', pool: false },
}

export const usdc = (chain: EvmChain): Token => chain.tokens[0]
export const token = (chain: EvmChain, symbol: string): Token | EvmChain['native'] =>
  symbol === 'NATIVE' ? chain.native : symbol === 'WRAPPED' ? chain.tokens[1] : chain.tokens.find((t) => t.symbol === symbol)!

/** A chain that only receives: USDC, the bridges' contracts, and gas for the account that delivers there. */
async function startReceiver(world: World, row: ChainRow, b: Built): Promise<EvmChain> {
  const chain = await EvmChain.start(world, { id: row.chainId, name: row.name, blockMs: BLOCK_MS[row.chainId], native: NATIVE[row.chainId], maxReorg: Math.max(0, Math.min(3, row.confirmationDepth - 2)) })
  await chain.token({ symbol: 'USDC', name: 'USD Coin', decimals: 6, usd: 1, at: row.usdc })
  await chain.wrapped(row.wrappedNative)
  await chain.place({ code: b.code[row.chainId].stealth }, STEALTH_FORWARDER)
  if (row.venues.cctpTokenMessengerV2) await chain.place(sim.SimTokenMessenger, row.venues.cctpTokenMessengerV2)
  for (const who of [KEEPER.address, privateKeyToAccount(KEYS.x402).address]) await chain.call('anvil_setBalance', [who, toHex(10n ** 24n)])
  return chain
}

async function startChain(world: World, row: ChainRow, b: Built, quiet = false): Promise<EvmChain> {
  const chain = await EvmChain.start(world, { id: row.chainId, name: row.name, blockMs: quiet ? 300_000 : BLOCK_MS[row.chainId], native: NATIVE[row.chainId], maxReorg: Math.max(0, Math.min(3, row.confirmationDepth - 2)) })
  const code = b.code[row.chainId]
  // the watchdog reads balances on every chain, so even a quiet one has the tokens it asks about
  if (quiet) {
    await chain.place({ code: code.delegate }, b.delegate)
    await chain.token({ symbol: 'USDC', name: 'USD Coin', decimals: 6, usd: 1, at: row.usdc })
    await chain.wrapped(row.wrappedNative)
    return chain
  }
  const put = (at: Address, c: Hex) => chain.place({ code: c }, at)
  await Promise.all([put(b.delegate, code.delegate), put(b.registry, code.registry), put(STEALTH_FORWARDER, code.stealth), put(SUBSCRIPTIONS, code.subscriptions), put(HOP_FORWARDER, code.hop)])
  await chain.call('anvil_setStorageAt', [b.registry, OWNER_SLOT, pad(chain.faucet.address, { size: 32 })])
  const dollar = await chain.token({ symbol: 'USDC', name: 'USD Coin', decimals: 6, usd: 1, at: row.usdc })
  const wrapped = await chain.wrapped(row.wrappedNative)
  const factory = row.venues.uniswapV3Factory
  if (factory) await chain.pool(factory, dollar, wrapped)
  for (const [symbol, t] of Object.entries(TOKENS)) {
    const made = await chain.token({ symbol, ...t })
    if (factory && t.pool) await chain.pool(factory, dollar, made)
  }
  if (row.venues.cctpTokenMessengerV2) await chain.place(sim.SimTokenMessenger, row.venues.cctpTokenMessengerV2)
  await chain.act(b.registry, b.abi.VenueRegistry, 'setRouter', [ROUTER])
  for (const who of [KEEPER.address, privateKeyToAccount(KEYS.x402).address]) await chain.call('anvil_setBalance', [who, toHex(10n ** 24n)])
  return chain
}

export async function startPeltier(world: World, rng: Rng, howMany = 4): Promise<Peltier> {
  const b = built()
  const all = b.chains.filter((c) => b.code[c.chainId] && !c.destOnly)
  // Base always: the most used one; the others take turns
  const others = all.filter((c) => c.chainId !== 8453).map((c) => [rng.next(), c] as const).sort((x, y) => x[0] - y[0]).map((x) => x[1])
  const needed = [8453, ...parts.flatMap((x) => x.needs ?? [])].map((id) => all.find((c) => c.chainId === id)!)
  const rows = [...new Set([...needed, ...others])].slice(0, howMany)
  // the backend wants every pinned chain to answer; nobody pays on the quiet ones and no workers run there
  const quiet = all.filter((c) => !rows.includes(c))
  const receivers = b.chains.filter((c) => b.code[c.chainId] && c.destOnly)
  const [far, chains, silent, db] = await Promise.all([Promise.all(receivers.map((r) => startReceiver(world, r, b))), Promise.all(rows.map((r) => startChain(world, r, b))), Promise.all(quiet.map((r) => startChain(world, r, b, true))), Postgres.start(world)])
  const dests = [...chains, ...far]
  const row = Object.fromEntries([...rows, ...receivers].map((r) => [r.chainId, r]))
  // how many bridge deposits nobody takes differs from day to day
  const unfilled = 0.05 + rng.fork('unfilled').next() * 0.35
  world.note(`most: ${Math.round(unfilled * 100)}% przelewów nikt nie obsłuży`)
  const spokes = new Map(dests.map((c) => [c, row[c.id].venues.acrossSpokePool!]))
  const across = await Across.start(world, { spokes: new Map(spokes), unfilled })
  await startUniswap(world, { chains: new Map(chains.map((c) => [c, ROUTER])), spokes })
  startPrices(world, chains, Object.fromEntries(rows.map((r) => [r.chainId, r.slugs.defillama])))

  const alerts: string[] = []
  world.gateway.route('api.telegram.org', (q) => {
    alerts.push(String(q.json().text))
    return { body: { ok: true, result: {} } }
  })
  const events: WebhookEvent[] = []
  world.gateway.route('shop', (q) => {
    const body = q.json()
    events.push({ id: String(q.headers['idempotency-key']), type: body.type ?? body.event_type, data: body.data ?? body, raw: q.body, signature: String(q.headers['peltier-signature'] ?? ''), at: Math.floor(world.clock.now() / 1000) })
    return { body: { ok: true } }
  })

  const port = await freePort()
  const api = `http://127.0.0.1:${port}`
  const p: Peltier = { api, built: b, sdk: await import(b.sdk), chains, dests, row, db, merchants: [], events, alerts, extra: {}, across }
  const added = await Promise.all(parts.map(async (x) => (await x.start?.(world, rng.fork(x.name), p)) ?? {}))
  const env: Record<string, string> = {
    ...world.gateway.proxyEnv(),
    RUST_LOG: process.env.PELTIER_LOG ?? 'peltier=info', RUST_BACKTRACE: '0', DATABASE_URL: db.url, DB_MAX_CONNECTIONS: '8', LISTEN_ADDR: `127.0.0.1:${port}`,
    RELAYER_PRIVATE_KEY: KEYS.keeper, X402_RELAYER_PRIVATE_KEY: KEYS.x402, TREASURY_ADDRESS: TREASURY, DELEGATE_ADDRESS: b.delegate, FEE_BPS: '80',
    UNISWAP_API_KEY: 'sim', MERCHANT_MODE: 'true', ADMIN_API_KEY: 'sim-admin', WEBHOOK_ALLOW_INSECURE: 'true', CORS_ALLOWED_ORIGINS: 'http://localhost:5173',
    STEALTH_FORWARDER_ADDRESS: STEALTH_FORWARDER, SUBSCRIPTIONS_ADDRESS: SUBSCRIPTIONS, TELEGRAM_BOT_TOKEN: 'sim', TELEGRAM_CHAT_ID: '1',
    HEALTH_INDEXER_CHAINS: rows.map((r) => r.chainId).join(','),
    ...Object.fromEntries(['RELAY', 'ACTIVATION', 'X402', 'CCTP_MINT', 'TRON_STEALTH'].map((k) => [`PUBLIC_${k}_DAILY_LIMIT`, '10000'])),
    ...Object.fromEntries([...dests, ...silent].map((c) => [`RPC_URL_${c.id}`, c.rpc])),
    ...Object.assign({}, ...added.map((a) => a.env)),
  }
  const program = (name: string, ...args: string[]) => ({ name, command: b.bin, args, env, restart: true, cwd: world.dir })
  const programs = added.flatMap((a) => a.programs ?? []).map((x) => ({ ...program(x.name, ...x.args), env: { ...env, ...x.env } }))
  await world.run({ ...program('api', 'api'), ready: async () => (await fetch(`${api}/health`)).status > 0 })
  await Promise.all([
    world.run(program('webhooks', 'webhooks')),
    world.run(program('watchdog', 'watchdog')),
    ...programs.map((x) => world.run(x)),
    ...rows.flatMap((r) => ['indexer', 'sweeper', 'subscriptions'].map((w) => world.run(program(`${w}-${r.name}`, w, '--chain-id', String(r.chainId))))),
  ])
  for (const appFeeBps of [0, 150]) p.merchants.push(await openShop(world, p, rng, appFeeBps))
  for (const x of parts) await x.open?.(world, rng.fork(`${x.name} open`), p)
  return p
}

/** A merchant account with a webhook address and a wallet on every chain. `name` must be new: an e-mail opens one account. */
export async function openShop(world: World, p: Peltier, rng: Rng, appFeeBps: number, name = `${appFeeBps}`): Promise<Merchant> {
  const call = async (method: string, path: string, body: object, key?: string) => {
    const r = await fetch(`${p.api}${path}`, { method, headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) }, body: JSON.stringify(body) })
    if (!r.ok) throw Object.assign(new Error(`${method} ${path}: ${r.status} ${await r.text()}`), { status: r.status })
    return (await r.json()) as any
  }
  const who = (n: string) => privateKeyToAccount(rng.fork(`shop${appFeeBps}${n}`).hex(32)).address
  const { secret_key: sk, publishable_key: pk } = await call('POST', '/v1/merchants', { email: `shop${name}@example.com`, name: 'Sklep' })
  const settlesTo: Merchant['settlesTo'] = {}
  for (const c of p.dests) {
    settlesTo[c.id] = who(`${c.id}`)
    await call('PUT', `/v1/destinations/${c.id}`, { address: settlesTo[c.id] }, sk)
  }
  const appFeeTo = who('fee')
  if (appFeeBps) await call('PUT', '/v1/app-fee', { app_fee_bps: appFeeBps, app_fee_address_evm: appFeeTo }, sk)
  const hook = await call('PUT', '/v1/webhook_endpoints', { url: world.gateway.url('shop').replace('127.0.0.1', 'localhost') }, sk)
  return { sk, pk, secret: hook.signing_secret, appFeeBps, appFeeTo, settlesTo }
}

