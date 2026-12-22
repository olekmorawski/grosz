// Peltier in parts: the EVM core is always there, every other network or feature is one file that plugs in here.
import type { Rng, Scenario, World } from '../../src/index.ts'
import type { Peltier } from './world.ts'

/** What a part may do while Peltier is being built from its copy. */
export interface Building {
  /** The Peltier repositories: read only. */
  original: string
  /** The rewritten copy. */
  copy: string
  /** Where build results are kept; `built.extra[part name]` remembers what `build` returned. */
  home: string
  run(command: string, args: string[], cwd: string, env?: Record<string, string>): string
}
export interface Program {
  name: string
  args: string[]
  env?: Record<string, string>
}
export interface Part {
  name: string
  scenarios: Scenario<Peltier>[]
  /** Chain ids that must be among the running chains. */
  needs?: number[]
  /** Changes to a copied source file; throw when the expected text is gone. `path` starts with the repository: `backend/…`, `contracts/…`, `web/…`. */
  rewrite?(path: string, text: string): string
  /** Changes to docs/chains.json before the sources are generated from it. */
  pins?(table: any): void
  /** Compiles what only this part needs (JSON result). Runs after the contracts and before the backend. */
  build?(b: Building): Promise<unknown>
  /** Chains and services, before Peltier's programs run. `env` is added to every program. */
  start?(world: World, rng: Rng, p: Peltier): Promise<{ env?: Record<string, string>; programs?: Program[] }>
  /** After the API answers and the shops are open. */
  open?(world: World, rng: Rng, p: Peltier): Promise<void>
}

const files = ['more', 'recurring', 'circle', 'solana', 'tron', 'bitcoin', 'flows']
/** `PELTIER_PARTS=solana,tron` runs the core with these parts only, `PELTIER_PARTS=` the core alone; every choice has its own build. */
export const chosen: string[] = process.env.PELTIER_PARTS === undefined ? files : process.env.PELTIER_PARTS.split(',').filter(Boolean)
export const parts: Part[] = []
/** Called by product.ts alone, once everything else is loaded, so that a part may import from any file here. */
export async function loadParts(): Promise<void> {
  for (const name of files) if (chosen.includes(name)) parts.push(((await import(`./${name}.ts`)) as { default: Part }).default)
}
