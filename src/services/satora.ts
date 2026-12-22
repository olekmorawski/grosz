// A BTC ↔ USDC atomic swap provider: its REST API, its hub side on an EVM chain (locks wrapped bitcoin in the HTLC for
// the customer's claim key), its claim of the bitcoin once the preimage is on chain, and human ways of being late.
import { ripemd160 } from '@noble/hashes/ripemd160'
import { schnorr, secp256k1 } from '@noble/curves/secp256k1'
import { type Address, type Hex, erc20Abi, isAddressEqual, parseEventLogs, toHex, maxUint256 } from 'viem'
import { type BitcoinChain, type Tx, encodeTx, leafHash, scriptTree, sha256, sighash, toAddress, toScript, txid, wallet } from '../chains/bitcoin.ts'
import type { EvmChain } from '../chains/evm.ts'
import * as sim from '../chains/htlc-contracts.gen.ts'
import type { GatewayRequest, Reply } from '../gateway.ts'
import type { Rng } from '../rng.ts'
import type { Part, World } from '../world.ts'

/** How the provider behaves towards one swap; everything left out is a normal day. */
export interface Mood {
  /** Refuses to open the swap. */
  refuse?: boolean
  /** Takes the bitcoin and never locks: says so after a while, or says nothing. */
  never?: 'says' | 'silent'
  /** From confirmed bitcoin to the lock. */
  lockAfterMs?: number
  /** Locks this long before the EVM timelock instead. */
  lockBeforeEndMs?: number
  /** From the preimage appearing to the bitcoin claim. */
  claimAfterMs?: number
}
export interface Hub {
  htlc: Address
  coordinator: Address
  /** The wrapped bitcoin that gets locked; the chain must know it as a token. */
  token: Address
  decimals: number
  version: number
}
export interface SatoraOptions {
  btc: BitcoinChain
  hubs: Map<EvmChain, Hub>
  host?: string
  minSats?: number
  maxSats?: number
  feeShare?: number
  networkFeeSats?: number
  /** Seconds from a swap's creation to its EVM timelock. */
  evmWindow?: number
  /** Seconds between the EVM and the Bitcoin timelock. */
  btcGap?: number
}
export interface Swap {
  id: string
  chain: EvmChain
  hub: Hub
  created: number
  hashLock: Hex
  claimAddress: Address
  refundPk: Buffer
  serverKey: Buffer
  sats: bigint
  locked: bigint
  evmTimelock: number
  btcTimelock: number
  address: string
  claimScript: Buffer
  control: Buffer
  status: string
  mood: Mood
  fund?: string
  lockTx?: Hex
  preimage?: Buffer
  btcClaim?: string
}

const NUMS = Buffer.from('50929b74c1a04954b78b4b6035e97a5e078a5a0f28ec96d547bfee9ace803ac0', 'hex')
const hex = (s: string) => Buffer.from(s.replace(/^0x/, ''), 'hex')
/** Seconds a customer has before the provider drops an unpaid swap; a payment after that is "too late". */
const FUNDING_SECS = 3_600

/** A number in a script, minimally encoded. */
function scriptNumber(n: number): Buffer {
  const b: number[] = []
  for (let x = n; x > 0; x = Math.floor(x / 256)) b.push(x % 256)
  if (b.at(-1)! & 0x80) b.push(0)
  return Buffer.from([b.length, ...b])
}

export class Satora implements Part {
  readonly name = 'dostawca wymiany Satora'
  readonly swaps = new Map<string, Swap>()
  private readonly world: World
  private readonly o: Required<SatoraOptions>
  private readonly rng: Rng
  private readonly moods = new Map<string, Mood>()
  private readonly treasury: string
  private paused = 0
  private lazy = 0
  private stopped = false

  private constructor(world: World, o: SatoraOptions) {
    this.world = world
    this.o = { host: 'api.satora.io', minSats: 20_000, maxSats: 20_000_000, feeShare: 0.005, networkFeeSats: 0, evmWindow: 43_200, btcGap: 43_200, ...o }
    this.rng = world.rng.fork('satora')
    this.treasury = wallet(hex(this.rng.hex(32))).address
  }

