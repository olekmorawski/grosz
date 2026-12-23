import { type Finding, duration } from './case.ts'
import type { Plan } from './plan.ts'
import type { WorldResult } from './world.ts'

export const plural = (n: number, one: string, few: string, many: string): string =>
  n === 1 ? one : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 12 || n % 100 > 14) ? few : many

export interface Told {
  finding: Finding
  times: number
  timeline: string[]
  replay: string
  plan?: Plan
  sure?: boolean
}

export interface Known {
  text: string
  finding: Finding
  times: number
  replay: string
}

/** One finding: what is wrong, what the customer did, what broke meanwhile, how to repeat it. */
export function describe(t: Told, n: number): string[] {
  const lines = [`## ${n}. ${t.finding.rule.toUpperCase()}${t.finding.scenario ? ` w „${t.finding.scenario}”` : ''}${t.times > 1 ? ` (${t.times} razy)` : ''}`, '', t.finding.text]
  if (t.finding.story?.length) lines.push('', 'Co robił klient:', ...t.finding.story.map((s) => `- ${s}`))
  if (t.plan && !t.plan.troubles.length) lines.push('', 'Żadna awaria nie jest do tego potrzebna.')
  else if (t.timeline.length) lines.push('', t.sure ? 'Kłopoty, które do tego wystarczą:' : 'Kłopoty tego dnia:', ...t.timeline.slice(0, 30).map((s) => `- ${s}`))
  return [...lines, '', `Powtórz: \`${t.replay}\``]
}

/** The whole report, in words a non-programmer can act on. */
export function report(product: string, results: WorldResult[], told: Told[], known: Known[] = []): string {
  const payments = results.reduce((n, r) => n + r.payments, 0)
  const bad = results.reduce((n, r) => n + new Set(r.findings.map((f) => f.case ?? 'świat')).size, 0)
  const lines = [
    `# ${product}: ${bad ? `${bad} ${plural(bad, 'problem', 'problemy', 'problemów')}` : 'wszystko się zgadza'}`,
    '',
    `Sprawdzono ${payments} ${plural(payments, 'płatność', 'płatności', 'płatności')} w ${results.length} ${plural(results.length, 'świecie', 'światach', 'światach')}, z ${results.reduce((n, r) => n + r.troubles, 0)} kłopotami po drodze.`,
    `Czas w symulacji: ${duration(results.reduce((n, r) => n + r.simulatedMs, 0))}. Czas na komputerze: ${duration(Math.max(0, results.reduce((n, r) => n + r.realMs, 0)))} pracy.`,
  ]
  const unknown = [...new Set(results.flatMap((r) => r.unknownHosts))]
  if (unknown.length) lines.push('', `Uwaga: produkt pytał usługi, których symulator nie udaje: ${unknown.join(', ')}. Dostał odmowę.`)
  told.forEach((t, i) => lines.push('', ...describe(t, i + 1)))
  if (known.length) lines.push('', '## Znane błędy (już zgłoszone)', '', ...known.map((k) => `- ${k.text}: ${k.times} razy, np. „${k.finding.text}” Powtórz: \`${k.replay}\``))
  return `${lines.join('\n')}\n`
}
