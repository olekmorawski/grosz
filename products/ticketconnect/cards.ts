// Card and BLIK stories, each the way the Gettix app does it: create-intent, Stripe confirms, POST purchase with stripe_pi_<id>.
import { encodeFunctionData, erc20Abi } from 'viem'
import { privateKeyToAccount } from '../../src/chains/evm.ts'
import type { Asset, Case, Rng, Scenario, World } from '../../src/index.ts'
import { Customer } from './customer.ts'
import type { Delivery, Intent } from './stripe.ts'
import { type Event, type Shop, insist } from './world.ts'

const MINUTE = 60_000
const PLN_PER_USD = 3.7
const VALID = ['active', 'minted', 'transferred', 'used']
/** Card money is its own asset, in minor units. */
export const money = (currency: string): Asset => ({ symbol: currency.toUpperCase(), chain: 'karta', decimals: 2, usd: currency.toLowerCase() === 'pln' ? 1 / PLN_PER_USD : 1 })
const zl = (amount: number, currency: string) => `${(amount / 100).toFixed(2)} ${currency.toUpperCase()}`

type Rail = 'usd' | 'pln'
type Method = 'card' | 'blik'
const rail = (r: Rng): Rail => (r.chance(0.5) ? 'usd' : 'pln')
const upper = (r: Rail) => r.toUpperCase()
/** BLIK is in złoty only. */
const how = (r: Rng): { event: Rail; method: Method } => {
  const method: Method = r.chance(0.4) ? 'blik' : 'card'
  return { method, event: method === 'blik' ? 'pln' : rail(r) }
}

/** What one ticket bought with this reference cost. */
const unitOf = (shop: Shop, ref: string): { pi: Intent; cents: number } | undefined => {
  const lower = ref.toLowerCase()
  for (const pi of shop.stripe.intents.values()) if (lower.endsWith(pi.id.toLowerCase())) return { pi, cents: pi.amount / Number(pi.metadata.quantity || 1) }
}
const refOf = (t: any): string => String(t.purchaseTxHash ?? t.metadata?.purchaseTxHash ?? '')

/** A person paying by card or BLIK. */
class Buyer extends Customer {
  private readonly mine = new Set<string>()
  /** Tickets whose price is not what their first purchase says (bought second hand). */
  readonly paidFor = new Map<string, number>()
  /** Currency of a ticket that was sold on. */
  soldOn: { cents: number; currency: string } | undefined

  constructor(c: Case, world: World, shop: Shop, who = '') {
    super(c, world, shop, who)
    // no crypto books for a card buyer: USDC a seller receives for a resale is the other buyer's money
    c.accounts.length -= 3
    c.claim = undefined
    const sum = async (kind: 'refunded' | 'tickets' | 'stuck') => {
      const held = await this.value()
      return (['pln', 'usd'] as const).map((currency) => {
        const intents = [...this.mine].map((id) => shop.stripe.intents.get(id)!).filter((pi) => pi.currency === currency && pi.status === 'succeeded')
        const refunded = intents.reduce((s, pi) => s + pi.refunded, 0)
        const tickets = held.filter((h) => h.currency === currency).reduce((s, h) => s + h.cents, 0)
        const sold = this.soldOn?.currency === currency ? this.soldOn.cents : 0
        const stuck = intents.reduce((s, pi) => s + pi.amount, 0) - refunded - tickets - sold
        const amount = kind === 'refunded' ? refunded : kind === 'tickets' ? tickets : Math.max(0, stuck)
        return { asset: money(currency), amount: BigInt(Math.round(amount)) }
      })
    }
    c.track('payer', { label: 'zwroty na kartę klienta', read: () => sum('refunded') })
    c.track('recipient', { label: 'ważne bilety kupione kartą', read: () => sum('tickets') })
    c.track('transit', { label: 'konto Stripe TicketConnect, a klient nie ma za to biletu', read: () => sum('stuck') })
  }

  private async value(): Promise<{ currency: string; cents: number }[]> {
    return (await this.tickets()).flatMap((t) => {
      const u = unitOf(this.shop, refOf(t))
      return u ? [{ currency: u.pi.currency, cents: this.paidFor.get(t.ticketId) ?? u.cents }] : []
    })
  }

