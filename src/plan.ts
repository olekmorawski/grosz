import type { Breakage } from './gateway.ts'
import type { Product } from './product.ts'
import { Rng } from './rng.ts'

export interface PlannedCase {
  id: string
  at: number
  scenario: string
  params: unknown
}
/** `target` is drawn as a number and mapped to what the world really has, so a plan does not depend on names. */
export interface PlannedTrouble {
  at: number
  lasts: number
  /** `blackout`: every program dies right after one of them has moved money. */
  kind: 'kill' | 'network' | 'chain' | 'blackout' | 'stuck'
  target: number
  how?: Breakage
  p?: number
  writes?: boolean
}
export interface Plan {
  seed: string
  cases: PlannedCase[]
  troubles: PlannedTrouble[]
}

export interface PlanOptions {
  payments: number
  /** 0 = nothing breaks, 1 = normal, 2 = a very bad day. */
  trouble: number
  only?: string
}

/** Everything random is decided here, before the world starts, so the same seed is the same day. */
export function makePlan(product: Product, seed: string, { payments, trouble, only }: PlanOptions): Plan {
  const rng = new Rng(seed)
  const scenarios = product.scenarios.filter((s) => !only || s.name.includes(only))
  if (!scenarios.length) throw new Error(`no scenario matches "${only}": ${product.scenarios.map((s) => s.name).join(', ')}`)
  const span = 120_000 + payments * 10_000
  const cases = Array.from({ length: payments }, (_, i) => {
    const r = rng.fork(`case${i}`)
    const s = r.weighted(scenarios.map((x) => [x.weight, x] as const))
    return { id: `p${i + 1}`, at: r.int(0, span), scenario: s.name, params: s.plan(r) }
  }).sort((a, b) => a.at - b.at)
  const r = rng.fork('trouble')
  const count = Math.round((payments / 2.5) * trouble * (0.5 + r.next()))
  const troubles = Array.from({ length: count }, (): PlannedTrouble => {
    // some hit hours later, when late payments and refunds are still moving money
    const base = { at: r.chance(0.2) ? r.int(span, span + 4 * 3_600_000) : r.int(0, span + 300_000), lasts: r.amount(2_000, 900_000), target: r.next() }
    const kind = r.weighted([[3, 'kill'], [5, 'network'], [3, 'chain'], [2, 'stuck'], [5, 'blackout']] as const)
    if (kind !== 'network') return { ...base, kind }
    const how = r.weighted<Breakage>([[5, 'lose'], [2, 'refuse'], [2, 'error'], [1, 'garbage'], [2, 'slow']])
    return { ...base, kind, how, p: r.pick([0.2, 0.5, 1]), writes: how === 'lose' && r.chance(0.85) }
  }).sort((a, b) => a.at - b.at)
  return { seed, cases, troubles }
}
