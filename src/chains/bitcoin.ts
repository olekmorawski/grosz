// A light Bitcoin mainnet in memory: coins, a queue of unconfirmed transactions, blocks about every ten minutes, fees,
// replacement and reorganisations, behind the part of the mempool.space / esplora HTTP API that payment products use.
// Ids, addresses, Taproot signatures, scripts and locktimes are the real ones; only segwit v1 (Taproot) can be spent.
import { createHash } from 'node:crypto'
import { schnorr, secp256k1 } from '@noble/curves/secp256k1'
import { ripemd160 } from '@noble/hashes/ripemd160'
import { bech32, bech32m } from '@scure/base'
import type { Account, Asset, Holding } from '../case.ts'
import type { GatewayRequest, Reply } from '../gateway.ts'
import type { Rng } from '../rng.ts'
import type { Part, World } from '../world.ts'

export interface TxIn {
  txid: string
  vout: number
  sequence: number
  witness: Buffer[]
}
export interface TxOut {
  value: bigint
  script: Buffer
}
export interface Tx {
  version: number
  inputs: TxIn[]
  outputs: TxOut[]
  locktime: number
}
interface Known {
  tx: Tx
  hex: string
  fee: bigint
  vsize: number
  /** Undefined while it waits in the queue. */
  height?: number
}
interface Block {
  hash: string
  height: number
  time: number
}
export interface Utxo {
  txid: string
  vout: number
  value: bigint
}

export const sha256 = (...parts: Uint8Array[]): Buffer => parts.reduce((h, p) => h.update(p), createHash('sha256')).digest()
export const hash160 = (b: Uint8Array): Buffer => Buffer.from(ripemd160(sha256(b)))
const tagged = (tag: string, ...parts: Uint8Array[]): Buffer => {
  const t = sha256(Buffer.from(tag))
  return sha256(t, t, ...parts)
}
const le = (n: number | bigint, bytes: 4 | 8): Buffer => {
  const b = Buffer.alloc(8)
  b.writeBigUInt64LE(BigInt.asUintN(64, BigInt(n)))
  return b.subarray(0, bytes)
}
const size = (n: number): Buffer => (n < 0xfd ? Buffer.from([n]) : Buffer.from([0xfd, n & 0xff, n >> 8]))
const bytes = (b: Uint8Array): Buffer => Buffer.concat([size(b.length), b])
const txidBytes = (txid: string): Buffer => Buffer.from(txid, 'hex').reverse()

export function encodeTx(t: Tx, witness = true): Buffer {
  const segwit = witness && t.inputs.some((i) => i.witness.length)
  return Buffer.concat([
    le(t.version, 4),
    ...(segwit ? [Buffer.from([0, 1])] : []),
    size(t.inputs.length),
    ...t.inputs.map((i) => Buffer.concat([txidBytes(i.txid), le(i.vout, 4), size(0), le(i.sequence, 4)])),
    size(t.outputs.length),
    ...t.outputs.map((o) => Buffer.concat([le(o.value, 8), bytes(o.script)])),
    ...(segwit ? t.inputs.map((i) => Buffer.concat([size(i.witness.length), ...i.witness.map(bytes)])) : []),
    le(t.locktime, 4),
  ])
}

export function decodeTx(raw: Buffer): Tx {
  let at = 0
  const take = (n: number): Buffer => {
    if (at + n > raw.length) throw new Error('TX decode failed')
    return raw.subarray(at, (at += n))
  }
  const num = (): number => {
    const n = take(1)[0]
    return n < 0xfd ? n : n === 0xfd ? take(2).readUInt16LE() : take(4).readUInt32LE()
  }
  const u32 = () => take(4).readUInt32LE()
  const version = u32()
  const segwit = raw[at] === 0
  if (segwit) take(2)
  const inputs: TxIn[] = Array.from({ length: num() }, () => {
    const txid = Buffer.from(take(32)).reverse().toString('hex')
    const vout = u32()
    if (num()) throw new Error('only segwit inputs are simulated')
    return { txid, vout, sequence: u32(), witness: [] }
  })
  const outputs = Array.from({ length: num() }, () => ({ value: take(8).readBigUInt64LE(), script: Buffer.from(take(num())) }))
  if (segwit) for (const i of inputs) i.witness = Array.from({ length: num() }, () => Buffer.from(take(num())))
  const locktime = u32()
  if (at !== raw.length) throw new Error('TX decode failed')
  return { version, inputs, outputs, locktime }
}

