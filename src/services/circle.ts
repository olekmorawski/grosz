import { type Address, type Hex, concat, hexToBigInt, isAddressEqual, keccak256, numberToHex, pad, parseEventLogs, size, slice } from 'viem'
import { type EvmChain, type Token, sim } from '../chains/evm.ts'
import type { GatewayRequest, Reply } from '../gateway.ts'
import type { Rng } from '../rng.ts'
import type { Part, World } from '../world.ts'

export interface CircleSide {
  domain: number
  /**
   * Burns made on this chain since the last look. A burn that is not `final` yet has to be returned by every later look
   * until it is returned as final (then never again); one that stops showing up was reorganised away and is dropped.
   */
  burns(): Promise<Burn[]>
  /** Mints for a finished message when somebody has to deliver it for the customer (forwarding). Returns the mint tx. */
  deliver?(message: Hex, attestation: Hex): Promise<void | string>
  /** This chain's TokenMessenger as bytes32: written as the recipient of messages that come here. */
  recipient?: Hex
  /** Block height, for attestations that expire. */
  height?(): Promise<bigint>
}
export interface Burn {
  tx: string
  /** CCTP v2: 148-byte header + burn body; nonce, executed finality, executed fee and expiration are still zero. */
  message: Hex
  /** ready to attest: buried deep enough for its finality threshold */
  final: boolean
}

export interface CircleOptions {
  sides: CircleSide[]
  hosts?: string[]
  /** Share of fast burns that find the fast allowance used up and wait for full finality. */
  standard?: number
  /** Share of attestations that take 20–90 minutes longer. */
  slow?: number
  /** Share of fast attestations that expire a few destination blocks after they are made. */
  expiring?: number
}

interface Message {
  side: CircleSide
  tx: string
  raw: Hex
  seen: number
  final: boolean
  readyAt: number
  nonce: Hex
  fast: boolean
  fee: bigint
  delayReason?: string
  attested?: { message: Hex; attestation: Hex; expires: bigint }
  forwardState?: 'PENDING' | 'CONFIRMED' | 'FAILED'
  forwardTxHash?: string
}

/** bps of the amount, as Iris quotes it. */
const fastBps = (source: number) => (source === 0 ? 1 : 1.3)
/** USDC units Circle charges for minting on the destination; Ethereum's gas is dearer. */
const forwardFee = (dest: number) => (dest === 0 ? { low: 1_000_000, med: 1_250_000, high: 1_500_000 } : { low: 150_000, med: 200_000, high: 300_000 })
const fastFee = (source: number, amount: bigint) => (amount * BigInt(Math.round(fastBps(source) * 100)) + 999_999n) / 1_000_000n
const FORWARD = '0x636374702d666f7277617264' // "cctp-forward"

const u32 = (m: Hex, at: number) => Number(hexToBigInt(slice(m, at, at + 4)))
const u256 = (m: Hex, at: number) => hexToBigInt(slice(m, at, at + 32))
const put = (m: Hex, at: number, v: Hex): Hex => `0x${m.slice(2, 2 + at * 2)}${v.slice(2)}${m.slice(2 + at * 2 + v.length - 2)}`
const id = (tx: string) => (tx.startsWith('0x') ? tx.toLowerCase() : tx) // Solana signatures are case-sensitive

/** Circle CCTP v2: watches the burns of every side, attests them after a while, answers the Iris API and forwards mints. */
export class Circle implements Part {
  readonly name = 'Circle'
  private readonly world: World
  private readonly o: CircleOptions
  private readonly rng: Rng
  private readonly sides = new Map<number, CircleSide>()
  private readonly messages = new Map<string, Message>()
  private silent = 0
  private exhausted = 0
  private stopped = false

  private constructor(world: World, o: CircleOptions) {
    this.world = world
    this.o = o
    this.rng = world.rng.fork('circle')
  }

  static create(world: World, o: CircleOptions): Circle {
    const c = new Circle(world, o)
    for (const s of o.sides) c.add(s)
    for (const h of o.hosts ?? ['iris-api.circle.com', 'iris-api-sandbox.circle.com']) world.gateway.route(h, (q) => c.api(q))
    void c.run()
    return world.add(c)
  }

  static async start(world: World, o: CircleOptions): Promise<Circle> {
    return Circle.create(world, o)
  }

  add(side: CircleSide): void {
    this.sides.set(side.domain, side)
  }

  readonly troubles: Part['troubles'] = [
    {
      text: 'poświadczenia nie przychodzą',
      begin: () => {
        this.silent++
        return () => void this.silent--
      },
    },
    {
      text: 'wyczerpany limit szybkich przelewów',
      begin: () => {
        this.exhausted++
        return () => void this.exhausted--
      },
    },
  ]

  stop(): void {
    this.stopped = true
  }

