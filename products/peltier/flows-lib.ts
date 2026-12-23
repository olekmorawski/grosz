// Where the payer of flows A, B, D and E pays from: a QR transfer, an exchange withdrawal, Pay from Hyperliquid, Tron.
import { Keypair, PublicKey } from '@solana/web3.js'
import { type Address, type Hex, getAddress, recoverTypedDataAddress, toFunctionSelector } from 'viem'
import { TRON_CHAIN_ID, toTron } from '../../src/chains/tron.ts'
import { type EvmChain, privateKeyToAccount } from '../../src/chains/evm.ts'
import type { Account, Case, World } from '../../src/index.ts'
import { type Wallet, everywhere, insist, send, wallet } from './customer.ts'
import { gross, now, units } from './more-lib.ts'
import { type Peltier, usdc } from './world.ts'

export type Source = 'qr' | 'giełda' | 'hl' | 'tron'
export const base = (p: Peltier): EvmChain => p.chains.find((x) => x.id === 8453)!

// ── where the money ends: an EVM chain, Solana or Tron ──────────────────────
export interface Place {
  id: number
  name: string
}
export const TRON: Place = { id: TRON_CHAIN_ID, name: 'Tron' }
export const SOLANA: Place = { id: 7565164, name: 'Solana' }
export function holder(p: Peltier, at: Place, label: string, address: string): Account {
  if (at === TRON) return p.extra.tron.chain.account(label, p.sdk.tronToHex(address))
  if (at === SOLANA) return p.extra.solana.chain.account(label, new PublicKey(address))
  return everywhere(p, label, address as Address)
}
/** The address of a wallet nobody has used yet. */
export const fresh = (c: Case, at: Place): string => {
  if (at === SOLANA) return Keypair.fromSeed(Buffer.from(c.rng.hex(32).slice(2), 'hex')).publicKey.toBase58()
  const { address } = wallet(c)
  return at === TRON ? toTron(address) : address
}

/** What the payment page asks for: the price with every fee on top. */
export async function dueFor(world: World, p: Peltier, from: Source, asked: number, chain: EvmChain, to: Place): Promise<number> {
  const { sdk } = p
  if (to === TRON) {
    const fee = await insist<bigint>(world, 'opłata mostu na Trona', async () => {
      const d = await sdk.getTronDestination(p.api, units(asked))
      if (!d.available) throw new Error('Tron jest chwilowo niedostępny')
      return d.bridgeFee
    })
    return Number(sdk.tronGross(units(asked), 0, chain.id, fee)) / 1e6
  }
  const account = to === SOLANA ? 0.6 : 0 // opening the recipient's USDC account
  return (from === 'hl' ? Number(sdk.usdcNeed(units(asked), 0n, chain.id !== to.id)) / 1e6 : gross(asked)) + account
}
/** What the last network keeps on top of the bridge's share: Across into Tron takes about 5.5 USDT, and the page adds 10%. */
export const extraCost = (to: Place, sent: number): number => (to === TRON ? 6.1 + sent * 0.0002 : to === SOLANA ? 0.6 : 0)

