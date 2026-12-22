// A subscription as the two sides really use it: the payer approves and signs, the merchant's server registers the mandate
// with its sk_, the subscriptions worker charges. The truth is the contract's `Charged` events and the balances.
import { type Address, type Hex, encodeFunctionData, erc20Abi } from 'viem'
import { type Rng, type Scenario, type World, money } from '../../src/index.ts'
import type { Case } from '../../src/case.ts'
import type { EvmChain } from '../../src/chains/evm.ts'
import { everywhere, insist, wallet } from './customer.ts'
import { newShop, now, units } from './more-lib.ts'
import { SUBSCRIPTIONS } from './prepare.ts'
import { apiFor, loseOnce } from './recurring-lib.ts'
import { type Peltier, usdc } from './world.ts'

/** The shortest period the API takes (`MIN_PERIOD_SECONDS`). */
const PERIOD = 3600

interface Common {
  chain: number
  usd: number
  periods: number
  appFeeBps: number
  maxFeeBps: number
  /** `amount_per_charge` as a share of the signed cap. */
  share: number
  /** Start relative to registration, in seconds. */
  starts: number
  think: number
}
const common = (rng: Rng): Common => ({
  chain: rng.int(0, 2), usd: rng.amount(12, 500), periods: rng.int(3, 4), appFeeBps: rng.pick([0, 0, 250]), maxFeeBps: rng.pick([80, 100, 50]),
  share: rng.pick([1, 0.6, 0.4]), starts: rng.pick([-120, 30, 600]), think: rng.int(0, 120),
})

interface Sub {
  chain: EvmChain
  start: number
  amount: bigint
  fee: bigint
  appFee: bigint
  id: Hex
  uuid: string
  payer: ReturnType<typeof wallet>
  sk: string
  api: string
  struct: any
  /** Unix time of the start of period `i`, plus `plus` seconds. */
  at(i: number, plus?: number): number
}

const until = (world: World, unix: number) => world.clock.until(unix * 1000)

async function tx(chain: EvmChain, from: Sub['payer'], to: Address, data: Hex): Promise<void> {
  await chain.landed(await chain.send(from, { to, data }))
}
const approve = (s: { chain: EvmChain; payer: Sub['payer'] }, amount: bigint) =>
  tx(s.chain, s.payer, usdc(s.chain).address, encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [SUBSCRIPTIONS, amount] }))

