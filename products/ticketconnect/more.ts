// Numbered seats, the waiting room, and money that stays in the ticket contract.
import { type Address, encodeFunctionData, erc20Abi, keccak256, parseAbiItem, toHex } from 'viem'
import type { Case, Rng, Scenario, World } from '../../src/index.ts'
import { privateKeyToAccount } from '../../src/chains/evm.ts'
import { Customer, type Payment } from './customer.ts'
import { FEE_BPS, HOT, SAFE, type Event, type Shop, insist } from './world.ts'

const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE
const VALID = ['active', 'minted', 'transferred', 'used']
/** A login wallet: the contract knows only the organization's Safe, which the panel asks to pay out. */
const PANEL = privateKeyToAccount(keccak256(toHex('grosz ticketconnect panel wallet')))
const PURCHASED = parseAbiItem('event PrimaryPurchased(uint256 indexed listingId, address indexed buyer, uint256 price, uint256 fee)')
const usdc = (n: bigint) => Number(n) / 1e6
const story = <P>(name: string, weight: number, plan: (r: Rng) => P, play: (c: Case, p: P, w: World, shop: Shop) => Promise<void>): Scenario<Shop, P> => ({ name, weight, plan, play })
const someone = (c: Case, w: World, shop: Shop, who?: string) => new Customer(c, w, shop, who).signUp()

// ── numbered seats ───────────────────────────────────────────────────────────

/** A concert with a published map: one row of cheap seats, one of VIP seats, each its own tier. */
async function hall(world: World, shop: Shop, seats = 6, currency = 'USD', refunds = true): Promise<{ e: Event; vip: Event; cheap: string[]; dear: string[] }> {
  const e = await shop.event({ price: 20, currency, supply: seats, refunds })
  const token = shop.organizer()
  const must = async (path: string, body: object, method?: string) => {
    let r = await insist(shop, path, { token, body, method })
    // during an outage the server keeps the tickets and asks to save them again
    for (let i = 0; r.body.poolSaved && !r.body.success && i < 30; i++) r = (await world.clock.sleep(MINUTE), await insist(shop, path, { token, body, method }))
    if (!r.body.success) throw new Error(`the organizer cannot set up seats: ${path} ${JSON.stringify(r.body)}`)
    return r.body
  }
  await must(`/api/events/${e.id}/tickets/generate`, { count: seats, section: 'VIP', price: 90, refundsEnabled: refunds })
  const section = (sectionId: string, name: string, tier: string, y: number) => ({ sectionId, name, tier, kind: 'seated', x: 100, y, rows: 1, cols: seats })
  const saved = await must(`/api/events/${e.id}/seatmap/manage`, { canvas: { width: 1000, height: 1000 }, sections: [section('s', 'Parter', 'Wstęp', 200), section('v', 'Loża', 'VIP', 400)], expectedRevision: null }, 'PUT')
  await must(`/api/events/${e.id}/seatmap/publish`, { expectedRevision: { seatMapId: saved.seatMap.seatMapId, version: saved.seatMap.version } })
  const rows = await shop.db.collection('event_seats').find({ eventId: e.id }).sort({ seatId: 1 }).toArray()
  const of = (tier: string) => rows.filter((s: any) => s.tier === tier).map((s: any) => s.seatId as string)
  return { e, vip: { ...e, tier: 'VIP', price: 90 }, cheap: of('Wstęp'), dear: of('VIP') }
}

async function hold(c: Case, me: Customer, e: Event, seatIds: string[]): Promise<string | undefined> {
  const { body } = await me.ask(`/api/events/${e.id}/seats/hold`, { seatIds })
  c.say(`blokuje miejsca ${seatIds.join(', ')}: ${body.success ? 'zablokowane na 10 min' : body.error}`)
  return body.holdId
}

/** Pays for held seats; `rail: 'wallet'` forces the transfer to the platform. */
async function paySeats(me: Customer, e: Event, seatIds: string[], holdId: string, rail?: string): Promise<Payment> {
  const plan = await me.plan(e, seatIds.length)
  const p = await me.pay(e, seatIds.length, rail === 'wallet' ? { ...plan, eligible: false } : plan)
  Object.assign(p.body, { seatIds, holdId })
  return p
}

