import { execFileSync } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, openSync, renameSync, statSync, writeFileSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { cacheDir, root } from './paths.ts'

const SOURCE = join(root, 'native', 'clock.c')

/** Compiles the clock shim once per machine. */
export function clockLibrary(): string {
  const mac = process.platform === 'darwin'
  const lib = join(cacheDir, mac ? 'clock.dylib' : 'clock.so')
  if (!existsSync(lib) || statSync(lib).mtimeMs < statSync(SOURCE).mtimeMs) {
    mkdirSync(cacheDir, { recursive: true })
    const fresh = `${lib}.${process.pid}`
    execFileSync('cc', ['-O2', ...(mac ? ['-dynamiclib'] : ['-shared', '-fPIC']), '-o', fresh, SOURCE])
    renameSync(fresh, lib) // whole or not at all: other worlds may be starting right now
  }
  return lib
}

const STEP = 5
/** How much of a jump to make when a wait of `STEP` ms took `late` ms: on a computer that has no time for this program,
 *  the product's own programs are as slow, and the clock must not run ahead of their work. */
export const share = (late: number): number => Math.min(1, (2 * STEP) / Math.max(late, 1))

/**
 * The time of one simulated world. Child processes started with `env()` read the same clock, so a 24 h wait takes
 * seconds. Time runs `speed` times faster than real time and never jumps while `busy()`: a request that is on its way must
 * not time out only because the simulator skipped ahead.
 */
export class Clock {
  speed = 1
  /** Longest single jump: larger is faster, smaller gives the product more chances to act between two moments. */
  maxJumpMs = 1_000
  busy: () => boolean = () => false
  /** Programs booting right now: a jump would time them out, more often the busier the computer is. */
  held = 0
  /** The computer itself stood still for a while: a laptop lid, a suspended machine. */
  slept = false
  private offsetMs = 0
  private readonly fd: number
  private readonly path: string
  private waiters: { at: number; resolve: () => void }[] = []
  private ticks: ((now: number) => Promise<void> | void)[] = []
  private running = false
  private loop: Promise<void> | undefined

  constructor(dir: string) {
    this.path = join(dir, 'clock')
    writeFileSync(this.path, Buffer.alloc(8))
    this.fd = openSync(this.path, 'r+')
  }

  now(): number {
    return Date.now() + this.offsetMs
  }

  env(): Record<string, string> {
    const lib = clockLibrary()
    return { GROSZ_CLOCK: this.path, ...(process.platform === 'darwin' ? { DYLD_INSERT_LIBRARIES: lib } : { LD_PRELOAD: lib }) }
  }

  /** Called on every tick with the simulated time; the clock waits for it (this is how chains mine blocks). */
  onTick(fn: (now: number) => Promise<void> | void): void {
    this.ticks.push(fn)
  }

  sleep(ms: number): Promise<void> {
    return this.until(this.now() + ms)
  }

  until(at: number): Promise<void> {
    if (at <= this.now()) return Promise.resolve()
    return new Promise((resolve) => this.waiters.push({ at, resolve }))
  }

  start(): void {
    this.running = true
    this.loop = this.run()
  }

  async stop(): Promise<void> {
    this.running = false
    await this.loop
    closeSync(this.fd)
  }

  private async run(): Promise<void> {
    let last = Date.now()
    while (this.running) {
      const asked = Date.now()
      await new Promise((r) => setTimeout(r, STEP))
      const late = Date.now() - asked
      const real = Date.now() - last
      last = Date.now()
      this.slept ||= real > 20_000
      if (this.speed > 1 && !this.busy() && !this.held) this.jump(Math.min(real * (this.speed - 1), this.maxJumpMs) * share(late))
      const now = this.now()
      await Promise.all(this.ticks.map((f) => f(now)))
      const due = this.waiters.filter((w) => w.at <= now)
      if (due.length) this.waiters = this.waiters.filter((w) => w.at > now)
      for (const w of due) w.resolve()
    }
  }

  private jump(ms: number): void {
    this.offsetMs += Math.round(ms)
    const b = Buffer.alloc(8)
    b.writeBigInt64LE(BigInt(this.offsetMs) * 1_000_000n)
    writeSync(this.fd, b, 0, 8, 0)
  }
}