export const txid = (t: Tx): string => sha256(sha256(encodeTx(t, false))).reverse().toString('hex')

/** BIP-341 signature hash, SIGHASH_DEFAULT; `leaf` for a script-path spend. */
export function sighash(t: Tx, index: number, spent: TxOut[], leaf?: Buffer): Buffer {
  return tagged(
    'TapSighash',
    Buffer.from([0, 0]),
    le(t.version, 4),
    le(t.locktime, 4),
    sha256(...t.inputs.map((i) => Buffer.concat([txidBytes(i.txid), le(i.vout, 4)]))),
    sha256(...spent.map((o) => le(o.value, 8))),
    sha256(...spent.map((o) => bytes(o.script))),
    sha256(...t.inputs.map((i) => le(i.sequence, 4))),
    sha256(...t.outputs.map((o) => Buffer.concat([le(o.value, 8), bytes(o.script)]))),
    Buffer.from([leaf ? 2 : 0]),
    le(index, 4),
    ...(leaf ? [leaf, Buffer.from([0]), le(0xffffffff, 4)] : []),
  )
}

export const leafHash = (script: Buffer): Buffer => tagged('TapLeaf', Buffer.from([0xc0]), bytes(script))
const branch = (a: Buffer, b: Buffer): Buffer => tagged('TapBranch', ...[a, b].sort(Buffer.compare))

/** The output key of a Taproot output: the internal key tweaked with the root of its script tree. */
function tweak(internal: Buffer, root?: Buffer): { key: Buffer; parity: number } {
  const P = schnorr.utils.lift_x(BigInt(`0x${internal.toString('hex')}`))
  const t = BigInt(`0x${tagged('TapTweak', internal, ...(root ? [root] : [])).toString('hex')}`)
  const Q = P.add(secp256k1.ProjectivePoint.BASE.multiply(t))
  const c = Buffer.from(Q.toRawBytes(true))
  return { key: c.subarray(1), parity: c[0] & 1 }
}

const taproot = (key: Buffer): Buffer => Buffer.concat([Buffer.from([0x51, 32]), key])

/** A two-leaf Taproot output without a usable key path: its script and the control block of each leaf. */
export function scriptTree(internal: Buffer, a: Buffer, b: Buffer): { script: Buffer; control: [Buffer, Buffer] } {
  const [ha, hb] = [leafHash(a), leafHash(b)]
  const { key, parity } = tweak(internal, branch(ha, hb))
  const head = Buffer.concat([Buffer.from([0xc0 | parity]), internal])
  return { script: taproot(key), control: [Buffer.concat([head, hb]), Buffer.concat([head, ha])] }
}

export function toAddress(script: Buffer): string {
  if (script.length === 34 && script[0] === 0x51) return bech32m.encode('bc', [1, ...bech32m.toWords(script.subarray(2))])
  if ((script.length === 22 || script.length === 34) && script[0] === 0) return bech32.encode('bc', [0, ...bech32.toWords(script.subarray(2))])
  return ''
}

export function toScript(address: string): Buffer {
  const a = address.toLowerCase() as `bc1${string}`
  for (const codec of [bech32m, bech32]) {
    const d = codec.decodeUnsafe(a)
    if (!d || d.prefix !== 'bc') continue
    const version = d.words[0]
    if ((version === 0) !== (codec === bech32)) continue
    const program = codec.fromWords(d.words.slice(1))
    return Buffer.concat([Buffer.from([version ? 0x50 + version : 0, program.length]), program])
  }
  throw new Error(`invalid address ${address}`)
}

