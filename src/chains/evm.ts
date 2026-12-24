import {
  type Abi, type Account as ViemAccount, type Address, type Hex, type PublicClient, concat, createPublicClient, createWalletClient,
  encodeAbiParameters, encodeFunctionData, erc20Abi, getAddress, http, isAddressEqual, keccak256, parseEventLogs, parseTransaction,
  recoverTransactionAddress, toHex, zeroAddress,
} from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import type { Account, Asset, Holding } from '../case.ts'
import type { Reply } from '../gateway.ts'
import { freePort } from '../net.ts'
import type { Program } from '../processes.ts'
import { anvilBinary } from '../tools.ts'
import type { Part, World } from '../world.ts'
import * as sim from './evm-contracts.gen.ts'

export { sim }
export const MULTICALL3: Address = '0xcA11bde05977b3631167028862bE2a173976CA11'
const POOL_INIT_CODE_HASH = '0xe34f199b19b2b4f47f68442619d555527d244f78a3297ea89325f843f87b8b54'

interface RpcCall {
  id: number
  method: string
  params?: any[]
}
const pendingTx = (h: { hash: Hex; raw: Hex; from: Address }) => {
  const t = parseTransaction(h.raw)
  return { hash: h.hash, from: h.from, to: t.to ?? null, nonce: toHex(t.nonce ?? 0), gas: toHex(t.gas ?? 0n), value: toHex(t.value ?? 0n), input: t.data ?? '0x',
    chainId: toHex(t.chainId ?? 0), type: '0x2', maxFeePerGas: toHex(t.maxFeePerGas ?? 0n), maxPriorityFeePerGas: toHex(t.maxPriorityFeePerGas ?? 0n), gasPrice: toHex(t.maxFeePerGas ?? 0n),
    accessList: [], r: t.r, s: t.s, v: toHex(t.yParity ?? 0), yParity: toHex(t.yParity ?? 0), blockHash: null, blockNumber: null, transactionIndex: null }
}

export interface EvmOptions {
  id: number
  name: string
  blockMs?: number
  native?: { symbol: string; usd: number }
  /** Deepest reorganisation this chain can have; keep it below the depth at which the product trusts a payment. */
  maxReorg?: number
}
export interface Token extends Asset {
  address: Address
}

/** An EVM chain that starts empty and lives in memory. The simulator mines its blocks, so time and stalls are ours. */
export class EvmChain implements Part {
  readonly name: string
  readonly id: number
  readonly native: Asset
  readonly tokens: Token[] = []
  readonly client: PublicClient
  /** Balance reads made in the same moment travel as one Multicall3 call. */
  private readonly reader: PublicClient
  /** Give this one to the product: calls pass the gateway and can break. */
  readonly rpc: string
  /** Straight to the node, for the simulator itself. */
  readonly direct: string
  readonly faucet = privateKeyToAccount(keccak256('0x6661756365740a'))
  private readonly world: World
  private readonly options: EvmOptions
  private node: Program | undefined
  private lastBlock = 0
  private stalled = 0
  private holding = 0
  private held: { hash: Hex; raw: Hex; from: Address }[] = []
  private mining: Promise<unknown> = Promise.resolve()
  private nonce = 0
  /** Pending while blocks are being replaced: a transaction that arrives in the middle would be lost by the node. */
  private settled: Promise<unknown> = Promise.resolve()
  private readonly sending = new Set<Promise<Hex>>()
  private readonly listeners: ((log: { address: Address; topics: [Hex, ...Hex[]] | []; data: Hex; transactionHash: Hex; blockNumber: bigint }) => void)[] = []
  private seenBlock = 0n

  constructor(world: World, options: EvmOptions, port: number) {
    this.world = world
    this.options = options
    this.name = options.name
    this.id = options.id
    this.native = { symbol: options.native?.symbol ?? 'ETH', chain: options.name, decimals: 18, usd: options.native?.usd ?? 3000 }
    this.direct = `http://127.0.0.1:${port}`
    const host = `${options.name.toLowerCase().replaceAll(' ', '-')}.rpc`
    world.gateway.route(host, async (req) => (await this.settled, this.holding ? this.answerHolding(req.json()) : this.direct))
    world.gateway.routeSockets(host, this.direct)
    this.rpc = world.gateway.url(host)
    this.client = createPublicClient({ transport: http(this.direct, { retryCount: 0 }), pollingInterval: 50 })
    this.reader = createPublicClient({
      chain: { id: this.id, name: this.name, nativeCurrency: { name: this.native.symbol, symbol: this.native.symbol, decimals: 18 }, rpcUrls: { default: { http: [this.direct] } }, contracts: { multicall3: { address: MULTICALL3 } } },
      transport: http(this.direct, { retryCount: 0 }),
      batch: { multicall: true },
    })
  }

