// A short night over the example shop: every failure is repeated, told once, and kept with a day that shows it again.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { kind } from '../src/case.ts'
import { byCustomer, nextTime, night, tellRoutes } from '../src/night.ts'
import shop from '../examples/shop/product.ts'

const stuck = (text: string, scenario = 'zakup') => ({ rule: 'utknęło', scenario, text })

test('one bug has one name, whatever the amounts, coins and addresses', () => {
  const a = stuck('Pieniądze utknęły: 5.02 USDC (Base) na: adres płatności (wpłacono $5.02, u odbiorcy $0.00, wróciło $0.00)')
  const b = stuck('Pieniądze utknęły: 1e-7 ETH (Arbitrum One) na: adres płatności; 3 DAI (Base) na: adres płatności (wpłacono $1200.10, u odbiorcy $3.00, wróciło $0.00)')
  assert.equal(kind(a), kind(b))
  assert.notEqual(kind(a), kind(stuck(a.text, 'link')))
  assert.notEqual(kind(a), kind(stuck(a.text.replace('adres płatności', 'most'))))
  assert.equal(kind(stuck('leżały 7 h 05 min pod 0x00000000000000000000000000000000000B5c1a')), kind(stuck('leżały 35 min 10 s pod 0x0000000000000000000000000000000000dead00')))
})

test('one customer is one entry, the whole world another', () => {
  const [a, b, c] = [{ ...stuck('x'), case: 'p1' }, { ...stuck('y'), case: 'p1' }, { rule: 'awaria', text: 'z' }]
  assert.deepEqual(byCustomer([a, c, b]), [[a, b], [c]])
})

test('a way nobody took and one that never delivers are named', () => {
  const text = tellRoutes(new Map([['A → B', { went: 3, arrived: 2 }], ['A → C', { went: 0, arrived: 0 }], ['B → C', { went: 4, arrived: 0 }]])).join('\n')
  assert.match(text, /2 z 3 sprawdzonych/)
  assert.match(text, /Ani jednej płatności: A → C\./)
  assert.match(text, /Żadna płatność nie dotarła: B → C\./)
  assert.deepEqual(tellRoutes(new Map()), [])
})

test('the morning is the next time the clock shows the hour', () => {
  const at = (h: number) => new Date(2026, 11, 23, h)
  assert.equal(nextTime('8:00', at(1)), at(8).getTime())
  assert.equal(nextTime('8:00', at(23)), new Date(2026, 11, 24, 8).getTime())
  assert.throws(() => nextTime('25:00'))
})

test('a night with a planted bug ends with it confirmed, and a correct shop with an empty list', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'grosz-night-'))
  const file = join(import.meta.dirname, '../examples/shop/product.ts')
  const go = (bug: string, ms: number) => {
    process.env.BUG = bug // read by the child at the moment it is started
    return night(file, shop, { parallel: 2, payments: 8, seed: 'noc', out: join(dir, bug || 'ok'), until: Date.now() + ms }, () => {})
  }
  try {
    const { list, sure } = await go('keeps_surplus', 30_000)
    const text = readFileSync(list, 'utf8')
    assert.ok(sure > 0)
    assert.match(text, /noc skończona, \d+ potwierdzon/)
    assert.match(text, /BRAKUJE w „płatność w dwóch częściach”/)
    assert.ok(existsSync(join(dir, 'keeps_surplus', 'blad-1.json')))
    const good = await go('', 1)
    assert.equal(good.sure, 0)
    assert.deepEqual(readdirSync(join(dir, 'ok')), ['lista.md'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
