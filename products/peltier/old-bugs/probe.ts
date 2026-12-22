// Forced events the random days never draw, to see whether the existing rules would catch the bug: every bridge
// deposit expires, and the customer never asks for a refund. Run with PELTIER_PARTS= and one of the patches here.
import { appendFileSync } from 'node:fs'
import type { Product } from '../../../src/index.ts'
import { claimOf, everywhere, insist, open, send, wallet } from '../customer.ts'
import base from '../product.ts'
import type { Peltier } from '../world.ts'

export default {
  ...base,
  start: async (world, rng) => {
    const p = await base.start(world, rng)
    ;(p.across as any).o.unfilled = 1
    return p
  },
  scenarios: [false, true].map((again) => ({
    name: again ? 'most wygasa, płatnik płaci drugi raz' : 'most wygasa, klient nie prosi o zwrot',
    weight: 1,
    plan: (r) => ({ usd: r.amount(50, 5_000) }),
    async play(c, q, world, p) {
      const [from, to] = p.chains
      const payer = wallet(c)
      const recipient = wallet(c).address
      const back = wallet(c).address
      c.track('payer', everywhere(p, 'portfel płacącego', payer.address))
      c.track('payer', everywhere(p, 'adres zwrotu', back))
      c.track('recipient', everywhere(p, 'odbiorca', recipient))
      const page = await open(c, world, p, { to: { chain: to, address: recipient }, refundTo: back })
      const status = async () => (await insist<any>(world, 'stan płatności', page.status)).status
      c.claim = async () => claimOf(await status())
      c.mayCost = q.usd * 0.05 + 0.1
      await send(c, from, payer, page.burner.address, 'USDC', q.usd)
      if (!again) return
      let s = ''
      while ((s = await status()) !== 'failed') {
        appendFileSync(world.path('probe.txt'), `${new Date(world.clock.now()).toISOString()} ${s}\n`)
        await world.clock.sleep(600_000)
      }
      appendFileSync(world.path('probe.txt'), `${new Date(world.clock.now()).toISOString()} pays again\n`)
      await send(c, from, payer, page.burner.address, 'USDC', q.usd / 2, 'płaci drugi raz:')
    },
  })),
} satisfies Product<Peltier>
