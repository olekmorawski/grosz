// The core on its own, with fakes and no chains: the plan, the books of a case, the broken gateway, the simulated clock.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { type Asset, Case, type Claim, type Role } from '../src/case.ts'
import { type Clock, share } from '../src/clock.ts'
import { type Breakage, Gateway, type Rule } from '../src/gateway.ts'
import { makePlan } from '../src/plan.ts'
import type { Product } from '../src/product.ts'
import { Rng } from '../src/rng.ts'
import { exclusive } from '../src/tools.ts'
import { World } from '../src/world.ts'

const shop: Product = {
  name: 'atrapa',
  settleWithin: 1,
  start: async () => ({}),
  scenarios: ['pierwszy', 'drugi'].map((name) => ({ name, weight: 1, plan: (rng) => ({ n: rng.int(1, 1e6) }), play: async () => {} })),
}

test('plan: the same seed is the same day, trouble does not move the customers', () => {
  const o = { payments: 40, trouble: 2 }
  const plan = makePlan(shop, 'x', o)
  assert.deepEqual(plan, makePlan(shop, 'x', o))
  assert.notDeepEqual(plan, makePlan(shop, 'y', o))
  assert.ok(plan.troubles.length)
  const calm = makePlan(shop, 'x', { ...o, trouble: 0 })
  assert.deepEqual([calm.troubles, calm.cases], [[], plan.cases])
  assert.ok(makePlan(shop, 'x', { ...o, only: 'dru' }).cases.every((c) => c.scenario === 'drugi'))
  assert.throws(() => makePlan(shop, 'x', { ...o, only: 'brak' }), /no scenario/)
})

const USD: Asset = { symbol: 'USD', chain: 'fake', decimals: 3, usd: 1 }

/** A case whose accounts are numbers we set by hand, in dollars. */
function books({ claim, due = 0, mayCost = 0, paid = 100, ...at }: Partial<Record<Role, number>> & { claim?: Claim; due?: number; mayCost?: number; paid?: number }) {
  const time = { now: 1_000_000 }
  const c = new Case('p1', 's', { now: () => time.now } as Clock, new Rng('case'))
  const has: Partial<Record<Role, number>> = at
  for (const role of ['payer', 'recipient', 'transit', 'fee'] as const) {
    c.track(role, { label: role, read: async () => [{ asset: USD, amount: BigInt(Math.round((has[role] ?? 0) * 1000)) }] })
  }
  if (claim) c.claim = async () => claim
  c.due = due
  c.mayCost = mayCost
  if (paid) c.paid(USD, BigInt(paid * 1000))
  return { c, has, time, rules: () => c.findings.map((f) => f.rule) }
}

test('a build runs once at a time, and a lock left by a dead process does not block it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'grosz-lock-'))
  writeFileSync(join(dir, 'lock'), '999999')
  let inside = 0
  await Promise.all([1, 2, 3].map(() => exclusive(dir, async () => {
    assert.equal(++inside, 1)
    await new Promise((r) => setTimeout(r, 20))
    inside--
  })))
  assert.ok(!existsSync(join(dir, 'lock')))
  rmSync(dir, { recursive: true })
})

describe('audit: each rule fires when it should, and only then', () => {
  const table: [string, Parameters<typeof books>[0], string[]][] = [
    ['all with the recipient', { claim: 'paid', due: 99, recipient: 99, fee: 1 }, []],
    ['a disclosed cost', { claim: 'paid', due: 99, mayCost: 1, recipient: 99 }, []],
    ['everything came back', { claim: 'returned', payer: 100 }, []],
    ['failed and nothing moved', { claim: 'failed', paid: 0 }, []],
    ['open but nobody paid', { claim: 'open', paid: 0 }, []],
    ['dust left behind', { claim: 'paid', due: 99.99, recipient: 99.99, transit: 0.009, mayCost: 0.01 }, []],
    ['money left on the way', { claim: 'paid', recipient: 90, transit: 10 }, ['utknęło']],
    ['open with stuck money is reported once', { claim: 'open', transit: 100 }, ['utknęło']],
    ['more gone than disclosed', { claim: 'paid', due: 90, mayCost: 1, recipient: 90 }, ['brakuje']],
    ['paid out twice', { claim: 'paid', due: 99, recipient: 198 }, ['za dużo']],
    ['never finished', { claim: 'open', recipient: 100 }, ['bez końca']],
    ['says paid, recipient short', { claim: 'paid', due: 99, recipient: 50, payer: 50 }, ['nieprawda']],
    ['says returned, payer got nothing', { claim: 'returned', recipient: 100 }, ['nieprawda']],
    ['says failed, recipient was paid', { claim: 'failed', recipient: 100 }, ['nieprawda']],
  ]
  for (const [name, state, expected] of table) {
    test(name, async () => {
      const b = books(state)
      await b.c.audit()
      assert.deepEqual(b.rules(), expected)
    })
  }

  test('za wcześnie: only after more than a minute of "paid" without the money, and only once', async () => {
    const b = books({ claim: 'paid', due: 99 })
    await b.c.over()
    b.time.now += 60_000
    await b.c.over()
    assert.deepEqual(b.rules(), [])
    b.time.now += 1
    await b.c.over()
    b.time.now += 120_000
    await b.c.over()
    assert.deepEqual(b.rules(), ['za wcześnie'])
  })

  test('za wcześnie: quiet when the money arrives in time, and the minute starts again', async () => {
    const b = books({ claim: 'paid', due: 99 })
    await b.c.over()
    b.has.recipient = 99
    b.time.now += 30_000
    await b.c.over()
    b.has.recipient = 0
    b.time.now += 50_000
    await b.c.over()
    assert.deepEqual(b.rules(), [])
  })

  test('a case is over after three quiet looks, never while open or on the way', async () => {
    const looks = async (state: Parameters<typeof books>[0]) => {
      const { c } = books(state)
      return [await c.over(), await c.over(), await c.over()]
    }
    assert.deepEqual(await looks({ claim: 'paid', recipient: 100 }), [false, false, true])
    assert.deepEqual(await looks({ claim: 'open' }), [false, false, false])
    assert.deepEqual(await looks({ claim: 'paid', transit: 100 }), [false, false, false])
  })
})

