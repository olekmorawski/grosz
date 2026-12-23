// A customer in a browser: the same SDK functions, in the same order, as the payment widget (useDepositSession).
import { type Address, type Hex, pad } from 'viem'
import { type Account, type Case, type Claim, type World, show, usd } from '../../src/index.ts'
import { type EvmChain, privateKeyToAccount } from '../../src/chains/evm.ts'
import { TRON_CHAIN_ID } from '../../src/chains/tron.ts'
import { type Merchant, type Peltier, token } from './world.ts'

export type Wallet = ReturnType<typeof privateKeyToAccount>
export const wallet = (c: Case): Wallet => privateKeyToAccount(c.rng.hex(32))

/** The same address on every simulated chain, as one place that holds money. */
export function everywhere(p: Peltier, label: string, address: Address): Account {
  const parts = p.dests.map((c) => c.account(label, address))
  return { label: `${label} ${address}`, read: async () => (await Promise.all(parts.map((a) => a.read()))).flat() }
}

/** A person tries again when the shop's server does not answer. */
export async function insist<T>(world: World, what: string, f: () => Promise<T>): Promise<T> {
  const until = world.clock.now() + 10_800_000
  for (;;) {
    try {
      return await f()
    } catch (e) {
      const status = (e as { status?: number }).status
      if ((status && status >= 400 && status < 500 && status !== 429) || world.clock.now() > until) throw new Error(`${what}: ${(e as Error).message} ${(e as { body?: string }).body ?? ''}`)
      await world.clock.sleep(4_000)
    }
  }
}

export interface Order {
  to: { chain: EvmChain; address: Address }
  /** Net USDC the recipient must get, in base units; none = whatever arrives. */
  amount?: bigint
  shop?: Merchant
  /** Where the browser says a refund should go. */
  refundTo?: Address
}
export interface Checkout {
  id: string
  burner: { address: Address; privateKey: Hex; signedAuths: object }
  /** The browser's keys to a shop's session. */
  auth?: { publishableKey: string; clientSecret: string }
  /** What the server says about this payment now. */
  status(): Promise<any>
  /** The browser tab stays open until this is called. */
  close(): void
}

/** Opens the payment page: a one-time address appears, and the page waits to sign for whatever arrives there. */
export async function open(c: Case, world: World, p: Peltier, o: Order): Promise<Checkout> {
  const { sdk } = p
  const now = () => Math.floor(world.clock.now() / 1000)
  const burner = await sdk.createBurnerWallet(p.built.delegate, sdk.pinnedChainIds('live'), c.rng.hex(32))
  c.track('transit', everywhere(p, 'jednorazowy adres płatności', burner.address))
  const refundTo = o.refundTo ?? o.to.address
  const standingRefund = await sdk.signStandingRefund(burner.privateKey, burner.address, refundTo, Object.keys(burner.signedAuths).map(Number), now() + 1_800 + 86_400)
  let auth: { publishableKey: string; clientSecret: string } | undefined
  let session: any
  if (o.shop) {
    const s = await insist<any>(world, 'sklep tworzy płatność', () => sdk.createPaymentSession(p.api, o.shop!.sk, { amount: o.amount!, order_id: c.id }))
    auth = { publishableKey: o.shop.pk, clientSecret: s.clientSecret }
    session = await insist(world, 'otwarcie płatności', () => sdk.registerBurnerToSession(p.api, s.sessionId, { burnerAddress: burner.address, signedAuths: burner.signedAuths, standingRefund, destinationChainId: o.to.chain.id }, auth))
  } else {
    session = await insist(world, 'otwarcie płatności', () =>
      sdk.registerSession(p.api, { burnerAddress: burner.address, signedAuths: burner.signedAuths, destinationAddress: o.to.address, destinationChainId: o.to.chain.id, standingRefund, ...(o.amount ? { amount: String(o.amount) } : {}) }))
  }
  c.say(`otwiera ${o.shop ? 'zakup w sklepie' : 'przelew'}${o.amount ? ` na ${Number(o.amount) / 1e6} USDC` : ' na dowolną kwotę'} do sieci ${o.to.chain.name} (sesja ${session.id})`)

  const status = () => sdk.getSession(p.api, session.id, auth)
  let live = true
  const signed = new Map<string, { intent: any; sig: Hex }>()
  // nobody keeps a tab open for days, and a tab that polls every 3 s slows every stuck world down
  const opened = world.clock.now()
  const closes = opened + 3 * 3_600_000
  // into Tron only Base pays the recipient itself; any other chain pays a Base address that this browser made and signed for
  const leg = o.to.chain.id === TRON_CHAIN_ID ? intoTron(c, world, p, { sessionId: session.id, burner: burner.address, recipient: o.to.address, refundTo, auth, expiresAt: session.expiresAt }) : undefined
  void (async () => {
    while (live && world.clock.now() < closes) {
      await world.clock.sleep(world.clock.now() - opened < 900_000 ? 3_000 : 60_000)
      const u = await status().catch(() => undefined)
      if (u?.status === 'swept' || u?.status === 'bounced') break
      if (!u || u.status !== 'detected' || !u.detectedToken || u.sourceChainId == null) continue
      const slot = `${u.sourceChainId}`
      let s = signed.get(slot)
      if (!s || BigInt(now()) > s.intent.deadline) {
        const through = u.sourceChainId === 8453 ? undefined : await leg?.(u.sourceChainId).catch((e: Error & { body?: string }) => (c.say(`nie da się jeszcze przygotować przejścia przez Base: ${e.body ?? e.message}`), null))
        if (through === null) continue
        const intent = {
          destChainId: BigInt(o.to.chain.id), destAddr: through ? pad(through) : sdk.intentDestAddr(o.to.address, o.to.chain.id, 'live'), amount: o.amount ?? 0n, deadline: BigInt(now() + 1_800),
          salt: sdk.deriveIntentSalt(session.id, burner.address, u.detectedToken, BigInt(u.detectedAmount)), inToken: u.detectedToken, maxIn: BigInt(u.detectedAmount),
          appFeeBps: BigInt(o.shop?.appFeeBps ?? 0), appFeeRecipient: o.shop?.appFeeBps ? o.shop.appFeeTo : `0x${'0'.repeat(40)}`, maxSlippageBps: 200n, minOut: 0n,
        }
        s = { intent, sig: await sdk.signIntent(burner.privateKey, burner.address, u.sourceChainId, intent) }
        signed.set(slot, s)
      }
      await sdk.commitIntent(p.api, session.id, { burner: burner.address, signedAuths: burner.signedAuths, intent: sdk.intentToJson(s.intent, o.to.address), intentSigs: { [u.sourceChainId]: s.sig }, auth }).then(
        () => (live = false),
        (e: Error & { status?: number; body?: string }) => e.status && e.status < 500 && c.say(`strona płatności dostaje odmowę: ${e.body ?? e.message}`),
      )
    }
  })()
  return { id: session.id, burner, auth, status, close: () => (live = false) }
}