/** `funds` and `allows`: in how many charges' worth; the story ends `play`, then everything is held against the chain. */
async function story(c: Case, q: Common, world: World, p: Peltier, o: { funds?: number; allows?: number }, play: (s: Sub, fund: (charges: number) => Promise<void>) => Promise<{ expected: number[]; strict?: boolean }>): Promise<void> {
  const chain = p.chains[q.chain % p.chains.length]
  const shop = await newShop(c, world, p, 0)
  const { url } = apiFor(c, world, p)
  const payer = wallet(c)
  const appTo = q.appFeeBps ? wallet(c).address : (`0x${'0'.repeat(40)}` as Address)
  const recipient = shop.settlesTo[chain.id]
  const token = usdc(chain)
  const amount = units(Math.round(q.usd * q.share * 100) / 100)
  const max = units(Math.round(q.usd * 100) / 100)
  const feeBps = Math.min(80, q.maxFeeBps)
  const fee = (amount * BigInt(feeBps)) / 10_000n
  const appFee = (amount * BigInt(q.appFeeBps)) / 10_000n
  c.track('payer', everywhere(p, 'portfel abonenta', payer.address))
  c.track('recipient', everywhere(p, 'sklep', recipient))

  let funded = 0n
  const fund = async (charges: number) => {
    const sum = amount * BigInt(charges)
    await chain.give(token, payer.address, sum)
    funded += sum
    c.paid(token, sum, 'ma w portfelu na abonament')
  }
  await fund(o.funds ?? q.periods + 2)
  await approve({ chain, payer }, o.allows === undefined ? 2n ** 256n - 1n : amount * BigInt(o.allows))
  await world.clock.sleep(q.think * 1000)

  const start = now(world) + q.starts
  const struct = {
    payer: payer.address, token: token.address, recipient, maxPerPeriod: max, period: BigInt(PERIOD), start: BigInt(start), end: BigInt(start + q.periods * PERIOD - 1),
    maxFeeBps: BigInt(q.maxFeeBps), appFeeBps: BigInt(q.appFeeBps), appFeeRecipient: appTo, salt: c.rng.hex(32),
  }
  const id: Hex = p.sdk.subscriptionId(chain.id, SUBSCRIPTIONS, struct)
  const signature = await payer.signTypedData(p.sdk.subscriptionTypedData(chain.id, SUBSCRIPTIONS, struct))
  const request = { chain_id: chain.id, subscription: struct, signature, amount_per_charge: String(amount), order_id: c.id }
  const row = await insist<any>(world, 'sklep rejestruje abonament', () =>
    p.sdk.createSubscription(url, shop.sk, request).catch(async (e: { status?: number }) => {
      if (e.status !== 409) throw e // the answer to an earlier try was lost: the shop looks it up
      return (await p.sdk.listSubscriptions(url, shop.sk, { limit: 100 })).data.find((x: any) => x.sub_id === id)
    }))
  if (row.sub_id !== id) c.fail('abonament', `Serwer nadał abonamentowi id ${row.sub_id}, a płacący podpisał ${id}`)
  c.say(`abonament ${Number(amount) / 1e6} USDC co godzinę, ${q.periods} okresy, sieć ${chain.name} (${row.id})`)
  const s: Sub = { chain, start, amount, fee, appFee, id, uuid: row.id, payer, sk: shop.sk, api: url, struct, at: (i, plus = 0) => start + i * PERIOD + plus }

  let done = false
  const charges = async (): Promise<any[]> => (await insist<any>(world, 'sklep czyta pobrania', () => p.sdk.listSubscriptionCharges(url, shop.sk, row.id))).data
  const PAID = ['confirmed', 'settled']
  c.claim = async () => {
    if (!done) return 'open'
    const paid = (await charges()).filter((x) => PAID.includes(x.status))
    c.due = (paid.length * Number(amount - fee - appFee)) / 1e6
    return paid.length ? 'paid' : 'failed'
  }

  const { expected, strict = true } = await play(s, fund)
  // past the signed end, the stale-claim window (10 min) and the webhook queue
  await until(world, s.at(q.periods, 1_500))
  // fees of the charges that may happen; the exact balances are checked below
  c.mayCost = (q.periods * Number(fee + appFee)) / 1e6

  c.after(async () => {
    const log = (await chain.client.getContractEvents({ address: SUBSCRIPTIONS, abi: p.built.abi.PeltierSubscriptions, eventName: 'Charged', args: { subId: id }, fromBlock: 0n })) as any[]
    const n = log.length
    const periods = log.map((e) => Number(e.args.periodIndex))
    if (new Set(periods).size !== n) c.fail('dwa razy', `Dwa pobrania w jednym okresie: okresy ${periods.join(', ')}`)
    for (const e of log) {
      const a = e.args
      if (a.amount !== amount || a.amount > max) c.fail('kwota', `Pobrano ${Number(a.amount) / 1e6} USDC, a miało być ${Number(amount) / 1e6} (limit ${Number(max) / 1e6})`)
      if (a.fee !== fee || a.appFee !== appFee) c.fail('opłata', `Opłaty ${a.fee} i ${a.appFee}, a według cennika ${fee} i ${appFee} (w jednostkach USDC)`)
    }
    const extra = periods.filter((i) => !expected.includes(i))
    // a world with its own troubles, or with another story's outage on this chain, may lose a period (after 3 tries it stays
    // unpaid) or bring the worker back early
    const calm = !world.timeline.some((l) => l.includes('KŁOPOT')) && !p.extra.recurring.outages.some((x: any) => x.chain === chain.id && x.by !== c.id)
    if (calm && extra.length) c.fail('pobrane niesłusznie', `Pobranie w okresie ${extra.join(', ')}, a nie powinno (dozwolone: ${expected.join(', ') || 'żaden'})`)
    const missed = expected.filter((i) => !periods.includes(i))
    if (strict && calm && missed.length) c.fail('nie pobrane', `Nic nie pobrano w okresie ${missed.join(', ')}, choć były pieniądze i zgoda`)

    const [has, got, app] = await Promise.all([chain.balance(token, payer.address), chain.balance(token, recipient), appFee ? chain.balance(token, appTo) : 0n])
    const k = BigInt(n)
    if (has !== funded - k * amount || got !== k * (amount - fee - appFee) || app !== k * appFee) c.fail('księgi', `Po ${n} pobraniach: abonent ma ${has}, sklep ${got}, aplikacja ${app}; powinno być ${funded - k * amount}, ${k * (amount - fee - appFee)}, ${k * appFee}`)

    const rows = await charges()
    for (const x of rows) if (PAID.includes(x.status) && !periods.includes(x.period_index)) c.fail('nieprawda', `Sklep widzi okres ${x.period_index} jako „${x.status}”, a na łańcuchu nie ma takiego pobrania`)
    const mine = p.events.filter((e) => e.data.sub_id === id)
    const said = mine.filter((e) => e.type === 'subscription.charged')
    const told = said.map((e) => Number(e.data.period_index))
    for (const i of told) if (!periods.includes(i)) c.fail('nieprawda', `Sklep dostał „subscription.charged” za okres ${i}, a nic nie pobrano`)
    if (new Set(said.map((e) => e.id)).size !== new Set(told).size) c.fail('webhook', `„subscription.charged” tego samego okresu z różnymi Idempotency-Key`)
    for (const e of said) if (!(await p.sdk.verifyWebhookSignature(e.signature, e.raw, shop.secret, { now: e.at, toleranceSeconds: 900 }))) c.fail('webhook', 'Zły podpis powiadomienia o pobraniu')
    for (const i of periods) {
      const seen = rows.find((x) => x.period_index === i)
      const failures = new Set(mine.filter((e) => e.type === 'subscription.charge_failed' && Number(e.data.period_index) === i).map((e) => e.id)).size
      if (!seen || !PAID.includes(seen.status)) c.fail('nieprawda', `W okresie ${i} pobrano ${money(Number(amount) / 1e6)}, a sklep widzi „${seen?.status ?? 'nic'}” (${seen?.error ?? 'bez błędu'})`)
      else if (!told.includes(i)) c.fail('cisza', `W okresie ${i} pobrano ${money(Number(amount) / 1e6)} (status „${seen.status}”), sklep nie dostał „subscription.charged”, za to ${failures}× „subscription.charge_failed”`)
    }
    for (const x of rows) if (new Set(mine.filter((e) => e.type === 'subscription.charge_failed' && Number(e.data.period_index) === x.period_index).map((e) => e.id)).size > 3) c.fail('webhook', `Więcej niż 3 próby pobrania w okresie ${x.period_index}`)
  })
  done = true
}