async function seated(c: Case, me: Customer, count: number): Promise<void> {
  const tickets = await me.wait(count, 10)
  if (tickets.length) c.say(`ma bilety na miejsca: ${tickets.map((t) => t.metadata?.seatId ?? 'bez miejsca').join(', ')}`)
}

const RAILS = ['wallet', 'contract']

const seatStories = [
  story('miejsca: zakup wybranych miejsc', 2, (r) => ({ rail: r.pick(RAILS), quantity: r.int(1, 3), currency: r.pick(['USD', 'PLN']) }), async (c, p, w, shop) => {
    const { e, cheap } = await hall(w, shop, 6, p.currency)
    const me = await someone(c, w, shop)
    const seats = cheap.slice(0, p.quantity)
    const holdId = await hold(c, me, e, seats)
    await me.submitPatiently(await paySeats(me, e, seats, holdId!, p.rail), 15)
    c.due = usdc(me.unit) * p.quantity
    await seated(c, me, p.quantity)
  }),
  story('miejsca: dwie osoby chcą tego samego miejsca', 1, (r) => ({ rail: r.pick(RAILS) }), async (c, p, w, shop) => {
    const { e, cheap } = await hall(w, shop)
    const both = await Promise.all(['-a', '-b'].map((x) => someone(c, w, shop, x)))
    const holds = await Promise.all(both.map((x) => hold(c, x, e, [cheap[0]])))
    if (holds.filter(Boolean).length !== 1) return c.fail('miejsca', `To samo miejsce zablokowało ${holds.filter(Boolean).length} osób naraz`)
    const i = holds[0] ? 0 : 1
    await both[i].submitPatiently(await paySeats(both[i], e, [cheap[0]], holds[i]!, p.rail), 15)
    c.due = usdc(both[i].unit)
    await seated(c, both[i], 1)
  }),
  story('miejsca: blokada wygasa przed zapłatą', 2, (r) => ({ rail: r.pick(RAILS), late: r.int(11, 30) * MINUTE, taken: r.chance(0.5) }), async (c, p, w, shop) => {
    const { e, cheap } = await hall(w, shop)
    const me = await someone(c, w, shop)
    const holdId = await hold(c, me, e, [cheap[0]])
    await w.clock.sleep(p.late)
    if (p.taken) await hold(c, await someone(c, w, shop, '-drugi'), e, [cheap[0]])
    await me.submitPatiently(await paySeats(me, e, [cheap[0]], holdId!, p.rail), 15)
    await seated(c, me, 1)
  }),
  story('miejsca: płaci drugi raz za tę samą blokadę', 1, (r) => ({ rail: r.pick(RAILS) }), async (c, p, w, shop) => {
    const { e, cheap } = await hall(w, shop)
    const me = await someone(c, w, shop)
    const holdId = await hold(c, me, e, [cheap[0]])
    await me.submitPatiently(await paySeats(me, e, [cheap[0]], holdId!, p.rail), 15)
    await seated(c, me, 1)
    c.say('płaci jeszcze raz za to samo zamówienie')
    await me.submitPatiently(await paySeats(me, e, [cheap[0]], holdId!, p.rail), 15)
    c.due = usdc(me.unit)
  }),
  story('miejsca: zwrot oddaje miejsce do sprzedaży', 2, (r) => ({ rail: r.pick(RAILS) }), async (c, p, w, shop) => {
    const { e, cheap } = await hall(w, shop)
    const me = await someone(c, w, shop)
    const holdId = await hold(c, me, e, [cheap[0]])
    await me.submitPatiently(await paySeats(me, e, [cheap[0]], holdId!, p.rail), 15)
    const [ticket] = await me.wait(1, 60)
    if (!ticket) return c.fail('miejsca', 'Opłacone miejsce, a biletu nie ma')
    c.due = 0
    await me.refund(ticket.ticketId)
    // a refund can be finished by the server after it has answered with an error
    await w.clock.sleep(2 * MINUTE)
    if ((await me.tickets()).length) return void (c.due = usdc(me.unit))
    const next = await someone(c, w, shop, '-następny')
    for (let i = 0; i < 60; i++) if ((await shop.db.collection('tickets').findOne({ ticketId: ticket.ticketId }))?.status !== 'refunded') await w.clock.sleep(MINUTE)
    if (!(await hold(c, next, e, [cheap[0]]))) c.fail('miejsca', 'Po zwrocie biletu miejsce dalej jest sprzedane i nikt nie może go kupić')
  }),
  story('miejsca: odwołany koncert', 1, (r) => ({ rail: r.pick(RAILS) }), async (c, p, w, shop) => {
    const { e, cheap } = await hall(w, shop)
    const me = await someone(c, w, shop)
    const holdId = await hold(c, me, e, cheap.slice(0, 2))
    await me.submitPatiently(await paySeats(me, e, cheap.slice(0, 2), holdId!, p.rail), 15)
    await me.wait(2, 10)
    const r = await insist(shop, `/api/events/${e.id}/cancel`, { token: shop.organizer(), body: {} })
    c.say(`organizator odwołuje koncert: ${r.body.success ? r.body.message : r.body.error}`)
  }),
  story('miejsca: tani bilet na drogie miejsce', 1, (r) => ({ rail: r.pick(RAILS) }), async (c, p, w, shop) => {
    const { e, dear } = await hall(w, shop)
    const me = await someone(c, w, shop)
    const holdId = await hold(c, me, e, [dear[0]])
    c.say('płaci cenę zwykłego biletu i podaje miejsce VIP')
    await me.submitPatiently(await paySeats(me, e, [dear[0]], holdId!, p.rail), 15)
    const [t] = await me.wait(1, 10)
    if (t?.metadata?.seatId === dear[0]) c.fail('miejsca', 'Za 20 USDC można dostać miejsce VIP warte 90 USDC: serwer nie sprawdza, z jakiej puli jest miejsce')
  }),
]