  static async start(world: World, options: EvmOptions): Promise<EvmChain> {
    const port = await freePort()
    const chain = new EvmChain(world, options, port)
    chain.node = await world.run(
      {
        name: `${chain.name}-node`,
        command: anvilBinary(),
        args: ['--port', String(port), '--chain-id', String(options.id), '--network', 'ethereum', '--no-mining', '--order', 'fifo', '--gas-price', '0',
          '--block-base-fee-per-gas', '0', '--timestamp', String(Math.floor(world.clock.now() / 1000) - 3600), '--accounts', '1', '--silent'],
        simulatedTime: false,
        ready: async () => (await chain.client.getChainId()) === options.id,
      },
      { breakable: false },
    )
    await chain.call('anvil_setBalance', [chain.faucet.address, '0xffffffffffffffffffffffff'])
    await chain.place(sim.SimMulticall3, MULTICALL3)
    await chain.mine()
    world.clock.onTick((now) => chain.tick(now))
    return world.add(chain)
  }

  call<T = unknown>(method: string, params: unknown[]): Promise<T> {
    return this.client.request({ method, params } as never) as Promise<T>
  }

  stop(): void {
    this.node?.kill()
  }

  // ── blocks ───────────────────────────────────────────────────────────────────

  private async tick(now: number): Promise<void> {
    if (this.stalled || now - this.lastBlock < (this.options.blockMs ?? 2_000)) return
    await this.mine(now)
  }

  async mine(now = this.world.clock.now()): Promise<void> {
    this.lastBlock = now
    this.mining = this.mining.then(async () => {
      const next = async () => {
        const latest = await this.client.getBlock()
        const timestamp = BigInt(Math.floor(now / 1000))
        await this.call('evm_mine', [{ timestamp: Number(timestamp > latest.timestamp ? timestamp : latest.timestamp + 1n) }])
      }
      // a reorg can put another block on top between the read and the call
      await next().catch(next)
      await this.deliver()
    })
    await this.mining
  }

  /** Hands every new log to the simulated services (bridges watch their contracts this way). */
  private async deliver(): Promise<void> {
    if (!this.listeners.length) return
    const head = await this.client.getBlockNumber({ cacheTime: 0 })
    if (head <= this.seenBlock) return
    const logs = await this.client.getLogs({ fromBlock: this.seenBlock + 1n, toBlock: head })
    this.seenBlock = head
    for (const l of logs) for (const f of this.listeners) f({ ...l, transactionHash: l.transactionHash!, blockNumber: l.blockNumber! })
  }

  onLog(fn: EvmChain['listeners'][number]): void {
    this.listeners.push(fn)
  }

  readonly troubles: Part['troubles'] = [
    {
      text: 'nie ma nowych bloków',
      begin: () => {
        this.stalled++
        return () => void this.stalled--
      },
    },
    {
      text: 'transakcje przyjęte, ale wiszą w kolejce',
      begin: () => {
        this.holding++
        return async () => {
          if (--this.holding) return
          for (const { raw } of this.held.splice(0)) await this.call('eth_sendRawTransaction', [raw]).catch(() => {}) // a bad one is dropped, as in a real queue
        }
      },
    },
    { text: 'cofnięcie ostatnich bloków', begin: async () => (await this.reorg(), () => {}) },
  ]

  /** The node says yes to a transaction and nobody mines it. Everything else it answers as usual. */
  private async answerHolding(q: RpcCall | RpcCall[]): Promise<Reply> {
    const one = async ({ id, method, params }: RpcCall) => {
      try {
        const mine = this.held.find((h) => h.hash === params?.[0])
        if (method === 'eth_getTransactionByHash' && mine) return { id, jsonrpc: '2.0', result: pendingTx(mine) }
        if (method !== 'eth_sendRawTransaction') {
          const result = await this.call<Hex>(method, params ?? [])
          const extra = method === 'eth_getTransactionCount' && params?.[1] === 'pending' ? this.held.filter((h) => isAddressEqual(h.from, params[0])).length : 0
          return { id, jsonrpc: '2.0', result: extra ? toHex(BigInt(result) + BigInt(extra)) : result }
        }
        const raw = params![0] as Hex
        const hash = keccak256(raw)
        if (!this.held.some((h) => h.hash === hash)) this.held.push({ hash, raw, from: await recoverTransactionAddress({ serializedTransaction: raw as never }) })
        return { id, jsonrpc: '2.0', result: hash }
      } catch (e) {
        const { code = -32000, details, message, data } = e as { code?: number; details?: string; message: string; data?: Hex }
        return { id, jsonrpc: '2.0', error: { code, message: details ?? message, ...(data ? { data } : {}) } }
      }
    }
    return { body: Array.isArray(q) ? await Promise.all(q.map(one)) : await one(q) }
  }

