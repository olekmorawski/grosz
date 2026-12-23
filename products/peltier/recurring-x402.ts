// HTTP 402: the merchant's server runs the real gate of @peltier/node; the client here does what an x402 client does (the
// standard form, EIP-3009) or what an agent does with Peltier's own offer (`parse402`, then the usual checkout).
import { encodeFunctionData, parseAbi } from 'viem'
import type { Rng, Scenario, World } from '../../src/index.ts'
import type { Case } from '../../src/case.ts'
import type { EvmChain } from '../../src/chains/evm.ts'
import { checkAlert } from './checks.ts'
import { claimOf, everywhere, insist, open, reclaim, send, wallet } from './customer.ts'
import { costs, gross, newShop, now, units, withSession } from './more-lib.ts'
import { apiFor, loseOnce } from './recurring-lib.ts'
import { type Merchant, type Peltier, usdc } from './world.ts'

const b64 = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString('base64')
const unb64 = (s: string): any => JSON.parse(Buffer.from(s, 'base64').toString())

interface Gate {
  host: string
  price: string
  ask(input: { paymentHeader?: string | null; paymentSignature?: string }): Promise<any>
}

async function shopGate(c: Case, world: World, p: Peltier, price: number): Promise<{ shop: Merchant; gate: Gate; other: (price: string, path: string) => Gate }> {
  const shop = await newShop(c, world, p, 0)
  const { url, host } = apiFor(c, world, p)
  const other = (price: string, path: string): Gate => {
    const resource = `https://api.shop.test/${c.id}/${path}`
    const granted = new Set<string>()
    const g = p.extra.recurring.createPaymentGate({
      apiUrl: url, secretKey: shop.sk, price, resource, publishableKey: shop.pk,
      grantStore: { has: (id: string) => granted.has(id), add: (id: string) => void granted.add(id), addIfAbsent: (id: string) => !granted.has(id) && !!granted.add(id) },
    })
    // the merchant's server answers 5xx when it cannot tell, and the client repeats the same request
    return { host, price, ask: (input) => insist(world, 'bramka 402', () => g.handle({ paymentHeader: input.paymentHeader ?? null, paymentSignature: input.paymentSignature, resourceUrl: resource })) }
  }
  return { shop, gate: other(price.toFixed(2), 'raport'), other }
}

// ── standard x402 ─────────────────────────────────────────────────────────────

/** The gate's `exact` offer for this chain; without offers (its API was out of reach) the client asks again. */
async function offer(world: World, gate: Gate, chain: EvmChain): Promise<any> {
  for (let i = 0; i < 40; i++) {
    const r = await gate.ask({})
    if (r.granted) throw new Error('bramka wpuściła bez płatności')
    const header = r.headers['PAYMENT-REQUIRED']
    const found = header && unb64(header).accepts.find((a: any) => a.network === `eip155:${chain.id}`)
    if (found) return found
    await world.clock.sleep(45_000)
  }
  throw new Error(`bramka nie składa oferty x402 dla sieci ${chain.name}`)
}

