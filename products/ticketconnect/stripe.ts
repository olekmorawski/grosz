// The part of Stripe the backend calls (payment intents, charges, refunds) plus signed webhooks, served by the gateway.
import { createHmac } from 'node:crypto'
import type { World } from '../../src/index.ts'

/** A name that resolves nowhere: if the proxy were ever skipped, the request could not reach the real Stripe. */
export const STRIPE_HOST = 'stripe.grosz'
const KEY = 'sk_test_grosz_fake_key'
const WEBHOOK_SECRET = 'whsec_grosz_fake_secret'
const MINUTE = 60_000

/** `none`: never sent; `twice`: two copies; `{ after }`: that late. */
export type Delivery = 'normal' | 'twice' | 'none' | { after: number }

export interface Intent {
  id: string
  amount: number
  currency: string
  status: 'requires_payment_method' | 'processing' | 'succeeded' | 'canceled'
  metadata: Record<string, string>
  method: string
  charge?: string
  refunded: number
  /** Every refund that was asked for, also the refused ones. */
  asked: number
  created: number
}
interface Refund {
  id: string
  payment_intent: string
  amount: number
  currency: string
  reason: string | null
  metadata: Record<string, string>
}

export class FakeStripe {
  readonly intents = new Map<string, Intent>()
  readonly refunds = new Map<string, Refund>()
  /** The same values go to the backend. */
  readonly env = { STRIPE_SECRET_KEY: KEY, STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET }
  /** The backend's address, for webhooks. */
  backend = ''
  /** The platform changes what it collected into the USDC it pays organizers and sellers with. */
  onCollected: (amount: number, currency: string) => Promise<unknown> = async () => {}
  private readonly world: World
  private readonly random
  private readonly keys = new Map<string, { sent: string; reply: { status: number; body: object } }>()
  private readonly waiting = new Map<string, Set<Promise<void>>>()
  private n = 0

  constructor(world: World) {
    this.world = world
    this.random = world.rng.fork('stripe')
    world.gateway.route(STRIPE_HOST, (q) => {
      if (q.headers.authorization !== `Bearer ${KEY}`) return error(401, 'invalid_request_error', 'Invalid API Key')
      const url = new URL(q.path, 'http://x')
      const params = new URLSearchParams(q.method === 'GET' ? url.search : q.body)
      const key = q.method === 'POST' ? String(q.headers['idempotency-key'] ?? '') : ''
      const sent = `${url.pathname} ${q.body}`
      const before = key ? this.keys.get(key) : undefined
      if (before) return before.sent === sent ? before.reply : error(400, 'idempotency_error', 'Keys for idempotent requests can only be used with the same parameters they were first used with')
      const reply = this.answer(q.method, url.pathname, params)
      // copy: what a key answered must not change with the object later
      if (key) this.keys.set(key, { sent, reply: { status: reply.status, body: structuredClone(reply.body) } })
      return reply
    })
  }

  /** Mixed case like the real ids: a product that lowercases them must still cope. */
  private id(prefix: string): string {
    const id = `${prefix}_3Gz${this.random.int(0, 1e9).toString(36).toUpperCase()}q${++this.n}`
    // STRIPE_IDS=lower hides case bugs on purpose, to see what lies behind them
    return process.env.STRIPE_IDS === 'lower' ? id.toLowerCase() : id
  }

  private answer(method: string, path: string, p: URLSearchParams): { status: number; body: any } {
    const [, , what, id, verb] = path.split('/')
    const ok = (body: object) => ({ status: 200, body })
    const missing = () => error(404, 'invalid_request_error', `No such object: ${id}`, 'resource_missing')
    const nested = (name: string) => Object.fromEntries([...p].filter(([k]) => k.startsWith(`${name}[`)).map(([k, v]) => [k.slice(name.length + 1, -1), v]))
    if (what === 'payment_intents') {
      if (method === 'POST' && !id) {
        const amount = Number(p.get('amount'))
        const currency = String(p.get('currency'))
        if (!Number.isSafeInteger(amount) || amount < (currency === 'pln' ? 200 : 50)) return error(400, 'invalid_request_error', 'Amount must be at least the minimum', 'amount_too_small')
        const pi: Intent = { id: this.id('pi'), amount, currency, status: 'requires_payment_method', metadata: nested('metadata'), method: p.get('payment_method_types[0]') ?? 'card', refunded: 0, asked: 0, created: this.world.clock.now() }
        this.intents.set(pi.id, pi)
        return ok(this.intent(pi))
      }
      const pi = this.intents.get(id)
      if (!pi) return missing()
      if (method === 'POST' && verb === 'cancel') {
        if (pi.status === 'succeeded') return error(400, 'invalid_request_error', 'You cannot cancel this PaymentIntent', 'payment_intent_unexpected_state')
        pi.status = 'canceled'
      }
      return ok(this.intent(pi, [...p.values()].includes('latest_charge')))
    }
    if (what === 'charges' && method === 'GET') {
      const pi = [...this.intents.values()].find((x) => x.charge === id)
      return pi ? ok(this.charge(pi)) : missing()
    }
    if (what === 'refunds') {
      if (method === 'GET') return this.refunds.has(id) ? ok(this.refund(this.refunds.get(id)!)) : missing()
      const pi = this.intents.get(String(p.get('payment_intent')))
      if (!pi || pi.status !== 'succeeded') return error(400, 'invalid_request_error', 'This PaymentIntent does not have a successful charge to refund.')
      const amount = Number(p.get('amount') ?? pi.amount - pi.refunded)
      pi.asked += amount
      if (pi.refunded >= pi.amount) return error(400, 'invalid_request_error', 'Charge has already been refunded.', 'charge_already_refunded')
      if (!(amount > 0) || amount > pi.amount - pi.refunded) return error(400, 'invalid_request_error', 'Refund amount is greater than unrefunded amount on charge', 'amount_too_large')
      pi.refunded += amount
      const refund = { id: this.id('re'), payment_intent: pi.id, amount, currency: pi.currency, reason: p.get('reason'), metadata: nested('metadata') }
      this.refunds.set(refund.id, refund)
      return ok(this.refund(refund))
    }
    this.world.fail('symulator', `Udawany Stripe nie zna zapytania ${method} /v1/${what}`)
    return error(404, 'invalid_request_error', 'Unrecognized request URL')
  }

