import { type Address, type Hex, encodeFunctionData, erc20Abi } from 'viem'
import type { Case, Claim, World } from '../../src/index.ts'
import { privateKeyToAccount } from '../../src/chains/evm.ts'
import { type Answer, type Event, HOT, type Shop, call, insist } from './world.ts'

export interface Plan {
  success: boolean
  error?: string
  walletTotalUsdc: string
  eligible: boolean
  listingId?: number
  totalUsdc?: string
}
export interface Payment {
  hash: Hex
  body: { txHash: Hex; orderId: string; orderType: 'event' | 'marketplace' | 'primary_onchain'; buyerAddress: Address; tier?: string; quantity?: number; offerId?: string; discountCode?: string }
  accepted?: boolean
  /** The contract turned the purchase down: the money never left the customer. */
  refused?: boolean
}

const worst = (a: Claim, b?: Claim): Claim => (['open', 'paid', 'failed', 'returned'] as const).find((x) => x === a || x === b)!
const FINAL: Record<string, Claim> = { confirmed: 'paid', completed: 'paid', failed: 'failed', expired: 'failed', not_found: 'failed' }
const VALID = ['active', 'minted', 'transferred', 'used']

/** One person with the Gettix app: a wallet, a session, an address on the internet. */
export class Customer {
  readonly c: Case
  readonly shop: Shop
  readonly world: World
  readonly wallet
  readonly address: Address
  readonly payments: Payment[] = []
  /** What one ticket of this order is worth: its price when the order was made, in USDC base units. */
  unit = 0n
  private readonly did: string
  private readonly ip: string
  /** On the chain, whether or not the product noticed. */
  sent = 0n
  /** Money that rightly left: what a ticket cost that was sold on. */
  spent = 0n

  constructor(c: Case, world: World, shop: Shop, who = '') {
    this.c = c
    this.shop = shop
    this.world = world
    this.wallet = privateKeyToAccount(c.rng.hex(32))
    this.address = this.wallet.address
    this.did = `did:privy:${c.id}${who}`
    this.ip = `10.${[2, 4, 6].map((i) => parseInt(this.address.slice(i, i + 2), 16)).join('.')}`
    const { chain, usdc } = shop
    c.track('payer', chain.account('portfel klienta', this.address))
    c.track('recipient', { label: 'ważne bilety klienta', read: async () => [{ asset: usdc, amount: this.unit * BigInt((await this.tickets()).length) }] })
    c.track('transit', { label: 'kasa TicketConnect, a klient nie ma za to biletu', read: async () => {
      const [back, tickets] = await Promise.all([chain.balance(usdc, this.address), this.tickets()])
      const amount = this.sent - this.spent - back - this.unit * BigInt(tickets.length)
      return [{ asset: usdc, amount: amount > 0n ? amount : 0n }]
    } })
    const others = c.claim
    c.claim = async () => (await this.claim(await others?.())) ?? 'failed'
    c.after(() => this.explain())
  }

  async signUp(): Promise<this> {
    const now = new Date(this.world.clock.now())
    await this.shop.db.collection('users').insertOne({ walletAddress: this.address.toLowerCase(), privyDid: this.did, createdAt: now, updatedAt: now })
    return this
  }

  private get as() {
    return { token: this.shop.customerToken(this.did), ip: this.ip }
  }
  ask<T = any>(path: string, body?: object): Promise<Answer<T>> {
    return insist<T>(this.shop, path, { ...this.as, body })
  }

  /** Tickets this customer can enter with, as the product's records and the chain agree. */
  async tickets(): Promise<any[]> {
    const rows = await this.shop.db.collection('tickets').find({ ownerAddress: this.address.toLowerCase(), status: { $in: VALID } }).toArray()
    return rows.filter((t: any) => !t.refundOperation)
  }

  async plan(e: Event, quantity: number, discountCode?: string): Promise<Plan> {
    const q = new URLSearchParams({ tier: e.tier, quantity: String(quantity), buyerAddress: this.address, ...(discountCode ? { discountCode } : {}) })
    const { body } = await this.ask<Plan>(`/api/events/${e.id}/checkout-plan?${q}`)
    if (!body.success) throw new Error(`no price for the order: ${body.error}`)
    this.unit = BigInt(body.walletTotalUsdc) / BigInt(quantity)
    return body
  }