// ── waiting room and purchase limit ──────────────────────────────────────────

/** Switches the room on the way the panel does and waits for the sale to start; `early` runs while people can only queue. */
async function openRoom(w: World, shop: Shop, e: Event, minutes: number, early?: () => Promise<unknown>): Promise<void> {
  const start = w.clock.now() + 2 * MINUTE
  const save = (salesStartAt: number) => insist(shop, `/api/events/${e.id}`, { method: 'PATCH', token: shop.organizer(), body: { salesConfig: { queueEnabled: true, salesStartAt: new Date(salesStartAt).toISOString(), queueAdmitBatchSize: 1, queueAccessMinutes: minutes } } })
  let r = await save(start)
  // an outage can outlast the chosen start, so the organizer picks a later one
  for (let i = 0; i < 30 && !r.body.success; i++) {
    await w.clock.sleep(MINUTE)
    r = await save(w.clock.now() + 2 * MINUTE)
  }
  if (!r.body.success) throw new Error(`the organizer cannot switch the waiting room on: ${JSON.stringify(r.body)}`)
  await early?.()
  await w.clock.sleep(Math.max(0, new Date(r.body.event.salesConfig.salesStartAt).getTime() - w.clock.now()) + 1000)
}

async function join(c: Case, me: Customer, e: Event): Promise<void> {
  const { body } = await me.ask(`/api/waiting-room/${e.id}/join`, {})
  if (!body.success) c.say(`wchodzi do kolejki: ${body.error}`)
}

async function admitted(c: Case, w: World, me: Customer, e: Event): Promise<boolean> {
  for (const until = w.clock.now() + 30 * MINUTE; w.clock.now() < until; await w.clock.sleep(10_000)) {
    const { body } = await me.ask(`/api/waiting-room/${e.id}/status`)
    if (body.entry?.status === 'admitted' || body.phase === 'closed') return c.say('przychodzi jej kolej'), true
  }
  c.fail('poczekalnia', 'Po 30 minutach w kolejce nadal nie można kupić')
  return false
}

async function payOnce(me: Customer, e: Event, quantity: number, rail: string, between?: () => Promise<unknown>): Promise<Payment> {
  const plan = await me.plan(e, quantity)
  await between?.()
  return me.pay(e, quantity, rail === 'wallet' ? { ...plan, eligible: false } : plan)
}

