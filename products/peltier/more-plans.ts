// What each of the other stories draws. No runtime imports: parts.ts loads this file while the rest is still loading.
import type { Rng } from '../../src/index.ts'

const LINK_HOW = ['dokładnie', 'za mało', 'za dużo', 'dwa razy', 'późno'] as const
const LINK = ['zwykły', 'dwóch płacących', 'po terminie', 'wyłączony', 'płaci po wygaśnięciu linku'] as const
export const link = (rng: Rng) => ({
  usd: rng.amount(12, 5_000), fixed: rng.chance(0.6), fee: rng.pick([0, 0, 150]), link: rng.weighted([[6, LINK[0]], [3, LINK[1]], [1, LINK[2]], [1, LINK[3]], [2, LINK[4]]]),
  how: rng.weighted([[8, LINK_HOW[0]], [2, LINK_HOW[1]], [2, LINK_HOW[2]], [2, LINK_HOW[3]], [1, LINK_HOW[4]]]), to: rng.int(0, 4), token: rng.weighted([[6, 'USDC'], [2, 'NATIVE'], [1, 'USDT']]),
  payers: [{ from: rng.int(0, 3), think: rng.amount(3_000, 300_000) }, { from: rng.int(0, 3), think: rng.amount(3_000, 3_600_000) }],
})

const WALLET_HOW = ['dokładnie', 'za dużo', 'dwa razy', 'potem ktoś inny'] as const
export const wallet = (rng: Rng) => ({
  usd: rng.amount(12, 5_000), from: rng.int(0, 3), to: rng.int(0, 4), fixed: rng.chance(0.75), native: rng.chance(0.35), extra: 0.2 + rng.next(),
  how: rng.weighted([[8, WALLET_HOW[0]], [2, WALLET_HOW[1]], [2, WALLET_HOW[2]], [2, WALLET_HOW[3]]]), think: rng.amount(3_000, 900_000), pause: rng.amount(5_000, 1_800_000),
})

export const stealth = (rng: Rng) => ({
  usd: rng.amount(12, 5_000), from: rng.int(0, 3), to: rng.int(0, 4), fixed: rng.chance(0.6), token: rng.weighted([[6, 'USDC'], [2, 'NATIVE'], [1, 'USDT']]),
  how: rng.weighted([[7, 'dokładnie'], [2, 'za dużo'], [2, 'późno']]), extra: 0.2 + rng.next(), think: rng.amount(3_000, 600_000), away: rng.amount(10_000, 3_600_000),
  fee: rng.pick([0, 0.05, 0.3]), leaves: rng.chance(0.1),
})

export const exchange = (rng: Rng) => ({
  usd: rng.amount(12, 5_000), from: rng.int(0, 3), to: rng.int(0, 4), sender: rng.pick(['portfel giełdy', 'kontrakt giełdy'] as const), token: rng.weighted([[5, 'USDC'], [2, 'NATIVE'], [2, 'USDT']]),
  how: rng.weighted([[6, 'wlicza opłatę giełdy'], [3, 'zapomina o opłacie'], [2, 'wysyła za dużo']] as const), fee: rng.amount(20, 500) / 100, extra: 0.2 + rng.next(),
  delay: rng.weighted([[6, 180_000], [2, 2_700_000], [1, 20 * 3_600_000]] as const),
})