  static start(world: World, o: SatoraOptions): Satora {
    const s = new Satora(world, o)
    world.gateway.route(s.o.host, (q) => s.api(q))
    for (const [chain, hub] of s.o.hubs) {
      chain.onLog((log) => {
        if (!isAddressEqual(log.address, hub.htlc)) return
        for (const e of parseEventLogs({ abi: sim.SimHtlc.abi, eventName: 'SwapRedeemed', logs: [log as never] })) {
          for (const swap of s.swaps.values()) if (swap.hashLock === e.args.preimageHash && swap.chain === chain) swap.preimage ??= hex(e.args.preimage)
        }
      })
    }
    return world.add(s)
  }

  /** Decides how the swap with this hash lock will go; call it before the swap is created. */
  expect(hashLock: Hex | string, mood: Mood): void {
    this.moods.set(`0x${String(hashLock).replace(/^0x/, '')}`.toLowerCase(), mood)
  }

  readonly troubles: Part['troubles'] = [
    { text: 'nie przyjmuje nowych zamian', begin: () => (this.paused++, () => void this.paused--) },
    { text: 'nie blokuje pieniędzy przez jakiś czas', begin: () => (this.lazy++, () => void this.lazy--) },
  ]

  stop(): void {
    this.stopped = true
  }

  private create(b: any): Reply {
    const hashLock = String(b.hash_lock).toLowerCase() as Hex
    const mood = this.moods.get(hashLock) ?? {}
    const found = [...this.o.hubs].find(([c]) => c.id === Number(b.evm_chain_id))
    const sats = BigInt(b.amount_in ?? 0)
    const refuse = (error: string): Reply => ({ status: 400, body: { error } })
    if (mood.refuse) return refuse('no liquidity for this amount right now')
    if (this.paused) return { status: 503, body: { error: 'swaps are paused' } }
    if (!found) return refuse('unsupported chain')
    if (sats < this.o.minSats || sats > this.o.maxSats) return refuse('amount out of range')
    if (b.btc_htlc_script_version !== 1 || !/^[0-9a-f]{66}$/i.test(b.refund_pk) || !/^0x[0-9a-f]{64}$/.test(hashLock)) return refuse('bad request')
    if ([...this.swaps.values()].some((s) => s.hashLock === hashLock)) return refuse('hash lock already used')
    const [chain, hub] = found
    const r = this.rng.fork(hashLock)
    const id = `${r.hex(4)}-${r.hex(2)}-4${r.hex(2).slice(3)}-8${r.hex(2).slice(3)}-${r.hex(6)}`.replaceAll('0x', '')
    const created = Math.floor(this.world.clock.now() / 1000)
    const lockedSats = (sats * BigInt(Math.round((1 - this.o.feeShare) * 1e6))) / 1_000_000n - BigInt(this.o.networkFeeSats)
    const serverKey = hex(r.hex(32))
    const refundPk = hex(b.refund_pk)
    const evmTimelock = created + this.o.evmWindow
    const btcTimelock = evmTimelock + this.o.btcGap
    const serverX = Buffer.from(schnorr.getPublicKey(serverKey))
    const hash = Buffer.from(ripemd160(hex(hashLock)))
    const claimScript = Buffer.concat([Buffer.from([32]), serverX, Buffer.from([0xad, 0x82, 0x01, 32, 0x88, 0xa9, 20]), hash, Buffer.from([0x87])])
    const refundScript = Buffer.concat([scriptNumber(btcTimelock), Buffer.from([0xb1, 0x75, 32]), refundPk.subarray(1), Buffer.from([0xac])])
    const tree = scriptTree(NUMS, claimScript, refundScript)
    const swap: Swap = {
      id, chain, hub, created, hashLock, refundPk, serverKey, sats, evmTimelock, btcTimelock, claimScript, mood,
      claimAddress: b.claiming_address, locked: lockedSats * 10n ** BigInt(hub.decimals - 8), address: toAddress(tree.script), control: tree.control[0], status: 'pending',
    }
    this.swaps.set(id, swap)
    void this.carry(swap, r).catch((e) => {
      if (!this.stopped) this.world.fail('symulator', `Dostawca wymiany nie dokończył zamiany ${id}: ${(e as Error).message}`)
    })
    return { body: this.view(swap) }
  }