interface Signing {
  value?: bigint
  to?: `0x${string}`
  after?: number
  before?: number
}
/** What `@x402/evm` signs and sends back: the whole offer it accepted, `extra.claim` included. */
async function sign(c: Case, world: World, chain: EvmChain, payer: ReturnType<typeof wallet>, accepted: any, o: Signing = {}) {
  const t = now(world)
  const authorization = {
    from: payer.address, to: o.to ?? accepted.payTo, value: String(o.value ?? BigInt(accepted.amount)),
    validAfter: String(o.after ?? t - 600), validBefore: String(o.before ?? t + accepted.maxTimeoutSeconds), nonce: c.rng.hex(32),
  }
  const signature = await payer.signTypedData({
    domain: { name: accepted.extra.name, version: accepted.extra.version, chainId: chain.id, verifyingContract: accepted.asset },
    types: { TransferWithAuthorization: [{ name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' }] },
    primaryType: 'TransferWithAuthorization',
    message: { ...authorization, value: BigInt(authorization.value), validAfter: BigInt(authorization.validAfter), validBefore: BigInt(authorization.validBefore) },
  })
  return { authorization, signature, header: b64({ x402Version: 2, accepted, payload: { signature, authorization } }) }
}

/** Sends the paid request until the gate says yes or a final no. */
async function present(c: Case, world: World, gate: Gate, header: string): Promise<{ granted: boolean; id?: string; token?: string; reason?: string }> {
  for (let i = 0; ; i++) {
    const r = await gate.ask({ paymentSignature: header })
    if (r.granted) return { granted: true, id: r.sessionId, token: r.token }
    const said = r.headers['PAYMENT-RESPONSE'] && unb64(r.headers['PAYMENT-RESPONSE'])
    const reason: string = said?.errorReason ?? (r.headers['PAYMENT-REQUIRED'] ? unb64(r.headers['PAYMENT-REQUIRED']).error : 'brak powodu')
    if (reason !== 'settlement_pending' || i > 60) {
      c.say(`bramka odmawia: ${reason}`)
      return { granted: false, reason }
    }
    await world.clock.sleep(15_000)
  }
}

/** A client of the standard form, its wallet and the books of the story: the merchant gets the price once iff access is given. */
async function direct(c: Case, world: World, p: Peltier, q: { chain: number; usd: number }) {
  // Ethereum is never offered
  const chains = p.dests.filter((x) => x.id !== 1)
  const chain = chains[q.chain % chains.length]
  const made = await shopGate(c, world, p, q.usd)
  const price = units(Number(made.gate.price))
  const payer = wallet(c)
  const token = usdc(chain)
  const merchant = made.shop.settlesTo[chain.id]
  c.track('payer', everywhere(p, 'portfel płacącego', payer.address))
  c.track('recipient', everywhere(p, 'sklep', merchant))
  const funds = price * 2n
  await chain.give(token, payer.address, funds)
  c.paid(token, funds, 'ma w portfelu')

  const state = { granted: false, done: false }
  c.claim = async () => (!state.done ? 'open' : state.granted ? 'paid' : 'failed')
  /** Every time the gate lets somebody in, the money must already be there. */
  const granted = async (who: string) => {
    state.granted = true
    c.due = Number(price) / 1e6
    const got = await chain.balance(token, merchant)
    if (got < price) c.fail('za darmo', `Bramka wpuściła (${who}), a sklep ma ${Number(got) / 1e6} z ${made.gate.price} USDC`)
  }
  c.after(async () => {
    const [has, got] = await Promise.all([chain.balance(token, payer.address), chain.balance(token, merchant)])
    const want = state.granted ? price : 0n
    if (got !== want || has !== funds - want) c.fail(got > want ? (state.granted ? 'dwa razy' : 'zapłacił i nie dostał') : 'księgi', `Sklep dostał ${Number(got) / 1e6} USDC, płacącemu zostało ${Number(has) / 1e6} z ${Number(funds) / 1e6}; dostęp ${state.granted ? 'wydany raz' : 'niewydany'} za ${made.gate.price}`)
  })
  return { ...made, chain, payer, price, token, merchant, state, granted }
}

const AGAIN = ['raz', 'gubi odpowiedź sklepu', 'gubi odpowiedź Peltiera', 'dwa naraz', 'Peltier znika na dwie minuty'] as const
const exact = (rng: Rng) => ({ chain: rng.int(0, 4), usd: rng.amount(1, 200), think: rng.amount(1_000, 30_000), how: rng.pick(AGAIN) })

async function paysOnce(c: Case, q: ReturnType<typeof exact>, world: World, p: Peltier): Promise<void> {
  const x = await direct(c, world, p, q)
  const accepted = await offer(world, x.gate, x.chain)
  await world.clock.sleep(q.think)
  const paid = await sign(c, world, x.chain, x.payer, accepted)
  c.say(`podpisuje ${x.gate.price} USDC w sieci ${x.chain.name} (${q.how})`)
  if (q.how === 'gubi odpowiedź Peltiera') loseOnce(world, x.gate.host, false)
  if (q.how === 'Peltier znika na dwie minuty') {
    const back = world.gateway.break({ host: (h) => h === x.gate.host, how: 'lose', p: 1, random: () => 0 })
    void world.clock.sleep(120_000).then(back)
  }
  const tries = q.how === 'dwa naraz' ? await Promise.all([present(c, world, x.gate, paid.header), present(c, world, x.gate, paid.header)]) : [await present(c, world, x.gate, paid.header)]
  if (q.how === 'gubi odpowiedź sklepu') {
    c.say('nie dostaje odpowiedzi, prosi drugi raz tym samym')
    await world.clock.sleep(20_000)
    tries.push(await present(c, world, x.gate, paid.header))
  }
  for (const r of tries) if (r.granted) await x.granted('płacący')
  if (!tries.every((r) => r.granted) && !world.timeline.some((l) => l.includes('KŁOPOT'))) c.fail('x402', `Dobra płatność (${q.how}) nie dała dostępu: ${tries.map((r) => r.reason ?? 'dostęp').join(' / ')}`)
  if (new Set(tries.map((r) => r.id)).size > 1 && tries.some((r) => r.granted)) c.fail('x402', `Ta sama płatność, różne odpowiedzi: ${tries.map((r) => r.id ?? r.reason).join(' / ')}`)
  const token = tries.find((r) => r.token)?.token
  if (token && !(await x.gate.ask({ paymentHeader: token })).granted) c.fail('x402', 'Wydany token dostępu nie działa')
  x.state.done = true
}

const WHY = ['po terminie', 'jeszcze nieważna', 'zaraz wygaśnie', 'za mała kwota', 'inny odbiorca', 'bez pieniędzy', 'zepsuty podpis'] as const
const refused = (rng: Rng) => ({ chain: rng.int(0, 4), usd: rng.amount(1, 200), why: rng.pick(WHY), then: rng.chance(0.5) })

async function getsRefused(c: Case, q: ReturnType<typeof refused>, world: World, p: Peltier): Promise<void> {
  const x = await direct(c, world, p, q)
  const accepted = await offer(world, x.gate, x.chain)
  const t = now(world)
  const bad: Signing = q.why === 'po terminie' ? { before: t - 30 } : q.why === 'jeszcze nieważna' ? { after: t + 3_600, before: t + 7_200 } : q.why === 'zaraz wygaśnie' ? { before: t + 3 }
    : q.why === 'za mała kwota' ? { value: x.price - 1n } : q.why === 'inny odbiorca' ? { to: wallet(c).address } : {}
  const payer = q.why === 'bez pieniędzy' ? wallet(c) : x.payer
  const paid = await sign(c, world, x.chain, payer, accepted, bad)
  const signature = `${paid.signature.slice(0, 10)}${paid.signature[10] === '0' ? '1' : '0'}${paid.signature.slice(11)}`
  const header = q.why === 'zepsuty podpis' ? b64({ x402Version: 2, accepted, payload: { signature, authorization: paid.authorization } }) : paid.header
  c.say(`płaci źle: ${q.why}`)
  for (let i = 0; i < 2; i++) {
    const r = await present(c, world, x.gate, header)
    if (r.granted) {
      await x.granted(q.why)
      c.fail('za darmo', `Bramka przyjęła złą płatność: ${q.why}`)
    }
  }
  if (q.then) {
    c.say('płaci jeszcze raz, dobrze')
    const good = await sign(c, world, x.chain, x.payer, await offer(world, x.gate, x.chain))
    if ((await present(c, world, x.gate, good.header)).granted) await x.granted('płacący')
    else if (!world.timeline.some((l) => l.includes('KŁOPOT'))) c.fail('x402', 'Po odrzuconej płatności dobra też nie przechodzi')
  }
  x.state.done = true
}

const WHO = ['obcy z własną ofertą', 'obcy bez claim', 'obcy w innej bramce', 'obcy wysyła podpis sam na łańcuch'] as const
const copied = (rng: Rng) => ({ chain: rng.int(0, 4), usd: rng.amount(1, 200), who: rng.weighted([[3, WHO[0]], [2, WHO[1]], [2, WHO[2]], [1, WHO[3]]]), later: rng.pick([1_000, 120_000, 3_600_000]) })

async function getsCopied(c: Case, q: ReturnType<typeof copied>, world: World, p: Peltier): Promise<void> {
  const x = await direct(c, world, p, q)
  const accepted = await offer(world, x.gate, x.chain)
  const paid = await sign(c, world, x.chain, x.payer, accepted)
  if (q.who === 'obcy wysyła podpis sam na łańcuch') {
    // anybody may submit an EIP-3009 authorization: somebody who saw it in the mempool gets there first
    const a = paid.authorization
    const data = encodeFunctionData({
      abi: parseAbi(['function transferWithAuthorization(address,address,uint256,uint256,uint256,bytes32,bytes)']),
      args: [a.from, a.to, BigInt(a.value), BigInt(a.validAfter), BigInt(a.validBefore), a.nonce, paid.signature],
    })
    await x.chain.landed(await x.chain.send(wallet(c), { to: x.token.address, data }))
    c.say('ktoś obcy wysyła ten sam podpis na łańcuch, zanim zrobi to Peltier')
    if ((await present(c, world, x.gate, paid.header)).granted) await x.granted('płacący')
    x.state.done = true
    return
  }
  if (!(await present(c, world, x.gate, paid.header)).granted) return void (x.state.done = true)
  await x.granted('płacący')
  await world.clock.sleep(q.later)
  const gate = q.who === 'obcy w innej bramce' ? x.other(x.gate.price, 'inny') : x.gate
  const own = await offer(world, gate, x.chain)
  const extra = q.who === 'obcy bez claim' ? { ...own.extra, claim: undefined } : own.extra
  const copy = b64({ x402Version: 2, accepted: { ...own, extra }, payload: { signature: paid.signature, authorization: paid.authorization } })
  c.say(`${q.who}: kopiuje płatność`)
  if ((await present(c, world, gate, copy)).granted) c.fail('kopia', `Skopiowana płatność dała dostęp (${q.who})`)
  x.state.done = true
}

// ── Peltier's own offer: a checkout session ───────────────────────────────────

const HOW = ['dokładnie', 'za mało', 'dwa naraz', 'droższa bramka', 'gubi odpowiedź'] as const
const checkout = (rng: Rng) => ({ usd: rng.amount(12, 2_000), from: rng.int(0, 3), to: rng.int(0, 4), think: rng.amount(3_000, 300_000), how: rng.weighted([[5, HOW[0]], [2, HOW[1]], [2, HOW[2]], [1, HOW[3]], [1, HOW[4]]]) })

async function throughCheckout(c: Case, q: ReturnType<typeof checkout>, world: World, p: Peltier): Promise<void> {
  const { shop, gate, other } = await shopGate(c, world, p, q.usd)
  const asked = Number(gate.price)
  const from = p.chains[q.from % p.chains.length]
  const to = p.dests[q.to % p.dests.length]
  c.route(from.name, to.name)
  const payer = wallet(c)
  const refundTo = wallet(c).address
  c.track('payer', everywhere(p, 'portfel płacącego', payer.address))
  c.track('payer', everywhere(p, 'adres zwrotu', refundTo))
  c.track('recipient', everywhere(p, 'sklep', shop.settlesTo[to.id]))
  const first = await gate.ask({})
  const found = p.sdk.parse402(first.body)
  if (first.granted || !found) throw new Error('bramka nie dała zwykłej odpowiedzi 402')
  const order = { to: { chain: to, address: shop.settlesTo[to.id] }, amount: units(asked), shop, refundTo }
  const page = await open(c, world, withSession(p, found), order)
  void reclaim(c, world, p, order, page)
  c.after(() => checkAlert(c, p, page))
  if (page.id !== found.sessionId) c.fail('x402', 'Strona płatności ma inną sesję niż oferta')
  const proof = () => gate.ask({ paymentHeader: found.proof })
  // somebody who only saw the session id, in a link or a log
  const bare = () => gate.ask({ paymentHeader: page.id })
  if ((await proof()).granted || (await bare()).granted) c.fail('za darmo', 'Bramka wpuściła przed jakąkolwiek płatnością')

  await world.clock.sleep(q.think)
  const sum = q.how === 'za mało' ? asked * 0.5 : gross(asked)
  await send(c, from, payer, page.burner.address, 'USDC', sum)
  c.mayCost = costs(sum, { crossChain: from !== to, swaps: false })
  const least = q.how === 'za mało' ? sum - c.mayCost : asked
  c.claim = async () => {
    const claim = claimOf((await insist<any>(world, 'stan płatności', page.status)).status)
    c.due = claim === 'paid' ? least : 0
    return claim
  }

  // the agent waits for the money to arrive, repeating its request with the session id
  let outcome: string | undefined
  for (let i = 0; i < 240 && !outcome; i++) {
    await world.clock.sleep(30_000)
    const s = await page.status().catch(() => undefined)
    if (s && ['swept', 'bounced', 'failed', 'expired'].includes(s.status)) outcome = (await insist<any>(world, 'wynik płatności', () => p.sdk.getPaymentSession(p.api, shop.sk, page.id))).paymentOutcome ?? undefined
  }
  if (q.how === 'droższa bramka') {
    const dear = other((asked * 10).toFixed(2), 'drogie')
    if ((await dear.ask({ paymentHeader: page.id })).granted || (await dear.ask({ paymentHeader: found.proof })).granted) c.fail('za darmo', `Sesja za ${gate.price} otworzyła dostęp za ${dear.price}`)
  }
  const paid = outcome === 'succeeded' || outcome === 'overpaid'
  if (!paid && q.how !== 'za mało' && !p.across.untaken.has(page.burner.address.toLowerCase()) && !world.timeline.some((l) => l.includes('KŁOPOT'))) c.fail('x402', `Pełna płatność skończyła się wynikiem „${outcome}”`)
  if (q.how === 'dwa naraz') {
    const both = await Promise.all([bare(), bare()])
    const n = both.filter((r) => r.granted).length
    if (n !== (paid ? 1 : 0)) c.fail('x402', `Dwa jednoczesne dowody jednej płatności (${outcome}) dały ${n} dostępów`)
    return
  }
  const r = await proof()
  if (r.granted && !paid) c.fail('za darmo', `Bramka wpuściła przy wyniku płatności „${outcome}”`)
  if (!r.granted && paid) c.fail('zapłacił i nie dostał', `Płatność ma wynik „${outcome}”, a bramka nie wpuszcza`)
  if (!r.granted || !paid) return
  if (q.how === 'gubi odpowiedź') {
    c.say('odpowiedź z tokenem ginie, klient prosi jeszcze raz')
    const again = await proof()
    if (!again.granted) c.fail('zgubiona odpowiedź', `Klient zapłacił ${gate.price} USDC, zgubił jedną odpowiedź i dostaje nowy rachunek zamiast dostępu (musiałby płacić drugi raz)`)
  }
  if (!(await gate.ask({ paymentHeader: r.token })).granted) c.fail('x402', 'Wydany token dostępu nie działa')
  if ((await bare()).granted) c.fail('dwa razy', 'Ta sama sesja wydała drugi dostęp')
}

const scenario = <P>(name: string, weight: number, plan: (rng: Rng) => P, play: (c: Case, q: P, world: World, p: Peltier) => Promise<void>): Scenario<Peltier> => ({ name, weight, plan, play: (c, q, world, p) => play(c, q as P, world, p) })

export const x402 = [
  scenario('x402: płatność standardowa', 3, exact, paysOnce),
  scenario('x402: zła płatność', 2, refused, getsRefused),
  scenario('x402: skopiowana płatność', 2, copied, getsCopied),
  scenario('x402 przez stronę płatności', 2, checkout, throughCheckout),
]