  /** Sends the money the way the plan says; `amount` instead of the asked one for customers who get it wrong. */
  async pay(e: Event, quantity: number, plan: Plan, o: { amount?: bigint; discountCode?: string; how?: string } = {}): Promise<Payment> {
    const { chain, usdc, contract, abi } = this.shop
    const onChain = plan.eligible && o.amount === undefined
    const amount = o.amount ?? BigInt(plan.walletTotalUsdc)
    await chain.give(usdc, this.address, amount)
    const offered = (how: string) => {
      this.sent += amount
      this.c.paid(usdc, amount, how)
    }
    const refused = (e: unknown) => {
      if (!/revert/i.test(String(e))) return this.c.fail('scenariusz', String(e))
      payment.refused = true
      offered('kontrakt odrzuca zakup, pieniądze zostają u klienta:')
    }
    let hash: Hex = '0x'
    let error: unknown
    if (onChain) {
      await chain.landed(await chain.send(this.wallet, { to: usdc.address, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [contract, amount] }) }))
      hash = await chain.send(this.wallet, { to: contract, data: encodeFunctionData({ abi, functionName: 'buyPrimaryMany', args: [BigInt(plan.listingId!), BigInt(quantity)] }) }).catch((e) => ((error = e), '0x' as Hex))
    } else hash = await chain.pay(this.wallet, usdc, HOT.address, amount)
    const payment: Payment = { hash, body: { txHash: hash, orderId: e.id, orderType: onChain ? 'primary_onchain' : 'event', buyerAddress: this.address, tier: e.tier, quantity,
      ...(onChain ? { offerId: String(plan.listingId) } : {}), ...(o.discountCode ? { discountCode: o.discountCode } : {}) } }
    if (error) return refused(error), payment
    this.payments.push(payment)
    void chain.landed(hash).then(() => offered(`${o.how ?? 'płaci'} ${onChain ? 'przez kontrakt' : 'na portfel platformy'}`), (e) => {
      if (/revert/i.test(String(e))) this.payments.splice(this.payments.indexOf(payment), 1)
      refused(e)
    })
    return payment
  }

  /** What the app does right after the wallet has sent the money: two tries, the second only after a network error. */
  async submitAsApp(p: Payment): Promise<boolean> {
    for (let attempt = 1; ; attempt++) {
      if (p.refused) return false
      const r = await call(this.shop, '/api/payments/submit', { ...this.as, body: p.body }).catch((e) => ({ status: 0, body: { error: `network: ${e}` } }))
      if (r.status === 202) return (p.accepted = true)
      this.c.say(`aplikacja zgłasza wpłatę, odpowiedź ${r.status}: ${r.body.error ?? r.body.message}`)
      if (attempt === 2 || !/network|failed to fetch/i.test(String(r.body.error))) return false
      await this.world.clock.sleep(1_000)
    }
  }

  /** Someone who does not give up: reports the payment until it is taken. */
  async submitPatiently(p: Payment, tries = 60): Promise<boolean> {
    let said = ''
    for (let i = 0; i < tries && !p.refused; i++) {
      const r = await call(this.shop, '/api/payments/submit', { ...this.as, body: p.body }).catch((e) => ({ status: 0, body: { error: String(e) } }))
      if (r.status === 202) {
        this.c.say('wpłata przyjęta')
        return (p.accepted = true)
      }
      const text = `zgłasza wpłatę, odpowiedź ${r.status}: ${r.body.error ?? r.body.message}`
      if (text !== said) this.c.say((said = text))
      await this.world.clock.sleep(20_000)
    }
    return false
  }

  /** Pays and reports the payment until it is taken. */
  async buy(e: Event, quantity: number, o: Parameters<Customer['pay']>[3] & { rail?: 'wallet' } = {}): Promise<Payment> {
    const plan = await this.plan(e, quantity, o.discountCode)
    const p = await this.pay(e, quantity, o.rail ? { ...plan, eligible: false } : plan, o)
    await this.submitPatiently(p)
    return p
  }

  /** Waits for tickets one can enter with. */
  async wait(count: number, minutes = 30): Promise<any[]> {
    for (const until = this.world.clock.now() + minutes * 60_000; ; await this.world.clock.sleep(10_000)) {
      const t = await this.tickets()
      if (t.length >= count || this.world.clock.now() > until) return t
    }
  }

  async refund(ticketId: string): Promise<Answer> {
    const r = await this.ask(`/api/tickets/${ticketId}/refund`, { ownerAddress: this.address })
    this.c.say(`prosi o zwrot biletu: ${r.body.success ? 'zgoda' : r.body.error}`)
    return r
  }

  /** The product's last word on everything this customer paid; nothing to say about someone who paid nothing. */
  private async claim(others?: Claim): Promise<Claim | undefined> {
    const all = await Promise.all(this.payments.map(async (p) => FINAL[(await call(this.shop, `/api/payments/status/${p.hash}`, this.as)).body.status] ?? 'open'))
    if (!all.length) return others
    // money taken, ticket still being issued in the chain: the product shows it as in progress
    if (await this.shop.db.collection('tickets').countDocuments({ ownerAddress: this.address.toLowerCase(), status: 'processing' })) return worst('open', others)
    return worst(all.includes('open') ? 'open' : all.includes('paid') ? 'paid' : 'failed', others)
  }

  /** The product's own records, for the story of a case that went wrong. */
  private async explain(): Promise<void> {
    if (!this.c.findings.length) return
    for (const { hash } of this.payments) {
      const [tx, claim] = await Promise.all([this.shop.db.collection('payment_transactions').findOne({ txHash: hash }), this.shop.db.collection('paymentclaims').findOne({ txHash: hash })])
      this.c.say(`zapisy TicketConnect o ${hash.slice(0, 10)}: wpłata ${tx ? `${tx.status}, zamówienie ${tx.orderId ?? 'brak'}` : 'nieznana'}; rozliczenie ${JSON.stringify(claim ? { stan: claim.state, powód: claim.order?.fulfillmentError } : null)}`)
    }
  }
}