  /** One swap from the first payment to the last coin. */
  private async carry(s: Swap, r: Rng): Promise<void> {
    const { btc } = this.o
    const clock = this.world.clock
    const faucet = s.chain.faucet.address
    const lockArgs = [s.hashLock, s.locked, s.hub.token, s.claimAddress, BigInt(s.evmTimelock)] as const
    let lockAt: number | undefined
    let refunded = false
    const delay = s.mood.lockAfterMs ?? r.amount(20_000, 900_000)
    const claimDelay = s.mood.claimAfterMs ?? r.amount(10_000, 600_000)
    let claimAt: number | undefined
    let tooLate = false
    let invalid = false
    while (!this.stopped) {
      await clock.sleep(20_000)
      if (this.stopped) return
      const now = Math.floor(clock.now() / 1000)
      const paid = btc.received(s.address)
      // the first payment decides; the provider never touches another one
      const fund = paid.find((o) => o.txid === s.fund) ?? paid[0]
      if (fund && s.fund !== fund.txid) {
        s.fund = fund.txid
        tooLate = now > s.created + FUNDING_SECS
        invalid = fund.value !== s.sats
      }
      if (!fund) s.fund = undefined
      const spent = fund?.spentBy
      const lockRedeemed = !!s.preimage
      const lockLive = s.lockTx && !lockRedeemed && !refunded

      if (spent && spent !== s.btcClaim) {
        // the customer took it back
        s.status = refunded ? 'clientrefundedserverrefunded' : s.lockTx && !lockRedeemed ? 'clientrefundedserverfunded' : lockRedeemed ? 'clientredeemedandclientrefunded' : 'clientrefunded'
      } else if (lockRedeemed) {
        claimAt ??= clock.now() + claimDelay
        s.status = s.btcClaim ? 'serverredeemed' : 'clientredeemed'
        if (!s.btcClaim && fund && !spent && clock.now() >= claimAt && (s.fund && btc.confirmations(s.fund) > 0)) s.btcClaim = this.claim(s, fund)
      } else if (!fund) {
        s.status = now > s.created + FUNDING_SECS ? 'expired' : 'pending'
      } else if (tooLate) {
        s.status = 'clientfundedtoolate'
      } else if (invalid) {
        s.status = 'clientinvalidfunded'
      } else if (!btc.confirmations(fund.txid)) {
        s.status = s.lockTx ? s.status : 'clientfundingseen'
      } else if (!s.lockTx) {
        s.status = s.status === 'serverwontfund' ? s.status : 'clientfunded'
        lockAt ??= s.mood.lockBeforeEndMs !== undefined ? s.evmTimelock * 1000 - s.mood.lockBeforeEndMs : clock.now() + delay
        // confirmed too late to be worth locking
        if (s.mood.never === 'says' || (!s.mood.never && s.mood.lockBeforeEndMs === undefined && s.evmTimelock - now < 3 * 3600)) {
          if (clock.now() >= lockAt) s.status = 'serverwontfund'
        } else if (!s.mood.never && !this.lazy && clock.now() >= lockAt && s.evmTimelock - now > 300) {
          await s.chain.give(s.chain.tokens.find((t) => isAddressEqual(t.address, s.hub.token))!, faucet, s.locked)
          await s.chain.landed(await s.chain.invoke(s.hub.token, erc20Abi, 'approve', [s.hub.htlc, maxUint256])) // swaps share the wallet: an exact allowance would be overwritten by the next one
          s.lockTx = await s.chain.invoke(s.hub.htlc, sim.SimHtlc.abi, 'create', [...lockArgs])
          await s.chain.landed(s.lockTx)
          s.status = 'serverfunded'
        }
      }

      // its own money back the moment the lock allows it
      if (lockLive && now >= s.evmTimelock + 5) {
        const hash = await s.chain.invoke(s.hub.htlc, sim.SimHtlc.abi, 'refund', [...lockArgs])
        // a claim may have landed in the same block
        refunded = await s.chain.landed(hash).then(() => true, () => false)
        if (refunded && s.status === 'serverfunded') s.status = 'clientfundedserverrefunded'
      }
    }
  }