export interface Wallet {
  secret: Buffer
  address: string
  script: Buffer
}

/** A single-key Taproot wallet. */
export function wallet(secret: Uint8Array): Wallet {
  const s = Buffer.from(secret)
  const script = taproot(tweak(Buffer.from(schnorr.getPublicKey(s))).key)
  return { secret: s, script, address: toAddress(script) }
}

function walletSign(w: Wallet, message: Buffer): Buffer {
  const n = secp256k1.CURVE.n
  const internal = Buffer.from(schnorr.getPublicKey(w.secret))
  let d = BigInt(`0x${w.secret.toString('hex')}`)
  if (secp256k1.getPublicKey(w.secret, true)[0] === 3) d = n - d
  d = (d + BigInt(`0x${tagged('TapTweak', internal).toString('hex')}`)) % n
  return Buffer.from(schnorr.sign(message, d.toString(16).padStart(64, '0')))
}

/** Virtual size of a wallet's payment with `ins` coins and `outs` outputs, for choosing the exact fee. */
export const walletVsize = (ins: number, outs: number): number => Math.ceil(10.5 + 57.5 * ins + 43 * outs)

const scriptNumber = (b: Buffer): number => b.reduce((n, x, i) => n + x * 256 ** i, 0)

/** The opcodes a hash-time-locked contract needs. Throws when the spend is not allowed. */
function execute(script: Buffer, stack: Buffer[], sig: (signature: Buffer, key: Buffer) => boolean, t: Tx, sequence: number): void {
  const fail = (why: string): never => {
    throw new Error(`mandatory-script-verify-flag-failed (${why})`)
  }
  const pop = () => stack.pop() ?? fail('empty stack')
  const bool = (b: boolean) => stack.push(b ? Buffer.from([1]) : Buffer.alloc(0))
  for (let at = 0; at < script.length; ) {
    const op = script[at++]
    if (op <= 75) stack.push(script.subarray(at, (at += op)))
    else if (op >= 0x51 && op <= 0x60) stack.push(Buffer.from([op - 0x50]))
    else if (op === 0xac || op === 0xad) {
      const [key, signature] = [pop(), pop()]
      const good = sig(signature, key)
      if (op === 0xac) bool(good)
      else if (!good) fail('CHECKSIGVERIFY')
    } else if (op === 0x82) stack.push(Buffer.from(stack.at(-1)!.length ? [stack.at(-1)!.length] : []))
    else if (op === 0x87 || op === 0x88) {
      const equal = pop().equals(pop())
      if (op === 0x87) bool(equal)
      else if (!equal) fail('EQUALVERIFY')
    } else if (op === 0xa9) stack.push(hash160(pop()))
    else if (op === 0xb1) {
      const want = scriptNumber(stack.at(-1) ?? fail('empty stack'))
      if (want >= 5e8 !== t.locktime >= 5e8 || t.locktime < want || sequence === 0xffffffff) fail('Locktime requirement not satisfied')
    } else if (op === 0x75) pop()
    else fail(`opcode ${op} is not simulated`)
  }
  if (stack.length !== 1 || !stack[0].some((x) => x)) fail('script evaluated without success')
}

function verifyInput(t: Tx, index: number, spent: TxOut[]): void {
  const fail = (why: string): never => {
    throw new Error(`mandatory-script-verify-flag-failed (${why})`)
  }
  const script = spent[index].script
  if (script.length !== 34 || script[0] !== 0x51) fail('only Taproot spends are simulated')
  const output = script.subarray(2)
  const witness = t.inputs[index].witness.slice()
  if (witness.length > 1 && witness.at(-1)![0] === 0x50) witness.pop()
  const check = (signature: Buffer, key: Buffer, leaf?: Buffer) => signature.length === 64 && schnorr.verify(signature, sighash(t, index, spent, leaf), key)
  if (witness.length === 1) return void (check(witness[0], output) || fail('Invalid Schnorr signature'))
  const control = witness.pop() ?? fail('empty witness')
  const leafScript = witness.pop() ?? fail('empty witness')
  const leaf = leafHash(leafScript)
  let node = leaf
  for (let at = 33; at < control.length; at += 32) node = branch(node, control.subarray(at, at + 32))
  const want = tweak(control.subarray(1, 33), node)
  if (!want.key.equals(output) || want.parity !== (control[0] & 1) || (control[0] & 0xfe) !== 0xc0) fail('Witness program hash mismatch')
  execute(leafScript, witness, (s, k) => check(s, k, leaf), t, t.inputs[index].sequence)
}

