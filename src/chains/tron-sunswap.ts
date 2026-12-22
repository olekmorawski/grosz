// SunSwap on the simulated Tron: the V3 router that turns TRX into USDT, the pool clients check the price on, and the quote API.
import { type Address, encodeFunctionData, getAddress, toHex } from 'viem'
import type { World } from '../world.ts'
import * as sim from './tron-contracts.gen.ts'
import type { Token, TronChain } from './tron.ts'

export async function startSunSwap(world: World, tron: TronChain, o: { router: Address; pool: Address; wtrx: Address; usdt: Token; host?: string }): Promise<void> {
  /** USDT base units per sun x 1e18 (both have 6 decimals). */
  const price = BigInt(Math.round((tron.native.usd / o.usdt.usd) * 1e6)) * 10n ** 12n
  await tron.place(sim.SimSunSwapRouter, o.router)
  await tron.act(o.router, sim.SimSunSwapRouter.abi, 'set', [getAddress(o.wtrx), price])
  await tron.place(sim.SimSunSwapPool, o.pool)
  const sqrt = BigInt(Math.round(Math.sqrt(tron.native.usd / o.usdt.usd) * 2 ** 48)) << 48n
  await tron.act(o.pool, sim.SimSunSwapPool.abi, 'set', [sqrt])
  world.gateway.route(o.host ?? 'open.sun.io', (q) => {
    const amount = BigInt(new URL(q.path, 'http://x').searchParams.get('amountIn') ?? '0')
    return { body: { code: 0, message: 'SUCCESS', data: amount > 0n ? [{ amountOutRaw: String((amount * price) / 10n ** 18n) }] : [] } }
  })
}