  /** The last blocks are replaced; their transactions go back to the queue and land again, a little later. */
  private async reorg(): Promise<void> {
    const depth = Math.min(this.options.maxReorg ?? 0, Number(await this.client.getBlockNumber({ cacheTime: 0 })) - 2)
    if (depth < 1) return
    this.mining = this.settled = this.mining.then(async () => {
      await Promise.allSettled([...this.sending, new Promise((r) => setTimeout(r, 30))]) // what is on its way gets into the queue
      const head = await this.client.getBlockNumber({ cacheTime: 0 })
      const hashes: Hex[] = []
      for (let n = head - BigInt(depth) + 1n; n <= head; n++) hashes.push(...(await this.client.getBlock({ blockNumber: n })).transactions)
      const queue = await this.call<Record<'pending' | 'queued', Record<string, Record<string, { hash: Hex }>>>>('txpool_content', [])
      for (const byNonce of [...Object.values(queue.pending), ...Object.values(queue.queued)]) hashes.push(...Object.values(byNonce).map((t) => t.hash))
      const raw = await Promise.all(hashes.map((h) => this.call<Hex>('eth_getRawTransactionByHash', [h])))
      await this.call('anvil_dropAllTransactions', []) // the node loses transactions whose predecessors come back after them
      await this.call('anvil_reorg', [depth, []])
      this.seenBlock = head - BigInt(depth)
      // one that the shorter chain can no longer pay for is gone, as on a real chain
      for (const r of raw) await this.call('eth_sendRawTransaction', [r]).catch(() => {})
    })
    await this.mining
  }

  // ── building the world ───────────────────────────────────────────────────────

  /** Puts a simulated contract where the real one lives. */
  async place(contract: { code: string }, at: Address): Promise<Address> {
    await this.call('anvil_setCode', [at, contract.code])
    return at
  }

  async token(t: { symbol: string; decimals: number; usd: number; at: Address; name?: string; silent?: boolean }): Promise<Token> {
    t = { ...t, at: getAddress(t.at.toLowerCase()) }
    await this.place(sim.SimToken, t.at)
    await this.act(t.at, sim.SimToken.abi, 'init', [t.name ?? t.symbol, t.symbol, t.decimals, t.silent ?? false])
    const token: Token = { symbol: t.symbol, chain: this.name, decimals: t.decimals, usd: t.usd, address: t.at }
    this.tokens.push(token)
    return token
  }

  async wrapped(at: Address): Promise<Token> {
    await this.place(sim.SimWrapped, at)
    await this.act(at, sim.SimWrapped.abi, 'init', [`Wrapped ${this.native.symbol}`, `W${this.native.symbol}`])
    const token: Token = { ...this.native, symbol: `W${this.native.symbol}`, address: at }
    this.tokens.push(token)
    return token
  }

