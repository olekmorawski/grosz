// The smallest complete plug-in: one chain, two programs, three kinds of customers.
import { join } from 'node:path'
import { type Case, type Claim, type Product, type World, freePort } from '../../src/index.ts'
import { EvmChain, type Token, keccak256, privateKeyToAccount, sim } from '../../src/chains/evm.ts'

interface Shop {
  url: string
  chain: EvmChain
  usdc: Token
}

const post = async <T>(url: string, body?: object): Promise<T> => {
  for (let i = 0; ; i++) {
    try {
      const r = await fetch(url, body ? { method: 'POST', body: JSON.stringify(body) } : {})
      if (r.ok) return (await r.json()) as T
      throw new Error(`HTTP ${r.status}`)
    } catch (e) {
      if (i > 200) throw e
      await new Promise((r) => setTimeout(r, 100)) // the shop is down: the customer tries again
    }
  }
}

/** Every customer has fresh addresses, so whatever they hold in the end belongs to this story. */
async function order(c: Case, shop: Shop, amount: number) {
  const { chain, usdc } = shop
  const [payer, back, merchant] = [0, 1, 2].map(() => privateKeyToAccount(c.rng.hex(32)))
  const { address } = await post<{ address: `0x${string}` }>(`${shop.url}/orders`, { id: c.id, amount: String(amount), payTo: merchant.address, refundTo: back.address })
  c.track('payer', chain.account('portfel płacącego', payer.address))
  c.track('payer', chain.account('adres zwrotu', back.address))
  c.track('recipient', chain.account('sprzedawca', merchant.address))
  c.track('transit', chain.account('adres płatności', address))
  c.say(`zamawia za ${amount / 1e6} USDC`)
  c.claim = async (): Promise<Claim> => {
    const { status } = await post<{ status: string }>(`${shop.url}/orders/${c.id}`)
    return status === 'paid' ? 'paid' : status === 'returned' ? 'returned' : status === 'expired' ? 'failed' : 'open'
  }
  const pay = async (n: number, how?: string) => {
    await chain.give(usdc, payer.address, BigInt(n))
    await chain.landed(await chain.pay(payer, usdc, address, BigInt(n)))
    c.paid(usdc, BigInt(n), how)
  }
  return { pay }
}
/** 1% fee on what was ordered. */
const promise = (c: Case, amount: number) => {
  c.mayCost = (amount / 1e6) * 0.01
  c.due = (amount / 1e6) * 0.99
}

export default {
  name: 'Sklep przykładowy',
  settleWithin: 3 * 3_600_000,
  async start(world: World): Promise<Shop> {
    const chain = await EvmChain.start(world, { id: 8453, name: 'Base', maxReorg: 3 })
    const usdc = await chain.token({ symbol: 'USDC', decimals: 6, usd: 1, at: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' })
    const hot = privateKeyToAccount(keccak256('0x686f74'))
    await chain.act(usdc.address, sim.SimToken.abi, 'mint', [hot.address, 10n ** 15n])
    const port = await freePort()
    const url = `http://127.0.0.1:${port}`
    const env = { RPC_URL: chain.rpc, CHAIN_ID: '8453', USDC: usdc.address, TREASURY: '0x000000000000000000000000000000000000fee5', DB: world.path('shop.db'), PORT: String(port), BUG: process.env.BUG ?? '' }
    const program = (name: string) => ({ name, command: process.execPath, args: ['--no-warnings', join(import.meta.dirname, 'server.ts'), name], env, restart: true })
    await world.run({ ...program('api'), ready: async () => (await fetch(`${url}/orders/x`)).status === 404 })
    await world.run(program('worker'))
    return { url, chain, usdc }
  },
  scenarios: [
    {
      name: 'zwykła płatność',
      weight: 3,
      plan: (rng) => ({ amount: rng.amount(1e6, 5e9), extra: rng.chance(0.4) ? rng.amount(2e4, 5e7) : 0 }),
      play: async (c, { amount, extra }, _w, shop) => {
        promise(c, amount)
        await (await order(c, shop, amount)).pay(amount + extra, extra ? 'płaci za dużo:' : undefined)
      },
    },
    {
      name: 'płatność w dwóch częściach',
      weight: 2,
      plan: (rng) => ({ amount: rng.amount(2e6, 5e9), first: rng.next() * 1.2, pause: rng.amount(2_000, 40 * 60_000) }),
      play: async (c, p, w, shop) => {
        promise(c, p.amount)
        const o = await order(c, shop, p.amount)
        await o.pay(Math.max(20_000, Math.round(p.amount * p.first)))
        await w.clock.sleep(p.pause)
        await o.pay(p.amount, 'dopłaca')
      },
    },
    {
      name: 'spóźniona płatność',
      weight: 1,
      plan: (rng) => ({ amount: rng.amount(1e6, 5e9), late: rng.int(25, 90) * 60_000 }),
      play: async (c, p, w, shop) => {
        promise(c, p.amount)
        const o = await order(c, shop, p.amount)
        await w.clock.sleep(p.late)
        await o.pay(p.amount)
      },
    },
  ],
} satisfies Product<Shop>
