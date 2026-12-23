import { type Case, type Product, type Rng, type World, duration } from '../../src/index.ts'
import { checkAlert, checkShop } from './checks.ts'
import { type Checkout, type Order, claimOf, everywhere, insist, open, reclaim, send, wallet } from './customer.ts'
import { loadParts, parts } from './parts.ts'
import { prepare } from './prepare.ts'
import { type Merchant, type Peltier, openShop, startPeltier } from './world.ts'

/** What the customer sends, compared with what was asked for. */
const HOW = ['dokładnie', 'za mało', 'za dużo', 'dwa razy', 'w dwóch częściach', 'późno'] as const
/** What the customer waits to see before paying again; 'teraz' waits for nothing. */
const WHEN = ['teraz', 'bridging', 'failed', 'bounced', 'swept', 'expired'] as const
interface Paying {
  from: number
  to: number
  usd: number
  token: string
  how: (typeof HOW)[number]
  part: number
  /** Simulated time between the page and the first payment, and between two payments. */
  think: number
  pause: number
  second: string
  when: (typeof WHEN)[number]
  /** The second payment's chain, as steps from the first one's. */
  hop: number
  /** Never asks for a refund by hand: only what the product does by itself brings money back. */
  asks: boolean
  /** The tab is closed right after paying, before the page could sign. */
  leaves: boolean
}
const paying = (rng: Rng): Paying => ({
  from: rng.int(0, 3), to: rng.int(0, 4), usd: rng.amount(12, 20_000) , part: 0.1 + rng.next() * 0.8,
  token: rng.weighted([[6, 'USDC'], [2, 'USDT'], [1, 'DAI'], [1, 'LINK'], [3, 'NATIVE'], [1, 'WRAPPED'], [1, 'OBCY']]),
  how: rng.weighted([[8, HOW[0]], [2, HOW[1]], [3, HOW[2]], [4, HOW[3]], [2, HOW[4]], [2, HOW[5]]]),
  think: rng.amount(3_000, 600_000), pause: rng.amount(1_000, 8 * 3_600_000),
  when: rng.weighted([[3, WHEN[0]], [1, WHEN[1]], [4, WHEN[2]], [1, WHEN[3]], [2, WHEN[4]], [1, WHEN[5]]]), hop: rng.chance(0.25) ? rng.int(1, 2) : 0, asks: rng.chance(0.7), second: rng.pick(['same', 'same', 'USDC', 'NATIVE', 'USDT']), leaves: rng.chance(0.1),
})

/** What the recipient's side promises: the platform takes at most 0.8%, a bridge at most 1%, a swap at most the signed 2%. */
function promise(c: Case, q: Paying, asked: number | undefined, first: number, sent: number, shop?: Merchant): void {
  const same = q.from === q.to && !q.hop
  const rate = 0.008 + (shop?.appFeeBps ?? 0) / 10_000 + (same ? 0 : 0.01) + (q.token === 'USDC' && q.second !== 'NATIVE' && q.second !== 'USDT' ? 0 : 0.02)
  c.mayCost = sent * rate + 0.02
  // an underpayment settles with whatever came, net of fees; a top-up may come after that
  const under = q.how === 'za mało' || q.how === 'w dwóch częściach'
  c.due = !asked ? 0 : under ? Math.max(0, Math.min(asked, first * (1 - rate) - 0.02)) : asked
}

// the docs promise no time for an EVM refund (the Tron and Solana pages say 24 h), so: 2 h after the payment ended
const LATE = 2 * 3_600_000

/** Money that lay at the one-time address long after the payment ended, though it left in the end. */
function watchLate(c: Case, world: World, page: Checkout): void {
  let since: number | undefined
  let worst = 0
  let what = ''
  let live = true
  void (async () => {
    while (live) {
      await world.clock.sleep(600_000)
      const at = await c.count().catch(() => undefined)
      if (!at) continue
      if (!at.stuck.length || (await c.claim!().catch(() => 'open')) === 'open') {
        since = undefined
        continue
      }
      since ??= world.clock.now()
      if (world.clock.now() - since > worst) [worst, what] = [world.clock.now() - since, at.stuck.join('; ')]
    }
  })()
  c.after(async () => {
    live = false
    // still there: that is "utknęło", said by the books
    if (worst > LATE && !(await c.count()).stuck.length) c.fail('za późno', `Po zakończeniu płatności pieniądze leżały jeszcze ${duration(worst)}, zanim ruszyły dalej: ${what}`)
  })
}

const sentByAStranger = (story?: string[]) => !!story?.some((l) => l.includes('ktoś obcy wysyła ten sam podpis na łańcuch, zanim zrobi to Peltier'))

const known: NonNullable<Product['known']> = [
  {
    rule: 'zapłacił i nie dostał',
    text: 'x402: obcy wysłał podpis do sieci, zanim Peltier zobaczył płatność. Dostęp nie jest wydawany, bo płacącego nie da się wtedy odróżnić od kogoś, kto skopiował podpis z sieci',
    match: (f) => sentByAStranger(f.story),
  },
  {
    rule: 'nieprawda',
    text: 'x402: ta sama granica, stan „nieudane” przy pieniądzach u sklepu',
    match: (f) => sentByAStranger(f.story) && f.text.startsWith('Produkt mówi „nieudane”'),
  },
]

