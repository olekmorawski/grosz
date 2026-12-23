import type { Case, Finding } from './case.ts'
import type { Rng } from './rng.ts'
import type { World } from './world.ts'

/** One way a customer uses the product. `plan` only draws parameters (plain JSON); `play` acts them out. */
export interface Scenario<S = any, P = any> {
  name: string
  weight: number
  plan(rng: Rng): P
  play(c: Case, p: P, world: World, state: S): Promise<void>
  /** Smaller versions of the same story, tried when a failure is being shortened. */
  simpler?(p: P): P[]
}

/**
 * What a project has to say about itself. `start` builds its world (chains, services, programs) and returns whatever the
 * scenarios need. Every program and chain it adds can be broken by the simulator without another line here.
 */
export interface Product<S = any> {
  name: string
  /** Slow work done once per machine and kept in the cache: compiling the product, its contracts. */
  prepare?(): Promise<void>
  start(world: World, rng: Rng): Promise<S>
  scenarios: Scenario<S>[]
  /** Every way the money can go, as `Case.route` writes it: the night's list names those that nobody took or that never delivered. */
  routes?: string[]
  /** Simulated time after the last event in which everything has to end. */
  settleWithin: number
  /** Bugs already reported: listed apart, so that they do not drown new ones. `match` must be narrow. */
  known?: { rule: string; match(finding: Finding): boolean; text: string }[]
  /** Extra checks on the whole world, once everything is quiet. */
  finish?(world: World, state: S): Promise<void>
}