  async intent(body: object, method: Method): Promise<Intent | undefined> {
    const r = await this.ask('/api/payments/stripe/create-intent', { ...body, paymentMethodType: method, buyerAddress: this.address })
    if (!r.body.success) return void this.c.say(`nie może zacząć płatności: ${r.body.error}`)
    this.mine.add(r.body.paymentIntentId)
    return this.shop.stripe.intents.get(r.body.paymentIntentId)!
  }
  order(e: Event, quantity: number, method: Method, discountCode?: string): Promise<Intent | undefined> {
    return this.intent({ eventId: e.id, tier: e.tier, quantity, ...(discountCode ? { discountCode } : {}) }, method)
  }

  /** The bank takes the money or refuses. */
  async confirm(pi: Intent, ok = true, webhook: Delivery = 'normal'): Promise<boolean> {
    await this.shop.stripe.confirm(pi.id, ok, webhook)
    if (ok) this.c.paid(money(pi.currency), BigInt(pi.amount), pi.method === 'blik' ? 'płaci BLIK-iem' : 'płaci kartą')
    else this.c.say('bank odmawia płatności')
    return ok
  }

  /** The app's call after a successful payment; it comes again while the server does not answer. */
  async purchase(e: Event, quantity: number, pi: Intent, o: { discountCode?: string; prefix?: string; say?: boolean } = {}): Promise<boolean> {
    const r = await this.ask(`/api/events/${e.id}/purchase`, { tier: e.tier, quantity, txHash: `${o.prefix ?? 'stripe_pi'}_${pi.id}`, buyerAddress: this.address, ...(o.discountCode ? { discountCode: o.discountCode } : {}) })
    this.c.say(`aplikacja prosi o bilety: ${r.body.success ? 'wydane' : `odpowiedź ${r.status}: ${r.body.error}`}`)
    return !!r.body.success
  }

  async buyByCard(e: Event, quantity: number, method: Method = 'card', discountCode?: string): Promise<Intent | undefined> {
    const pi = await this.order(e, quantity, method, discountCode)
    if (!pi) return
    await this.confirm(pi)
    await this.purchase(e, quantity, pi, { discountCode })
    return pi
  }

  /** Every webhook has arrived and the backend has had time to act on it. */
  async rest(): Promise<void> {
    await Promise.all([...this.mine].map((id) => this.shop.stripe.delivered(id)))
    await this.world.clock.sleep(5 * MINUTE)
    for (const id of this.mine) {
      const pi = this.shop.stripe.intents.get(id)!
      if (pi.refunded) this.c.say(`Stripe oddał ${zl(pi.refunded, pi.currency)} z ${zl(pi.amount, pi.currency)}`)
    }
  }
}

const buyer = (c: Case, w: World, shop: Shop, who?: string) => new Buyer(c, w, shop, who).signUp()
const story = <P>(name: string, weight: number, plan: (r: Rng) => P, play: (c: Case, p: P, w: World, shop: Shop) => Promise<void>): Scenario<Shop, P> => ({ name, weight, plan, play })
const cancel = async (c: Case, w: World, shop: Shop, e: Event) => {
  for (let i = 0; i < 2; i++) {
    const r = await insist(shop, `/api/events/${e.id}/cancel`, { token: shop.organizer(), body: {} })
    c.say(`organizator odwołuje koncert: ${r.body.success ? r.body.message : `${r.body.error} ${[...new Set((r.body.failures ?? []).map((f: any) => f.error))].join('; ')}`}`)
    if (r.body.success) return
    await w.clock.sleep(5 * MINUTE)
  }
}