async function act(c: Case, q: Paying, world: World, p: Peltier, order: Order, asked: number): Promise<void> {
  const from = p.chains[q.from % p.chains.length]
  c.route(from.name, order.to.chain.name)
  const payer = wallet(c)
  c.track('payer', everywhere(p, 'portfel płacącego', payer.address))
  c.track('recipient', everywhere(p, 'odbiorca', order.to.address))
  if (order.refundTo) c.track('payer', everywhere(p, 'adres zwrotu', order.refundTo))
  const page = await open(c, world, p, order)
  c.claim = async () => claimOf((await insist<any>(world, 'stan płatności', page.status)).status)
  if (order.shop) c.after(() => checkShop(c, world, p, order.shop!, page, asked))
  c.after(() => checkAlert(c, p, page))
  if (q.asks) void reclaim(c, world, p, order, page)
  else c.say('nie będzie prosić o zwrot')
  watchLate(c, world, page)
  // enough on top of the price for every fee: what a careful customer (or the payment page) adds
  const gross = asked * 1.045 + 0.1
  const first = q.how === 'za mało' || q.how === 'w dwóch częściach' ? asked * q.part : q.how === 'za dużo' ? gross * (1.1 + q.part) : gross
  await world.clock.sleep(q.how === 'późno' ? 1_800_000 + q.pause : q.think)
  const pay = (symbol: string, usd: number, how?: string, chain = from) => send(c, chain, payer, page.burner.address, symbol, usd, how)
  let sent = first
  await pay(q.token, first, q.how === 'późno' ? 'płaci po terminie:' : undefined)
  if (q.leaves) {
    page.close()
    c.say('zamyka stronę')
  }
  if (q.how === 'dwa razy' || q.how === 'w dwóch częściach') {
    const now = async (): Promise<string> => (await insist<any>(world, 'stan płatności', page.status)).status
    let seen = await now()
    for (const until = world.clock.now() + 4 * 3_600_000; q.when !== 'teraz' && seen !== q.when && world.clock.now() < until; seen = await now()) await world.clock.sleep(60_000)
    await world.clock.sleep(q.pause)
    c.say(`drugą wpłatę wysyła, gdy płatność jest: ${await now()}`)
    const more = q.how === 'dwa razy' ? gross : gross - first
    await pay(q.second === 'same' ? q.token : q.second, more, q.how === 'dwa razy' ? 'płaci drugi raz:' : 'dopłaca', p.chains[(q.from + q.hop) % p.chains.length])
    sent += more
  }
  promise(c, q, order.amount ? asked : undefined, first, sent, order.shop)
}

await loadParts()

const EVM = ['Ethereum', 'Arbitrum', 'Base', 'Optimism', 'Polygon', 'Monad']
const DESTS = [...EVM, 'HyperEVM', 'Solana', 'Tron']
/** Supported Chains in Peltier's docs, and the Bitcoin routes its code has (three of them are not offered yet). */
const routes = [
  ...[...EVM, 'Tron', 'Hyperliquid'].flatMap((from) => DESTS.map((to) => [from, to])),
  ...DESTS.filter((to) => to !== 'Tron').map((to) => ['Solana', to]),
  ...['Ethereum', 'Arbitrum', 'Polygon', 'Base', 'Optimism', 'Solana'].map((to) => ['Bitcoin', to]),
].map(([from, to]) => `${from} → ${to}`)

export default {
  name: 'Peltier',
  prepare,
  settleWithin: 36 * 3_600_000,
  known,
  routes,
  start: (world, rng) => startPeltier(world, rng),
  scenarios: [
    {
      name: 'przelew do osoby',
      weight: 3,
      plan: (rng) => ({ ...paying(rng), fixed: rng.chance(0.5) }),
      async play(c, q, world, p) {
        const asked = Math.round(q.usd * 100) / 100
        const to = { chain: p.dests[q.to % p.dests.length], address: wallet(c).address }
        await act(c, q, world, p, { to, ...(q.fixed ? { amount: BigInt(Math.round(asked * 1e6)) } : {}), refundTo: wallet(c).address }, asked)
      },
    },
    {
      name: 'zakup w sklepie',
      weight: 4,
      plan: (rng) => ({ ...paying(rng), shop: rng.int(0, 1) }),
      async play(c, q, world, p) {
        const asked = Math.round(q.usd * 100) / 100
        // a shop of its own: purchases of one shop settle to one address, where their amounts would add up
        let tries = 0
        const shop = await insist(world, 'sklep zakłada konto', () => openShop(world, p, c.rng.fork(`shop${tries}`), [0, 150][q.shop], `${c.id}-${tries++}`))
        const chain = p.dests[q.to % p.dests.length]
        await act(c, q, world, p, { to: { chain, address: shop.settlesTo[chain.id] }, amount: BigInt(Math.round(asked * 1e6)), refundTo: wallet(c).address, shop }, asked)
      },
    },
    ...parts.flatMap((x) => x.scenarios),
  ],
} satisfies Product<Peltier>