const roomStories = [
  story('poczekalnia: kupuje w swoim czasie', 2, (r) => ({ rail: r.pick(RAILS), quantity: r.int(1, 3), early: r.chance(0.5) }), async (c, p, w, shop) => {
    const e = await shop.event({ price: 30, supply: 50 })
    const me = await someone(c, w, shop)
    await openRoom(w, shop, e, 8, p.early ? () => join(c, me, e) : undefined)
    if (!p.early) await join(c, me, e)
    if (!(await admitted(c, w, me, e))) return
    await me.submitPatiently(await payOnce(me, e, p.quantity, p.rail), 15)
    c.due = usdc(me.unit) * p.quantity
  }),
  story('poczekalnia: płaci po upływie swojej kolejki', 2, (r) => ({ rail: r.pick(RAILS), rejoin: r.chance(0.4) }), async (c, p, w, shop) => {
    const e = await shop.event({ price: 30, supply: 50 })
    await openRoom(w, shop, e, 3)
    const me = await someone(c, w, shop)
    await join(c, me, e)
    const others = await Promise.all([1, 2, 3, 4].map((i) => someone(c, w, shop, `-${i}`)))
    for (const x of others) await join(c, x, e)
    if (!(await admitted(c, w, me, e))) return
    // the checkout screen is open, the wallet confirmation comes a minute too late
    const paid = await payOnce(me, e, 1, p.rail, () => w.clock.sleep(4 * MINUTE))
    c.say('płaci, gdy okno 3 minut już minęło')
    if (await me.submitPatiently(paid, 8)) return void (c.due = usdc(me.unit))
    if (!p.rejoin) return
    await join(c, me, e)
    if (!(await admitted(c, w, me, e))) return
    c.say('zgłasza tę samą wpłatę jeszcze raz (aplikacja sama tego nie robi)')
    if (await me.submitPatiently(paid, 15)) c.due = usdc(me.unit)
  }),
  story('poczekalnia: włączona, gdy ktoś już płaci', 1, (r) => ({ rail: r.pick(RAILS) }), async (c, p, w, shop) => {
    const e = await shop.event({ price: 30, supply: 50 })
    const me = await someone(c, w, shop)
    const paid = await payOnce(me, e, 1, p.rail, async () => {
      await openRoom(w, shop, e, 8, async () => join(c, await someone(c, w, shop, '-pierwszy'), e))
      c.say('organizator włącza poczekalnię, klient jest już przy płaceniu')
    })
    if (await me.submitPatiently(paid, 8)) c.due = usdc(me.unit)
  }),
  story('poczekalnia: płaci bez kolejki', 1, (r) => ({ rail: r.pick(RAILS) }), async (c, p, w, shop) => {
    const e = await shop.event({ price: 30, supply: 50 })
    await openRoom(w, shop, e, 8, async () => join(c, await someone(c, w, shop, '-w kolejce'), e))
    const me = await someone(c, w, shop)
    c.say('pyta o cenę, nie wchodząc do kolejki (aplikacja chowa przycisk)')
    if (await me.plan(e, 1).catch(() => null)) c.fail('poczekalnia', 'Serwer podaje cenę komuś spoza kolejki')
  }),
  story('poczekalnia: tłum przychodzi długo po starcie', 2, (r) => ({ rail: r.pick(RAILS), quiet: r.int(2, 40) }), async (c, p, w, shop) => {
    const e = await shop.event({ price: 30, supply: 50 })
    await openRoom(w, shop, e, 5)
    c.say(`${p.quiet} minut po starcie nikt nie przychodzi`)
    await w.clock.sleep(p.quiet * MINUTE)
    const [me, late] = [await someone(c, w, shop), await someone(c, w, shop, '-spóźniony')]
    const paid = await payOnce(me, e, 1, p.rail)
    // one place: while it is taken, the next person has to queue
    const { body } = await late.ask(`/api/waiting-room/${e.id}/status`)
    const place = await shop.db.collection('waitingroom_entries').findOne({ eventId: e.id, status: 'admitted' })
    if (place && place.accessExpiresAt.getTime() > w.clock.now() + MINUTE && body.phase !== 'queue_active') c.fail('poczekalnia', `Miejsce zajęte, a kolejka nie wróciła (${body.phase})`)
    await me.submitPatiently(paid, 15)
    c.due = usdc(me.unit)
    await join(c, late, e)
    await admitted(c, w, late, e)
  }),
  story('limit: kupuje ponad limit na osobę', 2, (r) => ({ rail: r.pick(RAILS), inTwo: r.chance(0.5) }), async (c, p, w, shop) => {
    const e = await shop.event({ price: 30, supply: 50 })
    // what PATCH /api/risk/events/:id/policy writes
    const limit = () => shop.db.collection('events').updateOne({ eventId: e.id }, { $set: { purchasePolicy: { maxTicketsPerIdentity: 2 } } })
    const me = await someone(c, w, shop)
    if (p.inTwo) {
      await me.submitPatiently(await payOnce(me, e, 2, p.rail), 15)
      await me.wait(2, 10)
      c.due = 2 * usdc(me.unit)
    }
    c.say(`organizator ustawia limit 2 na osobę, gdy klient ma otwartą płatność za ${p.inTwo ? 'trzeci bilet' : '3 bilety'}`)
    const paid = await payOnce(me, e, p.inTwo ? 1 : 3, p.rail, limit)
    await me.submitPatiently(paid, 8)
    if (await me.plan(e, 3).catch(() => null)) c.fail('limit', 'Serwer podaje cenę za zakup ponad limit na osobę')
  }),
]

