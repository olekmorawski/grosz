// Circle CCTP on every active EVM chain. EVM Peltier has no EVM→EVM path through it (PeltierDelegate._deliver uses CCTP only for
// Solana destinations), so there is no scenario here: the Solana and Bitcoin parts add their sides to `p.extra.circle`.
import { type CircleSide, Circle, evmSide } from '../../src/services/circle.ts'
import type { Part } from './parts.ts'

/** Circle's MessageTransmitterV2, by the TokenMessengerV2 it belongs to (mainnet, testnet). */
const TRANSMITTER = { '0x28b5': '0x81D40F21F12A8F0E3252Bccb954D722d4c464B64', '0x8fe6': '0xE737e5cEBEEBa77EFE34D4aa090756590b1CE275' } as const

export default {
  name: 'circle',
  scenarios: [],
  async start(world, _rng, p) {
    const sides: CircleSide[] = p.chains.flatMap((c) => {
      const row = p.row[c.id]
      const messenger = row.venues.cctpTokenMessengerV2
      if (!messenger || row.cctpV2Domain === undefined) return []
      const transmitter = TRANSMITTER[messenger.slice(0, 6).toLowerCase() as keyof typeof TRANSMITTER]
      return [evmSide(c, { domain: row.cctpV2Domain, messenger, transmitter, usdc: c.tokens[0] })]
    })
    p.extra.circle = Circle.create(world, { sides }) // before any await: parts listed after this one may add their side in `start`
    return {}
  },
} satisfies Part
