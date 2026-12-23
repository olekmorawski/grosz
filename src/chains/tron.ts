// A light Tron network in memory: the HTTP API of a full node and TronGrid, written here, in front of an EVM (anvil) of its
// own. Blocks, transactions, fees, expiry and solidification are Tron's; only the bytecode runs on the EVM.
//
// Not Tron: energy is the EVM's gas without the 21,000 base; CREATE (not CREATE2) addresses are Ethereum's; a contract that
// CREATE2s must first look for code at its 0x41 address (EIP-1167 factories do), and constructor storage of such a child is
// not carried over.
import { type Abi, type Address, type Hex, concat, encodeFunctionData, erc20Abi, getAddress, keccak256, toHex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import type { Account, Asset, Holding } from '../case.ts'
import type { GatewayRequest, Reply } from '../gateway.ts'
import { freePort } from '../net.ts'
import type { Program } from '../processes.ts'
import { anvilBinary } from '../tools.ts'
import type { Part, World } from '../world.ts'
import * as sim from './evm-contracts.gen.ts'
import * as tronSim from './tron-contracts.gen.ts'
import { type TronTx, decodeSigned, encodeRaw, encodeSigned, fromTron, hex41, toTron, txid } from './tron-wire.ts'

export { fromTron, toTron }
export const TRON_CHAIN_ID = 728126428
export const ENERGY_PRICE = 100n
export const BANDWIDTH_PRICE = 1_000n
export const FREE_BANDWIDTH = 600n
const MAX_FEE_LIMIT = 15_000_000_000n
const ACTIVATION = 1_100_000n
const SOLID_DEPTH = 19
const BLOCK_MS = 3_000
const GAS = '0x1c9c380' // 30M: far above any fee limit a client may set

export interface Token extends Asset {
  address: Address
}
export interface TronLog {
  address: Address
  topics: Hex[]
  data: Hex
}
export interface Included {
  tx: TronTx
  block: number
  ms: number
  result: 'SUCCESS' | 'REVERT' | 'OUT_OF_ENERGY'
  logs: TronLog[]
  output: Hex
  energy: bigint
  energyFee: bigint
  netFee: bigint
}
interface Block {
  number: number
  ms: number
  id: Hex
  /** The last EVM block that belongs to this one: reads "at this block" go there. */
  evm: bigint
  txs: Included[]
}
interface Call {
  from: Address
  to?: Address
  data?: Hex
  value?: bigint
}
interface Frame {
  type: string
  from: Address
  to?: Address
  input: Hex
  output?: Hex
  gasUsed: Hex
  error?: string
  calls?: Frame[]
}
export interface Simulated {
  ok: boolean
  output: Hex
  energy: bigint
}
/** Tron's solc checks CALLTOKENVALUE/CALLTOKENID (0xd3, 0xd2), unknown to the EVM; with no TRC-10 both are 0, so PUSH0 is exact. */
export function evmCode(code: Hex): Hex {
  const b = Buffer.from(code.slice(2), 'hex')
  // a solc metadata trailer is data: the sweep starts afresh after each, or it would swallow the next sub-object's first bytes
  const ends = [...code.slice(2).matchAll(/64736f6c6343[0-9a-f]{6}00[0-9a-f]{2}/g)].map((m) => (m.index + m[0].length) / 2)
  let from = 0
  for (const to of [...ends, b.length]) {
    for (let i = from; i < to; i++) {
      if (b[i] === 0xd2 || b[i] === 0xd3) b[i] = 0x5f
      else if (b[i] >= 0x60 && b[i] <= 0x7f) i += b[i] - 0x5f
    }
    from = to
  }
  return `0x${b.toString('hex')}`
}

type Listener = (log: TronLog & { transactionHash: Hex; blockNumber: bigint }) => void
export interface TronOptions {
  name?: string
  /** USD per TRX. */
  usd?: number
  /** Deepest reorganisation; solidification is 19 blocks behind, so keep it below that. */
  maxReorg?: number
  /** Names the gateway answers as this network. */
  hosts?: string[]
}

export class TronChain implements Part {
  readonly name: string
  readonly id = TRON_CHAIN_ID
  readonly native: Asset
  readonly tokens: Token[] = []
  /** Give this to the product: the HTTP API, through the gateway. */
  readonly rpc: string
  readonly faucet = privateKeyToAccount(keccak256('0x74726f6e2066617563657400'))
  private readonly world: World
  private readonly options: TronOptions
  private readonly direct: string
  private node: Program | undefined
  private readonly blocks: Block[] = []
  private mempool: TronTx[] = []
  private readonly included = new Map<string, Included>()
  /** Txids that will never be in a block: expired or no longer payable. */
  private readonly dropped = new Set<string>()
  private readonly energy = new Map<string, { limit: bigint; used: bigint }>()
  private readonly free = new Map<string, { day: number; used: bigint }>()
  private readonly activated = new Set<string>()
  private readonly listeners: Listener[] = []
  private stalled = 0
  private holding = 0
  /** Reorganisations never reach below this block: what the simulator set up stays. */
  private floor = 0
  private serial = 0
  private queue: Promise<unknown> = Promise.resolve()

  constructor(world: World, options: TronOptions, port: number) {
    this.world = world
    this.options = options
    this.name = options.name ?? 'Tron'
    this.native = { symbol: 'TRX', chain: this.name, decimals: 6, usd: options.usd ?? 0.25 }
    this.direct = `http://127.0.0.1:${port}`
    const hosts = options.hosts ?? [`${this.name.toLowerCase().replaceAll(' ', '-')}.rpc`]
    for (const h of hosts) world.gateway.route(h, (q) => this.http(q))
    this.rpc = world.gateway.url(hosts[0])
  }

  static async start(world: World, options: TronOptions = {}): Promise<TronChain> {
    const port = await freePort()
    const chain = new TronChain(world, options, port)
    const t0 = world.clock.now() - 60 * BLOCK_MS
    chain.node = await world.run(
      {
        name: `${chain.name}-node`,
        command: anvilBinary(),
        args: ['--port', String(port), '--chain-id', String(TRON_CHAIN_ID), '--network', 'ethereum', '--no-mining', '--order', 'fifo', '--gas-price', '0',
          '--block-base-fee-per-gas', '0', '--timestamp', String(Math.floor(t0 / 1000) - 60), '--accounts', '1', '--silent'],
        simulatedTime: false,
        ready: async () => Number(await chain.evm('eth_chainId', [])) === TRON_CHAIN_ID,
      },
      { breakable: false },
    )
    await chain.evm('anvil_autoImpersonateAccount', [true])
    await chain.evm('anvil_setBalance', [chain.faucet.address, '0xffffffffffffffffffffffff'])
    chain.activated.add(chain.faucet.address)
    chain.stake(chain.faucet.address, 10n ** 15n)
    for (let i = 0; i < 40; i++) await chain.mine(t0 + i * BLOCK_MS)
    chain.floor = chain.head.number
    world.clock.onTick((now) => (chain.stalled || now - chain.head.ms < BLOCK_MS ? undefined : chain.mine(now)))
    return world.add(chain)
  }

  stop(): void {
    this.node?.kill()
  }

  private async evm<T = any>(method: string, params: unknown[]): Promise<T> {
    const r = await fetch(this.direct, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })
    const { result, error } = (await r.json()) as { result: T; error?: { message: string; data?: Hex } }
    if (error) throw Object.assign(new Error(`${method}: ${error.message}`), { data: error.data })
    return result
  }

  /** One thing at a time on the EVM: a read must never see half a block. */
  private locked<T>(f: () => Promise<T>): Promise<T> {
    const r = this.queue.then(f)
    this.queue = r.catch(() => {})
    return r
  }

  // ── blocks ───────────────────────────────────────────────────────────────────

  get head(): Block {
    return this.blocks[this.blocks.length - 1]
  }

  get solid(): Block {
    return this.blocks[Math.max(0, this.blocks.length - 1 - SOLID_DEPTH)]
  }

  mine(now = this.world.clock.now()): Promise<void> {
    return this.locked(async () => {
      const number = this.blocks.length
      const ms = Math.max(now, (this.head?.ms ?? 0) + 1)
      const block: Block = { number, ms, id: blockId(number, keccak256(toHex(`${this.name} ${number} ${ms} ${this.serial++}`))), evm: 0n, txs: [] }
      const done: Included[] = []
      const wait: TronTx[] = []
      for (const tx of this.mempool.splice(0)) {
        if (tx.expiration <= ms) this.dropped.add(tx.id)
        else if (this.holding) wait.push(tx)
        else {
          const r = await this.run(tx, block)
          if (r) done.push(r)
          else this.dropped.add(tx.id)
        }
      }
      this.mempool.unshift(...wait)
      await this.evm('evm_mine', [{ timestamp: await this.stamp(ms) }])
      block.evm = await this.evmHead()
      block.txs = done
      this.blocks.push(block)
      for (const r of done) {
        this.included.set(r.tx.id, r)
        for (const l of r.logs) for (const f of this.listeners) f({ ...l, transactionHash: r.tx.id as Hex, blockNumber: BigInt(number) })
      }
    })
  }

  private evmHead = async (): Promise<bigint> => BigInt(await this.evm<Hex>('eth_blockNumber', []))
  private async stamp(ms: number): Promise<number> {
    const latest = await this.evm<{ timestamp: Hex }>('eth_getBlockByNumber', ['latest', false])
    return Math.max(Math.floor(ms / 1000), Number(latest.timestamp))
  }
  private balanceOfTrx = async (a: Address, tag: Hex | 'latest' = 'latest'): Promise<bigint> => BigInt(await this.evm<Hex>('eth_getBalance', [a, tag]))
  private code = (a: Address): Promise<Hex> => this.evm<Hex>('eth_getCode', [a, 'latest'])

  /**
   * Simulates a call. A CREATE2 lands at keccak256(0x41 ‖ …) on Tron, not 0xff: the child's code is put at the Tron
   * address first, so the factory finds it there. `undo` takes it away again.
   */
  private async simulate(c: Call, ms: number, at: Hex | 'latest' = 'latest'): Promise<Simulated & { undo: () => Promise<void> }> {
    const request = { from: c.from, ...(c.to ? { to: c.to } : {}), data: c.data ?? '0x', value: toHex(c.value ?? 0n), gas: GAS }
    const overrides = { time: toHex(Math.floor(ms / 1000)) }
    const placed: Address[] = []
    const undo = async () => {
      for (const a of placed) await this.evm('anvil_setCode', [a, '0x'])
    }
    for (;;) {
      const frame = await this.evm<Frame>('debug_traceCall', [request, at, { tracer: 'callTracer', blockOverrides: overrides }]).catch(async (e) => {
        await undo()
        throw e
      })
      const created = creations(frame)
      if (created.length && at === 'latest') {
        const trace = await this.evm<{ structLogs: { op: string; stack: string[] }[] }>('debug_traceCall', [request, at, { blockOverrides: overrides, enableMemory: false }])
        const salts = trace.structLogs.filter((l) => l.op === 'CREATE2').map((l) => toHex(BigInt(`0x${l.stack[l.stack.length - 4].replace(/^0x/, '')}`), { size: 32 }))
        let again = false
        for (const [i, f] of created.entries()) {
          if (!f.output || f.output === '0x' || !salts[i]) continue
          const tvm = getAddress(`0x${keccak256(concat(['0x41', f.from, salts[i], keccak256(f.input)])).slice(26)}`)
          if ((await this.code(tvm)) !== '0x') continue
          await this.evm('anvil_setCode', [tvm, f.output])
          placed.push(tvm)
          again = true
        }
        if (again) continue
      }
      const energy = BigInt(frame.gasUsed) - 21_000n
      return { ok: !frame.error, output: frame.output ?? '0x', energy: energy > 0n ? energy : 0n, undo }
    }
  }

  /** A constant call: what `triggerconstantcontract` and `eth_call` answer. `solid` = as of the solidified block. */
  constant(c: Call, solid = false): Promise<Simulated> {
    return this.locked(async () => {
      const s = await this.simulate(c, solid ? this.solid.ms : this.world.clock.now(), solid ? toHex(this.solid.evm) : 'latest')
      await s.undo()
      return s
    })
  }

  private bandwidth(who: Address, size: number, ms: number): { fee: bigint; take: () => void } {
    const day = Math.floor(ms / 86_400_000)
    const f = this.free.get(who)
    const used = f?.day === day ? f.used : 0n
    const need = BigInt(size)
    const staked = this.energy.has(who)
    if (staked || used + need <= FREE_BANDWIDTH) return { fee: 0n, take: () => void (staked || this.free.set(who, { day, used: used + need })) }
    return { fee: need * BANDWIDTH_PRICE, take: () => {} }
  }

  /** Why a node would refuse this transaction now, without running it. */
  private async refusal(tx: TronTx): Promise<[string, string] | undefined> {
    if (tx.owner !== this.faucet.address && !(await this.exists(tx.owner))) return ['CONTRACT_VALIDATE_ERROR', 'Contract validate error : account does not exist']
    const balance = await this.balanceOfTrx(tx.owner)
    const net = this.bandwidth(tx.owner, tx.size, this.head.ms).fee
    if (tx.type === 'TransferContract') {
      if (tx.value <= 0n || tx.to === tx.owner) return ['CONTRACT_VALIDATE_ERROR', 'Contract validate error : Amount must be greater than 0.']
      if ((await this.code(tx.to!)) !== '0x') return ['CONTRACT_VALIDATE_ERROR', 'Contract validate error : Cannot transfer TRX to a smartContract.']
      const activation = (await this.exists(tx.to!)) ? 0n : this.activationFee(tx.owner)
      if (balance < tx.value + activation + net) return ['CONTRACT_VALIDATE_ERROR', 'Contract validate error : Validate TransferContract error, balance is not sufficient.']
    } else {
      if (tx.to && (await this.code(tx.to)) === '0x') return ['CONTRACT_VALIDATE_ERROR', 'Contract validate error : No contract or not a valid smart contract']
      if (tx.feeLimit > MAX_FEE_LIMIT) return ['CONTRACT_VALIDATE_ERROR', 'Contract validate error : feeLimit must be >= 0 and <= 15000000000']
      if (balance < tx.value + net) return ['CONTRACT_VALIDATE_ERROR', 'Contract validate error : balance is not sufficient']
    }
    if (net > balance) return ['BANDWITH_ERROR', 'Account resource insufficient error.']
  }

  /** Staked accounts pay the 1 TRX activation only, not the 0.1 TRX bandwidth on top. */
  private activationFee(owner: Address): bigint {
    return this.energy.has(owner) ? 1_000_000n : ACTIVATION
  }

  private async exists(a: Address): Promise<boolean> {
    return this.activated.has(a) || (await this.balanceOfTrx(a)) > 0n || (await this.code(a)) !== '0x'
  }

  /** Puts one transaction into the block being built. Undefined: it cannot be included at all. */
  private async run(tx: TronTx, block: Block): Promise<Included | undefined> {
    if (await this.refusal(tx)) return
    const balance = await this.balanceOfTrx(tx.owner)
    const bw = this.bandwidth(tx.owner, tx.size, block.ms)
    const r: Included = { tx, block: block.number, ms: block.ms, result: 'SUCCESS', logs: [], output: '0x', energy: 0n, energyFee: 0n, netFee: bw.fee }
    let undo: (() => Promise<void>) | undefined
    let burn = bw.fee
    let send = true
    if (tx.type === 'TransferContract') {
      if (!(await this.exists(tx.to!))) burn += this.activationFee(tx.owner)
    } else {
      const s = await this.simulate({ from: tx.owner, to: tx.to, data: tx.data, value: tx.value }, block.ms)
      undo = s.undo
      const res = this.energy.get(tx.owner)
      const staked = res ? res.limit - res.used : 0n
      const spendable = balance - tx.value - bw.fee
      const affordable = (spendable < tx.feeLimit ? spendable : tx.feeLimit) / ENERGY_PRICE + staked
      const fromStake = (need: bigint) => (need < staked ? need : staked)
      r.energy = s.energy
      r.output = s.output
      if (tx.owner !== this.faucet.address && s.energy > affordable) {
        r.result = 'OUT_OF_ENERGY'
        r.energy = affordable
        send = false
      }
      const taken = fromStake(r.energy)
      if (res) res.used += taken
      r.energyFee = (r.energy - taken) * ENERGY_PRICE
      burn += r.energyFee
      if (!send) await undo()
    }
    bw.take()
    if (burn) await this.evm('anvil_setBalance', [tx.owner, toHex(balance - burn)])
    if (!send) return r
    await this.evm('evm_setNextBlockTimestamp', [await this.stamp(block.ms)])
    const hash = await this.evm<Hex>('eth_sendTransaction', [{ from: tx.owner, ...(tx.to ? { to: tx.to } : {}), data: tx.data, value: toHex(tx.value), gas: GAS, gasPrice: '0x0' }])
    await this.evm('evm_mine', [])
    const receipt = await this.evm<{ status: Hex; contractAddress: Address | null; logs: TronLog[] } | null>('eth_getTransactionReceipt', [hash])
    if (!receipt) throw new Error(`${this.name}: the EVM did not mine ${tx.id}`)
    if (receipt.status !== '0x1') {
      r.result = 'REVERT'
      await undo?.()
      return r
    }
    if (receipt.contractAddress) r.output = getAddress(receipt.contractAddress)
    r.logs = receipt.logs.map((l) => ({ address: getAddress(l.address), topics: l.topics, data: l.data }))
    if (tx.to) this.activated.add(tx.to)
    return r
  }

  readonly troubles: Part['troubles'] = [
    { text: 'nie ma nowych bloków', begin: () => (this.stalled++, () => void this.stalled--) },
    { text: 'transakcje przyjęte, ale wiszą w kolejce', begin: () => (this.holding++, () => void this.holding--) },
    { text: 'cofnięcie niezatwierdzonych bloków', begin: async () => (await this.reorg(), () => {}) },
  ]

  /** The last unsolidified blocks are replaced; their transactions queue again and are lost if they expire first. */
  reorg(depth = this.options.maxReorg ?? 6): Promise<void> {
    return this.locked(async () => {
      const d = Math.min(depth, SOLID_DEPTH - 1, this.head.number - this.floor)
      if (d < 1) return
      const gone = this.blocks.slice(-d)
      const base = this.blocks[this.blocks.length - d - 1]
      await this.evm('anvil_reorg', [Number((await this.evmHead()) - base.evm), []])
      const back: TronTx[] = []
      for (const b of gone) {
        for (const r of b.txs) {
          this.included.delete(r.tx.id)
          back.push(r.tx)
        }
        b.txs = []
        b.evm = base.evm
        b.id = blockId(b.number, keccak256(concat([b.id, '0x01'])))
      }
      this.mempool.unshift(...back)
    })
  }

  // ── building the world ───────────────────────────────────────────────────────

  private setup<T>(f: () => Promise<T>): Promise<T> {
    return this.locked(async () => {
      const r = await f()
      await this.evm('evm_mine', [])
      this.head.evm = await this.evmHead()
      this.floor = this.head.number
      return r
    })
  }

  /** Puts a simulated contract where the real one lives. */
  async place(contract: { code: string }, at: Address): Promise<Address> {
    await this.setup(() => this.evm('anvil_setCode', [at, contract.code]))
    return getAddress(at)
  }

  setStorage(at: Address, slot: Hex, value: Hex): Promise<void> {
    return this.setup(async () => void (await this.evm('anvil_setStorageAt', [at, slot, value])))
  }

  /** `usdt`: Tether's quirks (transfer returns false). */
  async token(t: { symbol: string; decimals: number; usd: number; at: Address; name?: string; usdt?: boolean }): Promise<Token> {
    const at = getAddress(t.at.toLowerCase())
    await this.place(t.usdt ? tronSim.TronUsdt : sim.SimToken, at)
    if (t.usdt) await this.act(at, tronSim.TronUsdt.abi, 'init', [t.name ?? t.symbol, t.symbol, t.decimals])
    else await this.act(at, sim.SimToken.abi, 'init', [t.name ?? t.symbol, t.symbol, t.decimals, false])
    const token: Token = { symbol: t.symbol, chain: this.name, decimals: t.decimals, usd: t.usd, address: at }
    this.tokens.push(token)
    return token
  }

  /** A transaction of the faucet (or an unsigned one of `from`, for set-up), left for the next block. */
  private push(t: { to?: Address; data?: Hex; value?: bigint; from?: Address }): string {
    const now = this.world.clock.now()
    const data = t.data
    const id = keccak256(toHex(`${this.name} ${this.serial++} ${now}`)).slice(2)
    this.mempool.push({
      id, type: data === undefined ? 'TransferContract' : t.to ? 'TriggerSmartContract' : 'CreateSmartContract', owner: t.from ?? this.faucet.address, to: t.to && getAddress(t.to),
      value: t.value ?? 0n, data: data ?? '0x', feeLimit: MAX_FEE_LIMIT, expiration: now + 86_400_000, timestamp: now, refBytes: '0x', refHash: '0x', size: 0,
    })
    return id
  }

  /** A contract call by the faucet: this is how simulated services act on the chain. */
  invoke(to: Address, abi: Abi | readonly unknown[], functionName: string, args: unknown[], value = 0n): Promise<Hex> {
    return Promise.resolve(this.push({ to, data: encodeFunctionData({ abi: abi as Abi, functionName, args }), value }) as Hex)
  }

  /** `invoke`, mined at once. */
  async act(to: Address, abi: Abi | readonly unknown[], functionName: string, args: unknown[], value = 0n): Promise<Hex> {
    const id = await this.invoke(to, abi, functionName, args, value)
    await this.mine()
    await this.landed(id)
    return id
  }

  /** Runs a constructor, as `from` (its first deployment gets a known address: CREATE(from, 0)). Returns the new address. */
  async deploy(code: Hex, from: Address = this.faucet.address): Promise<Address> {
    this.activated.add(getAddress(from))
    this.stake(from, 10n ** 12n)
    const id = this.push({ data: evmCode(code), from })
    await this.mine()
    const r = await this.landed(id)
    this.floor = this.head.number
    return r.contractAddress!
  }

  /** Staked (or rented) energy: burned instead of TRX; its owner also pays no bandwidth. */
  stake(who: Address, energy: bigint): void {
    this.energy.set(getAddress(who), { limit: energy, used: 0n })
  }

  // ── people ───────────────────────────────────────────────────────────────────

  /** What a node does with `broadcasthex`. */
  private async broadcast(hex: string): Promise<{ txid: string; code: string; message?: string }> {
    const { tx, signedBy } = await decodeSigned(hex)
    const no = (code: string, message: string) => ({ txid: tx.id, code, message })
    if (signedBy !== tx.owner) return no('SIGERROR', 'Validate signature error: signature does not match the owner')
    return this.locked(async () => {
      // asked under the lock: while a block is being made its transactions are in neither place
      if (this.included.has(tx.id) || this.mempool.some((t) => t.id === tx.id)) return no('DUP_TRANSACTION_ERROR', 'Dup transaction.')
      if (tx.expiration <= this.head.ms || tx.expiration > this.head.ms + 86_400_000) return no('TRANSACTION_EXPIRATION_ERROR', 'Transaction expired')
      if (!this.blocks.some((b) => toHex(b.number % 65_536, { size: 2 }) === tx.refBytes && b.id.slice(18, 34) === tx.refHash.slice(2))) return no('TAPOS_ERROR', 'Tapos check error.')
      const why = await this.refusal(tx)
      if (why) return no(...why)
      this.mempool.push(tx)
      return { txid: tx.id, code: 'SUCCESS' }
    })
  }

  /** Signs and sends a transaction the way a wallet does; throws what the node would answer. */
  async send(from: ReturnType<typeof privateKeyToAccount>, t: { to: Address; data?: Hex; value?: bigint; feeLimit?: bigint; ttlMs?: number }): Promise<string> {
    const now = this.world.clock.now()
    const raw = encodeRaw({ ...t, owner: from.address, ref: this.solid, now, expiration: now + (t.ttlMs ?? 60_000) })
    const r = await this.broadcast(encodeSigned(raw, await from.sign({ hash: `0x${txid(raw)}` })))
    if (r.code !== 'SUCCESS') throw new Error(`${this.name}: ${r.code} ${r.message}`)
    return r.txid
  }

  /** A plain transfer of TRX or a TRC-20. */
  pay(from: ReturnType<typeof privateKeyToAccount>, asset: Asset | Token, to: Address, amount: bigint, o: { feeLimit?: bigint } = {}): Promise<string> {
    if (!('address' in asset)) return this.send(from, { to, value: amount })
    return this.send(from, { to: asset.address, data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [to, amount] }), feeLimit: o.feeLimit ?? 100_000_000n })
  }

  /** New money for someone. */
  async give(asset: Asset | Token, to: Address, amount: bigint): Promise<void> {
    await this.landed('address' in asset ? this.push({ to: asset.address, data: encodeFunctionData({ abi: sim.SimToken.abi, functionName: 'mint', args: [to, amount] }) }) : this.push({ to, value: amount }))
  }

  /** Waits until a transaction is in a block; throws if it failed or never will be. */
  async landed(id: string): Promise<{ status: 'success'; transactionHash: Hex; logs: (TronLog & { transactionHash: Hex })[]; contractAddress?: Address }> {
    const until = this.world.clock.now() + 3_600_000
    for (;;) {
      const r = this.included.get(id)
      // a failure is final only in a solidified block: after a reorganisation the same transaction may succeed
      if (r && (r.result === 'SUCCESS' || r.block <= this.solid.number)) {
        if (r.result !== 'SUCCESS') throw new Error(`transaction ${id} failed on ${this.name}: ${r.result}`)
        return {
          status: 'success', transactionHash: id as Hex, logs: r.logs.map((l) => ({ ...l, transactionHash: id as Hex })),
          ...(r.tx.type === 'CreateSmartContract' ? { contractAddress: r.output as Address } : {}),
        }
      }
      if (this.dropped.has(id)) throw new Error(`transaction ${id} expired on ${this.name}`)
      if (this.world.clock.now() > until) throw new Error(`transaction ${id} never landed on ${this.name}`)
      await new Promise((res) => setTimeout(res, 20))
    }
  }

  onLog(fn: Listener): void {
    this.listeners.push(fn)
  }

  account(label: string, address: Address): Account {
    return { label: `${label} ${toTron(address)} (${this.name})`, read: () => this.holdings(address) }
  }

  holdings(address: Address): Promise<Holding[]> {
    return this.locked(async () => {
      const trx = await this.balanceOfTrx(address)
      const tokens = await Promise.all(this.tokens.map((t) => this.tokenBalance(t.address, address)))
      return [{ asset: this.native, amount: trx }, ...this.tokens.map((asset, i) => ({ asset, amount: tokens[i] }))]
    })
  }

  balance(t: Token, who: Address): Promise<bigint> {
    return this.locked(() => this.tokenBalance(t.address, who))
  }

  private async tokenBalance(token: Address, who: Address): Promise<bigint> {
    return BigInt(await this.evm<Hex>('eth_call', [{ to: token, data: encodeFunctionData({ abi: erc20Abi, functionName: 'balanceOf', args: [who] }) }, 'latest']))
  }

  // ── the HTTP API ─────────────────────────────────────────────────────────────

  private async http(q: GatewayRequest): Promise<Reply> {
    const u = new URL(q.path, 'http://x')
    const account = /^\/v1\/accounts\/([^/]+)\/transactions$/.exec(u.pathname)
    if (account) return { body: this.history(fromTron(account[1]), u.searchParams) }
    const body = q.body ? q.json() : {}
    if (u.pathname === '/jsonrpc') return { body: Array.isArray(body) ? await Promise.all(body.map((x) => this.jsonRpc(x))) : await this.jsonRpc(body) }
    const [, service, method] = u.pathname.split('/')
    if (service !== 'wallet' && service !== 'walletsolidity') return { status: 404, body: { Error: `grosz: ${u.pathname} is not simulated` } }
    const solid = service === 'walletsolidity'
    const show = (a: Address) => (body.visible ? toTron(a) : hex41(a))
    switch (method) {
      case 'getnowblock':
        return { body: blockJson(solid ? this.solid : this.head, this.blocks) }
      case 'getchainparameters':
        return { body: { chainParameter: [{ key: 'getEnergyFee', value: Number(ENERGY_PRICE) }, { key: 'getTransactionFee', value: Number(BANDWIDTH_PRICE) }, { key: 'getMaxFeeLimit', value: Number(MAX_FEE_LIMIT) }] } }
      case 'getaccount': {
        const a = fromTron(body.address)
        if (!(await this.locked(() => this.exists(a)))) return { body: {} }
        const balance = await this.locked(() => this.balanceOfTrx(a, solid ? toHex(this.solid.evm) : 'latest'))
        const key = { address: show(a), weight: 1 }
        return {
          body: {
            address: show(a), ...(balance ? { balance: Number(balance) } : {}), create_time: this.blocks[0].ms,
            owner_permission: { permission_name: 'owner', threshold: 1, keys: [key] },
            active_permission: [{ type: 'Active', id: 2, permission_name: 'active', threshold: 1, keys: [key] }],
          },
        }
      }
      case 'getaccountresource': {
        const e = this.energy.get(fromTron(body.address))
        return { body: { freeNetLimit: Number(FREE_BANDWIDTH), ...(e ? { EnergyLimit: Number(e.limit), EnergyUsed: Number(e.used) } : {}) } }
      }
      case 'triggerconstantcontract':
        return { body: await this.triggerConstant(body, solid) }
      case 'broadcasthex': {
        const r = await this.broadcast(String(body.transaction)).catch((e: Error) => ({ txid: '', code: 'OTHER_ERROR', message: e.message }))
        return { body: r.code === 'SUCCESS' ? { result: true, code: r.code, txid: r.txid } : { result: false, code: r.code, txid: r.txid, message: toHex(r.message!).slice(2) } }
      }
      case 'gettransactioninfobyid': {
        const r = this.included.get(String(body.value))
        return { body: r && (!solid || r.block <= this.solid.number) ? infoJson(r) : {} }
      }
      default:
        return { status: 405, body: { Error: `grosz: ${u.pathname} is not simulated` } }
    }
  }

  private async triggerConstant(body: any, solid: boolean): Promise<object> {
    const addr = (s: string) => (body.visible ? fromTron(s) : getAddress(`0x${s.replace(/^41/, '')}`))
    const [from, to] = [addr(body.owner_address), addr(body.contract_address)]
    const invalid = (message: string) => ({ result: { code: 'CONTRACT_VALIDATE_ERROR', message: toHex(message).slice(2) } })
    if ((await this.locked(() => this.code(to))) === '0x') return invalid('Smart contract is not exist.')
    try {
      const s = await this.constant({ from, to, data: `0x${body.data ?? ''}`, value: BigInt(body.call_value ?? 0) }, solid)
      return {
        result: { result: true, ...(s.ok ? {} : { message: toHex('REVERT opcode executed').slice(2) }) },
        energy_used: Number(s.energy), constant_result: [s.output.slice(2)],
        transaction: { ret: [s.ok ? {} : { ret: 'FAILED' }], visible: !!body.visible },
      }
    } catch (e) {
      return invalid((e as Error).message)
    }
  }

  private history(a: Address, p: URLSearchParams): object {
    const min = Number(p.get('min_timestamp') ?? 0)
    const onlyTo = p.get('only_to') === 'true'
    const rows = this.blocks
      .filter((b) => b.ms >= min)
      .flatMap((b) => b.txs.map((r) => ({ b, r })))
      .filter(({ r }) => r.tx.type !== 'CreateSmartContract' && (r.tx.to === a || (!onlyTo && r.tx.owner === a)))
    if (p.get('order_by') !== 'block_timestamp,asc') rows.reverse()
    const data = rows.slice(0, Number(p.get('limit') ?? 20)).map(({ b, r }) => ({
      txID: r.tx.id, blockNumber: b.number, block_timestamp: b.ms, ret: [{ contractRet: r.result }],
      raw_data: {
        contract: [{
          type: r.tx.type,
          parameter: {
            value: r.tx.type === 'TransferContract'
              ? { amount: Number(r.tx.value), owner_address: hex41(r.tx.owner), to_address: hex41(r.tx.to!) }
              : { data: r.tx.data.slice(2), owner_address: hex41(r.tx.owner), contract_address: hex41(r.tx.to!) },
          },
        }],
      },
    }))
    return { data, success: true, meta: { page_size: data.length } }
  }

  private async jsonRpc({ id, method, params = [] }: { id: unknown; method: string; params?: any[] }): Promise<object> {
    const reply = (result: unknown) => ({ jsonrpc: '2.0', id, result })
    const fail = (code: number, message: string) => ({ jsonrpc: '2.0', id, error: { code, message } })
    try {
      switch (method) {
        case 'eth_chainId':
          return reply(toHex(this.id))
        case 'eth_blockNumber':
          return reply(toHex(this.head.number))
        case 'eth_getBalance':
          return reply(toHex(await this.locked(() => this.balanceOfTrx(params[0]))))
        case 'eth_call': {
          const s = await this.constant({ from: this.faucet.address, to: params[0].to, data: params[0].data })
          return s.ok ? reply(s.output) : fail(-32000, 'REVERT opcode executed')
        }
        case 'eth_getBlockByNumber': {
          const b = params[0] === 'latest' ? this.head : this.blocks[Number(params[0])]
          return reply(b ? { number: toHex(b.number), hash: b.id, timestamp: toHex(Math.floor(b.ms / 1000)) } : null)
        }
        case 'eth_getLogs': {
          const f = params[0]
          const [from, to] = [Number(f.fromBlock), Math.min(Number(f.toBlock), this.head.number)]
          if (Number(f.toBlock) - from >= 5_000) return fail(-32005, 'exceed max block range: 5000')
          const want = (set: unknown, v: string | undefined) => set == null || [set].flat().some((x) => String(x).toLowerCase() === v?.toLowerCase())
          return reply(
            this.blocks.slice(from, to + 1).flatMap((b) =>
              b.txs.flatMap((r) =>
                r.logs
                  .filter((l) => want(f.address, l.address) && (f.topics ?? []).every((t: unknown, i: number) => want(t, l.topics[i])))
                  .map((l, i) => ({ address: l.address.toLowerCase(), topics: l.topics, data: l.data, blockNumber: toHex(b.number), blockHash: b.id, transactionHash: `0x${r.tx.id}`, logIndex: toHex(i), removed: false })),
              ),
            ),
          )
        }
        default:
          return fail(-32601, `the method ${method} does not exist/is not available`)
      }
    } catch (e) {
      return fail(-32000, (e as Error).message)
    }
  }
}

