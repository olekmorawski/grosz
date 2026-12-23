// Builds Peltier for the simulated world from a COPY of its three repositories; nothing in them is touched. The copy differs
// from the real thing only where it has to: whose keys are pinned, which contracts count as deployed, and http instead of
// https for outside services, so that the simulator can stand in for them.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { type Abi, type Address, type Hex, getAddress, keccak256, toHex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { World } from '../../src/index.ts'
import { EvmChain } from '../../src/chains/evm.ts'
import { cacheDir, root } from '../../src/paths.ts'
import { exclusive } from '../../src/tools.ts'
import { type Building, chosen, parts } from './parts.ts'

export const PELTIER = resolve(process.env.PELTIER_DIR ?? join(root, '..', 'peltier'))
/** `PELTIER_REFS=backend=<commit>,contracts=<commit>,web=<commit>` builds older versions, to replay a bug that is already fixed. */
const REFS = Object.fromEntries((process.env.PELTIER_REFS ?? '').split(',').filter(Boolean).map((x) => x.split('='))) as Record<string, string>
/** `PELTIER_PATCH=<file.patch>` is applied to the copy, to bring back one fixed bug (see old-bugs/). */
const PATCH = process.env.PELTIER_PATCH ? resolve(process.env.PELTIER_PATCH) : undefined
const PATCH_TEXT = PATCH ? readFileSync(PATCH, 'utf8') : ''
const HOME = join(cacheDir, 'peltier', keccak256(toHex(`${process.env.PELTIER_REFS ?? ''}|${chosen.join()}${PATCH_TEXT}`)).slice(2, 8))
const COPY = join(HOME, 'src')

const key = (name: string): Hex => keccak256(toHex(`grosz peltier ${name}`))
export const KEYS = { keeper: key('keeper'), treasury: key('treasury'), x402: key('x402'), owner: key('owner') }
export const KEEPER = privateKeyToAccount(KEYS.keeper)
export const TREASURY = privateKeyToAccount(KEYS.treasury).address
export const ROUTER: Address = getAddress('0x66a9893cc07d91d95644aedd05d03f95e1dba8af')
export const HOP_FORWARDER: Address = getAddress('0xfa11ba11fa11ba11fa11ba11fa11ba11fa11ba11')
export const STEALTH_FORWARDER: Address = getAddress('0x0000000000000000000000000000000057ea17f0')
export const SUBSCRIPTIONS: Address = getAddress('0x000000000000000000000000000000000005ab5c')

export interface ChainRow {
  chainId: number
  name: string
  testnet: boolean
  destOnly?: boolean
  usdc: Address
  wrappedNative: Address
  confirmationDepth: number
  finalizedTag?: boolean
  cctpV2Domain: number
  delegateDeployable: boolean
  venues: Record<'acrossSpokePool' | 'uniswapV3Factory' | 'cctpTokenMessengerV2', Address | null>
  slugs: { defillama: string | null }
}
export interface Built {
  bin: string
  sdk: string
  chains: ChainRow[]
  registry: Address
  delegate: Address
  abi: Record<string, Abi>
  /** Runtime code per chain id, with that chain's constructor values baked in. */
  code: Record<number, Record<'delegate' | 'registry' | 'stealth' | 'subscriptions' | 'hop', Hex>>
  /** What each part's `build` returned. */
  extra: Record<string, any>
}

const run = (command: string, args: string[], cwd: string, env: Record<string, string> = {}): string =>
  execFileSync(command, args, { cwd, env: { ...process.env, ...env }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 1 << 28 })

