// A payment link, as the hosted page /l/<slug> uses it: resolve, mint a session, then the usual deposit page.
import { type Case, type Claim, type World } from '../../src/index.ts'
import { checkAlert, checkShop } from './checks.ts'
import { claimOf, everywhere, insist, open, reclaim, send, wallet } from './customer.ts'
import { costs, gross, http, newShop, now, units, withSession } from './more-lib.ts'
import type { Peltier } from './world.ts'
import type * as plans from './more-plans.ts'

export default async function play(c: Case, q: ReturnType<typeof plans.link>, world: World, p: Peltier): Promise<void> {
  const shop = await newShop(c, world, p, q.fee)
  const to = p.dests[q.to % p.dests.length]
  const asked = Math.round(q.usd * 100) / 100
  const expires = q.link === 'po terminie' || q.link === 'płaci po wygaśnięciu linku'
  const made = await insist<any>(world, 'sklep tworzy link', () => http(p, 'POST', '/v1/payment_links', { ...(q.fixed ? { amount: asked.toFixed(2) } : {}), title: c.id, ...(expires ? { expires_at: now(world) + 600 } : {}) }, shop.sk))
  c.say(`sklep tworzy link ${q.fixed ? `na ${asked} USDC` : 'z dowolną kwotą'} (${q.link})`)
  c.track('recipient', everywhere(p, 'sklep', shop.settlesTo[to.id]))
  // a link that no longer works must not open a payment
  const refused = async (why: string) => {
    const link = await insist<any>(world, 'strona linku', () => http(p, 'GET', `/links/${made.slug}`))
    try {
      await insist(world, 'płatność z martwego linku', () => http(p, 'POST', `/links/${made.slug}/sessions`, {}))
      c.fail('link', `Link ${why}, a serwer i tak otworzył nową płatność`)
    } catch (e) {
      if (!(e as Error).message.includes('410')) throw e
    }
    if (why === 'wygasł' ? !link.expired : link.active) c.fail('link', `Link ${why}, a strona pokazuje go jako działający`)
  }
  if (q.link === 'po terminie' || q.link === 'wyłączony') {
    if (q.link === 'po terminie') await world.clock.sleep(700_000)
    else await insist(world, 'sklep wyłącza link', () => http(p, 'PATCH', `/v1/payment_links/${made.id}`, { active: false }, shop.sk))
    await refused(q.link === 'po terminie' ? 'wygasł' : 'jest wyłączony')
    return
  }

  const paid: { due: number; least: number; id: string }[] = []
  // an underpayment still settles: the shop must then be told "underpaid", and gets what arrived
  const state = (id: string) => insist<any>(world, 'sklep pyta o płatność', () => p.sdk.getPaymentSession(p.api, shop.sk, id))
  c.claim = async () => {
    const seen = await Promise.all(paid.map((x) => state(x.id)))
    const all: Claim[] = seen.map((s) => claimOf(s.status))
    c.due = paid.reduce((t, x, i) => t + (all[i] !== 'paid' ? 0 : seen[i].paymentOutcome === 'underpaid' ? x.least : x.due), 0)
    return all.includes('open') ? 'open' : all.includes('paid') ? 'paid' : all.includes('returned') ? 'returned' : 'failed'
  }
  for (const payer of q.payers.slice(0, q.link === 'dwóch płacących' ? 2 : 1)) {
    await world.clock.sleep(payer.think)
    const from = p.chains[payer.from % p.chains.length]
    c.route(from.name, to.name)
    const who = wallet(c)
    const refundTo = wallet(c).address
    c.track('payer', everywhere(p, 'portfel płacącego', who.address))
    c.track('payer', everywhere(p, 'adres zwrotu', refundTo))
    const link = await insist<any>(world, 'strona linku', () => http(p, 'GET', `/links/${made.slug}`))
    if (link.amount !== (q.fixed ? asked.toFixed(2) : null)) c.fail('link', `Link pokazuje kwotę ${link.amount}, a sklep ustawił ${q.fixed ? asked.toFixed(2) : 'dowolną'}`)
    const s = await insist<any>(world, 'płatność z linku', () => http(p, 'POST', `/links/${made.slug}/sessions`, {})).catch(async (e: Error) => {
      // the server was down until the link ran out: a refusal is right then
      if (!expires || !e.message.includes('410')) throw e
      c.say('serwer wrócił dopiero po wygaśnięciu linku')
      await refused('wygasł')
    })
    if (!s) return
    const linkShop = { ...shop, pk: link.publishable_key }
    const order = { to: { chain: to, address: shop.settlesTo[to.id] }, ...(q.fixed ? { amount: units(asked) } : {}), shop: linkShop, refundTo }
    const page = await open(c, world, withSession(p, { sessionId: s.session_id, clientSecret: s.client_secret }), order)
    if (!page.id) throw new Error(`rejestracja adresu z linku ${s.session_id} wróciła bez numeru płatności, stan: ${JSON.stringify(await page.status().catch((e: Error) => e.message))}`)
    void reclaim(c, world, p, order, page)
    c.after(() => checkAlert(c, p, page))
    // one payer and a fixed price: everything the shop was told can be held against its wallet
    if (q.fixed && q.link !== 'dwóch płacących') c.after(() => checkShop(c, world, p, linkShop, page, asked))
    const first = q.how === 'za mało' ? asked * 0.5 : q.how === 'za dużo' ? gross(asked) * 1.4 : gross(asked)
    if (q.link === 'płaci po wygaśnięciu linku') await world.clock.sleep(700_000)
    if (q.how === 'późno') await world.clock.sleep(2_400_000)
    await send(c, from, who, page.burner.address, q.token, first)
    let sent = first
    if (q.how === 'dwa razy') {
      await world.clock.sleep(payer.think)
      await send(c, from, who, page.burner.address, q.token, gross(asked), 'płaci drugi raz:')
      sent += gross(asked)
    }
    const cost = costs(sent, { appFeeBps: q.fee, crossChain: from !== to, swaps: q.token !== 'USDC' })
    c.mayCost += cost
    paid.push({ id: page.id, due: q.fixed ? asked : first - cost, least: Math.min(q.fixed ? asked : first, sent - cost) })
    if (q.link === 'płaci po wygaśnięciu linku') await refused('wygasł')
  }
  c.after(async () => {
    for (const x of paid) if (claimOf((await state(x.id)).status) === 'paid' && !p.events.some((e) => e.raw.includes(x.id))) c.fail('webhook', `Sklep nie dostał żadnego powiadomienia o zapłaconym linku (sesja ${x.id})`)
  })
}
