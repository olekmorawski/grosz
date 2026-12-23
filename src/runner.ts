import { fork, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { availableParallelism, freemem, totalmem } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { type Finding, kind } from './case.ts'
import { type Plan, type PlanOptions, makePlan } from './plan.ts'
import type { Product } from './product.ts'
import { World, type WorldResult } from './world.ts'

export interface Failure extends WorldResult {
  plan: Plan
  dir: string
}

export async function loadProduct(file: string): Promise<Product> {
  const m = await import(pathToFileURL(resolve(file)).href)
  const product = (m.default ?? m.product) as Product | undefined
  if (!product?.start || !product.scenarios) throw new Error(`${file} does not export a product (export default { name, start, scenarios, settleWithin })`)
  return product
}

/** The child process: one plan, one world. */
export async function playHere(file: string, planFile: string, dir: string): Promise<WorldResult> {
  const product = await loadProduct(file)
  const plan = JSON.parse(readFileSync(planFile, 'utf8')) as Plan
  const world = new World(dir, plan.seed)
  const stop = () => {
    world.pullThePlug()
    process.exit(1)
  }
  process.on('SIGTERM', stop).on('SIGINT', stop).on('disconnect', stop).on('exit', () => world.pullThePlug()) // the last one: also after a crash of ours
  return world.play(product, plan)
}

let awake = false
function stayAwake(): void {
  if (awake || process.platform !== 'darwin') return
  awake = true
  spawn('caffeinate', ['-i', '-w', String(process.pid)], { stdio: 'ignore' }).unref()
}

/** Plays a plan; a world during which the computer slept, or which fell apart, proves nothing and is played again. */
export async function play(file: string, plan: Plan, dir: string): Promise<WorldResult> {
  stayAwake()
  for (let again = 2; ; ) {
    const r = await playOnce(file, plan, dir)
    if (!r.slept && !(r.broken && again--)) {
      // whatever a fallen world "found" is noise: say once that it fell, and why
      return r.broken ? { ...r, findings: [{ rule: 'symulator', text: `Świat niewiarygodny (trzy razy z rzędu), nic z niego nie liczę. ${r.broken}` }] } : r
    }
    rmSync(dir, { recursive: true, force: true })
  }
}

/** A world of its own process, so a crash or a leak in one cannot touch another. */
function playOnce(file: string, plan: Plan, dir: string): Promise<WorldResult> {
  mkdirSync(dir, { recursive: true })
  const planFile = join(dir, 'plan.json')
  writeFileSync(planFile, JSON.stringify(plan, null, 1))
  return new Promise((done) => {
    const child = fork(join(import.meta.dirname, 'cli.ts'), ['_world', file, planFile, dir], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] })
    let result: WorldResult | undefined
    child.on('message', (m) => {
      result = m as WorldResult
      writeFileSync(join(dir, 'result.json'), JSON.stringify(result, null, 1))
      child.send('ok')
    })
    child.on('exit', (code) => {
      done(result ?? { seed: plan.seed, payments: 0, troubles: 0, simulatedMs: 0, realMs: 0, unknownHosts: [], routes: [], timeline: [], broken: `Świat przerwał pracę (kod ${code}). Logi: ${dir}`,
        findings: [{ rule: 'symulator', text: `Świat przerwał pracę (kod ${code}). Logi: ${dir}` }] })
    })
  })
}

export async function pool<T>(jobs: (() => Promise<T>)[], width: number): Promise<T[]> {
  const out: T[] = new Array(jobs.length)
  let next = 0
  await Promise.all(Array.from({ length: Math.min(width, jobs.length) }, async () => {
    while (next < jobs.length) {
      const i = next++
      out[i] = await jobs[i]()
    }
  }))
  return out
}

/** How many worlds fit without making the computer unusable. */
export const comfortable = (): number => Math.max(1, Math.min(Math.floor(availableParallelism() / 4), Math.floor(Math.max(freemem(), totalmem() / 3) / 3e9)))

export interface RunOptions extends PlanOptions {
  worlds: number
  parallel: number
  seed: string
  keep: boolean
  out: string
  onWorld?: (r: WorldResult, done: number) => void
}

export async function run(file: string, product: Product, o: RunOptions): Promise<{ results: WorldResult[]; failures: Failure[] }> {
  await product.prepare?.()
  let done = 0
  const failures: Failure[] = []
  const results = await pool(
    Array.from({ length: o.worlds }, (_, i) => async () => {
      const plan = makePlan(product, `${o.seed}-${i + 1}`, o)
      const dir = join(o.out, plan.seed)
      const r = await play(file, plan, dir)
      if (r.findings.length) failures.push({ ...r, plan, dir })
      if (!o.keep) tidy(dir, r.findings.length > 0)
      o.onWorld?.(r, ++done)
      return r
    }),
    o.parallel,
  )
  return { results, failures }
}

/** Nothing stays after a clean world; after a failed one, the plan, the result and the logs do. */
export function tidy(dir: string, failed: boolean): void {
  if (!failed) return rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  for (const heavy of ['postgres', 'clock']) if (existsSync(join(dir, heavy))) rmSync(join(dir, heavy), { recursive: true, force: true, maxRetries: 5 })
}

export const same = (a: Finding, b: Finding): boolean => kind(a) === kind(b)

/**
 * Finds a shorter day that ends in the same failure: first only the unlucky customer, then fewer and fewer troubles.
 * Every try is a whole world, so it stops after `tries` of them, and after `until` it only checks that the failure repeats.
 */
export async function shorten(file: string, f: Failure, finding: Finding, width: number, { tries = 24, until = Infinity } = {}): Promise<{ plan: Plan; result: WorldResult; sure: boolean }> {
  let left = tries
  const dir = (n: number) => join(f.dir, `short-${n}`)
  const attempt = async (plan: Plan): Promise<WorldResult | undefined> => {
    if (left-- <= 0) return undefined
    const d = dir(left)
    const r = await play(file, plan, d)
    rmSync(d, { recursive: true, force: true })
    return r.findings.some((x) => same(x, finding)) ? r : undefined
  }
  const firstOf = async (plans: Plan[]): Promise<{ plan: Plan; result: WorldResult } | undefined> => {
    let found = false
    const rs = await pool(plans.map((plan) => async () => {
      const result = found ? undefined : await attempt(plan)
      found ||= result !== undefined
      return { plan, result }
    }), width)
    return rs.find((r): r is { plan: Plan; result: WorldResult } => r.result !== undefined)
  }
  const only = f.plan.cases.filter((c) => c.id === finding.case)
  let best = { plan: f.plan, result: f as WorldResult, sure: false }
  const better = (b: { plan: Plan; result: WorldResult } | undefined) => {
    if (b) best = { ...b, sure: true }
    return b !== undefined
  }
  const alone = only.length ? await firstOf([{ ...f.plan, cases: only, troubles: [] }, { ...f.plan, cases: only }]) : undefined
  // a race may need more than one go
  if (!better(alone) && !better(await firstOf([f.plan, f.plan, f.plan]))) return best
  let pieces = 2
  while (best.plan.troubles.length && left > 0 && Date.now() < until) {
    const t = best.plan.troubles
    const size = Math.ceil(t.length / pieces)
    const cuts = Array.from({ length: Math.ceil(t.length / size) }, (_, i) => ({ ...best.plan, troubles: t.filter((_, j) => j < i * size || j >= (i + 1) * size) }))
    if (better(await firstOf(cuts))) pieces = Math.max(2, pieces - 1)
    else if (size === 1) break
    else pieces = Math.min(t.length, pieces * 2)
  }
  return best
}