// ── Hyperliquid: balances, the signed withdrawal, and the delivery on Base ───
/** Today's delivery fee from fees.md, and under 0.01 USDC of Hyperliquid's own. */
const HL_FEE = 200_000n
const HL_SEND_FEE = 5_000n
interface Hl {
  balances: Map<string, bigint>
  used: Set<string>
  rpc: string
}
export function startHyperliquid(world: World, p: Peltier): void {
  const hl: Hl = { balances: new Map(), used: new Set(), rpc: '' }
  p.extra.flows = hl
  const fixed8 = (x: bigint) => `${x / 1_000_000n}.${String(x % 1_000_000n).padStart(6, '0')}00`
  world.gateway.route('api.hyperliquid.xyz', async (q) => {
    const b = q.json()
    if (q.path.endsWith('/info')) {
      if (b.type === 'userAbstraction') return { body: '"default"' }
      if (b.type === 'spotClearinghouseState') return { body: { balances: [{ coin: 'USDC', token: 0, total: fixed8(hl.balances.get(b.user.toLowerCase()) ?? 0n), hold: '0.0' }] } }
      return { body: { withdrawable: '0.0' } }
    }
    const a = b.action
    const who = (await recoverTypedDataAddress({
      domain: { name: 'HyperliquidSignTransaction', version: '1', chainId: Number(a.signatureChainId), verifyingContract: '0x0000000000000000000000000000000000000000' },
      types: p.sdk.HL_SEND_TYPES, primaryType: 'HyperliquidTransaction:SendToEvmWithData',
      message: { ...a, gasLimit: BigInt(a.gasLimit), nonce: BigInt(a.nonce) },
      signature: `0x${b.signature.r.slice(2)}${b.signature.s.slice(2)}${b.signature.v.toString(16)}` as Hex,
    } as never)).toLowerCase()
    const amount = units(Number(a.amount))
    if (hl.used.has(`${who}/${b.nonce}`)) return { body: { status: 'err', response: 'Invalid nonce: already used' } }
    if ((hl.balances.get(who) ?? 0n) < amount) return { body: { status: 'err', response: 'Insufficient balance for withdrawal' } }
    hl.used.add(`${who}/${b.nonce}`)
    hl.balances.set(who, hl.balances.get(who)! - amount - HL_SEND_FEE)
    // destinationChainId 6 is Base's CCTP domain: the forwarder mints there
    void world.clock.sleep(40_000).then(() => base(p).give(usdc(base(p)), getAddress(a.destinationRecipient), amount - HL_FEE))
    return { body: { status: 'ok', response: { type: 'default' } } }
  })
  world.gateway.route('rpc.hyperliquid.xyz', (q) => {
    const b = q.json()
    const fee = b.method === 'eth_call' && b.params[0].data.startsWith(toFunctionSelector('calculateCrossChainWithdrawalFee(bool,uint32)'))
    const result = b.method === 'eth_chainId' ? '0x3e7' : `0x${(fee ? HL_FEE : 0n).toString(16).padStart(64, '0')}`
    return { body: { jsonrpc: '2.0', id: b.id, result } }
  })
}

/** The widget's "Pay from Hyperliquid": one signature; the same signed body is sent again when the answer is lost. */
async function fromHyperliquid(c: Case, world: World, p: Peltier, burner: Address, deliver: bigint): Promise<number> {
  const { sdk } = p
  const hl = p.extra.flows as Hl
  sdk.HL_NETWORKS.live.api = world.gateway.url('api.hyperliquid.xyz')
  const me = wallet(c)
  const account = me.address.toLowerCase()
  const state = await insist<any>(world, 'opłata Hyperliquid', () => sdk.readHlWithdrawState('live', world.gateway.url('rpc.hyperliquid.xyz')))
  const amount = deliver + state.feeBase
  hl.balances.set(account, amount + 10_000n)
  c.track('payer', { label: `konto Hyperliquid ${account}`, read: async () => [{ asset: usdc(base(p)), amount: hl.balances.get(account)! }] })
  const balances = await insist<any>(world, 'saldo Hyperliquid', () => sdk.readHlBalances('live', me.address))
  const sourceDex = sdk.pickSourceDex(balances, amount)
  const nonce = world.clock.now()
  const built = sdk.buildSendToBase({ mode: 'live', burner, amount, sourceDex, signatureChainId: 8453, nonce })
  sdk.assertSendToBase(built, { mode: 'live', burner, amount, sourceDex, walletChainId: 8453, nonce })
  const sig = await me.signTypedData(built.typedData as never)
  const body = { action: built.action, nonce, signature: { r: `0x${sig.slice(2, 66)}`, s: `0x${sig.slice(66, 130)}`, v: parseInt(sig.slice(130), 16) } }
  await insist(world, 'wysłanie z Hyperliquid', () => sdk.submitHlAction('live', body).catch((e: Error) => {
    if (!/nonce/.test(e.message)) throw e // "already used": the first try did arrive
  }))
  c.paid(usdc(base(p)), amount, 'płaci z Hyperliquid')
  c.mayCost += Number(HL_FEE + HL_SEND_FEE) / 1e6
  return Number(deliver) / 1e6
}

/** Pays `dollars` to the one-time address and returns what is on the way there. */
export async function pay(c: Case, world: World, p: Peltier, from: Source, chain: EvmChain, burner: Address, dollars: number, symbol = 'USDC', how?: string): Promise<number> {
  if (from === 'hl') return fromHyperliquid(c, world, p, burner, units(dollars))
  const sender = wallet(c)
  // an exchange's hot wallet: what comes back there is the surplus it was told about, or lost to the customer
  c.track('payer', everywhere(p, from === 'giełda' ? 'portfel giełdy' : 'portfel płacącego', sender.address))
  await send(c, chain, sender, burner, symbol, dollars, how ?? (from === 'giełda' ? 'giełda wysyła' : 'płaci'))
  return dollars
}