/** Copies a repository's own files (no build output) and rewrites them on the way; unchanged files keep their time stamp. */
function copy(repo: string, only: (path: string) => boolean, change: (path: string, text: string) => string): string {
  const from = join(PELTIER, `peltier-${repo}`)
  const to = join(COPY, `peltier-${repo}`)
  const ref = REFS[repo]
  const list = ref ? run('git', ['ls-tree', '-r', '--name-only', ref], from) : run('git', ['ls-files', '-co', '--exclude-standard'], from)
  const wanted = new Set<string>()
  const hash = createHash('sha256')
  for (const path of list.split('\n').filter((p) => p && only(p)).sort()) {
    if (!ref && (!existsSync(join(from, path)) || !lstatSync(join(from, path)).isFile())) continue
    const raw = ref ? execFileSync('git', ['show', `${ref}:${path}`], { cwd: from, maxBuffer: 1 << 28 }) : readFileSync(join(from, path))
    const out = /\.(rs|ts|json|mjs|sol|toml|sql)$/.test(path) ? Buffer.from(parts.reduce((t, x) => x.rewrite?.(`${repo}/${path}`, t) ?? t, change(path, raw.toString('utf8')))) : raw
    wanted.add(path)
    hash.update(path).update(out)
    put(join(to, path), out)
  }
  const stale = (dir: string, base = ''): void => {
    for (const e of existsSync(dir) ? readdirSync(dir, { withFileTypes: true }) : []) {
      const path = join(base, e.name)
      if (e.isSymbolicLink() || ['out', 'cache', 'target'].includes(e.name)) continue
      if (e.isDirectory()) stale(join(dir, e.name), path)
      else if (!wanted.has(path) && !GENERATED.has(path)) rmSync(join(dir, e.name))
    }
  }
  stale(to)
  return hash.digest('hex')
}
const GENERATED = new Set(['src/CanonicalUSDC.sol', 'script/ChainTables.sol', 'backend/src/chains_gen.rs', 'sdk/packages/core/src/chains.gen.ts'])

function put(path: string, data: Buffer | string): void {
  const now = existsSync(path) ? readFileSync(path) : undefined
  if (now && now.equals(Buffer.from(data))) return
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, data)
}

function link(to: string, at: string): void {
  if (existsSync(at)) return
  mkdirSync(dirname(at), { recursive: true })
  symlinkSync(to, at)
}

function must(text: string, from: string, to: string): string {
  if (!text.includes(from)) throw new Error(`Peltier changed: "${from}" is gone, update products/peltier/prepare.ts`)
  return text.replace(from, to)
}

const read = <T>(path: string): T => JSON.parse(readFileSync(path, 'utf8')) as T
const say = (text: string) => console.log(`  peltier: ${text}`)

let done: Built | undefined

/** Everything `built()` needs, made once and remade only when Peltier's sources change. */
export const prepare = (): Promise<void> => exclusive(HOME, make)

