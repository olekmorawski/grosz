import type { Case, Rng, Scenario, World } from '../../src/index.ts'
import { encodeFunctionData, erc20Abi } from 'viem'
import { privateKeyToAccount } from '../../src/chains/evm.ts'
import { cards } from './cards.ts'
import { Customer, type Payment } from './customer.ts'
import { type Shop, call, insist } from './world.ts'

const MINUTE = 60_000
type Rail = 'usd' | 'pln'
/** Keeps the type of the parameters without writing it twice. */
const story = <P>(name: string, weight: number, plan: (r: Rng) => P, play: (c: Case, p: P, w: World, shop: Shop) => Promise<void>): Scenario<Shop, P> => ({ name, weight, plan, play })
const rail = (r: Rng): Rail => (r.chance(0.5) ? 'usd' : 'pln')
const usdc = (n: bigint) => Number(n) / 1e6
const someone = (c: Case, w: World, shop: Shop, who?: string) => new Customer(c, w, shop, who).signUp()

export const scenarios = [
  ...cards,
  story('zakup w aplikacji', 2, (r) => ({ event: rail(r), quantity: r.int(1, 4) }), async (c, p, w, shop) => {
    const me = await someone(c, w, shop)
    const plan = await me.plan(shop.events[p.event], p.quantity)
    await me.submitAsApp(await me.pay(shop.events[p.event], p.quantity, plan))
    c.due = usdc(me.unit) * p.quantity
  }),
  story('zakup do skutku', 4, (r) => ({ event: rail(r), quantity: r.int(1, 4) }), async (c, p, w, shop) => {
    const me = await someone(c, w, shop)
    await me.buy(shop.events[p.event], p.quantity)
    c.due = usdc(me.unit) * p.quantity
  }),
  story('zła kwota', 2, (r) => ({ event: rail(r), quantity: r.int(1, 3), share: r.chance(0.5) ? 0.4 + r.next() * 0.59 : 1.01 + r.next() }), async (c, p, w, shop) => {
    const me = await someone(c, w, shop)
    const e = shop.events[p.event]
    const plan = await me.plan(e, p.quantity)
    const amount = BigInt(Math.round(Number(plan.walletTotalUsdc) * p.share))
    await me.submitPatiently(await me.pay(e, p.quantity, plan, { amount, how: p.share < 1 ? 'wysyła za mało:' : 'wysyła za dużo:' }), 15)
  }),
  story('płaci dopiero po czasie', 2, (r) => ({ event: rail(r), quantity: r.int(1, 3), late: r.int(10, 180) * MINUTE }), async (c, p, w, shop) => {
    const me = await someone(c, w, shop)
    const e = shop.events[p.event]
    const plan = await me.plan(e, p.quantity)
    c.say(`dostaje kwotę ${usdc(BigInt(plan.walletTotalUsdc))} USDC i odkłada telefon`)
    await w.clock.sleep(p.late)
    const paid = await me.pay(e, p.quantity, plan)
    await me.submitPatiently(paid)
    // a price in another currency follows the exchange rate once the quote has run out; the difference goes back
    const find = () => shop.db.collection('paymentclaims').findOne({ txHash: paid.hash.toLowerCase(), scope: /^event:/ })
    let booked: any
    for (let i = 0; p.event === 'pln' && !paid.refused && !booked && i < 60; i++) if (!(booked = await find())) await w.clock.sleep(MINUTE)
    const unit = booked ? BigInt(booked.amountRaw) / BigInt(p.quantity) : me.unit
    if (unit < me.unit && unit * 100n >= me.unit * 98n) me.unit = unit
    c.due = usdc(me.unit) * p.quantity
    if (p.event === 'pln') c.mayCost += c.due * 0.02
  }),
  story('zamyka aplikację zaraz po zapłacie', 1, (r) => ({ event: rail(r) }), async (c, p, w, shop) => {
    const me = await someone(c, w, shop)
    const plan = await me.plan(shop.events[p.event], 1)
    await me.pay(shop.events[p.event], 1, plan)
    c.say('aplikacja znika, zanim zgłosi wpłatę')
  }),
  story('jedna wpłata, dwa zamówienia', 1, (r) => ({ first: rail(r), stranger: r.chance(0.4) }), async (c, p, w, shop) => {
    const me = await someone(c, w, shop)
    const paid = await me.buy(shop.events[p.first], 1)
    const e = shop.events[p.first === 'usd' ? 'pln' : 'usd']
    const thief = p.stranger ? await someone(c, w, shop, '-obcy') : me
    for (const orderType of ['event', 'primary_onchain'] as const) {
      await thief.submitPatiently({ ...paid, body: { ...paid.body, orderType, orderId: e.id, tier: e.tier, buyerAddress: thief.address, offerId: '1' } }, 4)
    }
    c.due = usdc(me.unit)
  }),
  story('ostatnie bilety', 2, (r) => ({ supply: r.int(1, 2), people: r.int(2, 4), currency: r.pick(['USD', 'PLN']) }), async (c, p, w, shop) => {
    const e = await shop.event({ price: 40, currency: p.currency, supply: p.supply })
    c.say(`koncert ma ${p.supply} bilet(y), kupuje ${p.people} osób naraz`)
    const all = await Promise.all(Array.from({ length: p.people }, (_, i) => someone(c, w, shop, `-${i}`)))
    const plans = await Promise.all(all.map((x) => x.plan(e, 1)))
    await Promise.all(all.map(async (x, i) => x.submitPatiently(await x.pay(e, 1, plans[i]), 15)))
  }),
  story('kod rabatowy', 1, (r) => ({ event: rail(r), percent: r.int(5, 60), twice: r.chance(0.4) }), async (c, p, w, shop) => {
    const me = await someone(c, w, shop)
    const e = shop.events[p.event]
    const code = `R${c.rng.hex(4).slice(2).toUpperCase()}`
    await insist(shop, '/api/discounts', { token: shop.organizer(), body: { code, percentage: p.percent, eventId: e.id } })
    c.say(`ma kod na ${p.percent}%`)
    await me.buy(e, 1, { discountCode: code })
    c.due = usdc(me.unit)
    if (p.twice) {
      const again = await someone(c, w, shop, '-znajomy')
      await again.buy(e, 1, { discountCode: code })
      c.due += usdc(again.unit)
    }
  }),
  story('cena rośnie w trakcie', 1, (r) => ({ step: r.int(1, 8) * MINUTE, wait: r.int(0, 8) * MINUTE }), async (c, p, w, shop) => {
    const e = await shop.event({ price: 30, steps: [{ startsAt: new Date(w.clock.now()).toISOString(), price: 20 }, { startsAt: new Date(w.clock.now() + p.step).toISOString(), price: 30 }] })
    const me = await someone(c, w, shop)
    const plan = await me.plan(e, 1)
    c.say(`cena promocyjna ${usdc(BigInt(plan.walletTotalUsdc))} USDC kończy się za chwilę`)
    await w.clock.sleep(p.wait)
    await me.submitPatiently(await me.pay(e, 1, plan), 15)
    c.due = usdc(me.unit)
  }),
  story('zwrot biletu', 3, (r) => ({ event: rail(r), quantity: r.int(1, 3), back: r.int(1, 3), impatient: r.chance(0.4) }), async (c, p, w, shop) => {
    const me = await someone(c, w, shop)
    await me.buy(shop.events[p.event], p.quantity)
    const back = (await me.wait(p.quantity)).slice(0, p.back)
    c.due = usdc(me.unit) * (p.quantity - back.length)
    await Promise.all(back.flatMap((t) => Array.from({ length: p.impatient ? 2 : 1 }, () => me.refund(t.ticketId))))
  }),
  story('odwołany koncert', 2, (r) => ({ currency: r.pick(['USD', 'PLN']), people: r.int(1, 3), quantity: r.int(1, 2), late: r.chance(0.5) }), async (c, p, w, shop) => {
    const e = await shop.event({ price: 50, currency: p.currency, supply: 50 })
    const all = await Promise.all(Array.from({ length: p.people }, (_, i) => someone(c, w, shop, `-${i}`)))
    await Promise.all(all.map(async (x) => (await x.buy(e, p.quantity), await x.wait(p.quantity))))
    const last = p.late ? await someone(c, w, shop, '-ostatni') : undefined
    const plan = await last?.plan(e, 1)
    const paid = last && (await last.pay(e, 1, plan!))
    for (let i = 0; i < 5; i++) {
      const r = await insist(shop, `/api/events/${e.id}/cancel`, { token: shop.organizer(), body: {} })
      c.say(`organizator odwołuje koncert: ${r.body.success ? r.body.message : r.body.error}`)
      if (r.body.success) break
      await w.clock.sleep(5 * MINUTE)
    }
    if (last) await last.submitPatiently(paid!, 15)
  }),
  story('odsprzedaż', 2, (r) => ({ event: rail(r), percent: r.int(60, 140), app: r.chance(0.4) }), async (c, p, w, shop) => {
    const { chain, contract, abi, usdc: coin } = shop
    const seller = await someone(c, w, shop, '-sprzedający')
    await seller.buy(shop.events[p.event], 1)
    const [ticket] = await seller.wait(1)
    if (!ticket) return
    const face = seller.unit
    const price = Math.round(usdc(face) * p.percent) / 100
    const micro = BigInt(Math.round(price * 1e6))
    const offered = await chain.send(seller.wallet, { to: contract, data: encodeFunctionData({ abi, functionName: 'listForSale', args: [BigInt(ticket.tokenId), micro] }) })
    if (!p.app) await chain.landed(offered)
    const listed = await seller.ask('/api/marketplace/list', { ticketId: ticket.ticketId, sellerAddress: seller.address, price, currency: 'USD', visibility: 'public', txHash: offered })
    c.say(`wystawia bilet za ${price} USDC: ${listed.body.success ? 'wystawiony' : listed.body.error}`)
    if (!listed.body.success) return
    // a buyer can only take an offer the shop knows the number of
    const find = () => shop.db.collection('marketplace').findOne({ ticketId: ticket.ticketId, status: 'active', offerId: { $ne: null } })
    let offer = await find()
    if (!offer) {
      const since = w.clock.now()
      while (!(offer = await find()) && w.clock.now() < since + 30 * MINUTE) await w.clock.sleep(10_000)
      c.fail('odsprzedaż', offer ? 'Wystawiony bilet długo nie dał się kupić za krypto: oferta bez numeru z sieci' : 'Wystawionego biletu nie da się kupić za krypto: oferta bez numeru z sieci')
      if (!offer) return
    }
    const buyer = await someone(c, w, shop, '-kupujący')
    buyer.unit = micro
    await chain.give(coin, buyer.address, micro)
    await chain.landed(await chain.send(buyer.wallet, { to: coin.address, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [contract, micro] }) }))
    const hash = await chain.send(buyer.wallet, { to: contract, data: encodeFunctionData({ abi, functionName: 'purchaseFromMarketplace', args: [BigInt(offer.offerId)] }) })
    await chain.landed(hash)
    buyer.sent += micro
    // the seller's ticket is gone for good: fee, royalty and the held part of the price are what this may cost them
    seller.spent += face
    c.paid(coin, micro, 'kupuje bilet z drugiej ręki:')
    c.mayCost = usdc(face) + 0.13 * price + Math.max(0, price - usdc(face))
    c.due = price
    const paid: Payment = { hash, body: { txHash: hash, orderId: offer.listingId, orderType: 'marketplace', buyerAddress: buyer.address, offerId: String(offer.offerId), quantity: 1 } }
    buyer.payments.push(paid)
    await buyer.submitPatiently(paid, 30)
  }),
  story('zakup u partnera', 2, (r) => ({ late: r.chance(0.3) ? r.int(5, 60) * MINUTE : 0 }), async (c, p, w, shop) => {
    const { chain, usdc: coin, partner: { token, event: e } } = shop
    const me = privateKeyToAccount(c.rng.hex(32))
    const ask = (path: string, body: object) => insist(shop, path, { token, body })
    const customer = await ask('/v1/customers', { externalId: c.id, email: `${c.id}@example.com` })
    const { status, body: order } = await ask('/v1/payment_intents', { event_id: e.id, tier: e.tier })
    if (status !== 201 || customer.status !== 201) return c.fail('scenariusz', JSON.stringify([customer.body, order]))
    const amount = BigInt(Math.round(Number(order.client_payload.amount) * 1e6))
    const mine = () => shop.db.collection('tickets').countDocuments({ paymentRef: order.id, status: { $in: ['active', 'minted'] } })
    let sent = 0n
    c.track('payer', chain.account('portfel klienta', me.address))
    c.track('recipient', { label: 'ważne bilety klienta', read: async () => [{ asset: coin, amount: amount * BigInt(await mine()) }] })
    c.track('transit', { label: 'kasa TicketConnect, a klient nie ma za to biletu', read: async () => {
      const [back, tickets] = await Promise.all([chain.balance(coin, me.address), mine()])
      return [{ asset: coin, amount: sent - back - amount * BigInt(tickets) }]
    } })
    c.due = usdc(amount)
    await w.clock.sleep(p.late)
    await chain.give(coin, me.address, amount)
    await chain.landed(await chain.pay(me, coin, order.client_payload.pay_to, amount))
    sent = amount
    c.paid(coin, amount, `płaci za zamówienie ${order.id.slice(0, 15)} u partnera:`)
    let said = ''
    for (let i = 0; i < 180; i++) {
      const r = await call(shop, `/v1/events/${e.id}/tickets`, { token, body: { customer_id: c.id, tier: e.tier, payment_intent_id: order.id } }).catch((e) => ({ status: 0, body: { error: { message: String(e) } } }))
      if (r.status < 300 && r.status) return c.say('partner wydaje bilet')
      const text = `partner prosi o bilet, odpowiedź ${r.status}: ${r.body.error?.message ?? JSON.stringify(r.body)}`
      if (text !== said) c.say((said = text))
      await w.clock.sleep(20_000)
    }
  }),
  story('wypłata dla organizatora', 1, (r) => ({ currency: r.pick(['USD', 'PLN']), quantity: r.int(1, 3), refund: r.chance(0.4) }), async (c, p, w, shop) => {
    const e = await shop.event({ price: 60, currency: p.currency, supply: 50 })
    const [me, other] = await Promise.all([someone(c, w, shop), someone(c, w, shop, '-drugi')])
    await Promise.all([me.buy(e, p.quantity, { rail: 'wallet' }), other.buy(e, 1, { rail: 'wallet' })])
    const [first] = await me.wait(p.quantity)
    await other.wait(1)
    c.due = usdc(me.unit) * p.quantity + usdc(other.unit)
    if (p.refund && first) {
      await me.refund(first.ticketId)
      c.due -= usdc(me.unit)
    }
    // the concert is over and the week for complaints has passed
    await shop.db.collection('events').updateOne({ eventId: e.id }, { $set: { eventDate: new Date(w.clock.now() - 8 * 24 * 60 * MINUTE) } })
    for (let i = 0; i < 10; i++) {
      const [r] = await Promise.all([0, 1].map(() => insist(shop, `/api/organizations/proceeds/${e.id}/disburse`, { token: shop.organizer(), body: {} })))
      c.say(`organizator zleca wypłatę dwa razy naraz: ${r.body.success ? `${usdc(BigInt(r.body.sentUsdc))} USDC` : r.body.error}`)
      await w.clock.sleep(2 * MINUTE)
      const rows = await shop.db.collection('organizer_proceeds').find({ eventId: e.id }).toArray()
      if (rows.some((x: any) => x.kind === 'disbursement' && x.state === 'completed')) return
    }
    c.fail('wypłata', 'Organizator nie dostał pieniędzy za sprzedane bilety')
  }),
]