export interface BitcoinOptions {
  host?: string
  /** What one bitcoin is worth. */
  usd?: number
  blockMs?: number
}

const COINBASE = '0'.repeat(64)

export class BitcoinChain implements Part {
  readonly name = 'sieć Bitcoin'
  readonly asset: Asset
  /** Give this one to the product: the esplora API through the gateway. */
  readonly url: string
  private readonly world: World
  private readonly blockMs: number
  private readonly rng: Rng
  private readonly txs = new Map<string, Known>()
  /** `txid:vout` → the transaction that spends it. */
  private readonly spent = new Map<string, string>()
  private readonly blocks: Block[] = []
  private nextBlock: number
  private stalled = 0
  private congested = 0
  private rate = 4
  private gifts = 0

  private constructor(world: World, o: BitcoinOptions) {
    this.world = world
    this.blockMs = o.blockMs ?? 600_000
    this.rng = world.rng.fork('bitcoin')
    this.asset = { symbol: 'BTC', chain: 'Bitcoin', decimals: 8, usd: o.usd ?? 100_000 }
    const host = o.host ?? 'mempool.space'
    world.gateway.route(host, (q) => this.api(q))
    this.url = `${world.gateway.url(host)}/api`
    const now = Math.floor(world.clock.now() / 1000)
    for (let n = 12; n > 0; n--) this.addBlock(now - n * 600)
    this.nextBlock = world.clock.now() + this.spacing()
  }

  static start(world: World, o: BitcoinOptions = {}): BitcoinChain {
    const chain = new BitcoinChain(world, o)
    world.clock.onTick((now) => {
      if (!chain.stalled && now >= chain.nextBlock) chain.mine()
    })
    return world.add(chain)
  }

  stop(): void {}

  // ── blocks ───────────────────────────────────────────────────────────────────

  private spacing(): number {
    return Math.min(6, Math.max(0.1, -Math.log(1 - this.rng.next()))) * this.blockMs
  }

  private addBlock(time: number): Block {
    const height = this.blocks.length ? this.blocks.at(-1)!.height + 1 : 900_000
    const hash = sha256(Buffer.from(`${height}:${time}:${this.rng.next()}`)).toString('hex')
    const block = { hash, height, time: Math.max(time, this.mtp() + 1) }
    this.blocks.push(block)
    return block
  }

  get height(): number {
    return this.blocks.at(-1)!.height
  }

  /** Median time of the last eleven blocks: what timelocks are measured against (BIP-113). */
  mtp(): number {
    const times = this.blocks.slice(-11).map((b) => b.time).sort((a, b) => a - b)
    return times.length ? times[Math.floor(times.length / 2)] : 0
  }

  /** The lowest fee rate (sat/vB) that gets into the next block. */
  floor(): number {
    return this.congested || this.rate
  }

  /** Mines a block now; what pays less than the floor, or waits for such a parent, stays in the queue. */
  mine(): void {
    this.nextBlock = this.world.clock.now() + this.spacing()
    const block = this.addBlock(Math.floor(this.world.clock.now() / 1000))
    for (const k of this.txs.values()) {
      if (k.height !== undefined || Number(k.fee) / k.vsize < this.floor()) continue
      if (k.tx.inputs.every((i) => this.txs.get(i.txid)!.height !== undefined)) k.height = block.height
    }
    this.rate = Math.min(8, Math.max(2, this.rate + this.rng.int(-1, 1)))
  }

