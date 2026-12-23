import assert from 'node:assert/strict'
import { test } from 'node:test'
import product from '../products/peltier/product.ts'

const match = (rule: string, text: string, story: string[]) => product.known.some((k) => k.rule === rule && k.match({ rule, text, story }))

test('the limit of x402 is known, and nothing wider than it', () => {
  const early = ['8 s  ktoś obcy wysyła ten sam podpis na łańcuch, zanim zrobi to Peltier', '8 s  bramka odmawia: invalid_transaction_state']
  assert.ok(match('zapłacił i nie dostał', 'Sklep dostał 62 USDC', early))
  assert.ok(match('nieprawda', 'Produkt mówi „nieudane”, a odbiorca dostał $62.00', early))
  assert.ok(!match('zapłacił i nie dostał', 'Sklep dostał 62 USDC', ['8 s  bramka odmawia: invalid_transaction_state']))
  assert.ok(!match('utknęło', 'Pieniądze utknęły', early))
})
