import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { type Finding, duration, kind } from './case.ts'
import { type Plan, makePlan } from './plan.ts'
import type { Product } from './product.ts'
import { type Told, describe, plural } from './report.ts'
import { type Failure, play, same, shorten, tidy } from './runner.ts'

/** Calm days show plain bugs with the shortest story, bad ones the rare meetings of troubles. */
const TROUBLE = [1, 0, 1, 2]
/** On how many different days an unrepeated failure is tried again. */
const CHANCES = 3
const PAUSE = 60_000

export interface Night {
  parallel: number
  payments: number
  seed: string
  out: string
  /** No day starts when it could not end by then. */
  until: number
  only?: string
}

interface Bug extends Told {
  key: string
  /** Other rules the same customer broke: most likely the same bug. */
  also: Set<string>
  days: Set<string>
  dir: string
  chances: number
  busy: boolean
}

/** What went wrong with each customer; a customer's first failure stands for the rest. */
export function byCustomer(findings: Finding[]): Finding[][] {
  const all = new Map<unknown, Finding[]>()
  for (const f of findings) all.set(f.case ?? f, [...(all.get(f.case ?? f) ?? []), f])
  return [...all.values()]
}

/** A way nobody took proves nothing, and one that never delivers is broken even when every payment on it comes back. */
export function tellRoutes(routes: Map<string, { went: number; arrived: number }>): string[] {
  if (!routes.size) return []
  const all = [...routes]
  const names = (some: typeof all) => some.map(([name]) => name).join(', ')
  const untouched = all.filter(([, r]) => !r.went)
  const never = all.filter(([, r]) => r.went && !r.arrived)
  return [
    '', `# Trasy: ${all.length - untouched.length} z ${all.length} sprawdzonych`,
    ...(untouched.length ? ['', `Ani jednej płatności: ${names(untouched)}.`] : []),
    ...(never.length ? ['', `Żadna płatność nie dotarła: ${names(never)}.`] : []),
    '', '| trasa | płatności | dotarło |', '| --- | ---: | ---: |', ...all.filter(([, r]) => r.went).map(([name, r]) => `| ${name} | ${r.went} | ${r.arrived} |`),
  ]
}