  /** The last blocks vanish; their transactions wait in the queue and get into a later block. */
  reorg(depth: number): void {
    this.blocks.splice(-depth)
    for (const k of this.txs.values()) {
      if (k.height === undefined || k.height <= this.height) continue
      // gifts stay: they are the simulator's, not a payment somebody made
      k.height = k.tx.inputs[0].txid === COINBASE ? this.height : undefined
    }
    this.nextBlock = this.world.clock.now() + this.spacing() / 3
  }

  /** Fees jump to `rate` sat/vB for a while. */
  async congest(rate: number, ms: number): Promise<void> {
    this.congested = rate
    await this.world.clock.sleep(ms)
    this.congested = 0
  }

  readonly troubles: Part['troubles'] = [
    {
      text: 'sieć zapchana, tanie transakcje czekają',
      begin: () => {
        this.congested = 40
        return () => void (this.congested = 0)
      },
    },
    {
      text: 'długo nie ma nowego bloku',
      begin: () => {
        this.stalled++
        return () => void this.stalled--
      },
    },
    { text: 'cofnięcie ostatnich bloków', begin: () => (this.reorg(1 + this.rng.int(0, 1)), () => {}) },
    {
      text: 'niepotwierdzone transakcje wypadają z kolejki, portfele wysyłają je ponownie później',
      begin: () => {
        const lost = [...this.txs].filter(([, k]) => k.height === undefined)
        for (const [id] of [...lost].reverse()) this.drop(id)
        return () => {
          for (const [, k] of lost) {
            try {
              this.broadcast(k.hex)
            } catch {
              // replaced or spent meanwhile
            }
          }
        }
      },
    },
  ]

  // ── transactions ─────────────────────────────────────────────────────────────

  private drop(id: string): void {
    const k = this.txs.get(id)
    if (!k) return
    k.tx.outputs.forEach((_, n) => {
      const child = this.spent.get(`${id}:${n}`)
      if (child) this.drop(child)
    })
    for (const i of k.tx.inputs) this.spent.delete(`${i.txid}:${i.vout}`)
    this.txs.delete(id)
  }

  /** Takes a signed transaction into the queue, or throws what a node would answer. */
  broadcast(hex: string): string {
    const t = decodeTx(Buffer.from(hex, 'hex'))
    const id = txid(t)
    if (this.txs.has(id)) return id
    if (!t.inputs.length || !t.outputs.length) throw new Error('bad-txns-vin-empty')
    if (new Set(t.inputs.map((i) => `${i.txid}:${i.vout}`)).size !== t.inputs.length) throw new Error('bad-txns-inputs-duplicate')
    const spent = t.inputs.map((i) => this.txs.get(i.txid)?.tx.outputs[i.vout])
    if (spent.some((o) => !o)) throw new Error('bad-txns-inputs-missingorspent')
    const conflicts = new Set(t.inputs.flatMap((i) => this.spent.get(`${i.txid}:${i.vout}`) ?? []))
    if ([...conflicts].some((c) => this.txs.get(c)!.height !== undefined)) throw new Error('bad-txns-inputs-missingorspent')
    const final = !t.locktime || t.inputs.every((i) => i.sequence === 0xffffffff) || t.locktime < (t.locktime >= 5e8 ? this.mtp() : this.height + 1)
    if (!final) throw new Error('non-final')
    const fee = spent.reduce((n, o) => n + o!.value, 0n) - t.outputs.reduce((n, o) => n + o.value, 0n)
    if (fee < 0n) throw new Error('bad-txns-in-belowout')
    if (t.outputs.some((o) => o.value < 330n)) throw new Error('dust')
    const total = encodeTx(t).length
    const vsize = Math.ceil((encodeTx(t, false).length * 3 + total) / 4)
    if (fee < BigInt(vsize)) throw new Error('min relay fee not met')
    for (let i = 0; i < t.inputs.length; i++) verifyInput(t, i, spent as TxOut[])
    const replaced = [...conflicts].reduce((n, c) => n + this.txs.get(c)!.fee, 0n)
    if (conflicts.size && fee < replaced + BigInt(vsize)) throw new Error('insufficient fee, rejecting replacement')
    for (const c of conflicts) this.drop(c)
    this.txs.set(id, { tx: t, hex, fee, vsize })
    for (const i of t.inputs) this.spent.set(`${i.txid}:${i.vout}`, id)
    return id
  }

