// What the other EVM stories share: a shop of their own, the public API as a client calls it, and the fee rules.
import type { Case, World } from '../../src/index.ts'
import { insist } from './customer.ts'
import { type Merchant, type Peltier, openShop } from './world.ts'

export const now = (world: World): number => Math.floor(world.clock.now() / 1000)
export const units = (dollars: number): bigint => BigInt(Math.round(dollars * 1e6))

export async function http<T = any>(p: Peltier, method: string, path: string, body?: object, key?: string): Promise<T> {
  const r = await fetch(`${p.api}${path}`, { method, headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) })
  const text = await r.text()
  if (!r.ok) throw Object.assign(new Error(`${method} ${path}: ${r.status}`), { status: r.status, body: text })
  return JSON.parse(text) as T
}

/** A shop of this story alone, so that what its wallets hold is exactly what this story paid. */
export function newShop(c: Case, world: World, p: Peltier, appFeeBps = 0): Promise<Merchant> {
  let tries = 0
  return insist(world, 'sklep zakłada konto', () => openShop(world, p, c.rng.fork(`shop${tries}`), appFeeBps, `${c.id}-more-${tries++}`))
}

/** `customer.open` for a payment session that somebody else already created (a link, a 402 challenge). */
export const withSession = (p: Peltier, session: { sessionId: string; clientSecret: string }): Peltier => ({ ...p, sdk: { ...p.sdk, createPaymentSession: async () => session } })

/** The most Peltier may keep of `sent` dollars: platform 0.8%, the shop's own cut, bridge 1%, signed swap slippage 2%. */
export const costs = (sent: number, o: { appFeeBps?: number; crossChain: boolean; swaps: boolean }): number =>
  sent * (0.008 + (o.appFeeBps ?? 0) / 10_000 + (o.crossChain ? 0.01 : 0) + (o.swaps ? 0.02 : 0)) + 0.02

/** What a careful payer sends so that `asked` arrives after every fee. */
export const gross = (asked: number): number => asked * 1.045 + 0.1