  private intent(pi: Intent, expand = false): object {
    return { id: pi.id, object: 'payment_intent', amount: pi.amount, amount_received: pi.status === 'succeeded' ? pi.amount : 0, currency: pi.currency, status: pi.status, livemode: false,
      metadata: pi.metadata, payment_method_types: [pi.method], client_secret: `${pi.id}_secret_grosz`, created: Math.floor(pi.created / 1000),
      latest_charge: pi.charge ? (expand ? this.charge(pi) : pi.charge) : null, application_fee_amount: null, transfer_data: null }
  }
  private charge(pi: Intent): object {
    const fee = Math.round(pi.amount * 0.015) + 100
    return { id: pi.charge, object: 'charge', livemode: false, amount: pi.amount, amount_captured: pi.amount, amount_refunded: pi.refunded, refunded: pi.refunded === pi.amount, currency: pi.currency,
      paid: true, captured: true, status: 'succeeded', payment_intent: pi.id, transfer: null, transfer_data: null,
      balance_transaction: { id: `txn_${pi.charge!.slice(3)}`, amount: pi.amount, fee, net: pi.amount - fee },
      // one card per buyer
      payment_method_details: pi.method === 'card' ? { type: 'card', card: { fingerprint: `fp_${pi.metadata.buyerAddress?.slice(2, 14)}` } } : { type: pi.method } }
  }
  private refund(r: Refund): object {
    return { ...r, object: 'refund', status: 'succeeded' }
  }

  /** The buyer's bank answers: what Stripe.js or the banking app does after the backend made the intent. */
  async confirm(id: string, ok: boolean, webhook: Delivery = 'normal'): Promise<void> {
    const pi = this.intents.get(id)!
    if (pi.status === 'succeeded' || pi.status === 'canceled') return
    if (ok) {
      pi.status = 'succeeded'
      pi.charge = this.id('ch')
      await this.onCollected(pi.amount, pi.currency)
    } else pi.status = 'requires_payment_method'
    this.send(pi, ok ? 'payment_intent.succeeded' : 'payment_intent.payment_failed', webhook)
  }

  /** Resolves when every webhook about this intent has been taken. */
  async delivered(id: string): Promise<void> {
    await Promise.all(this.waiting.get(id) ?? [])
  }

  private send(pi: Intent, type: string, how: Delivery): void {
    if (how === 'none') return
    const payload = JSON.stringify({ id: this.id('evt'), object: 'event', type, livemode: false, api_version: '2025-01-27.acacia', created: Math.floor(this.world.clock.now() / 1000), data: { object: this.intent(pi) } })
    const soon = 500 + this.random.next() * 3_000
    const first = typeof how === 'object' ? how.after : this.random.chance(0.08) ? (2 + this.random.next() * 15) * MINUTE : soon
    const copies = [first]
    if (how === 'twice' || (how === 'normal' && this.random.chance(0.15))) copies.push(first + this.random.next() * 2 * MINUTE)
    const all = this.waiting.get(pi.id) ?? new Set()
    for (const after of copies) all.add(this.deliver(payload, after))
    this.waiting.set(pi.id, all)
  }

  private async deliver(payload: string, after: number): Promise<void> {
    await this.world.clock.sleep(after)
    for (const pause of [10_000, MINUTE, 5 * MINUTE, 15 * MINUTE, 30 * MINUTE, 60 * MINUTE, 0]) {
      const t = Math.floor(this.world.clock.now() / 1000)
      const v1 = createHmac('sha256', WEBHOOK_SECRET).update(`${t}.${payload}`).digest('hex')
      const r = await fetch(`${this.backend}/api/payments/stripe/webhook`, { method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': `t=${t},v1=${v1}` }, body: payload, signal: AbortSignal.timeout(30_000) }).catch(() => undefined)
      if (r?.ok) return
      // the server being down is its day; a signed webhook turned away is a finding
      if (r && r.status < 500) this.world.fail('powiadomienie', `Backend odrzuca podpisane powiadomienie Stripe: HTTP ${r.status}`)
      if (pause) await this.world.clock.sleep(pause)
    }
  }
}

function error(status: number, type: string, message: string, code?: string): { status: number; body: object } {
  return { status, body: { error: { type, message, code } } }
}