// ── money held in the contract ───────────────────────────────────────────────

interface Sale {
  eventId: string
  listingId: number
  /** Price of one ticket in USDC base units. */
  unit: bigint
  buyers: Customer[]
}
const sales = new WeakMap<Shop, Sale[]>()
const resales = new WeakMap<Shop, { seller: Customer; tokenId: bigint }[]>()
const push = <T>(m: WeakMap<Shop, T[]>, shop: Shop, x: T) => void (m.get(shop) ?? m.set(shop, []).get(shop)!).push(x)

const read = <T>(shop: Shop, functionName: string, args: unknown[] = []) => shop.chain.client.readContract({ address: shop.contract, abi: shop.abi, functionName, args }) as Promise<T>
async function listingOf(shop: Shop, id: number): Promise<any> {
  const row = await read<unknown[]>(shop, 'primaryListings', [BigInt(id)])
  const { outputs } = (shop.abi as any[]).find((x) => x.name === 'primaryListings')
  return Object.fromEntries(outputs.map((o: any, i: number) => [o.name, row[i]]))
}
/** Would this call go through right now? The contract's own name for the refusal otherwise. */
const refusal = (shop: Shop, account: typeof SAFE, functionName: string, args: unknown[]): Promise<string | undefined> =>
  shop.chain.client.simulateContract({ account, address: shop.contract, abi: shop.abi, functionName, args }).then(() => undefined, (e) => e.cause?.data?.errorName ?? e.shortMessage ?? String(e))
const call = async (shop: Shop, account: typeof SAFE, functionName: string, args: unknown[]) =>
  shop.chain.landed(await shop.chain.send(account, { to: shop.contract, data: encodeFunctionData({ abi: shop.abi, functionName, args }) }))

/** A concert in dollars sold through the contract; everybody buys and gets their tickets. */
async function contractSale(c: Case, w: World, shop: Shop, people: number[], trustTier = 'new'): Promise<{ e: Event; sale: Sale } | undefined> {
  // the organization's trust decides how much of each sale is paid out at once; only an admin changes it
  const trust = (tier: string) => shop.db.collection('organizations').updateMany({}, { $set: { trustTier: tier } })
  await trust(trustTier)
  const e = await shop.event({ price: 60, supply: 50 }).finally(() => trust('new'))
  const buyers = await Promise.all(people.map((_, i) => someone(c, w, shop, `-${i}`)))
  await Promise.all(buyers.map(async (x, i) => (await x.buy(e, people[i]), await x.wait(people[i], 10))))
  const listingId = (await shop.db.collection('events').findOne({ eventId: e.id })).ticketPools[0].primaryListingId
  if (!listingId) return void c.fail('scenariusz', 'no contract listing')
  const sale = { eventId: e.id, listingId, unit: BigInt(e.price) * 1_000_000n, buyers }
  push(sales, shop, sale)
  return { e, sale }
}