async function make(): Promise<void> {
  const contracts = copy('contracts', (p) => /^(src|script)\/|^foundry\.toml$/.test(p) && !GENERATED.has(p), (_p, t) => t)
  const backend = copy('backend', (p) => /^(backend|programs|docs)\//.test(p) && p !== 'docs/chains.json' && !GENERATED.has(p), (p, t) => {
    if (p === 'backend/src/api/mod.rs') return must(t, '.burst_size(60)', '.burst_size(1_000_000)') // every simulated customer has the same address
    // the database answers in real time, which the fast clock turns into minutes: its 30 s patience would run out
    if (p === 'backend/src/db/schema.rs') return must(t, '.acquire_timeout(std::time::Duration::from_secs(30))', '.acquire_timeout(std::time::Duration::from_secs(3_600))')
    // the same for the watchdog's limit on one chain: a jump of the clock would end it in the middle of a healthy read
    if (p === 'backend/src/watchdog.rs') t = must(t, 'SCAN_TIMEOUT: Duration = Duration::from_secs(240)', 'SCAN_TIMEOUT: Duration = Duration::from_secs(86_400)')
    return p.startsWith('backend/src/') ? t.replace(/https:\/\/(?=(app|testnet)\.across\.to|trade-api\.gateway|coins\.llama|api\.covalenthq|iris-api|api\.satora|mempool\.space|open\.sun|api\.trongrid|nile\.trongrid|api\.telegram|lite-api\.jup)/g, 'http://') : t
  })
  const web = copy('web', (p) => p.startsWith('sdk/packages/core/') && !GENERATED.has(p) && !p.includes('/dist/'), (_p, t) => t)
  // after copying: copy() puts the original text back every time, so the patch always meets a clean file
  if (PATCH) run('patch', ['-p1', '--forward', '--fuzz=0', '--quiet', '--no-backup-if-mismatch', '-i', PATCH], COPY)
  for (const lib of ['lib/solady', 'lib/forge-std', 'node_modules', '@openzeppelin']) link(join(PELTIER, 'peltier-contracts', lib), join(COPY, 'peltier-contracts', lib))
  link(join(PELTIER, 'peltier-web/sdk/node_modules'), join(COPY, 'peltier-web/sdk/node_modules'))

  const source = join(PELTIER, 'peltier-backend/docs/chains.json')
  const table = JSON.parse(REFS.backend ? run('git', ['show', `${REFS.backend}:docs/chains.json`], join(PELTIER, 'peltier-backend')) : readFileSync(source, 'utf8'))
  table.delegate.keeper = KEEPER.address
  table.delegate.treasury = TREASURY
  table.tron.networks.mainnet.hopForwarder = HOP_FORWARDER.toLowerCase()
  table.tron.destination.hopForwarderChecksum = HOP_FORWARDER
  for (const c of table.chains) {
    if (c.delegateDeployable) c.venues.universalRouter = ROUTER
    if (c.chainId === 8453) c.venues.hopForwarder = HOP_FORWARDER
  }
  for (const x of parts) x.pins?.(table)
  const stamp = join(HOME, 'built.json')
  const id = createHash('sha256').update(contracts + backend + web + JSON.stringify(table) + PATCH_TEXT).digest('hex')
  if (existsSync(stamp) && read<{ id: string }>(stamp).id === id) return

  const docs = join(COPY, 'peltier-backend/docs')
  const pin = () => {
    put(join(docs, 'chains.json'), JSON.stringify(table, null, 2))
    run('node', [join(docs, 'gen-chains.mjs')], COPY)
  }
  // the generator writes next to files that must exist
  for (const f of ['peltier-contracts/src', 'peltier-contracts/script', 'peltier-backend/backend/src', 'peltier-web/sdk/packages/core/src']) mkdirSync(join(COPY, f), { recursive: true })
  pin()
  say('kompiluję kontrakty')
  run('forge', ['build', '--skip', 'test', '--skip', 'script'], join(COPY, 'peltier-contracts'), { FOUNDRY_LINT_LINT_ON_BUILD: 'false' })
  const artifact = (n: string) => read<{ abi: Abi; bytecode: { object: Hex } }>(join(COPY, 'peltier-contracts/out', `${n}.sol`, `${n}.json`))
  const names = ['PeltierDelegate', 'VenueRegistry', 'StealthForwarder', 'PeltierSubscriptions', 'HopForwarder']
  const abi = Object.fromEntries(names.map((n) => [n, artifact(n).abi]))
  const rows = (table.chains as ChainRow[]).filter((c) => c.delegateDeployable && !c.testnet)
  say(`liczę kod kontraktów dla ${rows.length} sieci`)
  const code = Object.fromEntries(await Promise.all(rows.map(async (c) => [c.chainId, await bake(c, table.delegate.registry, artifact)] as const)))
  for (const c of table.chains) if (code[c.chainId]) [c.delegateV2Deployed, c.delegateV2CodeHash] = [true, keccak256(code[c.chainId].delegate)]
  pin()
  // a chain that only receives has none of the payment contracts, just the one a stealth recipient withdraws through
  for (const c of (table.chains as ChainRow[]).filter((x) => x.destOnly && !x.testnet)) code[c.chainId] = await bake(c, table.delegate.registry, artifact)

  const extra: Record<string, unknown> = {}
  const building: Building = { original: PELTIER, copy: COPY, home: HOME, run }
  for (const x of parts) if (x.build) extra[x.name] = await x.build(building)

  say('buduję backend (minuta lub dwie)')
  const target = join(HOME, 'target')
  const keep = process.env.GROSZ_KEEP_BUILD === '1'
  run('cargo', ['build', '--quiet', '--bin', 'peltier'], join(COPY, 'peltier-backend/backend'), {
    CARGO_TARGET_DIR: target, CARGO_INCREMENTAL: keep ? '1' : '0', CARGO_PROFILE_DEV_DEBUG: '0', CARGO_PROFILE_DEV_OPT_LEVEL: '1', RUSTFLAGS: '-Awarnings',
  })
  const bin = join(HOME, 'peltier')
  // a new file, not new contents: macOS kills a program whose file changed under a running copy
  writeFileSync(`${bin}.new`, readFileSync(join(target, 'debug/peltier')), { mode: 0o755 })
  renameSync(`${bin}.new`, bin)
  if (!keep) rmSync(target, { recursive: true, force: true }) // a gigabyte; the next build takes a minute or two without it
  say('pakuję SDK klienta')
  const sdk = join(HOME, 'sdk.mjs')
  const entry = join(COPY, 'peltier-web/sdk/packages/core/src/_sim.ts')
  put(entry, "export * from './index'\nexport * from './internal'\n")
  run(join(PELTIER, 'peltier-web/sdk/node_modules/.bin/esbuild'), [entry, '--bundle', '--platform=node', '--format=esm', `--outfile=${sdk}`, '--log-level=error'], COPY)
  const delegate = /DEFAULT_IMPLEMENTATION_ADDRESS = '(0x[0-9a-fA-F]{40})'/.exec(readFileSync(join(COPY, 'peltier-web/sdk/packages/core/src/constants.ts'), 'utf8'))![1] as Address
  const built: Built = { bin, sdk, chains: table.chains, registry: table.delegate.registry, delegate, abi, code, extra: extra as Built['extra'] }
  writeFileSync(stamp, JSON.stringify({ id, built }))
}