  /** A Uniswap v3 pool at its CREATE2 address, with a price that follows from what the two tokens are worth. */
  async pool(factory: Address, a: Token, b: Token, fee = 500): Promise<Address> {
    const [t0, t1] = a.address.toLowerCase() < b.address.toLowerCase() ? [a, b] : [b, a]
    const salt = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'address' }, { type: 'uint24' }], [t0.address, t1.address, fee]))
    const at = getAddress(`0x${keccak256(concat(['0xff', factory, salt, POOL_INIT_CODE_HASH])).slice(26)}`)
    await this.place(sim.SimPool, at)
    const price = (t0.usd / 10 ** t0.decimals) / (t1.usd / 10 ** t1.decimals) // t1 base units per t0 base unit
    const tick = Math.floor(Math.log(price) / Math.log(1.0001))
    // virtual reserves worth about a billion USD, so the depth guard never trips
    const liquidity = BigInt(Math.round(Math.sqrt((1e9 / t0.usd) * 10 ** t0.decimals * ((1e9 / t1.usd) * 10 ** t1.decimals))))
    await this.act(at, sim.SimPool.abi, 'set', [tick, liquidity])
    return at
  }

  /** A setup call by the faucet, mined at once. */
  async act(to: Address, abi: Abi | readonly unknown[], functionName: string, args: unknown[], value = 0n): Promise<Hex> {
    const hash = await this.invoke(to, abi, functionName, args, value)
    await this.mine()
    await this.landed(hash)
    return hash
  }

  /** A contract call by the faucet, left for the next block: this is how simulated services act on the chain. */
  invoke(to: Address, abi: Abi | readonly unknown[], functionName: string, args: unknown[], value = 0n): Promise<Hex> {
    return this.send(this.faucet, { to, data: encodeFunctionData({ abi: abi as Abi, functionName, args }), value })
  }

  async deploy(code: Hex): Promise<Address> {
    const hash = await this.send(this.faucet, { data: code })
    await this.mine()
    const r = await this.landed(hash)
    return r.contractAddress!
  }

  // ── people ───────────────────────────────────────────────────────────────────

  async send(from: ViemAccount & { type: 'local' }, tx: { to?: Address; data?: Hex; value?: bigint; gas?: bigint }): Promise<Hex> {
    await this.settled
    const sent = this.sign(from, tx)
    this.sending.add(sent)
    return sent.finally(() => this.sending.delete(sent))
  }

  private async sign(from: ViemAccount & { type: 'local' }, tx: { to?: Address; data?: Hex; value?: bigint; gas?: bigint }): Promise<Hex> {
    const nonce = from === this.faucet ? this.nonce++ : await this.client.getTransactionCount({ address: from.address, blockTag: 'pending' })
    const wallet = createWalletClient({ account: from, transport: http(this.direct) })
    return wallet.sendTransaction({ ...tx, gas: tx.gas ?? 6_000_000n, nonce, maxFeePerGas: 0n, maxPriorityFeePerGas: 0n, type: 'eip1559', chain: null, chainId: this.id } as never)
  }

  /** Waits (in simulated time, across stalls and reorgs) until a transaction is in a block. */
  async landed(hash: Hex): Promise<Awaited<ReturnType<PublicClient['getTransactionReceipt']>>> {
    const until = this.world.clock.now() + 3_600_000
    for (;;) {
      const r = await this.client.getTransactionReceipt({ hash }).catch(() => undefined)
      if (r?.status === 'success') return r
      if (r) throw new Error(`transaction ${hash} reverted on ${this.name}`)
      if (this.world.clock.now() > until) throw new Error(`transaction ${hash} never landed on ${this.name}`)
      await new Promise((r) => setTimeout(r, 20))
    }
  }

  /** New money for someone. */
  async give(asset: Asset | Token, to: Address, amount: bigint): Promise<void> {
    if (!('address' in asset)) return void (await this.landed(await this.send(this.faucet, { to, value: amount })))
    const data = asset.symbol === `W${this.native.symbol}`
      ? undefined
      : encodeFunctionData({ abi: sim.SimToken.abi, functionName: 'mint', args: [to, amount] })
    if (data) return void (await this.landed(await this.send(this.faucet, { to: asset.address, data })))
    await this.send(this.faucet, { to: asset.address, value: amount })
    await this.landed(await this.pay(this.faucet, asset, to, amount))
  }

  /** A plain transfer, the way a wallet or an exchange sends it. */
  pay(from: ViemAccount & { type: 'local' }, asset: Asset | Token, to: Address, amount: bigint): Promise<Hex> {
    if (!('address' in asset)) return this.send(from, { to, value: amount })
    return this.send(from, { to: asset.address, data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [to, amount] }) })
  }

  /** Everything `address` holds here, straight from the chain. */
  account(label: string, address: Address): Account {
    return { label: `${label} ${address} (${this.name})`, read: () => this.holdings(address) }
  }

  async holdings(address: Address): Promise<Holding[]> {
    const [native, ...tokens] = await Promise.all([
      this.reader.getBalance({ address }),
      ...this.tokens.map((t) => this.balance(t, address)),
    ])
    return [{ asset: this.native, amount: native }, ...this.tokens.map((asset, i) => ({ asset, amount: tokens[i] }))]
  }

  balance(t: Token, who: Address): Promise<bigint> {
    return this.reader.readContract({ address: t.address, abi: erc20Abi, functionName: 'balanceOf', args: [who] })
  }
}

export { keccak256, parseEventLogs, privateKeyToAccount, zeroAddress }