const contractStories = [
  story('kontrakt: część pieniędzy od razu', 1, (r) => ({ trust: r.pick(['verified', 'trusted', 'platinum']), people: [r.int(1, 3), r.int(1, 3)] }), async (c, p, w, shop) => {
    const made = await contractSale(c, w, shop, p.people, p.trust)
    if (made) c.due = usdc(made.sale.unit) * (p.people[0] + p.people[1])
  }),
  story('kontrakt: organizator czeka na pieniądze', 2, (r) => ({ people: Array.from({ length: r.int(1, 3) }, () => r.int(1, 3)), refund: r.chance(0.5) }), async (c, p, w, shop) => {
    const made = await contractSale(c, w, shop, p.people)
    if (!made) return
    const { sale: { listingId, buyers, unit } } = made
    if (p.refund) {
      const [t] = await buyers[0].tickets()
      if (t) await buyers[0].refund(t.ticketId)
      await w.clock.sleep(2 * MINUTE)
    }
    c.due = usdc(unit) * (await Promise.all(buyers.map((x) => x.tickets()))).flat().length
    const early = await refusal(shop, SAFE, 'claimPrimaryProceeds', [BigInt(listingId), SAFE.address])
    if (!early) c.fail('kontrakt', 'Organizator może wypłacić pieniądze przed terminem')
  }),
  story('kontrakt: odwołany koncert', 1, (r) => ({ people: [r.int(1, 2), r.int(1, 2)] }), async (c, p, w, shop) => {
    const made = await contractSale(c, w, shop, p.people)
    if (!made) return
    const r = await insist(shop, `/api/events/${made.e.id}/cancel`, { token: shop.organizer(), body: {} })
    c.say(`organizator odwołuje koncert: ${r.body.success ? r.body.message : r.body.error}`)
  }),
  story('kontrakt: dopłata z odsprzedaży', 1, (r) => ({ percent: r.int(110, 149) }), async (c, p, w, shop) => {
    const { chain, contract, abi, usdc: coin } = shop
    const made = await contractSale(c, w, shop, [1])
    if (!made) return
    const [seller] = made.sale.buyers
    const [ticket] = await seller.tickets()
    if (!ticket) return
    const face = seller.unit
    const price = Math.round(usdc(face) * p.percent) / 100
    const micro = BigInt(Math.round(price * 1e6))
    const offered = await chain.send(seller.wallet, { to: contract, data: encodeFunctionData({ abi, functionName: 'listForSale', args: [BigInt(ticket.tokenId), micro] }) })
    await chain.landed(offered).catch(async () => c.fail('scenariusz', `listForSale: ${await refusal(shop, seller.wallet as typeof SAFE, 'listForSale', [BigInt(ticket.tokenId), micro])}`))
    const listed = await seller.ask('/api/marketplace/list', { ticketId: ticket.ticketId, sellerAddress: seller.address, price, currency: 'USD', visibility: 'public', txHash: offered })
    const offer = await shop.db.collection('marketplace').findOne({ ticketId: ticket.ticketId, status: 'active', offerId: { $ne: null } })
    if (!offer) return c.say(`nie udało się wystawić biletu: ${listed.body.error ?? 'oferta bez numeru'}`)
    const buyer = await someone(c, w, shop, '-kupujący')
    buyer.unit = micro
    await chain.give(coin, buyer.address, micro)
    await chain.landed(await chain.send(buyer.wallet, { to: coin.address, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [contract, micro] }) }))
    const hash = await chain.send(buyer.wallet, { to: contract, data: encodeFunctionData({ abi, functionName: 'purchaseFromMarketplace', args: [BigInt(offer.offerId)] }) })
    await chain.landed(hash).catch(async () => c.fail('scenariusz', `purchaseFromMarketplace: ${await refusal(shop, buyer.wallet as typeof SAFE, 'purchaseFromMarketplace', [BigInt(offer.offerId)])}`))
    buyer.sent += micro
    seller.spent += face
    c.paid(coin, micro, 'kupuje bilet z drugiej ręki:')
    c.mayCost = 0.13 * price + usdc(face) + price - usdc(face)
    const paid: Payment = { hash, body: { txHash: hash, orderId: offer.listingId, orderType: 'marketplace', buyerAddress: buyer.address, offerId: String(offer.offerId), quantity: 1 } }
    buyer.payments.push(paid)
    await buyer.submitPatiently(paid, 30)
    // the ticket has a new owner: the books of this concert still count one valid ticket
    made.sale.buyers.push(buyer)
    push(resales, shop, { seller, tokenId: BigInt(ticket.tokenId) })
  }),
]

export const more: Scenario<Shop>[] = [...seatStories, ...roomStories, ...contractStories]

// ── when every customer is done ──────────────────────────────────────────────

export async function finishMore(world: World, shop: Shop): Promise<void> {
  await seatsAddUp(world, shop)
  await money(world, shop)
}