/** Runs the real constructors on an empty chain with the right id and keeps the resulting code. */
async function bake(c: ChainRow, registry: Address, artifact: (n: string) => { abi: Abi; bytecode: { object: Hex } }): Promise<Built['code'][number]> {
  const { encodeDeployData } = await import('viem')
  const dir = join(HOME, 'bake', String(c.chainId))
  rmSync(dir, { recursive: true, force: true })
  const world = new World(dir, 'bake')
  try {
    await world.gateway.start()
    world.clock.start()
    const chain = await EvmChain.start(world, { id: c.chainId, name: c.name })
    const make = async (n: string, args: unknown[]): Promise<Hex> => {
      const at = await chain.deploy(encodeDeployData({ abi: artifact(n).abi, bytecode: artifact(n).bytecode.object, args }))
      return (await chain.client.getCode({ address: at }))!
    }
    const zero = '0x0000000000000000000000000000000000000000'
    const v = c.venues
    return {
      delegate: await make('PeltierDelegate', [c.wrappedNative, KEEPER.address, c.usdc, TREASURY, registry, v.acrossSpokePool ?? zero, v.uniswapV3Factory ?? zero, v.cctpTokenMessengerV2 ?? zero, c.chainId === 8453 ? zero : HOP_FORWARDER]),
      registry: await make('VenueRegistry', [chain.faucet.address, chain.faucet.address]),
      stealth: await make('StealthForwarder', []),
      subscriptions: await make('PeltierSubscriptions', [TREASURY]),
      hop: await make('HopForwarder', [v.acrossSpokePool ?? zero, c.usdc]),
    }
  } finally {
    await world.stop()
    rmSync(dir, { recursive: true, force: true })
  }
}

export function built(): Built {
  return (done ??= read<{ built: Built }>(join(HOME, 'built.json')).built)
}
