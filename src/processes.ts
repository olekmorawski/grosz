import { type ChildProcess, spawn } from 'node:child_process'
import { closeSync, openSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Clock } from './clock.ts'

export interface ProcessSpec {
  name: string
  command: string
  args?: string[]
  cwd?: string
  env?: Record<string, string>
  /** Read the simulated clock. Off for tools that keep their own time (a chain node driven by the simulator). */
  simulatedTime?: boolean
  /** How the plug is pulled; SIGKILL unless the program would leave something behind in the system. */
  stopSignal?: NodeJS.Signals
  /** A supervisor brings it back after a crash. Off: a crash is final. */
  restart?: boolean
  /** Resolves once it can serve. */
  ready?: () => Promise<boolean>
}

export interface Crash {
  name: string
  at: number
  code: number | null
  lastLines: string
}

/** One program of the simulated world: started, killed without warning, brought back. */
export class Program {
  readonly name: string
  readonly log: string
  private readonly spec: ProcessSpec
  private readonly clock: Clock
  private readonly onCrash: (c: Crash) => void
  private child: ChildProcess | undefined
  private wanted = false
  private crashes = 0
  private booting = false

  constructor(spec: ProcessSpec, dir: string, clock: Clock, onCrash: (c: Crash) => void) {
    this.spec = spec
    this.name = spec.name
    this.log = join(dir, `${spec.name}.log`)
    this.clock = clock
    this.onCrash = onCrash
  }

  get up(): boolean {
    return this.child !== undefined
  }

  async start(): Promise<void> {
    this.wanted = true
    this.launch()
    if (this.spec.ready) await this.ready(this.spec.ready)
  }

  private launch(): void {
    const { command, args = [], cwd, env, simulatedTime = true } = this.spec
    const log = openSync(this.log, 'a')
    const base = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', TMPDIR: process.env.TMPDIR ?? '/tmp', TZ: 'UTC', LC_ALL: 'C' }
    const child = spawn(command, args, { cwd, env: { ...base, ...(simulatedTime ? this.clock.env() : {}), ...env }, stdio: ['ignore', log, log] })
    closeSync(log)
    this.child = child
    child.on('error', () => {}) // reported by the exit below or by `ready`
    child.on('exit', (code) => {
      if (this.child !== child) return
      this.child = undefined
      if (!this.wanted) return
      this.crashes++
      this.onCrash({ name: this.name, at: this.clock.now(), code, lastLines: this.tail(8) })
      if (this.spec.restart) void this.clock.sleep(5_000).then(() => {
        if (!this.wanted || this.child) return
        this.launch()
        if (this.spec.ready && !this.booting) void this.ready(this.spec.ready).catch(() => {})
      })
    })
  }

  private async ready(check: () => Promise<boolean>): Promise<void> {
    const until = Date.now() + 300_000
    const enough = this.crashes + 3
    const since = this.clock.now()
    let child: ChildProcess | undefined
    let launched = 0
    let held = false
    const hold = (on: boolean) => {
      if (on === held) return
      held = on
      this.clock.held += on ? 1 : -1
    }
    this.booting = true
    try {
      while (!(await check().catch(() => false))) {
        if (!this.wanted) return // killed again while it was starting: the next revival waits for it
        if (this.child !== child) [child, launched] = [this.child, Date.now()]
        hold(child !== undefined && Date.now() - launched < 60_000)
        // during an outage a supervised program may crash for a while; only at full speed is three times final
        const gaveUp = this.crashes >= enough && (this.clock.speed <= 1 || this.clock.now() - since > 3_600_000)
        if (Date.now() > until || gaveUp || (!this.child && !this.spec.restart)) throw new Error(`${this.name} did not start:\n${this.tail(20)}`)
        await new Promise((r) => setTimeout(r, 50))
      }
    } finally {
      hold(false)
      this.booting = false
    }
  }

  /** Pulls the plug: no cleanup, no goodbye. */
  kill(): void {
    this.wanted = false
    const child = this.child
    this.child = undefined
    child?.kill(this.spec.stopSignal ?? 'SIGKILL')
  }

  tail(lines: number): string {
    try {
      return readFileSync(this.log, 'utf8').trimEnd().split('\n').slice(-lines).join('\n')
    } catch {
      return ''
    }
  }
}