const all = (n: number): number[] => Array.from({ length: n }, (_, i) => i)

/** Takes this chain's subscriptions worker down until the returned function is called. */
function down(c: Case, world: World, p: Peltier, chain: EvmChain): () => Promise<void> {
  p.extra.recurring.outages.push({ chain: chain.id, by: c.id })
  const worker = world.program(`subscriptions-${chain.name}`)!
  // one worker for every story on the chain: it comes back when the last of them lets it
  const held: Record<number, number> = (p.extra.recurring.held ??= {})
  held[chain.id] = (held[chain.id] ?? 0) + 1
  worker.kill()
  c.say('program od abonamentów pada')
  return async () => {
    if (--held[chain.id]) return
    if (!worker.up) await worker.start()
    c.say('program od abonamentów wstaje')
  }
}

const scenario = <P extends Common>(name: string, weight: number, plan: (rng: Rng) => P, play: (c: Case, q: P, world: World, p: Peltier) => Promise<void>): Scenario<Peltier> => ({ name, weight, plan, play: (c, q, world, p) => play(c, q as P, world, p) })

export const subscriptions = [
  scenario('abonament przez kilka okresów', 3, (rng) => ({ ...common(rng), byHand: rng.chance(0.5), hand: rng.int(1, 2), short: rng.chance(0.3) }), (c, q, world, p) =>
    story(c, q, world, p, {}, async (s) => {
      if (q.short) {
        const bad = { ...s.struct, period: 3599n, salt: c.rng.hex(32) }
        const signature = await s.payer.signTypedData(p.sdk.subscriptionTypedData(s.chain.id, SUBSCRIPTIONS, bad))
        const status = await insist<number | undefined>(world, 'zbyt krótki okres', () => p.sdk.createSubscription(s.api, s.sk, { chain_id: s.chain.id, subscription: bad, signature }).then(() => 200, (e: { status?: number }) => (e.status === 400 ? 400 : Promise.reject(e))))
        if (status !== 400) c.fail('abonament', 'Serwer przyjął okres krótszy niż godzina')
      }
      if (q.byHand) {
        // "charge now" in the dashboard, pressed around the moment the schedule charges too
        await until(world, s.at(q.hand, 5))
        for (let i = 0; i < 2; i++)
          await insist(world, 'sklep klika „pobierz teraz”', () => p.sdk.triggerSubscriptionCharge(s.api, s.sk, s.uuid).catch((e: { status?: number }) => (e.status === 409 ? 'już jest' : Promise.reject(e))))
        c.say('sklep dwa razy klika „pobierz teraz”')
      }
      return { expected: all(q.periods) }
    })),

  scenario('abonament: brakuje pieniędzy albo zgody', 2, (rng) => ({ ...common(rng), lacks: rng.pick(['pieniędzy', 'zgody'] as const), after: rng.int(0, 1), fixes: rng.chance(0.6) }), (c, q, world, p) => {
    const k = q.after
    return story(c, q, world, p, q.lacks === 'pieniędzy' ? { funds: k } : { allows: k }, async (s, fund) => {
      c.say(`starczy ${q.lacks} na ${k} pobrań`)
      if (!q.fixes) return { expected: all(k) }
      // half an hour into the first unpaid period: its three tries are long over, it stays unpaid
      await until(world, s.at(k, 1_800))
      if (q.lacks === 'pieniędzy') await fund(q.periods)
      else await approve(s, 2n ** 256n - 1n)
      c.say(`uzupełnia ${q.lacks === 'pieniędzy' ? 'saldo' : 'zgodę'}`)
      return { expected: all(q.periods).filter((i) => i !== k) }
    })
  }),

  scenario('abonament: rezygnacja', 2, (rng) => ({ ...common(rng), who: rng.pick(['płacący bez gazu', 'płacący sam', 'sklep'] as const), in: rng.int(0, 1), moment: rng.pick([1_800, 3_590, 8]) }), (c, q, world, p) =>
    story(c, q, world, p, {}, async (s) => {
      await until(world, s.at(q.in, q.moment))
      if (q.who === 'sklep') {
        await insist(world, 'sklep anuluje', () => p.sdk.cancelSubscription(s.api, s.sk, s.uuid))
      } else if (q.who === 'płacący sam') {
        await tx(s.chain, s.payer, SUBSCRIPTIONS, encodeFunctionData({ abi: p.built.abi.PeltierSubscriptions, functionName: 'cancel', args: [s.struct] }))
      } else {
        const signature = await s.payer.signTypedData(p.sdk.cancelSubscriptionTypedData(s.chain.id, SUBSCRIPTIONS, s.id))
        await insist(world, 'płacący anuluje', () => p.sdk.relaySubscriptionCancel(s.api, s.id, signature))
      }
      const at = now(world)
      c.say(`${q.who === 'sklep' ? 'sklep anuluje' : `${q.who} anuluje`} w okresie ${q.in}`)
      const onChain = () => s.chain.client.readContract({ address: SUBSCRIPTIONS, abi: p.built.abi.PeltierSubscriptions, functionName: 'canceled', args: [s.id] })
      if (q.who !== 'sklep' && !(await onChain())) c.fail('rezygnacja', 'Rezygnacja potwierdzona, a na łańcuchu zgoda nadal działa')
      c.after(async () => {
        const log = (await s.chain.client.getContractEvents({ address: SUBSCRIPTIONS, abi: p.built.abi.PeltierSubscriptions, eventName: 'Charged', args: { subId: s.id }, fromBlock: 0n })) as any[]
        // a charge already on its way when the shop cancelled may still land
        for (const e of log) if (Number((await s.chain.client.getBlock({ blockNumber: e.blockNumber })).timestamp) > at + 120) c.fail('po rezygnacji', `Pobrano w okresie ${e.args.periodIndex} po rezygnacji`)
        const status = (await insist<any>(world, 'stan abonamentu', () => p.sdk.getSubscription(s.api, s.sk, s.uuid))).status
        // the payer's own cancel is only seen at the next charge attempt, which does not come after the last period
        if (status !== 'canceled' && !(q.who === 'płacący sam' && status === 'ended')) c.fail('rezygnacja', `Po rezygnacji abonament ma status „${status}”`)
      })
      // cancelled in the first seconds of a period, or just before the next one: that period may or may not be taken
      return { expected: all(q.in + (q.moment === 3_590 ? 2 : 1)), strict: q.moment === 1_800 }
    })),

  scenario('abonament: program od pobrań leży', 2, (rng) => ({ ...common(rng), periods: 4, lasts: rng.pick([900, 5_400, 9_000]), click: rng.chance(0.4) }), (c, q, world, p) =>
    story(c, q, world, p, {}, async (s) => {
      await until(world, s.at(1, -300))
      const up = down(c, world, p, s.chain)
      const from = now(world)
      if (q.click && q.lasts > 900) {
        // the dashboard takes the order while nobody can carry it out
        await until(world, s.at(1, 60))
        await insist(world, 'sklep klika „pobierz teraz”', () => p.sdk.triggerSubscriptionCharge(s.api, s.sk, s.uuid).catch((e: { status?: number }) => (e.status === 409 ? 'już jest' : Promise.reject(e))))
        c.say('sklep klika „pobierz teraz”')
      }
      await until(world, from + q.lasts)
      const to = now(world)
      await up()
      // a period that passed wholly while it was down is never charged later
      return { expected: all(q.periods).filter((i) => !(from <= s.at(i) && s.at(i + 1) <= to)) }
    })),

  // `dies`: the worker is killed as the answer gets lost (-1: it lives); `hangs`: the accepted transaction waits this long for a block
  scenario('abonament: ginie odpowiedź przy pobraniu', 2, (rng) => ({ ...common(rng), dies: rng.pick([-1, 0, 20, 900, 4_500]), hangs: rng.pick([0, 0, 180, 900]), late: rng.int(1, 2) }), (c, q, world, p) =>
    story(c, q, world, p, {}, async (s) => {
      await until(world, s.at(q.late, -60))
      p.extra.recurring.outages.push({ chain: s.chain.id, by: c.id })
      const release = q.hangs ? await s.chain.troubles![1].begin() : undefined
      let hit: (() => Promise<void>) | undefined
      let happened = false
      const host = `${s.chain.name.toLowerCase().replaceAll(' ', '-')}.rpc`
      const forget = loseOnce(world, host, true, () => {
        happened = true
        c.say(`węzeł przyjął transakcję z pobraniem, odpowiedź ginie${q.hangs ? `, transakcja czeka w kolejce ${q.hangs} s` : ''}`)
        if (q.dies >= 0) hit = down(c, world, p, s.chain)
      })
      await until(world, s.at(q.late, 120))
      forget()
      if (!happened) c.say('żadna transakcja nie przeszła w tym oknie')
      const back = (async () => {
        if (!hit) return
        await world.clock.sleep(q.dies * 1000)
        await hit()
      })()
      if (release) {
        await world.clock.sleep(q.hangs * 1000)
        await release()
      }
      await back
      return { expected: all(q.periods) }
    })),
]