const blockId = (number: number, hash: Hex): Hex => `0x${number.toString(16).padStart(16, '0')}${hash.slice(18)}`

/** CREATE2 frames in the order they ran. */
const creations = (f: Frame): Frame[] => [...(f.type === 'CREATE2' ? [f] : []), ...(f.calls ?? []).flatMap(creations)]

const blockJson = (b: Block, all: Block[]) => ({
  blockID: b.id.slice(2),
  block_header: { raw_data: { number: b.number, timestamp: b.ms, parentHash: all[b.number - 1]?.id.slice(2) ?? '0'.repeat(64), version: 31 }, witness_signature: '' },
})

/** As `gettransactioninfobyid` answers: a plain TRX transfer has no `receipt.result`. */
function infoJson(r: Included): object {
  const contract = r.tx.type !== 'TransferContract'
  return {
    id: r.tx.id, blockNumber: r.block, blockTimeStamp: r.ms, fee: Number(r.energyFee + r.netFee), contractResult: [r.output.slice(2)],
    ...(contract ? { contract_address: hex41(r.tx.to ?? (r.output as Address)) } : {}),
    receipt: { ...(contract ? { result: r.result, energy_usage_total: Number(r.energy), energy_fee: Number(r.energyFee) } : {}), ...(r.netFee ? { net_fee: Number(r.netFee) } : { net_usage: r.tx.size }) },
    ...(r.logs.length ? { log: r.logs.map((l) => ({ address: l.address.slice(2).toLowerCase(), topics: l.topics.map((t) => t.slice(2)), data: l.data.slice(2) })) } : {}),
    ...(r.result === 'SUCCESS' ? {} : { result: 'FAILED', resMessage: toHex(r.result === 'REVERT' ? 'REVERT opcode executed' : 'Not enough energy').slice(2) }),
  }
}