/** A gateway with one fake service that counts what really reached it. The clock only notes how long it was asked to wait. */
async function gate() {
  const slept: number[] = []
  const g = new Gateway({ sleep: async (ms: number) => void slept.push(ms) } as Clock)
  await g.start()
  const got = { n: 0 }
  g.route('bank', () => (got.n++, { body: { ok: true } }))
  const ask = async (body = '{}', path = '/') => {
    const r = await fetch(g.url('bank') + path, { method: 'POST', body })
    return [r.status, await r.text()]
  }
  const rule = (how: Breakage, more: Partial<Rule> = {}) => g.break({ host: (h) => h === 'bank', how, p: 1, random: () => 0, ...more })
  return { g, got, slept, ask, rule }
}

describe('gateway breakages', () => {
  const OK = [200, '{"ok":true}']

  test('refuse, error and garbage never reach the service; undo restores it', async () => {
    const { g, got, ask, rule } = await gate()
    try {
      let undo = rule('refuse')
      await assert.rejects(ask())
      undo()
      undo = rule('error')
      assert.equal((await ask())[0], 503)
      undo()
      undo = rule('garbage')
      assert.match(String((await ask())[1]), /<html>/)
      undo()
      assert.equal(got.n, 0)
      assert.deepEqual(await ask(), OK)
    } finally {
      g.stop()
    }
  })

  test('slow arrives late, on the simulated clock', async () => {
    const { g, got, slept, ask, rule } = await gate()
    try {
      rule('slow')
      assert.deepEqual(await ask(), OK)
      assert.deepEqual([got.n, slept], [1, [5_000]])
    } finally {
      g.stop()
    }
  })

  test('lose: the service did the work, the caller never hears', async () => {
    const { g, got, ask, rule } = await gate()
    try {
      let hit = 0
      rule('lose', { onHit: () => hit++ })
      await assert.rejects(ask())
      assert.deepEqual([got.n, hit], [1, 1])
    } finally {
      g.stop()
    }
  })

  test('writes touches only requests that move money; p = 0 touches nothing', async () => {
    const { g, got, ask, rule } = await gate()
    try {
      rule('error', { writes: true })
      assert.deepEqual(await ask('{"method":"eth_getBalance"}'), OK)
      assert.equal((await ask('{"method":"eth_sendRawTransaction"}'))[0], 503)
      assert.equal((await ask('{"method":"sendTransaction"}'))[0], 503)
      assert.equal((await ask('{}', '/wallet/broadcasthex'))[0], 503)
      rule('refuse', { p: 0 })
      assert.deepEqual(await ask(), OK)
      assert.equal(got.n, 2)
    } finally {
      g.stop()
    }
  })

  test('a host nobody simulates is refused and remembered', async () => {
    const { g } = await gate()
    try {
      assert.equal((await fetch(g.url('obcy.example'))).status, 502)
      assert.deepEqual([...g.unknown.keys()], ['obcy.example'])
    } finally {
      g.stop()
    }
  })
})

test('the clock does not run ahead on a computer that cannot keep up', () => {
  assert.equal(share(5), 1)
  assert.equal(share(100), 0.1)
})

/** Runs a program that waits an hour in its own way and returns how long it says it waited. */
async function anHour(wait: (finish: string) => string, patience: number): Promise<number> {
  const dir = mkdtempSync(join(tmpdir(), 'grosz-'))
  const w = new World(dir, 'clock')
  const done = join(dir, 'done')
  try {
    await w.gateway.start()
    w.clock.start()
    w.clock.speed = 2_000
    w.clock.maxJumpMs = 60_000
    const code = `const t = Date.now(); ${wait(`require('node:fs').writeFileSync(${JSON.stringify(done)}, String(Date.now() - t))`)}`
    const began = performance.now()
    await w.run({ name: 'sleeper', command: process.execPath, args: ['-e', code] })
    while (!existsSync(done) || !readFileSync(done, 'utf8')) {
      assert.ok(performance.now() - began < patience, `the hour did not pass in ${patience / 1000} s`)
      await new Promise((r) => setTimeout(r, 50))
    }
    return Number(readFileSync(done, 'utf8'))
  } finally {
    await w.stop()
    rmSync(dir, { recursive: true, force: true })
  }
}

describe('simulated clock', () => {
  test('a program that waits for an hour on the wall clock finishes in seconds', async () => {
    const waited = await anHour((finish) => `const i = setInterval(() => { if (Date.now() - t >= 3_600_000) { clearInterval(i); ${finish} } }, 5)`, 20_000)
    assert.ok(waited >= 3_600_000)
  })

  test('a Node program that sleeps an hour finishes in seconds', async () => {
    assert.ok((await anHour((finish) => `setTimeout(() => { ${finish} }, 3_600_000)`, 5_000)) >= 3_600_000)
  })
})
