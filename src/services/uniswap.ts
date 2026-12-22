import { type Address, encodeFunctionData, isAddressEqual, zeroAddress } from 'viem'
import { type EvmChain, sim } from '../chains/evm.ts'
import type { Asset } from '../case.ts'
import type { World } from '../world.ts'

export interface UniswapOptions {
  chains: Map<EvmChain, Address>
  host?: string
  /** What a swap costs on top of the fair price, in hundredths of a percent. */
  spreadBps?: number
}

/** The Uniswap Trading API with a router that pays exactly what was quoted. Prices follow each token's `usd`. */
export async function startUniswap(world: World, o: UniswapOptions): Promise<void> {
  const rng = world.rng.fork('uniswap')
  for (const [chain, router] of o.chains) await chain.place(sim.SimRouter, router)
  const find = (chainId: string): EvmChain | undefined => [...o.chains.keys()].find((c) => c.id === Number(chainId))
  const token = (chain: EvmChain, at: Address): Asset | undefined => (isAddressEqual(at, zeroAddress) ? chain.native : chain.tokens.find((t) => isAddressEqual(t.address, at)))
  world.gateway.route(o.host ?? 'trade-api.gateway.uniswap.org', (q) => {
    const b = q.json()
    if (q.path.endsWith('/quote')) {
      const chain = find(b.tokenInChainId)
      const [a, z] = chain && b.tokenInChainId === b.tokenOutChainId ? [token(chain, b.tokenIn), token(chain, b.tokenOut)] : []
      if (!chain || !a || !z) return { status: 404, body: { errorCode: 'ResourceNotFound', detail: 'No quotes available' } }
      const cost = (o.spreadBps ?? 20) + rng.int(0, 20)
      const out = BigInt(Math.floor((Number(b.amount) / 10 ** a.decimals) * (a.usd / z.usd) * 10 ** z.decimals * (1 - cost / 10_000)))
      return {
        body: {
          requestId: String(rng.int(1, 1e9)), routing: 'CLASSIC', permitData: null,
          quote: { chainId: chain.id, swapper: b.swapper, tradeType: 'EXACT_INPUT', slippage: b.slippageTolerance, input: { token: b.tokenIn, amount: b.amount }, output: { token: b.tokenOut, amount: String(out), recipient: b.swapper }, priceImpact: 0.01 },
        },
      }
    }
    if (q.path.endsWith('/swap')) {
      const { chainId, swapper, input, output } = b.quote
      const chain = find(chainId)!
      const data = encodeFunctionData({ abi: sim.SimRouter.abi, functionName: 'swap', args: [input.token, BigInt(input.amount), output.token, BigInt(output.amount), swapper] })
      return { body: { requestId: String(rng.int(1, 1e9)), swap: { to: o.chains.get(chain)!, from: swapper, data, value: isAddressEqual(input.token, zeroAddress) ? input.amount : '0', chainId } } }
    }
    if (q.path.endsWith('/check_approval')) return { body: { requestId: '1', approval: null, cancel: null } }
    return { status: 404, body: { errorCode: 'ResourceNotFound', detail: `grosz: ${q.path} is not simulated` } }
  })
}

/** DefiLlama's price API for everything the simulated chains know. `slugs` maps a chain id to DefiLlama's chain name. */
export function startPrices(world: World, chains: EvmChain[], slugs: Record<number, string | null>): void {
  world.gateway.route('coins.llama.fi', (q) => {
    const coins: Record<string, object> = {}
    for (const key of decodeURIComponent(q.path.split('/').at(-1)!.split('?')[0]).split(',')) {
      const [slug, at] = key.split(':')
      const chain = chains.find((c) => slugs[c.id] === slug)
      const t = chain && at && (isAddressEqual(at as Address, zeroAddress) ? chain.native : chain.tokens.find((x) => isAddressEqual(x.address, at as Address)))
      if (t) coins[key] = { price: t.usd, decimals: t.decimals, symbol: t.symbol, timestamp: Math.floor(world.clock.now() / 1000), confidence: 0.99 }
    }
    return { body: { coins } }
  })
}