  /** New coins for someone, confirmed at once. */
  give(address: string, sats: bigint): string {
    const t: Tx = { version: 2, locktime: ++this.gifts, inputs: [{ txid: COINBASE, vout: 0xffffffff, sequence: 0xffffffff, witness: [] }], outputs: [{ value: sats, script: toScript(address) }] }
    const id = txid(t)
    this.txs.set(id, { tx: t, hex: encodeTx(t).toString('hex'), fee: 0n, vsize: 100, height: this.height })
    return id
  }

  /** A payment from a wallet; `from` picks other coins than the unspent ones (to replace a waiting payment). */
  pay(w: Wallet, to: string, sats: bigint, feeRate = this.floor() + 2, from?: Utxo[]): string {
    const coins: Utxo[] = []
    let have = 0n
    let fee = 0n
    for (const u of from ?? this.utxos(w.address)) {
      coins.push(u)
      have += u.value
      fee = BigInt(Math.ceil(walletVsize(coins.length, 1) * feeRate))
      if (have >= sats + fee) break
    }
    if (have < sats + fee) throw new Error(`portfel ${w.address} ma za mało: ${have} sat na ${sats} + opłatę ${fee}`)
    const outputs = [{ value: sats, script: toScript(to) }]
    const change = have - sats - BigInt(Math.ceil(walletVsize(coins.length, 2) * feeRate))
    if (change >= 330n) outputs.push({ value: change, script: w.script })
    const t: Tx = { version: 2, locktime: 0, inputs: coins.map((u) => ({ txid: u.txid, vout: u.vout, sequence: 0xfffffffd, witness: [] })), outputs }
    const spent = coins.map((u) => ({ value: u.value, script: w.script }))
    for (const [i, input] of t.inputs.entries()) input.witness = [walletSign(w, sighash(t, i, spent))]
    return this.broadcast(encodeTx(t).toString('hex'))
  }

  get(id: string): { tx: Tx; height?: number; fee: bigint } | undefined {
    return this.txs.get(id)
  }

  confirmations(id: string): number {
    const h = this.txs.get(id)?.height
    return h === undefined ? 0 : this.height - h + 1
  }

  /** Waits in simulated time until a transaction is in a block; false when it is gone from the queue or too late. */
  async landed(id: string, ms = 86_400_000): Promise<boolean> {
    const until = this.world.clock.now() + ms
    while (!this.confirmations(id)) {
      if (this.world.clock.now() > until) return false
      await this.world.clock.sleep(30_000)
    }
    return true
  }

  /** Unspent outputs of an address, the queue included: what an explorer shows. */
  utxos(address: string): (Utxo & { height?: number })[] {
    const out: (Utxo & { height?: number })[] = []
    for (const [id, k] of this.txs)
      k.tx.outputs.forEach((o, vout) => {
        if (toAddress(o.script) === address && !this.spent.has(`${id}:${vout}`)) out.push({ txid: id, vout, value: o.value, height: k.height })
      })
    return out
  }

  /** Every output ever paid to an address, oldest first. */
  received(address: string): (Utxo & { height?: number; spentBy?: string })[] {
    const out: (Utxo & { height?: number; spentBy?: string })[] = []
    for (const [id, k] of this.txs)
      k.tx.outputs.forEach((o, vout) => {
        if (toAddress(o.script) === address) out.push({ txid: id, vout, value: o.value, height: k.height, spentBy: this.spent.get(`${id}:${vout}`) })
      })
    return out
  }

  holdings(address: string): Holding[] {
    return [{ asset: this.asset, amount: this.utxos(address).reduce((n, u) => n + u.value, 0n) }]
  }