  /** Spends the funding output with the preimage and the provider's key. */
  private claim(s: Swap, fund: { txid: string; vout: number; value: bigint }): string | undefined {
    const script = toScript(s.address)
    const fee = BigInt(160 * (this.o.btc.floor() + 2))
    const t: Tx = { version: 2, locktime: 0, inputs: [{ txid: fund.txid, vout: fund.vout, sequence: 0xfffffffd, witness: [] }], outputs: [{ value: fund.value - fee, script: toScript(this.treasury) }] }
    const sig = Buffer.from(schnorr.sign(sighash(t, 0, [{ value: fund.value, script }], leafHash(s.claimScript)), s.serverKey))
    t.inputs[0].witness = [s.preimage!, sig, s.claimScript, s.control]
    const raw = encodeTx(t).toString('hex')
    this.o.btc.broadcast(raw)
    return txid(t)
  }

  private view(s: Swap): object {
    const token = (name: string, symbol: string, chain: string, decimals: number, id: string) => ({ token_id: id, symbol, chain, name, decimals })
    return {
      id: s.id,
      created_at: new Date(s.created * 1000).toISOString(),
      btc_hash_lock: Buffer.from(ripemd160(hex(s.hashLock))).toString('hex'),
      btc_htlc_address: s.address,
      btc_server_pk: toHex(secp256k1.getPublicKey(s.serverKey, true)).slice(2),
      chain: s.chain.name,
      client_evm_address: s.claimAddress,
      evm_coordinator_address: s.hub.coordinator,
      evm_expected_sats: String(s.locked),
      evm_hash_lock: s.hashLock,
      evm_htlc_address: s.hub.htlc,
      network: 'bitcoin',
      server_evm_address: s.chain.faucet.address,
      source_amount: String(s.sats),
      target_amount: String(s.sats),
      wbtc_address: s.hub.token,
      btc_htlc_script_version: 1,
      btc_refund_locktime: s.btcTimelock,
      evm_chain_id: s.chain.id,
      evm_htlc_version: s.hub.version,
      evm_refund_locktime: s.evmTimelock,
      fee_sats: Number(s.sats - s.locked / 10n ** BigInt(s.hub.decimals - 8)),
      evm_htlc_kind: 'erc20',
      status: s.status,
      source_token: token('Bitcoin', 'BTC', 'Bitcoin', 8, 'btc'),
      target_token: token('USD Coin', 'USDC', s.chain.name, 6, 'usdc'),
      btc_fund_txid: s.fund ?? null,
      evm_fund_txid: s.lockTx ?? null,
      evm_claim_txid: null,
    }
  }

  private api(q: GatewayRequest): Reply {
    const path = new URL(q.path, 'http://x').pathname
    if (path === '/status') {
      return { status: this.paused ? 503 : 200, body: { healthy: true, services: { bitcoin: { healthy: true }, arbitrum: { healthy: true } }, swaps_paused: this.paused > 0 } }
    }
    if (path === '/swap-pairs') {
      const pairs = [...this.o.hubs.keys()].map((c) => ({
        source: 'Bitcoin', target: String(c.id), min_sats: this.o.minSats, max_sats: this.o.maxSats, fee_percentage: this.o.feeShare, network_fee_sats: this.o.networkFeeSats,
      }))
      return { body: { pairs } }
    }
    if (path === '/swap/bitcoin/evm' && q.method === 'POST') return this.create(q.json())
    const m = /^\/swap\/([A-Za-z0-9-]+)$/.exec(path)
    const s = m && this.swaps.get(m[1])
    return s ? { body: this.view(s) } : { status: 404, body: { error: 'swap not found' } }
  }
}
