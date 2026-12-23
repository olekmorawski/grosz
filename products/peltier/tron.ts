// Tron: the simulated network with Peltier's real vault and stealth factories on it, SunSwap, the two Tron workers, and
// customers who do what the payment widget does (useTronDeposit, useDepositSession).
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { type Address, type Hex, concat, encodeAbiParameters, getAddress, getContractAddress, keccak256, toHex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { startSunSwap } from '../../src/chains/tron-sunswap.ts'
import { type Token, TronChain, toTron } from '../../src/chains/tron.ts'
import type { Account, Case, Claim, Rng, Scenario, World } from '../../src/index.ts'
import { type Order, type Wallet, claimOf, everywhere, insist, reclaim, send as sendEvm, wallet } from './customer.ts'
import type { Part } from './parts.ts'
import type { Peltier } from './world.ts'

const key = (name: string): Hex => keccak256(toHex(`grosz peltier tron ${name}`))
const RELAYER = key('relayer')
const TREASURY = privateKeyToAccount(key('treasury')).address
/** The first contract of these two accounts is the factory, on any chain: that is how the pins are known before the build. */
const DEPLOYERS = { vault: privateKeyToAccount(key('vault deployer')).address, stealth: privateKeyToAccount(key('stealth deployer')).address }
const factoryOf = (from: Address) => getContractAddress({ from, nonce: 0n })
const implementationOf = (from: Address) => getContractAddress({ from: factoryOf(from), nonce: 1n })
const cloneHash = (impl: Address) => keccak256(concat(['0x602c3d8160093d39f33d3d3d3d363d3d37363d73', impl, '0x5af43d3d93803e602a57fd5bf3']))
const lower = (a: string) => a.toLowerCase()

export interface Tron {
  chain: TronChain
  usdt: Token
  pins: Record<string, any>
}
export const tronOf = (p: Peltier): Tron => p.extra.tron

// ── a customer's Tron wallet and browser ────────────────────────────────────

const now = (world: World) => Math.floor(world.clock.now() / 1000)
const units = (usd: number) => BigInt(Math.round(usd * 1e6))
/** The browser reaches SunSwap's and Across's quote APIs through the gateway too. */
export const browserFetch = (world: World) => (url: string, init?: RequestInit) => fetch(url.replace(/^https:\/\/(open\.sun\.io|app\.across\.to)/, (_, host) => world.gateway.url(host)), init)

interface Payer {
  me: Wallet
  address: string
  asset: 'usdt' | 'trx'
}
export async function payer(c: Case, p: Peltier, asset: 'usdt' | 'trx'): Promise<Payer> {
  const { chain } = tronOf(p)
  const me = wallet(c)
  chain.stake(me.address, 10n ** 9n) // a wallet with staked energy: its own network fees are not part of the books
  await chain.give(chain.native, me.address, 1n)
  c.track('payer', chain.account('portfel płacącego na Tronie', me.address))
  return { me, address: toTron(me.address), asset }
}

/** Sends from the wallet with the SDK's own transaction builders. `amount` in USDT units or sun. 0 = the wallet refused. */
async function payTron(c: Case, world: World, p: Peltier, from: Payer, to: string, amount: bigint, how?: string): Promise<bigint> {
  const { chain, usdt, pins } = tronOf(p)
  const { sdk } = p
  const urls = [chain.rpc, chain.rpc] as const
  const asset = from.asset === 'trx' ? chain.native : usdt
  // TRX to a new address also costs 1 TRX to open it
  const open = from.asset === 'trx' && (await insist<any>(world, 'odczyt konta', async () => (await fetch(`${chain.rpc}/wallet/getaccount`, { method: 'POST', body: JSON.stringify({ address: to, visible: true }) })).json())).address
  await chain.give(asset, from.me.address, amount + (from.asset === 'trx' && !open ? 1_000_000n : 0n))
  for (;;) {
    const ref = await insist<any>(world, 'blok odniesienia', () => sdk.fetchRefBlock(urls))
    const built = from.asset === 'trx'
      ? sdk.buildTrxTransferTx(from.address, to, amount, ref, world.clock.now())
      : sdk.buildTrc20TransferTx(from.address, toTron(getAddress(pins.usdt)), to, amount, ref, 100_000_000n, world.clock.now())
    const signed = { ...built, signature: [(await from.me.sign({ hash: `0x${built.txID}` })).slice(2)] }
    await sdk.verifySignedTronTx(signed, built, from.address)
    try {
      await insist(world, 'wysłanie z portfela', () => sdk.broadcastTronTx(signed, urls).catch((e: Error) => {
        throw Object.assign(e, /CONTRACT_VALIDATE/.test(e.message) ? { status: 400 } : {})
      }))
      await chain.landed(built.txID)
      break
    } catch (e) {
      const m = (e as Error).message
      if (/CONTRACT_VALIDATE/.test(m)) {
        c.paid(asset, amount, 'portfel nie może wysłać, zostaje w nim') // e.g. TRX to a vault that is a contract by now; the payer's own money, so the books still balance
        return 0n
      }
      if (!/expired/.test(m)) throw e
      c.say('przelew wygasł, zanim wszedł do bloku; wysyła jeszcze raz')
    }
  }
  c.paid(asset, amount, how ?? 'płaci na Tronie')
  return amount
}

interface Deposit {
  id: string
  parent?: string
  vault: string
  routing: any
  floorKey: Hex
  status(): Promise<any>
}
/** What the payment page does once it has a session: signs TRX floors while it is open, and shows the status. */
function deposit(world: World, p: Peltier, s: any, floorKey: Hex, asset: 'usdt' | 'trx', auth?: { publishableKey: string; clientSecret: string }): Deposit {
  const { chain } = tronOf(p)
  const { sdk } = p
  const urls = [chain.rpc, chain.rpc] as const
  const get = (id: string, a?: object) => sdk.getSession(p.api, id, a)
  const d: Deposit = {
    id: s.id, parent: s.parent_id, vault: s.deposit_address, routing: s.routing, floorKey,
    async status() {
      const own = await get(s.id, s.parent_id ? undefined : auth)
      // a hop: the child rules until it is swept, then the Base leg of the parent does
      if (!s.parent_id || own.status !== 'swept') return own
      const parent = await get(s.parent_id, auth)
      return parent.status === 'pending' ? { ...parent, status: 'bridging' } : parent
    },
  }
  void (async () => {
    while (asset === 'trx') {
      const st = (await d.status().catch(() => undefined))?.status
      if (st && st !== 'pending' && st !== 'detected') return
      try {
        const due = sdk.tronAmountDue(d.routing)
        const r = await sdk.tronFloorRate(due ? sdk.tronTrxDue(due, 250_000_000_000_000_000n) : 300_000_000n, sdk.TRON_DEPLOYMENTS.live, urls, browserFetch(world))
        if (r) await sdk.postTronFloor(p.api, d.id, await sdk.signTronFloor(d.vault, r.rate, floorKey, urls))
      } catch {
        // the widget tries again on its next round
      }
      await world.clock.sleep(60_000)
    }
  })()
  return d
}

const vaultAccount = (p: Peltier, label: string, vault: string): Account => tronOf(p).chain.account(label, p.sdk.tronToHex(vault))
const OVER = ['swept', 'failed', 'expired', 'bounced']

/** A person whose money is still on the deposit address some time after the end presses "Return". */
async function tidy(c: Case, world: World, p: Peltier, d: Deposit): Promise<void> {
  const { chain, usdt } = tronOf(p)
  const { sdk } = p
  const address = sdk.tronToHex(d.vault)
  const expired = world.clock.now() + 2_400_000
  const until = world.clock.now() + 12 * 3_600_000
  let waited = 0
  while (world.clock.now() < until && waited < 12) {
    await world.clock.sleep(600_000)
    const s = (await d.status().catch(() => undefined))?.status
    if (!s || !(OVER.includes(s) || (s === 'pending' && world.clock.now() > expired))) continue
    const [trx, token] = [(await chain.holdings(address))[0].amount, await chain.balance(usdt, address)]
    // a bridge refund reaches a failed session's vault hours later: only a swept and empty one is finished
    if (token < 3_000_000n && trx < 10_000_000n) {
      if (s === 'swept') return
      continue
    }
    if (waited++ < 2) continue // it may come back on its own
    const what = token >= 3_000_000n ? 'usdt' : 'trx'
    c.say(`naciska „Zwróć ${what.toUpperCase()}”`)
    await sdk.requestTronRefund(p.api, d.id, what).catch((e: Error & { body?: string }) => c.say(`zwrot odrzucony: ${e.body ?? e.message}`))
  }
}

// ── scenarios ───────────────────────────────────────────────────────────────

const HOW = ['dokładnie', 'za mało', 'za dużo', 'dwa razy', 'w dwóch częściach', 'późno'] as const
interface Paying {
  usd: number
  how: (typeof HOW)[number]
  part: number
  fixed: boolean
  asset: 'usdt' | 'trx'
  exchange: boolean
  think: number
  pause: number
  to: number
}
const paying = (rng: Rng): Paying => ({
  usd: Math.round(rng.amount(25, 5_000) * 100) / 100, part: 0.3 + rng.next() * 0.5, fixed: rng.chance(0.6),
  how: rng.weighted([[9, HOW[0]], [2, HOW[1]], [3, HOW[2]], [2, HOW[3]], [1, HOW[4]], [2, HOW[5]]]),
  asset: rng.weighted([[4, 'usdt'], [1, 'trx']]), exchange: rng.chance(0.4), think: rng.amount(5_000, 600_000), pause: rng.amount(2_000, 3_000_000), to: rng.int(0, 2),
})

/** Pays in the way the plan says. `due` = what the page asks for, in USDT units (open amount: what the person meant to send). */
async function payAs(c: Case, world: World, q: Paying, due: bigint, send: (usdt: bigint, how?: string) => Promise<bigint>): Promise<bigint> {
  const scale = (x: bigint, by: number) => (x * BigInt(Math.round(by * 1000))) / 1000n
  const first = q.how === 'za mało' || q.how === 'w dwóch częściach' ? scale(due, q.part) : q.how === 'za dużo' ? scale(due, 1.1 + q.part) : due
  await world.clock.sleep(q.how === 'późno' ? 2_100_000 + q.pause : q.think)
  let sent = await send(first, q.how === 'późno' ? 'płaci po terminie:' : undefined)
  if (q.how === 'dwa razy' || q.how === 'w dwóch częściach') {
    await world.clock.sleep(q.pause)
    sent += await send(q.how === 'dwa razy' ? due : due - first, q.how === 'dwa razy' ? 'płaci drugi raz:' : 'dopłaca')
  }
  return sent
}

/**
 * The books' rules, from the fee code (PeltierTronVault.settle, sweeper.rs): a flat 8 USDT network fee once, at most 0.8%
 * platform fee, the bridge's price; TRX swaps at the pool's price. A fixed amount that was covered arrives exactly and the
 * rest goes back to the payer's refund address.
 */
function promise(c: Case, q: Paying, sent: bigint, due: bigint, recipient: Account, hops: boolean): void {
  const usd = Number(sent) / 1e6
  c.mayCost = 8 + usd * (hops ? 0.0105 : 0.0095) + (hops ? 0.15 : 0.05)
  if (!q.fixed) return
  // a first part is paid out net of fees as an underpayment; the rest then comes back to the payer
  const first = q.how === 'w dwóch częściach' ? Math.max(0, (Number(due) / 1e6) * q.part * 0.98 - 9) : q.usd
  c.due = sent >= due && q.how !== 'późno' ? Math.min(q.usd, first) : 0
  noSurplus(c, q.usd, recipient)
}

/** Flow B1/A from a Tron wallet: to Base straight from the vault, to another chain through Base, or to a Tron address. */
async function fromTron(c: Case, q: Paying, world: World, p: Peltier, dest: 'base' | 'hop' | 'tron'): Promise<void> {
  const { chain } = tronOf(p)
  const { sdk } = p
  const from = await payer(c, p, q.asset)
  const others = p.chains.filter((x) => x.id !== 8453)
  const to = dest === 'tron' ? chain.id : dest === 'hop' ? others[q.to % others.length].id : 8453
  c.route('Tron', dest === 'tron' ? 'Tron' : p.chains.find((x) => x.id === to)!.name)
  const who = wallet(c).address
  const recipient = dest === 'tron' ? chain.account('odbiorca na Tronie', who) : everywhere(p, 'odbiorca', who)
  c.track('recipient', recipient)
  c.track('payer', everywhere(p, 'adres płacącego na EVM', from.me.address)) // where a hop's Base leg refunds
  const floorKey = c.rng.hex(32)
  const floorSigner = privateKeyToAccount(floorKey).address
  const destinationAddress = dest === 'tron' ? toTron(who) : who
  const amount = q.fixed ? String(units(q.usd)) : '0'
  const urls = [chain.rpc, chain.rpc] as const
  const s = await insist<any>(world, 'otwarcie płatności z Trona', async () =>
    dest === 'hop'
      ? (await sdk.createTronHop(p.api, { mode: 'live', destinationAddress, destinationChainId: to, refundAddress: from.address, amount, floorSigner, asset: from.asset, tronRpcUrls: urls })).session
      : sdk.createTronSession(p.api, { mode: 'live', destinationAddress, refundAddress: from.address, ...(q.fixed ? { amount } : {}), floorSigner, asset: from.asset, ...(dest === 'tron' ? { destinationChainId: to } : {}) }))
  c.say(`płaci z Trona ${q.fixed ? `${q.usd} USDC` : 'dowolną kwotę'} na ${dest === 'tron' ? 'adres Tron' : p.chains.find((x) => x.id === to)!.name} (${from.asset.toUpperCase()}, sesja ${s.id})`)
  const d = deposit(world, p, s, floorKey, from.asset)
  c.track('transit', vaultAccount(p, 'skrytka płatności na Tronie', d.vault))
  if (dest === 'hop') c.track('transit', everywhere(p, 'jednorazowy adres na Base', getAddress(d.routing.recipient.length === 42 ? d.routing.recipient : sdk.tronToHex(d.routing.recipient))))
  c.claim = async () => claimOf((await d.status()).status)

  const due: bigint = sdk.tronAmountDue(d.routing) ?? units(q.usd)
  const send = (usdt: bigint, how?: string) => payTron(c, world, p, from, d.vault, from.asset === 'trx' ? sdk.tronTrxDue(usdt, 250_000_000_000_000_000n) : usdt, how)
  const paid = await payAs(c, world, q, due, send)
  // back to USDT units
  const sent = from.asset === 'trx' ? paid / 4n : paid
  promise(c, q, sent, due, recipient, dest === 'hop')
  if (paid) await tidy(c, world, p, d)
}

/**
 * A payment from a Base wallet to a Tron address, as useDepositSession does it: the standing refund names the payer's own
 * EVM address, so whatever is over must come back there and never travel to the recipient.
 */
async function toTronFromEvm(c: Case, q: Paying, world: World, p: Peltier): Promise<void> {
  const { chain } = tronOf(p)
  const { sdk } = p
  const base = p.chains.find((x) => x.id === 8453)!
  c.route('Base', 'Tron')
  const own = wallet(c)
  // paid from an exchange: the refund address is the person's own wallet, and money sent back to the sender is lost to them
  const from = q.exchange ? wallet(c) : own
  const who = wallet(c).address
  const to = toTron(who)
  const recipient = chain.account('odbiorca na Tronie', who)
  c.track('payer', everywhere(p, 'portfel płacącego', own.address))
  c.track('recipient', recipient)
  const burner = await sdk.createBurnerWallet(p.built.delegate, sdk.pinnedChainIds('live'), c.rng.hex(32))
  c.track('transit', everywhere(p, 'jednorazowy adres płatności', burner.address))
  const standingRefund = await sdk.signStandingRefund(burner.privateKey, burner.address, own.address, Object.keys(burner.signedAuths).map(Number), now(world) + 1_800 + 86_400)
  const amount = q.fixed ? units(q.usd) : 0n
  if (q.exchange) c.after(async () => {
    const back = (await base.holdings(from.address)).reduce((s, h) => s + (Number(h.amount) / 10 ** h.asset.decimals) * h.asset.usd, 0)
    if (back > 1) c.fail('zwrot na giełdę', `${back.toFixed(2)} USD wróciło na portfel giełdy ${from.address}, a nie na adres zwrotu płacącego ${own.address}`)
  })
  const session = await insist<any>(world, 'otwarcie płatności', () =>
    sdk.registerSession(p.api, { burnerAddress: burner.address, signedAuths: burner.signedAuths, destinationAddress: to, destinationChainId: chain.id, standingRefund, ...(q.fixed ? { amount: String(amount) } : {}) }))
  c.say(`płaci z ${q.exchange ? 'giełdy (sieć Base)' : 'Base'} ${q.fixed ? `${q.usd} USDC` : 'dowolną kwotę'} na adres Tron (sesja ${session.id})`)

  const status = () => sdk.getSession(p.api, session.id)
  c.claim = async () => claimOf((await insist<any>(world, 'stan płatności', status)).status)
  let live = true
  const signed = new Map<string, { intent: any; sig: Hex }>()
  const closes = world.clock.now() + 3 * 3_600_000
  void (async () => {
    while (live && world.clock.now() < closes) {
      await world.clock.sleep(3_000)
      const u = await status().catch(() => undefined)
      if (u?.status === 'swept' || u?.status === 'bounced') break
      if (!u || u.status !== 'detected' || !u.detectedToken || u.sourceChainId == null) continue
      let kept = signed.get(`${u.sourceChainId}`)
      if (!kept || BigInt(now(world)) > kept.intent.deadline) {
        const intent = {
          destChainId: BigInt(chain.id), destAddr: sdk.intentDestAddr(to, chain.id, 'live'), amount, deadline: BigInt(now(world) + 1_800),
          salt: sdk.deriveIntentSalt(session.id, burner.address, u.detectedToken, BigInt(u.detectedAmount!)), inToken: u.detectedToken, maxIn: BigInt(u.detectedAmount!),
          appFeeBps: 0n, appFeeRecipient: `0x${'0'.repeat(40)}` as Address, maxSlippageBps: 200n, minOut: 0n,
        }
        kept = { intent, sig: await sdk.signIntent(burner.privateKey, burner.address, u.sourceChainId, intent) }
        signed.set(`${u.sourceChainId}`, kept)
      }
      await sdk.commitIntent(p.api, session.id, { burner: burner.address, signedAuths: burner.signedAuths, intent: sdk.intentToJson(kept.intent, to), intentSigs: { [u.sourceChainId]: kept.sig } }).then(
        () => (live = false),
        (e: Error & { status?: number; body?: string }) => e.status && e.status < 500 && c.say(`strona płatności dostaje odmowę: ${e.body ?? e.message}`),
      )
    }
  })()
  const order: Order = { to: { chain: base, address: who }, refundTo: own.address, ...(q.fixed ? { amount } : {}) }
  const back = reclaim(c, world, p, order, { id: session.id, burner, auth: undefined, status, close: () => (live = false) })

  // what a careful customer adds on top of the price for the fees
  const gross = units(q.usd * 1.045 + 7)
  let first = 0
  const sent = await payAs(c, world, q, q.fixed ? gross : units(q.usd), async (x, how) => {
    await sendEvm(c, base, from, burner.address, 'USDC', Number(x) / 1e6, how)
    first ||= Number(x) / 1e6
    return x
  })
  // money sent after the payment was closed: the person comes back and presses "Return" on the payment page
  if (q.how === 'dwa razy' || q.how === 'w dwóch częściach') {
    await world.clock.sleep(3_600_000)
    const usdc = base.tokens[0]
    const left = (await base.holdings(burner.address)).find((h) => h.asset === usdc)
    if ((await status().catch(() => undefined))?.status === 'swept' && left && left.amount >= 1_000_000n) {
      const deadline = BigInt(now(world) + 1_800)
      const refund = { token: usdc.address, to: own.address, amount: left.amount, deadline, salt: sdk.deriveRefundSalt(`${session.id}/late`, burner.address, usdc.address) }
      const signature = await sdk.signRefund(burner.privateKey, burner.address, base.id, refund)
      c.say('po zamknięciu płatności prosi o zwrot reszty')
      await sdk.submitRefund(p.api, session.id, { ...refund, amount: String(left.amount), deadline: Number(deadline), signature, chain_id: base.id }).catch((e: Error & { body?: string }) => c.say(`zwrot odrzucony: ${e.body ?? e.message}`))
    }
  }
  const usd = Number(sent) / 1e6
  c.mayCost = 6.1 + usd * 0.02
  // a bridge that never fills refunds hours later: the case is not over before the person has asked for that money
  const promised = async () => {
    if (usd) await back
  }
  if (!q.fixed) return promised()
  // an underpayment arrives net of fees
  const under = q.how === 'za mało' || q.how === 'w dwóch częściach'
  c.due = q.how === 'późno' ? 0 : under ? Math.max(0, Math.min(q.usd, first * 0.98 - 6.1)) : q.usd
  noSurplus(c, q.usd, recipient)
  await promised()
}

function noSurplus(c: Case, asked: number, recipient: Account): void {
  c.after(async () => {
    const got = (await recipient.read()).reduce((s, h) => s + (Number(h.amount) / 10 ** h.asset.decimals) * h.asset.usd, 0)
    if (got > asked + 0.02) c.fail('nadpłata do odbiorcy', `Odbiorca miał dostać ${asked} USDC, a dostał ${got.toFixed(2)}: nadwyżka płacącego nie wróciła na jego adres zwrotu`)
  })
}

const story = (name: string, weight: number, dest: 'base' | 'hop' | 'tron'): Scenario<Peltier, Paying> => ({
  name, weight, plan: paying, play: (c, q, world, p) => fromTron(c, q, world, p, dest),
})

// ── the part ────────────────────────────────────────────────────────────────

interface Built {
  vault: Hex
  stealth: Hex
  pins: Record<string, any>
  maxStealthFee: string
}

export default {
  name: 'tron',
  pins(table) {
    const n = table.tron.networks.mainnet
    n.factory = lower(factoryOf(DEPLOYERS.vault))
    n.implementation = lower(implementationOf(DEPLOYERS.vault))
    n.initCodeHash = cloneHash(implementationOf(DEPLOYERS.vault))
    n.stealthFactory = lower(factoryOf(DEPLOYERS.stealth))
    n.stealthInitCodeHash = cloneHash(implementationOf(DEPLOYERS.stealth))
  },
  // the SDK's own clock is the customer's device: it must show the simulated time
  rewrite(path, text) {
    if (!/^web\/sdk\/packages\/core\/src\/tron\w*\.ts$/.test(path)) return text
    return text.replaceAll('Date.now()', '((globalThis as any).groszNow?.() ?? Date.now())')
  },
  async build(b): Promise<Built> {
    const contracts = join(b.copy, 'peltier-contracts')
    b.run('forge', ['build', '--skip', 'test', '--skip', 'script'], contracts, { FOUNDRY_PROFILE: 'tron', FOUNDRY_SOLC: join(b.original, 'peltier-contracts/bin/solc-tron-0.8.28'), FOUNDRY_LINT_LINT_ON_BUILD: 'false' })
    const code = (n: string): Hex => JSON.parse(readFileSync(join(contracts, 'out-tron', `${n}.sol`, `${n}.json`), 'utf8')).bytecode.object
    const table = JSON.parse(readFileSync(join(b.copy, 'peltier-backend/docs/chains.json'), 'utf8')).tron
    return { vault: code('PeltierTronVaultFactory'), stealth: code('PeltierTronStealthFactory'), pins: table.networks.mainnet, maxStealthFee: table.destination.maxStealthWithdrawFee }
  },
  async start(world, _rng, p) {
    ;(globalThis as any).groszNow = () => world.clock.now()
    const built = p.built.extra.tron as Built
    const pins = built.pins
    const chain = await TronChain.start(world, { maxReorg: 6 })
    const usdt = await chain.token({ symbol: 'USDT', name: 'Tether USD', decimals: 6, usd: 1, at: pins.usdt, usdt: true })
    await chain.token({ symbol: 'USDC', name: 'USD Coin', decimals: 6, usd: 1, at: pins.usdc })
    await p.across.add(chain, getAddress(pins.spokePool))
    await startSunSwap(world, chain, { router: getAddress(pins.swapRouter), pool: getAddress(pins.trxPool), wtrx: getAddress(pins.wtrx), usdt })

    const at = (a: string) => ({ type: 'address' as const, value: getAddress(a) })
    const deploy = async (code: Hex, from: Address, args: { type: string; value: unknown }[]) => {
      const made = await chain.deploy(concat([code, encodeAbiParameters(args, args.map((a) => a.value))]), from)
      if (made !== factoryOf(from)) throw new Error(`Tron: fabryka stanęła pod ${made}, a przypięta jest ${factoryOf(from)}`)
    }
    const zero = '0x0000000000000000000000000000000000000000'
    await deploy(built.vault, DEPLOYERS.vault, [at(pins.usdt), at(pins.spokePool), at(pins.wtrx), at(pins.swapRouter), at(pins.hopForwarder ?? zero)])
    await deploy(built.stealth, DEPLOYERS.stealth, [{ type: 'uint256', value: BigInt(built.maxStealthFee) }])
    await chain.give(chain.native, privateKeyToAccount(RELAYER).address, 1_000_000_000_000n)
    chain.stake(privateKeyToAccount(RELAYER).address, 10n ** 12n) // rented energy, as in production: stealth withdrawals are refused without it

    p.extra.tron = { chain, usdt, pins } satisfies Tron
    return {
      env: { TRON_RELAYER_PRIVATE_KEY: RELAYER, TRON_TREASURY: toTron(TREASURY), TRON_RPC_URL: chain.rpc },
      programs: [{ name: 'tron-indexer', args: ['tron-indexer'] }, { name: 'tron-sweeper', args: ['tron-sweeper'] }],
    }
  },
  scenarios: [story('tron: z Trona na Base', 4, 'base'), story('tron: z Trona na Tron', 2, 'tron'), story('tron: z Trona przez Base dalej', 1, 'hop'), { name: 'tron: z Base na Trona', weight: 4, plan: paying, play: toTronFromEvm }],
} satisfies Part
