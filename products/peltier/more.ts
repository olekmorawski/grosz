// The other ways people move money on EVM chains: payment links, paying from a connected wallet, stealth transfers,
// subscriptions, x402 and withdrawals straight from an exchange.
import type { Case, Rng, Scenario, World } from '../../src/index.ts'
import { contracts } from './more-contracts.ts'
import exchange from './more-exchange.ts'
import links from './more-links.ts'
import * as plans from './more-plans.ts'
import stealth from './more-stealth.ts'
import fromWallet from './more-wallet.ts'
import type { Part } from './parts.ts'
import type { Peltier } from './world.ts'

const ERC5564 = '0x55649E01B5Df198D18D95b5cc5051630cfD45564'

const story = <Q>(name: string, weight: number, plan: (rng: Rng) => Q, play: (c: Case, q: Q, world: World, p: Peltier) => Promise<void>): Scenario<Peltier> => ({ name, weight, plan: plan as never, play: play as never })

export default {
  name: 'more',
  scenarios: [
    story('link płatniczy', 3, plans.link, links),
    story('płatność z portfela', 3, plans.wallet, fromWallet),
    story('przelew stealth', 2, plans.stealth, stealth),
    story('wypłata z giełdy', 2, plans.exchange, exchange),
  ],
  async start(world, _rng, p) {
    const { Announcer } = contracts(world.path('more'))
    await Promise.all(p.chains.map((c) => c.place(Announcer, ERC5564)))
    return { env: { STEALTH_ANNOUNCE_ONCHAIN: 'true' } }
  },
} satisfies Part