/** The Base leg of a payment into Tron, made once and linked to the payment, as the widget does (its `hopRef`). */
function intoTron(c: Case, world: World, p: Peltier, x: { sessionId: string; burner: Address; recipient: string; refundTo: Address; auth?: object; expiresAt: number }): (chain: number) => Promise<Address> {
  let made: { baseBurner: Address } | undefined
  let linked = false
  return async (sourceChainId) => {
    const ttl = Math.max(1_800, x.expiresAt - Math.floor(world.clock.now() / 1000))
    if (!made) {
      made = (await p.sdk.createSendHopBurner(p.api, { mode: 'live', recipient: x.recipient, refundEvm: x.refundTo, sourceBurner: x.burner, implementationAddress: p.built.delegate, ttl, auth: x.auth })) as { baseBurner: Address }
      c.track('transit', everywhere(p, 'adres na Base po drodze na Trona', made.baseBurner))
    }
    if (!linked) await p.sdk.linkTronDestHop(p.api, { sourceSessionId: x.sessionId, sourceChainId, b2: made, auth: x.auth })
    linked = true
    return made.baseBurner
  }
}

/**
 * A customer whose payment failed comes back and asks for the money, as the SDK offers it: a refund signed with the page's
 * key for a token, the stored standing refund for the native coin. Ten minutes first: it may come back on its own.
 */
export async function reclaim(c: Case, world: World, p: Peltier, o: Order, page: Checkout): Promise<void> {
  const { sdk } = p
  const to = o.refundTo ?? o.to.address
  let since: number | undefined
  let tries = 0
  const gaveUp = world.clock.now() + 12 * 3_600_000
  while (tries < 6 && world.clock.now() < gaveUp) {
    await world.clock.sleep(60_000)
    const s = await page.status().catch(() => undefined)
    if (s?.status === 'swept' || s?.status === 'bounced') return
    if (s?.status !== 'failed') continue
    since ??= world.clock.now()
    if (world.clock.now() - since < 600_000) continue
    for (const chain of p.chains) {
      for (const h of await chain.holdings(page.burner.address).catch(() => [])) {
        if (usd(h) < 0.01) continue
        const t = chain.tokens.find((x) => x === h.asset)
        tries++
        c.say(`prosi o zwrot ${show(h)}`)
        await (async () => {
          if (!t) return sdk.submitRefundAll(p.api, page.id, 'native', chain.id, page.auth)
          const deadline = BigInt(Math.floor(world.clock.now() / 1000) + 1_800)
          const refund = { token: t.address, to, amount: h.amount, deadline, salt: sdk.deriveRefundSalt(`${page.id}/${tries}`, page.burner.address, t.address) }
          const signature = await sdk.signRefund(page.burner.privateKey, page.burner.address, chain.id, refund)
          return sdk.submitRefund(p.api, page.id, { ...refund, amount: String(h.amount), deadline: Number(deadline), signature, chain_id: chain.id })
        })().catch((e: Error & { body?: string }) => c.say(`zwrot odrzucony: ${e.body ?? e.message}`))
      }
    }
  }
}

/** Sends money to the one-time address from a wallet that belongs to this story alone. */
export async function send(c: Case, chain: EvmChain, from: Wallet, to: Address, symbol: string, dollars: number, how?: string): Promise<bigint> {
  const t = token(chain, symbol)
  const amount = BigInt(Math.max(1, Math.round((dollars / t.usd) * 1e6))) * 10n ** BigInt(t.decimals - 6)
  await chain.give(t, from.address, amount)
  await chain.landed(await chain.pay(from, t, to, amount))
  c.paid(t, amount, how)
  return amount
}

export const claimOf = (status: string): Claim =>
  status === 'swept' ? 'paid' : status === 'bounced' ? 'returned' : status === 'failed' || status === 'expired' ? 'failed' : 'open'