// ── Tron: the pinned vault of a session, paid from a Tron wallet ────────────
export interface TronPayer {
  me: Wallet
  address: string
}
export function tronPayer(c: Case, p: Peltier): TronPayer {
  const { chain } = p.extra.tron
  const me = wallet(c)
  chain.stake(me.address, 10n ** 9n) // its own network fees are not part of the books
  c.track('payer', chain.account('portfel płacącego na Tronie', me.address))
  return { me, address: toTron(me.address) }
}
export async function payTron(c: Case, world: World, p: Peltier, from: TronPayer, vault: string, amount: bigint): Promise<void> {
  const { chain, usdt, pins } = p.extra.tron
  const { sdk } = p
  const urls = [chain.rpc, chain.rpc]
  await chain.give(chain.native, from.me.address, 1n)
  await chain.give(usdt, from.me.address, amount)
  for (;;) {
    const ref = await insist<any>(world, 'blok odniesienia', () => sdk.fetchRefBlock(urls))
    const built = sdk.buildTrc20TransferTx(from.address, toTron(getAddress(pins.usdt)), vault, amount, ref, 100_000_000n, world.clock.now())
    const signed = { ...built, signature: [(await from.me.sign({ hash: `0x${built.txID}` })).slice(2)] }
    await sdk.verifySignedTronTx(signed, built, from.address)
    try {
      await insist(world, 'wysłanie z portfela', () => sdk.broadcastTronTx(signed, urls))
      await chain.landed(built.txID)
      break
    } catch (e) {
      if (!/expired/.test((e as Error).message)) throw e
    }
  }
  c.paid(usdt, amount, 'płaci z Trona')
}

/**
 * The Tron payment of an existing session: what the page shows, the transfer, and the "Return" button if money is left.
 * Returns what was sent, in USDC.
 */
export async function tronPay(c: Case, world: World, p: Peltier, from: TronPayer, s: any, usd: number, status: () => Promise<string>, think: number): Promise<number> {
  const { chain, usdt } = p.extra.tron
  const { sdk } = p
  c.track('transit', chain.account('skrytka płatności na Tronie', sdk.tronToHex(s.deposit_address)))
  const due: bigint = sdk.tronAmountDue(s.routing) ?? units(usd)
  await world.clock.sleep(think)
  await payTron(c, world, p, from, s.deposit_address, due)
  void (async () => {
    for (let i = 0; i < 40; i++) {
      await world.clock.sleep(600_000)
      if (!['swept', 'failed', 'expired', 'bounced'].includes(await status().catch(() => ''))) continue
      if ((await chain.balance(usdt, sdk.tronToHex(s.deposit_address))) < 3_000_000n) continue
      c.say('naciska „Zwróć USDT”')
      await sdk.requestTronRefund(p.api, s.id, 'usdt').catch((e: Error & { body?: string }) => c.say(`zwrot odrzucony: ${e.body ?? e.message}`))
    }
  })()
  c.mayCost += 8 + (Number(due) / 1e6) * 0.0095 + 0.05
  return Number(due) / 1e6
}

/**
 * A Tron payment to a chain behind Base has two sessions: the Tron one rules until it is swept, then the one on Base does.
 * What waits at its one-time Base address goes back to the payer's own key there.
 */
export function overBase(c: Case, world: World, p: Peltier, from: TronPayer, s: any, auth?: object): () => Promise<string> {
  c.track('payer', everywhere(p, 'adres płacącego na EVM', from.me.address))
  c.track('transit', everywhere(p, 'jednorazowy adres na Base', getAddress(s.routing.recipient.length === 42 ? s.routing.recipient : p.sdk.tronToHex(s.routing.recipient))))
  return async () => {
    const read = async (id: string, a?: object): Promise<string> => (await insist<any>(world, 'stan płatności', () => p.sdk.getSession(p.api, id, a))).status
    const own = await read(s.id)
    if (own !== 'swept') return own
    const next = await read(s.parent_id, auth)
    return next === 'pending' ? 'bridging' : next
  }
}

export const floorKeys = (c: Case) => {
  const key = c.rng.hex(32)
  return { key, floorSigner: privateKeyToAccount(key).address }
}

// ── stealth: the recipient's keys, and taking the money out ─────────────────
export function stealthKeys(c: Case) {
  // fixed by the case, so that a replay derives the same keys
  const spend = c.rng.hex(32)
  const view = c.rng.hex(32)
  const pub = (x: Hex): Hex => {
    const full = privateKeyToAccount(x).publicKey.slice(4)
    return `0x${BigInt(`0x${full.slice(64)}`) % 2n ? '03' : '02'}${full.slice(0, 64)}`
  }
  return { spendPrivkey: spend, viewPrivkey: view, meta: { spendPubkey: pub(spend), viewPubkey: pub(view) } }
}

