#!/usr/bin/env node
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import type { Finding } from './case.ts'
import { nextTime, night } from './night.ts'
import { cacheDir } from './paths.ts'
import type { Plan } from './plan.ts'
import type { Product } from './product.ts'
import { type Known, type Told, report } from './report.ts'
import { comfortable, loadProduct, play, playHere, run, same, shorten } from './runner.ts'

const HELP = `grosz: symulator płatności krypto

  grosz run <produkt.ts>      losowe dni z życia produktu, raport na końcu
      --worlds 8                 ile osobnych światów
      --payments 60              ile płatności w każdym
      --trouble 1                0 = nic się nie psuje, 1 = zwykłe kłopoty, 2 = fatalny dzień
      --only <nazwa>             tylko scenariusze z tym w nazwie
      --seed <tekst>             ten sam tekst = te same dni
      --parallel ${comfortable()}               ile światów naraz
      --no-shorten               nie szukaj najkrótszej historii błędu
      --keep                     zostaw wszystkie logi
      --out runs                 gdzie zapisywać przebiegi
      --strict                   znane błędy też dają kod wyjścia 1
  grosz night <produkt.ts>    losowe dni aż do rana, jedna lista błędów, każdy od razu sprawdzony drugi raz
      --until 8:00               do której godziny (działają też --payments, --parallel, --only, --seed, --out)
  grosz replay <produkt.ts> <plan.json>    powtórz zapisany dzień
  grosz clean                              usuń zbudowane rzeczy i stare przebiegi
`

const { values: v, positionals: [command, file, ...rest] } = parseArgs({
  allowPositionals: true,
  allowNegative: true,
  options: {
    worlds: { type: 'string', default: '8' }, payments: { type: 'string', default: '60' }, trouble: { type: 'string', default: '1' },
    until: { type: 'string', default: '8:00' }, only: { type: 'string' }, seed: { type: 'string' }, parallel: { type: 'string' }, shorten: { type: 'boolean', default: true },
    keep: { type: 'boolean', default: false }, strict: { type: 'boolean', default: false }, out: { type: 'string', default: 'runs' }, help: { type: 'boolean', short: 'h' },
  },
})

if (command === '_world') {
  const result = await playHere(file, rest[0], rest[1])
  process.removeAllListeners('disconnect')
  process.on('message', () => process.exit(0))
  process.send!(result)
} else if (command === 'run' && file) {
  await main(file)
} else if (command === 'night' && file) {
  const until = nextTime(v.until)
  const seed = v.seed ?? `noc-${new Date().toLocaleString('sv').slice(0, 16).replace(/[ :]/g, '-')}`
  const parallel = Number(v.parallel ?? 2 * comfortable()) // nobody needs the computer meanwhile
  const product = await loadProduct(file)
  console.log(`${product.name}: dni po ${v.payments} płatności do ${new Date(until).toLocaleString('pl-PL')}, ${parallel} naraz. Najpierw budowa i krótka próba, poczekaj na jej wynik.`)
  const { list, sure } = await night(file, product, { until, seed, parallel, out: join(resolve(v.out), seed), payments: Number(v.payments), only: v.only })
  console.log(`\nKoniec. Potwierdzone błędy: ${sure}. Lista: ${list}`)
  process.exitCode = sure ? 1 : 0
} else if (command === 'replay' && file && rest[0]) {
  const product = await loadProduct(file)
  await product.prepare?.()
  const plan = JSON.parse(readFileSync(rest[0], 'utf8')) as Plan
  const dir = join(resolve(v.out), `replay-${Date.now()}-${process.pid}`)
  const r = await play(file, plan, dir)
  const replay = `grosz replay ${file} ${rest[0]}`
  const { fresh, known } = sort(product, r.findings)
  const told = distinct(fresh).map(({ finding, times }) => ({ finding, times, timeline: r.timeline, replay, plan }))
  console.log(`${report(product.name, [r], told, known.map((k) => ({ ...k, replay })))}\nLogi: ${relative(process.cwd(), dir)}`)
  process.exitCode = told.length || (v.strict && known.length) ? 1 : 0
} else if (command === 'clean') {
  rmSync(cacheDir, { recursive: true, force: true })
  rmSync(resolve(v.out), { recursive: true, force: true })
  console.log('Wyczyszczone.')
} else {
  console.log(HELP)
  process.exitCode = v.help || !command ? 0 : 2
}

