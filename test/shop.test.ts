// The proof that the simulator is worth trusting: it passes a correct shop and catches the same shop with each planted bug.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import type { Plan } from '../src/plan.ts'
import { makePlan } from '../src/plan.ts'
import { play } from '../src/runner.ts'
import shop from '../examples/shop/product.ts'

const FILE = join(import.meta.dirname, '../examples/shop/product.ts')
const ONE = 1_000_000

/** One hand-written day, so the test takes seconds and says the same every time. */
const day = (cases: Plan['cases'], troubles: Plan['troubles'] = []): Plan => ({ seed: 'test', cases, troubles })
const pays = (i: number, amount: number, extra = 0) => ({ id: `p${i}`, at: i * 5_000, scenario: 'zwykła płatność', params: { amount, extra } })
const late = { id: 'late', at: 1_000, scenario: 'spóźniona płatność', params: { amount: 7 * ONE, late: 50 * 60_000 } }
const some = [pays(1, 10 * ONE), pays(2, 25 * ONE, 3 * ONE), pays(3, 400 * ONE), pays(4, 5 * ONE)]

async function rules(bug: string, plan: Plan): Promise<string[]> {
  const dir = mkdtempSync(join(tmpdir(), 'grosz-'))
  try {
    process.env.BUG = bug // read by the child at the moment it is started
    const r = await play(FILE, plan, dir)
    return [...new Set(r.findings.map((f) => f.rule))]
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

describe('the example shop', { concurrency: 3 }, () => {
  test('a correct shop passes a bad day', async () => {
    const plan = makePlan(shop, 'bad-day', { payments: 30, trouble: 2 })
    assert.deepEqual(await rules('', plan), [])
  })
  test('keeping the surplus', async () => assert.deepEqual(await rules('keeps_surplus', day(some)), ['brakuje']))
  test('forgetting late money', async () => assert.deepEqual(await rules('ignore_late', day([...some, late])), ['utknęło']))
  test('forgetting orders after a restart', async () =>
    assert.deepEqual(await rules('forget_on_restart', day(some, [{ at: 8_000, lasts: 5_000, kind: 'kill', target: 0.9 }])), ['utknęło']))
  test('paying twice after a lost answer', async () => {
    const lost = { at: 0, lasts: 600_000, kind: 'network', target: 0, how: 'lose', p: 1, writes: true } as const
    assert.deepEqual(await rules('double_payout', day(some, [lost])), ['za dużo'])
  })
  test('saying "paid" too early', async () => {
    const queue = { at: 12_000, lasts: 400_000, kind: 'chain', target: 0.5, writes: false } as const
    assert.deepEqual(await rules('says_paid', day(some, [queue])), ['za wcześnie'])
  })
})

test('the same seed is the same day', () => {
  const o = { payments: 50, trouble: 1 }
  assert.deepEqual(makePlan(shop, 'x', o), makePlan(shop, 'x', o))
  assert.notDeepEqual(makePlan(shop, 'x', o), makePlan(shop, 'y', o))
})