export const cards = [
  story('karta: zwykły zakup', 3, (r) => ({ ...how(r), quantity: r.int(1, 4), declined: r.chance(0.25), pause: r.int(0, 20) * 1000 }), async (c, p, w, shop) => {
    const me = await buyer(c, w, shop)
    const e = shop.events[p.event]
    const pi = await me.order(e, p.quantity, p.method)
    if (!pi) return
    if (p.declined) await me.confirm(pi, false)
    await w.clock.sleep(p.pause)
    await me.confirm(pi)
    if (await me.purchase(e, p.quantity, pi)) c.due = (pi.amount / 100) * money(pi.currency).usd
    await me.rest()
  }),
  story('karta: BLIK czeka na bank', 2, (r) => ({ quantity: r.int(1, 3), wait: r.int(5, 110) * 1000, yes: r.chance(0.7) }), async (c, p, w, shop) => {
    const me = await buyer(c, w, shop)
    const e = shop.events.pln
    const pi = await me.order(e, p.quantity, 'blik')
    if (!pi) return
    pi.status = 'processing'
    c.say('wpisuje kod BLIK i czeka na potwierdzenie w banku')
    await w.clock.sleep(p.wait)
    if (await me.confirm(pi, p.yes)) await me.purchase(e, p.quantity, pi)
    await me.rest()
  }),
  story('karta: zamyka aplikację po zapłacie', 2, (r) => ({ ...how(r), twice: r.chance(0.3) }), async (c, p, w, shop) => {
    const me = await buyer(c, w, shop)
    const pi = await me.order(shop.events[p.event], 1, p.method)
    if (!pi) return
    await me.confirm(pi, true, p.twice ? 'twice' : 'normal')
    c.say('aplikacja znika, zanim poprosi o bilet')
    await me.rest()
  }),
  story('karta: powiadomienie o różnej porze', 3, (r) => ({ ...how(r), webhook: r.pick(['przed', 'po', 'dwa razy', 'nigdy']), pause: r.int(2, 150) * 1000, late: r.int(2, 40) * MINUTE }), async (c, p, w, shop) => {
    const me = await buyer(c, w, shop)
    const e = shop.events[p.event]
    const pi = await me.order(e, 1, p.method)
    if (!pi) return
    const delivery: Delivery = p.webhook === 'przed' ? { after: 500 } : p.webhook === 'po' ? { after: p.late } : p.webhook === 'nigdy' ? 'none' : 'twice'
    await me.confirm(pi, true, delivery)
    c.say(`powiadomienie Stripe: ${p.webhook}; aplikacja prosi o bilet po ${p.pause / 1000} s`)
    await w.clock.sleep(p.pause)
    await me.purchase(e, 1, pi)
    await me.rest()
  }),
  story('karta: jedna płatność, dwa zamówienia', 1, (r) => ({ ...how(r), stranger: r.chance(0.4), prefix: r.pick(['stripe_pi', 'blik']), same: r.chance(0.5) }), async (c, p, w, shop) => {
    const me = await buyer(c, w, shop)
    const e = shop.events[p.event]
    const pi = await me.buyByCard(e, 1, p.method)
    if (!pi) return
    const other = p.same ? e : shop.events[p.event === 'usd' ? 'pln' : 'usd']
    const thief = p.stranger ? await buyer(c, w, shop, '-obcy') : me
    c.say(`${p.stranger ? 'obcy' : 'ten sam klient'} używa tej płatności drugi raz`)
    await thief.purchase(other, 1, pi, { prefix: p.prefix })
    await me.rest()
  }),
  story('karta: kod rabatowy', 1, (r) => ({ ...how(r), percent: r.int(5, 60), twice: r.chance(0.5) }), async (c, p, w, shop) => {
    const e = shop.events[p.event]
    const code = `K${c.rng.hex(4).slice(2).toUpperCase()}`
    await insist(shop, '/api/discounts', { token: shop.organizer(), body: { code, percentage: p.percent, eventId: e.id } })
    const me = await buyer(c, w, shop)
    c.say(`ma kod na ${p.percent}%`)
    await me.buyByCard(e, 1, p.method, code)
    if (p.twice) {
      const again = await buyer(c, w, shop, '-znajomy')
      await again.buyByCard(e, 1, p.method, code)
      await again.rest()
    }
    await me.rest()
  }),
  story('karta: cena rośnie przed biletem', 2, (r) => ({ step: r.int(1, 3) * MINUTE, over: r.int(2, 40) * 1000, webhook: r.chance(0.5), pause: r.int(1, 40) * 1000 }), async (c, p, w, shop) => {
    const e = await shop.event({ price: 30, currency: 'PLN', steps: [{ startsAt: new Date(w.clock.now()).toISOString(), price: 20 }, { startsAt: new Date(w.clock.now() + p.step).toISOString(), price: 30 }] })
    const me = await buyer(c, w, shop)
    const pi = await me.order(e, 1, 'card')
    if (!pi) return
    c.say(`dostaje cenę ${zl(pi.amount, pi.currency)}`)
    await w.clock.sleep(p.step + p.over)
    await me.confirm(pi, true, p.webhook ? { after: 200 } : { after: p.pause + MINUTE })
    await w.clock.sleep(p.pause)
    await me.purchase(e, 1, pi)
    await me.rest()
  }),
  story('karta: ostatnie bilety', 2, (r) => ({ supply: r.int(1, 2), extra: r.int(1, 2), pauses: [0, 1, 2, 3].map(() => r.int(0, 20) * 1000) }), async (c, p, w, shop) => {
    const e = await shop.event({ price: 40, currency: 'PLN', supply: p.supply })
    c.say(`koncert ma ${p.supply} bilet(y), płaci ${p.supply + p.extra} osób naraz`)
    const all = await Promise.all(Array.from({ length: p.supply + p.extra }, (_, i) => buyer(c, w, shop, `-${i}`)))
    const orders = await Promise.all(all.map((x) => x.order(e, 1, 'card')))
    await Promise.all(all.map(async (x, i) => {
      const pi = orders[i]
      if (!pi) return
      await x.confirm(pi)
      await w.clock.sleep(p.pauses[i])
      await x.purchase(e, 1, pi)
    }))
    await Promise.all(all.map((x) => x.rest()))
  }),
  story('karta: zwrot biletu', 3, (r) => ({ ...how(r), quantity: r.int(1, 4), back: r.int(1, 3), impatient: r.chance(0.5) }), async (c, p, w, shop) => {
    const me = await buyer(c, w, shop)
    await me.buyByCard(shop.events[p.event], p.quantity, p.method)
    const back = (await me.wait(p.quantity)).slice(0, p.back)
    const answers = await Promise.all(back.flatMap((t) => Array.from({ length: p.impatient ? 2 : 1 }, () => me.refund(t.ticketId))))
    await me.rest()
    const kept = (await me.tickets()).filter((t) => back.some((b) => b.ticketId === t.ticketId))
    if (kept.length) c.fail('zwrot', `Klient prosi o zwrot biletu opłaconego ${p.method === 'blik' ? 'BLIK-iem' : 'kartą'} i go nie dostaje: ${answers.find((a) => !a.body.success)?.body.error}`)
  }),
  story('karta: odwołany koncert', 2, (r) => ({ method: r.pick<Method>(['card', 'blik']), quantity: r.int(1, 2), flight: r.pick(['przed odwołaniem', 'po odwołaniu', 'nowe zamówienie']) }), async (c, p, w, shop) => {
    const e = await shop.event({ price: 50, currency: 'PLN', supply: 50 })
    const me = await buyer(c, w, shop)
    await me.buyByCard(e, p.quantity, p.method)
    await me.wait(p.quantity)
    const last = await buyer(c, w, shop, '-ostatni')
    let pi = p.flight === 'nowe zamówienie' ? undefined : await last.order(e, 1, p.method)
    if (pi && p.flight === 'przed odwołaniem') await last.confirm(pi)
    await cancel(c, w, shop, e)
    pi ??= await last.order(e, 1, p.method)
    if (pi) {
      if (pi.status !== 'succeeded') await last.confirm(pi)
      await last.purchase(e, 1, pi)
    }
    await last.rest()
    await me.rest()
    const left = [...await me.tickets(), ...await last.tickets()].length
    if (left) c.fail('odwołany', 'Koncert odwołany, a ktoś dalej ma ważny bilet i nie dostał pieniędzy')
  }),
  story('karta: odsprzedaż', 2, (r) => ({ percent: r.int(60, 140), currency: rail(r), two: r.chance(0.5) }), async (c, p, w, shop) => {
    const { chain, contract, abi, usdc } = shop
    const seller = await buyer(c, w, shop, '-sprzedający')
    const e = shop.events[p.currency]
    const first = await seller.buyByCard(e, 1)
    const [ticket] = await seller.wait(1)
    if (!ticket || !first) return
    const cents = Math.round((first.amount * p.percent) / 100)
    const price = cents / 100
    const micro = BigInt(Math.round((price / (p.currency === 'pln' ? PLN_PER_USD : 1)) * 1e6))
    const offered = await chain.send(seller.wallet, { to: contract, data: encodeFunctionData({ abi, functionName: 'listForSale', args: [BigInt(ticket.tokenId), micro] }) })
    await chain.landed(offered)
    const listed = await seller.ask('/api/marketplace/list', { ticketId: ticket.ticketId, sellerAddress: seller.address, price, currency: e.currency, visibility: 'public', txHash: offered })
    c.say(`wystawia bilet za ${zl(cents, e.currency)}: ${listed.body.success ? 'wystawiony' : listed.body.error}`)
    const offer = listed.body.success && await shop.db.collection('marketplace').findOne({ ticketId: ticket.ticketId, status: 'active' })
    if (!offer) return void await seller.rest()
    const people = await Promise.all((p.two ? ['-kupujący', '-drugi'] : ['-kupujący']).map((who) => buyer(c, w, shop, who)))
    const orders = await Promise.all(people.map((x) => x.intent({ listingId: offer.listingId }, 'card')))
    const before = await chain.balance(usdc, seller.address)
    let sold = 0
    await Promise.all(people.map(async (x, i) => {
      const pi = orders[i]
      if (!pi) return
      x.paidFor.set(ticket.ticketId, pi.amount)
      await x.confirm(pi)
      const r = await x.ask(`/api/marketplace/purchase/${offer.listingId}`, { buyerAddress: x.address, txHash: `stripe_pi_${pi.id}` })
      c.say(`kupuje bilet z drugiej ręki: ${r.body.success ? 'udało się' : `odpowiedź ${r.status}: ${r.body.error}`}`)
      if (!r.body.success) return
      sold++
      seller.soldOn = { cents: first.amount, currency: first.currency }
      // what the seller paid at first stays with the organizer
      c.mayCost += (first.amount / 100) * money(first.currency).usd
    }))
    await Promise.all(people.map((x) => x.rest()))
    await seller.rest()
    if (sold > 1) c.fail('odsprzedaż', 'Ten sam bilet sprzedany dwóm osobom')
    const offerId = sold && await chain.client.readContract({ address: contract, abi, functionName: 'activeOfferId', args: [BigInt(ticket.tokenId)] }) as bigint
    if (offerId) {
      // the seller's offer is public in the contract: anybody can take it, app or not
      const stranger = privateKeyToAccount(c.rng.hex(32))
      await chain.give(usdc, stranger.address, micro)
      await chain.landed(await chain.send(stranger, { to: usdc.address, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [contract, micro] }) }))
      const took = await chain.send(stranger, { to: contract, data: encodeFunctionData({ abi, functionName: 'purchaseFromMarketplace', args: [offerId] }) }).then((h) => chain.landed(h)).then(() => true, () => false)
      if (took) c.fail('odsprzedaż', 'Bilet sprzedany za kartę dalej jest do kupienia w sieci i druga osoba też za niego płaci')
    }
    // the seller is paid after the ticket has moved in the chain, which an outage can delay
    const paidOut = async () => Number(await chain.balance(usdc, seller.address) - before) / 1e6
    let got = await paidOut()
    for (let i = 0; sold && !got && i < 60; i++) got = (await w.clock.sleep(MINUTE), await paidOut())
    // fee and royalty together are far below a fifth
    if (sold && got < (Number(micro) / 1e6) * 0.8) c.fail('odsprzedaż', `Sprzedający nie dostał pieniędzy za sprzedany bilet (dostał ${got.toFixed(2)} USDC)`)
  }),
  story('karta: wypłata dla organizatora', 1, (r) => ({ currency: rail(r), quantity: r.int(1, 3), refund: r.chance(0.5) }), async (c, p, w, shop) => {
    const e = await shop.event({ price: 60, currency: upper(p.currency), supply: 50 })
    const me = await buyer(c, w, shop)
    await me.buyByCard(e, p.quantity)
    const [first] = await me.wait(p.quantity)
    if (p.refund && first) await me.refund(first.ticketId)
    await me.rest()
    await shop.db.collection('events').updateOne({ eventId: e.id }, { $set: { eventDate: new Date(w.clock.now() - 8 * 24 * 60 * MINUTE) } })
    const expected = !(p.refund && p.quantity === 1)
    for (let i = 0; i < 10; i++) {
      const [r] = await Promise.all([0, 1].map(() => insist(shop, `/api/organizations/proceeds/${e.id}/disburse`, { token: shop.organizer(), body: {} })))
      c.say(`organizator zleca wypłatę dwa razy naraz: ${r.body.success ? `${Number(r.body.sentUsdc) / 1e6} USDC` : r.body.error}`)
      await w.clock.sleep(2 * MINUTE)
      const rows = await shop.db.collection('organizer_proceeds').find({ eventId: e.id }).toArray()
      const done = rows.filter((x: any) => x.kind === 'disbursement' && x.state === 'completed')
      if (done.length > 1) return c.fail('wypłata', 'Organizator dostał wypłatę dwa razy')
      if (done.length || !expected) return
    }
    c.fail('wypłata', 'Organizator nie dostał pieniędzy za bilety sprzedane kartą')
  }),
]

