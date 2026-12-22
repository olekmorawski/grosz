// Money that is asked for again and again: subscriptions (PeltierSubscriptions + its worker) and HTTP 402 payments.
import { execFileSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { root } from '../../src/paths.ts'
import type { Part } from './parts.ts'
import { subscriptions } from './recurring-subs.ts'
import { x402 } from './recurring-x402.ts'

export default {
  name: 'recurring',
  scenarios: [...subscriptions, ...x402],
  // the merchant's side of 402 is the real gate from @peltier/node, run here on the world's clock
  async start(world, _rng, p) {
    const sdk = join(resolve(process.env.PELTIER_DIR ?? join(root, '..', 'peltier')), 'peltier-web/sdk')
    const out = world.path('x402-gate.mjs')
    execFileSync(join(sdk, 'node_modules/.bin/esbuild'), [join(sdk, 'packages/node/src/x402.ts'), '--bundle', '--platform=node', '--format=esm', `--alias:@peltier/core=${join(dirname(p.built.sdk), 'src/peltier-web/sdk/packages/core/src')}`,
      '--define:Date.now=globalThis.__groszNow', `--outfile=${out}`, '--log-level=error'], { cwd: world.dir })
    ;(globalThis as any).__groszNow = () => world.clock.now()
    p.extra.recurring = { createPaymentGate: (await import(pathToFileURL(out).href)).createPaymentGate, outages: [] }
    return {}
  },
} satisfies Part
