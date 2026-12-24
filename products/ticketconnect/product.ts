// TicketConnect: crypto payments for tickets. The real backend, database and contract; everything around them is simulated.
import type { Product } from '../../src/index.ts'
import { finish } from './checks.ts'
import { finishMore, more } from './more.ts'
import { built } from './prepare.ts'
import { scenarios } from './scenarios.ts'
import { type Shop, start } from './world.ts'

export default {
  name: 'TicketConnect',
  settleWithin: 4 * 3_600_000,
  prepare: async () => void (await built()),
  start,
  scenarios: [...scenarios, ...more],
  finish: async (world, shop) => (await finish(world, shop), await finishMore(world, shop)),
} satisfies Product<Shop>
