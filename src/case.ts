import type { Clock } from './clock.ts'
import type { Rng } from './rng.ts'

/** Something worth money: `usd` is what one whole unit is worth, fixed for the simulation. */
export interface Asset {
  symbol: string
  chain: string
  decimals: number
  usd: number
}
export interface Holding {
  asset: Asset
  amount: bigint
}
/** A place that holds money, read straight from the chain, never from the product. */
export interface Account {
  label: string
  read(): Promise<Holding[]>
}
/**
 * `payer`: money that came back. `recipient`: money that arrived. `transit`: must be empty at the end.
 * `fee`: only for accounts that belong to this case alone; shared treasuries are covered by `mayCost`.
 */
export type Role = 'payer' | 'recipient' | 'transit' | 'fee'
/** What the product claims in the end. */
export type Claim = 'paid' | 'returned' | 'failed' | 'open'

export interface Finding {
  rule: string
  text: string
  case?: string
  scenario?: string
  story?: string[]
}

/** What went wrong without the amounts, coins, addresses and times of that day: one bug gives the same words every time. */
export function kind({ rule, scenario, text }: Finding): string {
  const words = text
    .replace(/[\d.e+-]+ \S+ \([^()]*\)/g, '#') // an amount as `show` writes it
    .replace(/\b[\w-]{20,}\b/g, '@') // addresses, hashes, session ids
    .replace(/(\d+ (h|min|s)\b ?)+/g, '# ')
    .replace(/-?\$?\d+(\.\d+)?/g, '#')
    .replace(/#(, #)+/g, '#')
  return [rule, scenario, ...new Set(words.split(/[;:] | \((?=wpłacono)/))].join('|')
}

export const usd = (h: Holding): number => (Number(h.amount) / 10 ** h.asset.decimals) * h.asset.usd
export const money = (n: number): string => `${n < 0 ? '-' : ''}$${Math.abs(n).toFixed(Math.abs(n) < 0.01 && n !== 0 ? 6 : 2)}`
export const show = (h: Holding): string => `${Number(h.amount) / 10 ** h.asset.decimals} ${h.asset.symbol} (${h.asset.chain})`

/** Below this nothing is worth moving: rounding of prices and base units. */
const DUST = 0.01

/** One customer's story and the money in it. */
export class Case {
  readonly id: string
  readonly scenario: string
  /** Keys and secrets of this case: the same in every replay, whatever else happens in the world. */
  readonly rng: Rng
  readonly story: string[] = []
  readonly accounts: { role: Role; account: Account }[] = []
  readonly findings: Finding[] = []
  /** The most that may be missing in the end, in USD: disclosed fees, bridge costs, slippage. */
  mayCost = 0
  /** What the recipient must have when the product says "paid", in USD. */
  due = 0
  /** Simulated time when the last look saw something new. */
  movedAt = 0
  private seen = ''
  /** Reads the product's own final word. */
  claim: (() => Promise<Claim>) | undefined
  /** The ways this money went, "from → to". */
  readonly routes = new Set<string>()
  /** The recipient had some of it in the end. */
  arrived = false
  /** Extra checks when everything is over. */
  private readonly checks: (() => Promise<void>)[] = []
  private readonly clock: Clock
  private readonly started: number
  private paidIn = 0
  private quiet = 0
  private early: number | undefined

  constructor(id: string, scenario: string, clock: Clock, rng: Rng) {
    this.id = id
    this.rng = rng
    this.scenario = scenario
    this.clock = clock
    this.started = clock.now()
    this.movedAt = this.started
  }

  /** A line of the story shown when this case fails. */
  say(text: string): void {
    this.story.push(`${duration(this.clock.now() - this.started)}  ${text}`)
  }

  /** The customer's money left for the product. Call it only when the payment is on its chain. */
  paid(asset: Asset, amount: bigint, how = 'płaci'): void {
    this.paidIn += usd({ asset, amount })
    this.say(`${how} ${show({ asset, amount })}`)
  }

  route(from: string, to: string): void {
    this.routes.add(`${from} → ${to}`)
  }

  track(role: Role, account: Account): void {
    this.accounts.push({ role, account })
  }

  after(check: () => Promise<void>): void {
    this.checks.push(check)
  }

  fail(rule: string, text: string): void {
    this.findings.push({ rule, text, case: this.id, scenario: this.scenario, story: this.story })
  }

  /**
   * Is it over? Nothing on the way and the product has said its last word, three looks in a row: a second payout or a late
   * change must have its chance.
   */
  async over(): Promise<boolean> {
    const claim = await this.claim?.()
    const at = await this.count() // after the claim: what it says must be true by now
    const now = `${claim} ${at.payer} ${at.recipient} ${at.transit}`
    if (now !== this.seen) [this.seen, this.movedAt] = [now, this.clock.now()]
    if (claim === 'paid' && at.recipient < this.due - DUST) {
      this.early ??= this.clock.now()
      if (this.early > 0 && this.clock.now() - this.early > 60_000) {
        this.early = -1
        this.fail('za wcześnie', `Produkt mówi „zapłacone” od ponad minuty, a odbiorca ma ${money(at.recipient)} z ${money(this.due)}`)
      }
    } else if (this.early !== -1) this.early = undefined
    // money that is nowhere may still be inside a bridge on its way back
    const missing = this.paidIn - at.payer - at.recipient - at.transit - at.fee > this.mayCost + DUST
    this.quiet = at.transit < DUST && claim !== 'open' && !missing ? this.quiet + 1 : 0
    return this.quiet >= 3
  }

  async count(): Promise<Record<Role, number> & { stuck: string[] }> {
    const sum = { payer: 0, recipient: 0, transit: 0, fee: 0, stuck: [] as string[] }
    await Promise.all(
      this.accounts.map(async ({ role, account }) => {
        for (const h of await account.read()) {
          if (h.amount === 0n) continue
          sum[role] += usd(h)
          if (role === 'transit' && usd(h) >= DUST) sum.stuck.push(`${show(h)} na: ${account.label}`)
        }
      }),
    )
    return sum
  }

  /** The books of this case: every cent is with the recipient, back with the payer, or a disclosed cost. */
  async audit(): Promise<void> {
    const at = await this.count()
    this.arrived = at.recipient >= DUST
    const lost = this.paidIn - at.payer - at.recipient - at.transit - at.fee
    const books = `wpłacono ${money(this.paidIn)}, u odbiorcy ${money(at.recipient)}, wróciło ${money(at.payer)}`
    if (at.stuck.length) this.fail('utknęło', `Pieniądze utknęły: ${at.stuck.join('; ')} (${books})`)
    if (lost > this.mayCost + DUST) this.fail('brakuje', `Brakuje ${money(lost)}, a jawne koszty to najwyżej ${money(this.mayCost)} (${books})`)
    if (lost < -DUST) this.fail('za dużo', `Wypłacono o ${money(-lost)} za dużo (${books})`)
    // a product that no longer answers is this case's finding, not the end of the whole world
    const claim = await this.claim?.().catch((e) => void this.fail('awaria', `Produkt nie odpowiada na końcu: ${(e as Error).message}`))
    if (claim === 'open' && this.paidIn > 0 && !at.stuck.length) this.fail('bez końca', `Produkt nigdy nie zakończył tej płatności (${books})`)
    if (claim === 'paid' && at.recipient < this.due - DUST) this.fail('nieprawda', `Produkt mówi „zapłacone”, a odbiorca dostał ${money(at.recipient)} z ${money(this.due)}`)
    if (claim === 'returned' && this.paidIn > 0 && at.payer < DUST) this.fail('nieprawda', `Produkt mówi „zwrócone”, a do płacącego nic nie wróciło (${books})`)
    if (claim === 'failed' && at.recipient > DUST) this.fail('nieprawda', `Produkt mówi „nieudane”, a odbiorca dostał ${money(at.recipient)}`)
    for (const check of this.checks) await check()
  }
}

export function duration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  return h ? `${h} h ${String(m).padStart(2, '0')} min` : m ? `${m} min ${String(s % 60).padStart(2, '0')} s` : `${s} s`
}