/** Random days until the morning. Every new failure is repeated on its own at once; the list on disk is always up to date. */
export async function night(file: string, product: Product, o: Night, log = console.log): Promise<{ list: string; sure: number }> {
  await product.prepare?.()
  mkdirSync(o.out, { recursive: true })
  const list = join(o.out, 'lista.md')
  const began = Date.now()
  const bugs: Bug[] = []
  const limits = new Map<string, number>()
  const routes = new Map((product.routes ?? []).map((name) => [name, { went: 0, arrived: 0 }]))
  const total = { days: 0, payments: 0, troubles: 0, simulatedMs: 0 }
  let next = 1
  let slowest = 0

  const save = (over = false): void => {
    const inOrder = [...bugs].sort((a, b) => b.days.size - a.days.size)
    const ours = inOrder.filter((b) => b.finding.rule === 'symulator')
    const sure = inOrder.filter((b) => b.sure && !ours.includes(b))
    const unsure = inOrder.filter((b) => !b.sure && !ours.includes(b))
    const part = (title: string, about: string, some: Bug[], from: number): string[] =>
      some.length ? ['', `# ${title}: ${some.length}`, '', about, ...some.flatMap((b, i) => ['', ...describe(b, from + i),
        ...(b.also.size ? ['', `Przy okazji u tego samego klienta: ${[...b.also].join(', ')}.`] : []), '', `Logi: \`${relative(process.cwd(), b.dir)}\``])] : []
    writeFileSync(list, `${[
      `# ${product.name}: noc ${over ? 'skończona' : 'trwa'}, ${sure.length} ${plural(sure.length, 'potwierdzony błąd', 'potwierdzone błędy', 'potwierdzonych błędów')}`,
      '',
      `Stan na ${new Date().toLocaleString('pl-PL')}, po ${duration(Date.now() - began)}. Sprawdzono ${total.payments} ${plural(total.payments, 'płatność', 'płatności', 'płatności')} w ${total.days} ${plural(total.days, 'dniu', 'dniach', 'dniach')}, z ${total.troubles} kłopotami. Czas w symulacji: ${duration(total.simulatedMs)}.`,
      ...part('Potwierdzone', 'Powtórzyły się w osobnej próbie. Ostateczny dowód to linia w kodzie i test w samym produkcie. Jeden błąd może tu być kilka razy, w różnych scenariuszach.', sure, 1),
      ...part('Niepotwierdzone', 'Zdarzyły się, ale nie powtórzyły. To może być rzadki zbieg zdarzeń albo potknięcie symulatora.', unsure, sure.length + 1),
      ...part('Zawiódł Grosz', 'To kłopoty samego symulatora, nie produktu.', ours, sure.length + unsure.length + 1),
      ...tellRoutes(routes),
      ...(limits.size ? ['', '# Znane granice', '', ...[...limits].map(([text, n]) => `- ${text}: ${n} razy`)] : []),
    ].join('\n')}\n`)
  }

  const confirm = async (bug: Bug, f: Failure, finding: Finding): Promise<void> => {
    bug.busy = true
    bug.chances--
    log(`  sprawdzam, czy się powtarza: ${finding.rule}${finding.scenario ? ` w „${finding.scenario}”` : ''}`)
    const s = await shorten(file, f, finding, 1, { until: o.until }).finally(() => (bug.busy = false))
    if (s.sure) {
      Object.assign(bug, { sure: true, plan: s.plan, timeline: s.result.timeline, finding: s.result.findings.find((x) => same(x, finding))! })
      const old = bug.dir
      bug.dir = f.dir
      if (!bugs.some((b) => b.dir === old)) rmSync(old, { recursive: true, force: true })
      write(bug)
    }
    log(`  ${s.sure ? 'POTWIERDZONY' : 'nie powtórzył się'}: ${finding.rule}${finding.scenario ? ` w „${finding.scenario}”` : ''}`)
  }
  const planFile = (n: number): string => join(o.out, `blad-${n}.json`)
  const write = (bug: Bug): void => writeFileSync(planFile(bugs.indexOf(bug) + 1), JSON.stringify(bug.plan, null, 1))

  const day = async (plan: Plan): Promise<Failure> => {
    const dir = join(o.out, plan.seed)
    const r: Failure = { ...(await play(file, plan, dir)), plan, dir }
    total.days++
    total.payments += r.payments
    total.troubles += r.troubles
    total.simulatedMs += r.simulatedMs
    slowest = Math.max(slowest, r.realMs)
    for (const { name, arrived } of r.broken ? [] : r.routes) {
      const of = routes.get(name) ?? { went: 0, arrived: 0 }
      routes.set(name, { went: of.went + 1, arrived: of.arrived + Number(arrived) })
    }
    const news: [Bug, Finding][] = []
    for (const found of byCustomer(r.findings)) {
      const fresh = found.filter((f) => {
        const limit = product.known?.find((k) => k.rule === f.rule && k.match(f))
        if (limit) limits.set(limit.text, (limits.get(limit.text) ?? 0) + 1)
        return !limit
      })
      if (!fresh.length) continue
      const [first, ...rest] = fresh
      const key = kind(first)
      let bug = bugs.find((b) => b.key === key)
      if (bug) bug.times++
      else {
        bug = { key, finding: first, times: 1, timeline: r.timeline, plan, also: new Set(), days: new Set(), dir, chances: CHANCES, busy: false,
          replay: `node src/cli.ts replay ${file} ${relative(process.cwd(), planFile(bugs.length + 1))}` }
        bugs.push(bug)
        write(bug)
      }
      bug.days.add(plan.seed)
      for (const f of rest) if (f.rule !== bug.finding.rule) bug.also.add(f.rule)
      if (!news.some(([b]) => b === bug)) news.push([bug, first])
    }
    log(`  ${new Date().toLocaleTimeString('pl-PL')}  dzień ${total.days}: ${news.length ? `${news.length} ${plural(news.length, 'podejrzenie', 'podejrzenia', 'podejrzeń')}` : 'ok'}, ${r.payments} płatności, ${Math.round(r.realMs / 1000)} s`)
    save()
    for (const [bug, finding] of news) {
      if (bug.sure || bug.busy || !bug.chances || finding.rule === 'symulator') continue
      await confirm(bug, r, finding)
      save()
    }
    tidy(dir, bugs.some((b) => b.dir === dir))
    return r
  }

  const trial = await day(makePlan(product, `${o.seed}-proba`, { payments: 5, trouble: 0, only: o.only }))
  if (trial.broken) throw new Error(`Próba się nie udała, noc nie ma sensu. ${trial.broken}`)
  slowest = 0
  log(`Próba się udała, zaczynam. Możesz iść spać. Lista: ${list}`)
  await Promise.all(Array.from({ length: o.parallel }, async () => {
    while (Date.now() + slowest < o.until) {
      const n = next++
      await day(makePlan(product, `${o.seed}-${n}`, { payments: o.payments, trouble: TROUBLE[n % TROUBLE.length], only: o.only })).catch(async (e) => {
        log(`  dzień ${n} przerwany: ${(e as Error).message}`) // e.g. a full disk: one lost day must not end the night
        await new Promise((r) => setTimeout(r, PAUSE))
      })
    }
  }))
  save(true)
  return { list, sure: bugs.filter((b) => b.sure).length }
}

/** The next time the clock shows `HH:MM`. */
export function nextTime(text: string, now = new Date()): number {
  const [, h, m] = /^(\d{1,2}):(\d{2})$/.exec(text) ?? []
  if (!h || Number(h) > 23 || Number(m) > 59) throw new Error(`"${text}" to nie godzina, napisz np. 8:00`)
  const at = new Date(now)
  at.setHours(Number(h), Number(m), 0, 0)
  if (at <= now) at.setDate(at.getDate() + 1)
  return at.getTime()
}