/** Recover the one-time key from the announcement, then withdraw: USDC gaslessly, anything else by hand. */
export async function withdraw(c: Case, world: World, p: Peltier, keys: { spendPrivkey: Hex; viewPrivkey: Hex }, ephemeral: Hex, stealth: Address, to: Address, forwarder: Address): Promise<void> {
  const { sdk } = p
  const key = sdk.computeStealthKey(keys.spendPrivkey, keys.viewPrivkey, ephemeral)
  if (key.stealthAddress.toLowerCase() !== stealth.toLowerCase()) return c.fail('stealth', `Odbiorca wylicza z ogłoszenia adres ${key.stealthAddress}, a pieniądze poszły na ${stealth}`)
  const who = privateKeyToAccount(key.stealthPrivkey)
  for (const chain of p.dests) {
    const t = usdc(chain)
    for (let attempt = 0; ; attempt++) {
      const value = await chain.balance(t, who.address)
      if (value === 0n) break
      const nonce = c.rng.hex(32)
      const deadline = BigInt(now(world) + 3_600)
      const withdrawSig = await who.signTypedData({ domain: sdk.stealthForwarderDomain(chain.id, forwarder), types: sdk.STEALTH_WITHDRAW_TYPES, primaryType: 'Withdraw', message: { token: t.address, from: who.address, to, value, fee: 0n, nonce, deadline } } as never)
      const sig3009 = await who.signTypedData({ domain: sdk.usdcDomain(chain.id, t.address, 'USD Coin', '2'), types: sdk.RECEIVE_WITH_AUTHORIZATION_TYPES, primaryType: 'ReceiveWithAuthorization', message: { from: who.address, to: forwarder, value, validAfter: 0n, validBefore: deadline, nonce } } as never)
      try {
        await sdk.submitStealthWithdraw(p.api, { chainId: chain.id, from: who.address, to, value: String(value), fee: '0', nonce, deadline: Number(deadline), validAfter: 0, validBefore: Number(deadline), withdrawSig, sig3009 })
        c.say(`wypłaca ${Number(value) / 1e6} USDC z adresu stealth (${chain.name})`)
        break
      } catch (e) {
        if (attempt > 40) return c.fail('stealth', `Odbiorca nie może wypłacić ${Number(value) / 1e6} USDC z adresu stealth: ${(e as Error).message} ${(e as { body?: string }).body ?? ''}`)
        await world.clock.sleep(30_000)
      }
    }
    for (const h of await chain.holdings(who.address)) {
      if (h.amount > 0n && h.asset !== t) await chain.landed(await chain.pay(who, h.asset, to, h.amount)).catch((e) => c.say(`ręczna wypłata ${h.asset.symbol}: ${(e as Error).message}`))
    }
  }
}

/** The same for a payment into Tron: one signature with the one-time key, and Peltier's relay sends it for 3 USDT. */
export async function withdrawTron(c: Case, world: World, p: Peltier, keys: { spendPrivkey: Hex; viewPrivkey: Hex }, ephemeral: Hex, vault: string, to: string): Promise<void> {
  const { sdk } = p
  const { chain, usdt } = p.extra.tron
  const key = sdk.computeStealthKey(keys.spendPrivkey, keys.viewPrivkey, ephemeral)
  const mine = sdk.hexToTron(sdk.tronStealthVault(key.stealthAddress, 'live'))
  if (mine !== vault) return c.fail('stealth', `Odbiorca wylicza z ogłoszenia skrytkę ${mine}, a pieniądze poszły na ${vault}`)
  for (let attempt = 0; ; attempt++) {
    const value: bigint = await chain.balance(usdt, sdk.tronToHex(vault))
    if (value === 0n) return
    let why = 'przekaźnik nie ma energii'
    try {
      const r = await sdk.withdrawTronStealth(p.api, { mode: 'live', stealthKey: key.stealthPrivkey, to, value })
      if (r.txId) {
        c.say(`wypłaca ${Number(value) / 1e6} USDT ze skrytki stealth na Tronie`)
        why = 'wypłata nie weszła do bloku'
      }
    } catch (e) {
      why = `${(e as Error).message} ${(e as { body?: string }).body ?? ''}`
    }
    if (attempt > 40) return c.fail('stealth', `Odbiorca nie może wypłacić ${Number(value) / 1e6} USDT ze skrytki stealth na Tronie: ${why}`)
    await world.clock.sleep(90_000)
  }
}
