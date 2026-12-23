import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { Case, duration, type Finding } from './case.ts'
import { Clock } from './clock.ts'
import { Gateway } from './gateway.ts'
import type { Plan, PlannedTrouble } from './plan.ts'
import { type Crash, type ProcessSpec, Program } from './processes.ts'
import type { Product } from './product.ts'
import { Rng } from './rng.ts'

/** A part of the world with a life of its own (a chain, a database). */
export interface Part {
  name: string
  stop(): Promise<void> | void
  /** Ways this part can misbehave for a while; each returns its undo. */
  troubles?: { text: string; begin(): Promise<() => Promise<void> | void> | (() => Promise<void> | void) }[]
}

export interface WorldResult {
  seed: string
  payments: number
  troubles: number
  simulatedMs: number
  realMs: number
  findings: Finding[]
  /** Hosts the product called and nobody simulates. */
  unknownHosts: string[]
  /** The ways the money went, once per customer, and whether it reached the recipient. */
  routes: { name: string; arrived: boolean }[]
  timeline: string[]
  slept?: boolean
  /** Why nothing this world found can be trusted. */
  broken?: string
}

/** One simulated day: a clock, a gateway to everything outside, the product's programs and its customers. */
export class World {
  readonly dir: string
  readonly clock: Clock
  readonly gateway: Gateway
  readonly rng: Rng
  readonly timeline: string[] = []
  readonly findings: Finding[] = []
  private readonly programs: { program: Program; breakable: boolean }[] = []
  private readonly parts: Part[] = []
  private readonly began = Date.now()
  private zero = 0
  /** Cases still waited for. */
  private readonly open = new Set<Case>()
  private settleWithin = 0
  private broken: string | undefined
  /** Outages going on now that a case's story should mention. */
  private readonly outages = new Set<string>()

  constructor(dir: string, seed: string) {
    mkdirSync(dir, { recursive: true })
    this.dir = dir
    this.rng = new Rng(`${seed}/world`)
    this.clock = new Clock(dir)
    this.gateway = new Gateway(this.clock)
    this.clock.busy = () => this.gateway.inFlight > 0
  }

  note(text: string): void {
    this.timeline.push(`${duration(this.clock.now() - this.zero)}  ${text}`)
  }

  fail(rule: string, text: string): void {
    this.findings.push({ rule, text, story: [] })
  }

  add<T extends Part>(part: T): T {
    this.parts.push(part)
    return part
  }

  /** `breakable`: the simulator may kill it at any moment (the product's own programs; not its database or chains). */
  async run(spec: ProcessSpec, { breakable = true } = {}): Promise<Program> {
    const program = new Program(spec, this.dir, this.clock, (c) => this.crashed(c, spec))
    this.programs.push({ program, breakable })
    await program.start()
    return program
  }

  /** For a story that takes one program down itself (`kill`) and brings it back (`start`). */
  program(name: string): Program | undefined {
    return this.programs.find((x) => x.program.name === name)?.program
  }

  private crashed(c: Crash, spec: ProcessSpec): void {
    this.note(`${c.name} sam się wyłączył (kod ${c.code})`)
    if (!spec.restart) this.fail('awaria', `Program ${c.name} sam się wyłączył (kod ${c.code}): ${c.lastLines.split('\n').at(-1)}`)
  }

  private async revive(p: Program): Promise<void> {
    if (!p.up) await p.start().catch((e) => (this.broken ??= `${p.name} nie wstał po nagłym wyłączeniu: ${(e as Error).message}`))
  }

  private async trouble(t: PlannedTrouble): Promise<void> {
    const one = <T>(xs: T[]): T | undefined => xs[Math.floor(t.target * xs.length)]
    let undo: (() => Promise<void> | void) | undefined
    let text = ''
    if (t.kind === 'kill') {
      const p = one(this.programs.filter((x) => x.breakable))?.program
      if (!p?.up) return
      p.kill()
      text = `${p.name} nagle wyłączony`
      undo = () => this.revive(p)
    } else if (t.kind === 'blackout') {
      const all = this.programs.filter((x) => x.breakable).map((x) => x.program)
      let down: Program[] | undefined
      const forget = this.gateway.break({ host: () => true, writes: true, how: 'lose', p: 1, random: () => 0, onHit: () => {
        forget()
        if (down) return // requests already on their way each report a hit; only the first one sees who was up
        down = all.filter((p) => p.up)
        for (const p of down) p.kill()
      } })
      const until = this.clock.now() + 600_000
      while (!down && this.clock.now() < until) await this.clock.sleep(1_000)
      forget()
      if (!down) return
      text = 'cały serwer wyłączony zaraz po wysłaniu transakcji'
      undo = async () => void (await Promise.all(down!.map((p) => this.revive(p))))
    } else if (t.kind === 'network') {
      const host = one(this.gateway.hosts())
      if (!host) return
      const r = this.rng.fork(`net${t.at}`)
      undo = this.gateway.break({ host: (h) => h === host, how: t.how!, p: t.p!, writes: t.writes, random: () => r.next() })
      text = `${host}: ${t.writes ? 'wysyła transakcje, ale potwierdzenie ginie' : BREAKAGE[t.how!]}${t.p! < 1 ? ` (${t.p! * 100}% zapytań)` : ''}`
    } else {
      const all = this.parts.flatMap((p) => (p.troubles ?? []).map((y) => ({ p, y })))
      const x = one(t.kind === 'stuck' ? all.filter((x) => x.y.text.includes('wiszą w kolejce')) : all)
      if (!x) return
      undo = await x.y.begin()
      text = `${x.p.name}: ${x.y.text}`
    }
    this.note(`KŁOPOT  ${text}, przez ${duration(t.lasts)}`)
    const outage = t.kind === 'blackout' || text.startsWith('sweeper-') || text.startsWith('shop:') ? `awaria w tle: ${text}` : undefined
    if (outage) {
      this.outages.add(outage)
      for (const c of this.open) c.say(outage)
    }
    await this.clock.sleep(t.lasts)
    await undo?.()
    if (outage) this.outages.delete(outage)
    this.note(`koniec: ${text}`)
  }