async function seatsAddUp(world: World, shop: Shop): Promise<void> {
  const seats = await shop.db.collection('event_seats').find({}).toArray()
  const tickets = await shop.db.collection('tickets').find({ eventId: { $in: [...new Set(seats.map((s: any) => s.eventId))] }, status: { $in: VALID } }).toArray()
  const cancelled = new Set((await shop.db.collection('events').find({ status: 'cancelled' }).toArray()).map((e: any) => e.eventId))
  const key = (eventId: string, seatId: string) => `${eventId} ${seatId}`
  const owners = new Map<string, any[]>()
  for (const t of tickets) {
    const id = t.metadata?.seatId
    if (!id) world.fail('miejsca', 'Ważny bilet bez miejsca na koncert z numerowanymi miejscami')
    else owners.set(key(t.eventId, id), [...(owners.get(key(t.eventId, id)) ?? []), t])
  }
  for (const s of seats) {
    const on = owners.get(key(s.eventId, s.seatId)) ?? []
    if (on.length > 1) world.fail('miejsca', 'Dwa ważne bilety na jedno miejsce')
    if (s.status === 'sold' && !on.length && !cancelled.has(s.eventId)) world.fail('miejsca', 'Miejsce oznaczone jako sprzedane, a nie ma na nie ważnego biletu')
    if (s.status !== 'sold' && on.length) world.fail('miejsca', 'Ważny bilet na miejsce, które dalej jest do kupienia')
  }
}

/** The concert and the week after it pass on the chain only, then everybody asks the contract for their money. */
async function money(world: World, shop: Shop): Promise<void> {
  const list = sales.get(shop) ?? []
  if (!list.length) return
  const { chain, usdc: coin, db } = shop
  const listings = await Promise.all(list.map((s) => listingOf(shop, s.listingId)))
  const release = Math.max(...listings.map((l) => Number(l.proceedsReleaseAt)), Number((await chain.client.getBlock()).timestamp))
  await chain.call('evm_mine', [{ timestamp: release + 60 }])

  for (const [i, sale] of list.entries()) {
    const id = BigInt(sale.listingId)
    const l = listings[i]
    const fee = (sale.unit * BigInt(l.primaryFeeBpsSnapshot ?? FEE_BPS)) / 10_000n
    const held = await read<bigint>(shop, 'organizerProceeds', [id])
    const valid = await db.collection('tickets').countDocuments({ eventId: sale.eventId, status: { $in: VALID }, refundOperation: null })
    const stranger = await refusal(shop, PANEL, 'claimPrimaryProceeds', [id, PANEL.address])
    if (!stranger) world.fail('kontrakt', 'Obcy portfel może wypłacić pieniądze organizatora')
    if (held > 0n) {
      const before = await chain.balance(coin, SAFE.address)
      await call(shop, SAFE, 'claimPrimaryProceeds', [id, SAFE.address])
      // other claims run one after another, so the difference is this claim's
      const got = (await chain.balance(coin, SAFE.address)) - before
      if (got !== held) world.fail('kontrakt', 'Organizator dostał inną kwotę, niż kontrakt dla niego trzymał')
      if (!(await refusal(shop, SAFE, 'claimPrimaryProceeds', [id, SAFE.address]))) world.fail('kontrakt', 'Organizator może wypłacić te same pieniądze drugi raz')
    }
    const bought = await chain.client.getLogs({ address: shop.contract, event: PURCHASED, args: { listingId: id }, fromBlock: 0n })
    const sold = bought.reduce((s, b) => s + b.args.price!, 0n) / sale.unit
    const returned = (await db.collection('organizer_proceeds').find({ eventId: sale.eventId, kind: 'fee_return' }).toArray()) as any[]
    const feeBack = BigInt(Math.round(returned.filter((r) => r.reference.includes(`:${sale.listingId}:0x`)).reduce((s, r) => s + r.net, 0) * 1e6))
    // what the organizer got at the moment of each sale, what the contract kept for later, and the fees the platform gives back after refunds
    const got = held + sold * (((sale.unit - fee) * BigInt(l.immediateBps)) / 10_000n) + feeBack
    const due = BigInt(valid) * (sale.unit - fee)
    // after a refund the part already paid out stays with the organizer by design (the contract says so)
    if (got < due || (got !== due && (Number(l.immediateBps) === 0 || sold === BigInt(valid)))) {
      const what = got < due ? 'Organizator dostaje mniej niż cena minus prowizja za ważne bilety' : 'Organizator dostaje pieniądze za bilety, których nie ma'
      world.fail('kontrakt', `${what} (${usdc(got)} zamiast ${usdc(due)} USDC, ważnych biletów ${valid})`)
    }
    await refundAfterClaim(world, shop, sale, held)
    if (feeBack > 0n) await feePaidOut(world, shop, sale, feeBack)
  }
  for (const { seller, tokenId } of resales.get(shop) ?? []) await markup(world, shop, seller, tokenId)
}