/** Over all card money: what Stripe holds is exactly what the valid tickets and finished resales are worth. */
export async function cardFinish(world: World, shop: Shop): Promise<void> {
  const tickets: any[] = await shop.db.collection('tickets').find({}).toArray()
  const listings: any[] = await shop.db.collection('marketplace').find({ status: 'sold' }).toArray()
  const covered = new Map<string, number>()
  const resold = new Set(listings.map((l) => l.ticketId))
  for (const t of tickets) {
    const ref = refOf(t)
    if (!/^(stripe_pi|blik)_/.test(ref)) continue
    const u = unitOf(shop, ref)
    const valid = VALID.includes(t.status) && !t.refundOperation
    if (t.status === 'processing') {
      const e = await shop.db.collection('events').findOne({ eventId: t.eventId })
      world.fail('karta', `Bilet kupiony kartą lub BLIK-iem nigdy nie został wydany${e?.status === 'cancelled' ? ' (koncert odwołany)' : ''}`)
    }
    if (valid && u?.pi.status !== 'succeeded') world.fail('karta', 'Ważny bilet bez żadnej pobranej płatności')
    // a ticket sold on still stands for the first buyer's money
    else if (u && (valid || resold.has(t.ticketId))) covered.set(u.pi.id, (covered.get(u.pi.id) ?? 0) + u.cents)
  }
  for (const pi of shop.stripe.intents.values()) {
    if (pi.asked > pi.refunded) world.fail('karta', `Próba zwrotu większego niż płatność: ${zl(pi.asked, pi.currency)} z ${zl(pi.amount, pi.currency)}`)
    if (pi.status !== 'succeeded') continue
    const listing = pi.metadata.listingId
    const sale = listing && listings.find((l) => l.listingId === listing && String(l.purchaseRef ?? '').toLowerCase().endsWith(pi.id.toLowerCase()))
    const expected = listing ? (sale ? pi.amount : 0) : covered.get(pi.id) ?? 0
    const held = pi.amount - pi.refunded
    const by = pi.method === 'blik' ? 'BLIK' : 'kartą'
    if (held > expected + 1) world.fail('karta', `Pobrane ${by} i nieoddane, a biletu nie ma: ${zl(held - expected, pi.currency)}`)
    if (held < expected - 1) world.fail('karta', `Bilet ważny, a pieniądze za niego oddane (${by}): ${zl(expected - held, pi.currency)}`)
  }
}