  account(label: string, address: string): Account {
    return { label: `${label} ${address} (Bitcoin)`, read: async () => this.holdings(address) }
  }

  // ── esplora / mempool.space ──────────────────────────────────────────────────

  private api(q: GatewayRequest): Reply {
    const path = new URL(q.path, 'http://x').pathname.replace(/^\/api/, '')
    const text = (body: string, status = 200): Reply => ({ status, headers: { 'content-type': 'text/plain' }, body })
    const status = (height?: number) =>
      height === undefined ? { confirmed: false } : { confirmed: true, block_height: height, block_hash: this.block(height)?.hash, block_time: this.block(height)?.time }
    const view = (id: string) => {
      const k = this.txs.get(id)!
      return {
        txid: id, version: k.tx.version, locktime: k.tx.locktime, size: k.hex.length / 2, weight: k.vsize * 4, fee: Number(k.fee), status: status(k.height),
        vin: k.tx.inputs.map((i) => ({ txid: i.txid, vout: i.vout, sequence: i.sequence, is_coinbase: i.txid === COINBASE, witness: i.witness.map((w) => w.toString('hex')) })),
        vout: k.tx.outputs.map((o) => ({ scriptpubkey: o.script.toString('hex'), scriptpubkey_address: toAddress(o.script), value: Number(o.value) })),
      }
    }
    if (q.method === 'POST' && path === '/tx') {
      try {
        return text(this.broadcast(q.body.trim()))
      } catch (e) {
        return text(`sendrawtransaction RPC error: {"code":-26,"message":"${(e as Error).message}"}`, 400)
      }
    }
    let m: RegExpExecArray | null
    if (path === '/blocks/tip/hash') return text(this.blocks.at(-1)!.hash)
    if (path === '/blocks/tip/height') return text(String(this.height))
    if (path === '/v1/fees/recommended') {
      const f = this.floor()
      return { body: { fastestFee: f + 4, halfHourFee: f + 2, hourFee: f + 1, economyFee: f, minimumFee: 1 } }
    }
    if ((m = /^\/block\/([0-9a-f]{64})$/.exec(path))) {
      const i = this.blocks.findIndex((b) => b.hash === m![1])
      if (i < 0) return text('Block not found', 404)
      const times = this.blocks.slice(Math.max(0, i - 10), i + 1).map((b) => b.time).sort((a, b) => a - b)
      return { body: { id: this.blocks[i].hash, height: this.blocks[i].height, timestamp: this.blocks[i].time, mediantime: times[Math.floor(times.length / 2)] } }
    }
    if ((m = /^\/address\/([a-z0-9]+)\/utxo$/i.exec(path))) return { body: this.utxos(m[1]).map((u) => ({ txid: u.txid, vout: u.vout, value: Number(u.value), status: status(u.height) })) }
    if ((m = /^\/address\/([a-z0-9]+)\/txs$/i.exec(path))) {
      const ids = new Set(this.received(m[1]).flatMap((o) => [o.txid, ...(o.spentBy ? [o.spentBy] : [])]))
      return { body: [...ids].reverse().map(view) }
    }
    if ((m = /^\/tx\/([0-9a-f]{64})(?:\/(status|hex|outspend\/(\d+)))?$/.exec(path))) {
      const k = this.txs.get(m[1])
      if (!k) return text('Transaction not found', 404)
      if (m[2] === 'status') return { body: status(k.height) }
      if (m[2] === 'hex') return text(k.hex)
      if (m[2]) {
        const by = this.spent.get(`${m[1]}:${m[3]}`)
        if (!by) return { body: { spent: false } }
        const child = this.txs.get(by)!
        return { body: { spent: true, txid: by, vin: child.tx.inputs.findIndex((i) => i.txid === m![1] && i.vout === Number(m![3])), status: status(child.height) } }
      }
      return { body: view(m[1]) }
    }
    return text(`grosz: ${path} is not simulated`, 404)
  }

  private block(height: number): Block | undefined {
    return this.blocks[height - this.blocks[0].height]
  }
}