/** The fees taken by refunds reach the organizer with the ordinary payout, a week after the concert. */
async function feePaidOut(world: World, shop: Shop, sale: Sale, fee: bigint): Promise<void> {
  await shop.db.collection('events').updateOne({ eventId: sale.eventId }, { $set: { eventDate: new Date(world.clock.now() - 8 * DAY) } })
  await shop.chain.give(shop.usdc, HOT.address, 1_000_000_000n)
  const before = await shop.chain.balance(shop.usdc, SAFE.address)
  for (let i = 0; i < 10; i++) {
    await insist(shop, `/api/organizations/proceeds/${sale.eventId}/disburse`, { token: shop.organizer(), body: {} })
    await world.clock.sleep(MINUTE)
    if ((await shop.chain.balance(shop.usdc, SAFE.address)) - before >= fee) return
  }
  world.fail('kontrakt', `Organizator nie dostał ${usdc(fee)} USDC prowizji zabranej przy zwrotach`)
}

const lateRefund = new WeakSet<Shop>()
/** A buyer who did not go asks for the money back after the concert, when the organizer has already been paid. */
async function refundAfterClaim(world: World, shop: Shop, sale: Sale, claimed: bigint): Promise<void> {
  if (lateRefund.has(shop) || claimed === 0n) return
  for (const buyer of sale.buyers) {
    const [ticket] = await buyer.tickets()
    if (!ticket) continue
    await shop.db.collection('events').updateOne({ eventId: sale.eventId }, { $set: { eventDate: new Date(world.clock.now() - 8 * DAY) } })
    // the platform's own float, so that the refund does not fail only for lack of money
    await shop.chain.give(shop.usdc, HOT.address, 1_000_000_000n)
    const [platform, mine] = await Promise.all([shop.chain.balance(shop.usdc, HOT.address), shop.chain.balance(shop.usdc, buyer.address)])
    const r = await buyer.refund(ticket.ticketId)
    // refusing a resold ticket is intended: try the next one
    if (/Resale/.test(r.body.error ?? '')) continue
    lateRefund.add(shop)
    // the server may answer with an error and finish the refund afterwards
    await world.clock.sleep(5 * MINUTE)
    const back = (await shop.chain.balance(shop.usdc, buyer.address)) - mine
    const paid = platform - (await shop.chain.balance(shop.usdc, HOT.address))
    if (back > 0n) world.fail('kontrakt', `Zwrot przechodzi 8 dni po koncercie, już po wypłacie dla organizatora: klient dostaje ${usdc(back)} USDC, z czego platforma dopłaca ${usdc(paid)}, a organizator zatrzymuje wypłacone pieniądze`)
    return
  }
}

async function markup(world: World, shop: Shop, seller: Customer, tokenId: bigint): Promise<void> {
  const amount = await read<bigint>(shop, 'escrowedMarkup', [tokenId])
  if (!amount) return world.fail('scenariusz', 'no markup was held for the seller')
  const shown = await seller.ask(`/api/escrow/claimable/${seller.address}`)
  if (!shown.body.positions?.some((x: any) => String(x.tokenId) === String(tokenId))) world.fail('kontrakt', 'Sprzedający nie widzi w aplikacji dopłaty, która czeka na niego w kontrakcie')
  const before = await shop.chain.balance(shop.usdc, seller.address)
  await call(shop, seller.wallet as typeof SAFE, 'claimEscrowBatch', [[tokenId], seller.address])
  if ((await shop.chain.balance(shop.usdc, seller.address)) - before !== amount) world.fail('kontrakt', 'Sprzedający dostał inną dopłatę, niż kontrakt trzymał')
}