  async play(product: Product, plan: Plan): Promise<WorldResult> {
    const cases: Case[] = []
    try {
      await this.gateway.start()
      this.clock.start()
      this.zero = this.clock.now()
      const state = await product.start(this, new Rng(`${plan.seed}/start`))
      this.zero = this.clock.now()
      this.clock.speed = 200
      const t0 = this.zero
      const watched = plan.cases.map(async (p) => {
        const s = product.scenarios.find((x) => x.name === p.scenario)
        if (!s) throw new Error(`unknown scenario ${p.scenario}`)
        await this.clock.until(t0 + p.at)
        const c = new Case(p.id, s.name, this.clock, new Rng(`${plan.seed}/keys/${p.id}`))
        cases.push(c)
        for (const o of this.outages) c.say(o)
        let left = false
        const played = s.play(c, p.params, this, state).catch((e) => c.fail('scenariusz', `Klient nie mógł dokończyć: ${(e as Error).message}`)).finally(() => (left = true))
        await this.watch(c, () => left && calm)
        await played
      })
      let calm = false
      const broken = plan.troubles.map(async (t) => {
        await this.clock.until(t0 + t.at)
        await this.trouble(t)
      })
      const last = Promise.all(broken).then(async () => {
        await this.clock.until(t0 + Math.max(0, ...plan.cases.map((p) => p.at)))
        calm = true
      })
      this.settleWithin = product.settleWithin
      await Promise.all([...watched, last])
      await Promise.all(cases.map((c) => c.audit()))
      await product.finish?.(this, state)
    } catch (e) {
      this.broken ??= `Świat się nie uruchomił albo przerwał: ${(e as Error).stack}`
    }
    const simulatedMs = this.clock.now() - this.zero
    await this.stop()
    return {
      seed: plan.seed,
      payments: cases.length,
      troubles: plan.troubles.length,
      simulatedMs,
      realMs: Date.now() - this.began,
      findings: [...this.findings, ...cases.flatMap((c) => c.findings)],
      unknownHosts: [...this.gateway.unknown.keys()],
      routes: cases.flatMap((c) => [...c.routes].map((name) => ({ name, arrived: c.arrived }))),
      timeline: this.timeline,
      slept: this.clock.slept,
      broken: this.broken,
    }
  }

  /** Looks at a case until it is over, or until the product's own deadline has passed after the last customer and trouble. */
  private async watch(c: Case, last: () => boolean): Promise<void> {
    let since: number | undefined
    this.open.add(c)
    for (;;) {
      // nothing left but cases that have stood still for long: hurry, the product only waits for its own timers
      const idle = since !== undefined && [...this.open].every((x) => this.clock.now() - x.movedAt > IDLE)
      // a story may wait for hours: a case that has stood still is looked at less often, or the reads eat the day
      await this.clock.sleep(idle ? 600_000 : this.clock.now() - c.movedAt > 1_800_000 ? 300_000 : 20_000)
      if (this.broken) return void this.open.delete(c)
      const over = await c.over().catch(() => false) // the product may be down right now
      if (!last()) continue
      since ??= this.clock.now()
      if (over || this.clock.now() - since > this.settleWithin) return void this.open.delete(c)
      if (this.clock.now() - since > 900_000) {
        this.clock.speed = 1_000
        this.clock.maxJumpMs = idle ? 60_000 : 15_000
      }
    }
  }

  async stop(): Promise<void> {
    await this.clock.stop() // first: it waits for blocks that are being mined
    this.pullThePlug()
    await Promise.all(this.parts.map((p) => p.stop()))
    this.gateway.stop()
  }

  /** Every program is gone when this returns. */
  pullThePlug(): void {
    for (const { program } of this.programs) program.kill()
  }

  path(name: string): string {
    return join(this.dir, name)
  }
}

/** Longer than the product's longest ordinary wait (an hour of price retries). */
const IDLE = 2 * 3_600_000

const BREAKAGE = {
  refuse: 'nie odpowiada',
  error: 'zwraca błędy',
  garbage: 'odpowiada bzdury',
  slow: 'odpowiada bardzo wolno',
  lose: 'wykonuje polecenia, ale odpowiedź ginie',
} as const