  private async run(): Promise<void> {
    const failed = new Map<CircleSide, number>()
    while (!this.stopped) {
      await this.world.clock.sleep(2_000)
      for (const side of this.sides.values()) {
        try {
          this.look(side, await side.burns())
          failed.set(side, 0)
        } catch (e) {
          // a busy chain (a reorganisation) is looked at again; a side that never answers is broken
          failed.set(side, (failed.get(side) ?? 0) + 1)
          if (failed.get(side) === 100 && !this.stopped) this.world.fail('symulator', `Circle nie może czytać sieci ${side.domain}: ${(e as Error).message}`)
        }
      }
      for (const m of this.messages.values()) {
        if (!this.stopped && !this.silent && m.final && !m.attested && this.world.clock.now() >= m.readyAt) await this.attest(m).catch(() => {})
      }
    }
  }

  private look(side: CircleSide, burns: Burn[]): void {
    const now = this.world.clock.now()
    const count = new Map<string, number>()
    const found = new Set<string>()
    for (const b of burns) {
      const tx = id(b.tx)
      const n = count.get(tx) ?? 0
      count.set(tx, n + 1)
      const key = `${side.domain}:${tx}:${n}`
      found.add(key)
      const m = this.messages.get(key) ?? this.see(side, key, b)
      m.final ||= b.final
    }
    for (const [key, m] of this.messages) if (m.side.domain === side.domain && !m.final && !found.has(key) && m.seen < now) this.messages.delete(key)
  }

  private see(side: CircleSide, key: string, b: Burn): Message {
    const r = this.rng.fork(key)
    const now = this.world.clock.now()
    const amount = u256(b.message, 216)
    const maxFee = u256(b.message, 280)
    const forward = size(b.message) > 376 && slice(b.message, 376).startsWith(FORWARD)
    const dest = forwardFee(u32(b.message, 8))
    const forwarding = forward && maxFee >= BigInt(dest.low) ? BigInt(dest.med) : 0n
    const asked = u32(b.message, 140) <= 1000
    const fastCost = fastFee(side.domain, amount) + forwarding
    const short = asked && maxFee < fastCost
    const used = asked && !short && (this.exhausted > 0 || r.chance(this.o.standard ?? 0.03))
    const fast = asked && !short && !used
    const fee = fast ? fastCost : forwarding
    // Solana (domain 5) is final in seconds, so its standard attestation is quick too
    let wait = fast ? r.int(8, 30) : side.domain === 5 ? r.int(20, 40) : r.int(780, 1_140)
    if (r.chance(this.o.slow ?? 0.03)) wait += r.int(20, 90) * 60
    const m: Message = {
      side, tx: id(b.tx), raw: b.message, seen: now, final: false, readyAt: now + wait * 1000, nonce: r.hex(32), fast,
      fee: fee > maxFee ? maxFee : fee,
      delayReason: short ? 'insufficient_fee' : used ? 'insufficient_allowance' : undefined,
      forwardState: forward ? (forwarding ? 'PENDING' : 'FAILED') : undefined,
    }
    this.messages.set(key, m)
    return m
  }

  private async attest(m: Message): Promise<void> {
    const r = this.rng.fork(`${m.nonce}attest`)
    const dest = this.sides.get(u32(m.raw, 8))
    let expires = 0n
    if (m.fast && dest?.height && r.chance(this.o.expiring ?? 0.02)) expires = (await dest.height()) + BigInt(r.int(2, 30))
    let message = put(m.raw, 12, m.nonce)
    if (dest?.recipient) message = put(message, 76, dest.recipient)
    message = put(message, 144, numberToHex(m.fast ? 1000 : 2000, { size: 4 }))
    message = put(message, 312, numberToHex(m.fee, { size: 32 }))
    message = put(message, 344, numberToHex(expires, { size: 32 }))
    // SimTransmitter's idea of a signature: 65 bytes that begin with the hash of the message
    const again = m.attested !== undefined
    m.attested = { message, attestation: concat([keccak256(message), pad('0x', { size: 32 }), '0x1b']), expires }
    if (!again && m.forwardState === 'PENDING') void this.forward(m, dest)
  }

  private async forward(m: Message, dest: CircleSide | undefined): Promise<void> {
    const r = this.rng.fork(`${m.nonce}forward`)
    for (let tries = 0; tries < 20 && !this.stopped; tries++) {
      await this.world.clock.sleep(r.int(3, 30) * 1000)
      if (!dest?.deliver) break
      try {
        const hash = await dest.deliver(m.attested!.message, m.attested!.attestation)
        m.forwardTxHash = hash || undefined
        m.forwardState = 'CONFIRMED'
        return
      } catch {
        // the destination is stalled or refused this time; try again
      }
    }
    m.forwardState = 'FAILED'
  }