function distinct(findings: Finding[]): { finding: Finding; times: number }[] {
  const out: { finding: Finding; times: number }[] = []
  for (const finding of findings) {
    const known = out.find((x) => same(x.finding, finding))
    if (known) known.times++
    else out.push({ finding, times: 1 })
  }
  return out
}

async function main(file: string): Promise<void> {
  const product = await loadProduct(file)
  const seed = v.seed ?? Date.now().toString(36)
  const out = join(resolve(v.out), seed)
  mkdirSync(out, { recursive: true })
  const parallel = Number(v.parallel ?? comfortable())
  const worlds = Number(v.worlds)
  console.log(`${product.name}: ${worlds} światów po ${v.payments} płatności, ${parallel} naraz (seed ${seed})`)
  const { results, failures } = await run(file, product, {
    worlds, parallel, seed, out, keep: v.keep, payments: Number(v.payments), trouble: Number(v.trouble), only: v.only,
    onWorld: (r, done) => console.log(`  ${done}/${worlds}  ${r.seed}: ${r.findings.length ? `PROBLEM ×${r.findings.length}` : 'ok'}, ${r.payments} płatności, ${Math.round(r.realMs / 1000)} s`),
  })
  const told: Told[] = []
  const { fresh, known } = sort(product, failures.flatMap((f) => f.findings))
  const old: Known[] = known.map((k, i) => {
    const planFile = join(out, `znany-${i + 1}.json`)
    writeFileSync(planFile, JSON.stringify(failures.find((x) => x.findings.includes(k.finding))!.plan, null, 1))
    return { ...k, replay: `grosz replay ${file} ${relative(process.cwd(), planFile)}` }
  })
  for (const { finding, times } of distinct(fresh)) {
    const f = failures.find((x) => x.findings.includes(finding))!
    let [plan, timeline, sure, shown] = [f.plan, f.timeline, false, finding]
    if (v.shorten && told.length < 5 && finding.case) {
      console.log(`  szukam najkrótszej historii: ${finding.rule} w „${finding.scenario}”`)
      const s = await shorten(file, f, finding, parallel)
      ;[plan, timeline, sure, shown] = [s.plan, s.result.timeline, s.sure, s.result.findings.find((x) => same(x, finding)) ?? finding]
    }
    const planFile = join(out, `blad-${told.length + 1}.json`)
    writeFileSync(planFile, JSON.stringify(plan, null, 1))
    told.push({ finding: shown, times, timeline, plan, sure, replay: `grosz replay ${file} ${relative(process.cwd(), planFile)}` })
  }
  const text = report(product.name, results, told, old)
  if (told.length || old.length) writeFileSync(join(out, 'raport.md'), text)
  else if (!v.keep) rmSync(out, { recursive: true, force: true })
  console.log(`\n${text}`)
  process.exitCode = told.length || (v.strict && old.length) ? 1 : 0
}

/** Splits off the findings that are already known, one entry per known bug. */
function sort(product: Product, findings: Finding[]): { fresh: Finding[]; known: Omit<Known, 'replay'>[] } {
  const fresh: Finding[] = []
  const known: Omit<Known, 'replay'>[] = []
  for (const finding of findings) {
    const bug = product.known?.find((k) => k.rule === finding.rule && k.match(finding))
    if (!bug) fresh.push(finding)
    else {
      const seen = known.find((x) => x.text === bug.text)
      if (seen) seen.times++
      else known.push({ text: bug.text, finding, times: 1 })
    }
  }
  return { fresh, known }
}
