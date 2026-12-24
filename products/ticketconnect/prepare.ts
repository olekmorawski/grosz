// Runs TicketConnect's backend from a COPY of its repository; nothing in it is touched. The copy says http instead of https to
// the outside services the simulator stands in for, and that is the only difference.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { Abi, Hex } from 'viem'
import { cacheDir, root } from '../../src/paths.ts'
import { exclusive, once } from '../../src/tools.ts'
import { STRIPE_HOST } from './stripe.ts'

export const TICKETCONNECT = resolve(process.env.TICKETCONNECT_DIR ?? join(root, '..', 'TicketConnect', 'TicketConnect'))
/** `TICKETCONNECT_REF=<commit>` runs an older backend. */
const REF = process.env.TICKETCONNECT_REF
const HOME = join(cacheDir, 'ticketconnect')
const FORGE = process.env.GROSZ_FORGE ?? join(process.env.HOME ?? '', '.foundry', 'bin', 'forge')

/** Answered by the simulator (world.ts). */
export const HOSTS = ['api.pinata.cloud', 'gateway.pinata.cloud', 'open.er-api.com', 'api.frankfurter.app', 'api.nbp.pl', 'exp.host', 'photon.komoot.io', 'nominatim.openstreetmap.org']

export interface Built {
  /** The backend's folder, ready for `bun src/index.ts`. */
  backend: string
  contract: { abi: Abi; code: Hex }
}

const run = (command: string, args: string[], cwd: string): string =>
  execFileSync(command, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 1 << 28 })

function files(): [string, Buffer][] {
  const from = join(TICKETCONNECT, 'Backend')
  const list = run('git', REF ? ['ls-tree', '-r', '--name-only', REF] : ['ls-files', '-co', '--exclude-standard'], from)
  return list.split('\n').filter((p) => /^(src\/|package\.json$|tsconfig\.json$)/.test(p) && !/\.test\.ts$|(^|\/)\.env/.test(p))
    .filter((p) => REF || (existsSync(join(from, p)) && lstatSync(join(from, p)).isFile())).sort()
    .map((p) => {
      const raw = REF ? execFileSync('git', ['show', `${REF}:${p}`], { cwd: from, maxBuffer: 1 << 28 }) : readFileSync(join(from, p))
      if (!p.endsWith('.ts')) return [p, raw]
      const text = HOSTS.reduce((t, h) => t.replaceAll(`https://${h}`, `http://${h}`), raw.toString('utf8'))
      const stripe = text.replace('new Stripe(key)', `new Stripe(key, { host: '${STRIPE_HOST}', port: 80, protocol: 'http', httpClient: Stripe.createFetchHttpClient() })`)
      // never start a copy that would talk to the real Stripe
      if (/new Stripe\((?!key, \{ host)/.test(stripe)) throw new Error(`${p}: an unredirected Stripe client`)
      return [p, Buffer.from(stripe.replaceAll('https://${this.pinataGateway}', 'http://${this.pinataGateway}'))]
    })
}

async function build(): Promise<Built> {
  const all = files()
  const hash = createHash('sha256')
  for (const [p, data] of all) hash.update(p).update(data)
  // one folder per version: a world that is still running keeps the files it started with
  const backend = join(HOME, `backend-${hash.digest('hex').slice(0, 10)}`)
  if (!existsSync(join(backend, 'node_modules'))) {
    rmSync(backend, { recursive: true, force: true })
    for (const [p, data] of all) {
      mkdirSync(dirname(join(backend, p)), { recursive: true })
      writeFileSync(join(backend, p), data)
    }
    symlinkSync(join(TICKETCONNECT, 'Backend', 'node_modules'), join(backend, 'node_modules'))
  }
  const contracts = join(TICKETCONNECT, 'Contracts')
  const out = join(HOME, 'out')
  const source = createHash('sha256').update(readFileSync(join(contracts, 'src', 'TicketConnect.sol'))).update(readFileSync(join(contracts, 'foundry.toml'))).digest('hex')
  await once('ticketconnect-contract', source, () => void run(FORGE, ['build', 'src/TicketConnect.sol', '--root', contracts, '--out', out, '--cache-path', join(HOME, 'forge-cache'), '-q'], contracts))
  const { abi, bytecode } = JSON.parse(readFileSync(join(out, 'TicketConnect.sol', 'TicketConnect.json'), 'utf8'))
  return { backend, contract: { abi, code: bytecode.object } }
}

let ready: Promise<Built> | undefined
export const built = (): Promise<Built> => (ready ??= exclusive(HOME, build))