  private api(q: GatewayRequest): Reply {
    const u = new URL(q.path, 'http://x')
    const [, , what, a, b, c] = u.pathname.split('/')
    const notFound = { status: 404, body: { error: 'Message not found' } }
    if (what === 'messages') {
      const tx = id(u.searchParams.get('transactionHash') ?? '')
      const found = [...this.messages.values()].filter((m) => m.side.domain === Number(a) && m.tx === tx)
      return found.length ? { body: { messages: found.map((m) => this.shown(m)) } } : notFound
    }
    if (what === 'burn' && a === 'USDC' && b === 'fees') {
      const forward = u.searchParams.get('forward') === 'true' ? { forwardFee: forwardFee(Number(u.pathname.split('/')[6])) } : {}
      return { body: [{ finalityThreshold: 1000, minimumFee: fastBps(Number(c)), ...forward }, { finalityThreshold: 2000, minimumFee: 0, ...forward }] }
    }
    if (what === 'reattest' && q.method === 'POST') {
      const m = [...this.messages.values()].find((x) => x.nonce === a)
      if (!m?.attested) return notFound
      if (!m.attested.expires) return { status: 400, body: { error: 'Message cannot be re-attested' } }
      m.fast = false // the new signature is a finalized one and never expires
      m.readyAt = this.world.clock.now() + this.rng.fork(`${m.nonce}again`).int(10, 60) * 1000
      m.attested.expires = 0n
      void this.world.clock.until(m.readyAt).then(() => this.attest(m))
      return { body: { message: 'Re-attestation successfully requested', nonce: m.nonce } }
    }
    return { status: 404, body: { error: `grosz: Iris ${u.pathname} is not simulated` } }
  }

  private shown(m: Message): object {
    const now = this.world.clock.now()
    const done = m.attested && m.readyAt <= now
    const delay = m.delayReason ? { delayReason: m.delayReason } : {}
    if (!done) return { status: 'pending_confirmations', message: '0x', attestation: 'PENDING', eventNonce: m.nonce, cctpVersion: 2, ...delay }
    const msg = m.attested!.message
    return {
      status: 'complete', message: msg, attestation: m.attested!.attestation, eventNonce: m.nonce, cctpVersion: 2, ...delay,
      decodedMessage: {
        sourceDomain: String(m.side.domain), destinationDomain: String(u32(msg, 8)), nonce: m.nonce,
        decodedMessageBody: { amount: String(u256(msg, 216)), maxFee: String(u256(msg, 280)), feeExecuted: String(m.fee), expirationBlock: String(u256(msg, 344)) },
      },
      ...(m.forwardState ? { forwardState: m.forwardState } : {}),
      ...(m.forwardTxHash ? { forwardTxHash: m.forwardTxHash } : {}),
    }
  }
}

/** A simulated EVM chain with SimTokenMessenger at `messenger`; the SimTransmitter code is placed at `transmitter`. */
export function evmSide(chain: EvmChain, o: { domain: number; messenger: Address; transmitter: Address; usdc: Token }): CircleSide {
  const transmitter = chain.place(sim.SimTransmitter, o.transmitter).then(() => chain.act(o.transmitter, sim.SimTransmitter.abi, 'init', [o.usdc.address]))
  transmitter.catch(() => {}) // reported by whoever uses the side first
  const finalTx = new Set<string>()
  let seen = 0n
  const bytes32 = (a: Address) => pad(a, { size: 32 })
  return {
    domain: o.domain,
    recipient: bytes32(o.messenger),
    height: () => chain.client.getBlockNumber({ cacheTime: 0 }),
    async burns() {
      await transmitter
      const head = await chain.client.getBlockNumber({ cacheTime: 0 })
      const logs = await chain.client.getLogs({ address: o.messenger, fromBlock: seen > 50n ? seen - 50n : 0n, toBlock: head })
      const found: Burn[] = []
      const done: string[] = []
      for (const l of parseEventLogs({ abi: sim.SimTokenMessenger.abi, eventName: 'DepositForBurn', logs })) {
        if (!isAddressEqual(l.address, o.messenger) || finalTx.has(l.transactionHash)) continue
        const a = l.args
        const message = concat([
          numberToHex(1, { size: 4 }), numberToHex(o.domain, { size: 4 }), numberToHex(a.destinationDomain, { size: 4 }), pad('0x', { size: 32 }),
          bytes32(o.messenger), a.destinationTokenMessenger, a.destinationCaller, numberToHex(a.minFinalityThreshold, { size: 4 }), pad('0x', { size: 4 }),
          numberToHex(1, { size: 4 }), bytes32(a.burnToken), a.mintRecipient, numberToHex(a.amount, { size: 32 }), bytes32(a.depositor),
          numberToHex(a.maxFee, { size: 32 }), pad('0x', { size: 64 }), a.hookData,
        ])
        // the fast path waits one block, the standard one more than the deepest reorganisation
        const final = head - l.blockNumber >= (a.minFinalityThreshold <= 1000 ? 1n : 4n)
        if (final) done.push(l.transactionHash)
        found.push({ tx: l.transactionHash, message, final })
      }
      for (const tx of done) finalTx.add(tx)
      seen = head
      return found
    },
    async deliver(message, attestation) {
      await transmitter
      const nonce = slice(message, 12, 44)
      if (await chain.client.readContract({ address: o.transmitter, abi: sim.SimTransmitter.abi, functionName: 'usedNonces', args: [nonce] })) return
      const hash = await chain.invoke(o.transmitter, sim.SimTransmitter.abi, 'receiveMessage', [message, attestation])
      await chain.landed(hash)
      return hash
    },
  }
}
