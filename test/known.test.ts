import assert from 'node:assert/strict'
import { test } from 'node:test'
import product from '../products/peltier/product.ts'

const match = (rule: string, text: string, story: string[]) => product.known.some((k) => k.rule === rule && k.match({ rule, text, story }))

test('only a payment more than a day late may stay at the address', () => {
  const late = ['2 s  płacący trzyma stary adres i płaci ponad dobę po terminie', '27 h 00 min  płaci 5 USDC (Base)']
  const stuck = 'Pieniądze utknęły: 5 USDC (Base) na: jednorazowy adres prośby 0x1 (books)'
  assert.ok(match('utknęło', stuck, late))
  assert.ok(!match('utknęło', stuck, ['1 s  płaci drugi raz: 5 USDC (Base)', '2 s  drugą wpłatę wysyła, gdy płatność jest: swept']))
  assert.ok(!match('utknęło', 'Pieniądze utknęły: 5 USDC (Base) na: jednorazowy adres prośby 0x1; 2 USDC (Base) na: x', late))
  assert.ok(!match('nieprawda', 'Produkt mówi „nieudane”, a odbiorca dostał $5', late))
})
