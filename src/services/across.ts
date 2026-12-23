import { type Address, type Hex, isAddressEqual, pad, parseEventLogs } from 'viem'
import { type EvmChain, sim } from '../chains/evm.ts'
import type { GatewayRequest, Reply } from '../gateway.ts'
import type { Rng } from '../rng.ts'
import type { Part, World } from '../world.ts'

/** What a chain must do to take part: an EvmChain, or anything that behaves like one (the Tron chain). */
export type AcrossChain = Pick<EvmChain, 'id' | 'invoke'> & {
  onLog(cb: (log: { address: Address; topics: Hex[]; data: Hex; transactionHash: Hex }) => void): void
  place(contract: { code: string }, at: Address): Promise<unknown>
  landed(tx: Hex): Promise<{ logs: unknown[] }>
}
export interface AcrossOptions {
  hosts?: string[]
  /** The SpokePool of each simulated chain; its code is placed there. */
  spokes: Map<AcrossChain, Address>
  /** Share of deposits no relayer takes: they expire and come back to the depositor. */
  unfilled?: number
}
interface Transfer {
  origin: AcrossChain
  tx: Hex
  deadline: number
  fill?: Hex
  /** The API learns about a fill or refund a little later than the chain. */
  knownAt?: number
  refunded?: boolean
}
type Deposit = ReturnType<typeof deposits>[number]
const deposits = (logs: Parameters<typeof parseEventLogs>[0]['logs']) => parseEventLogs({ abi: sim.SimSpokePool.abi, eventName: 'FundsDeposited', logs })

/** The Across bridge: its fee API, the relayers that pay on the other side, and the refunds of what nobody took. */
export class Across implements Part {
  readonly name = 'most Across'
  private readonly world: World
  private readonly o: AcrossOptions
  private readonly rng: Rng
  private readonly byTx = new Map<string, Transfer>()
  private readonly chains: AcrossChain[]
  /** Depositors (lower case) whose transfer no relayer took: their payment fails through nobody's fault. */
  readonly untaken = new Set<string>()
  private off = 0
  private stopped = false

  private constructor(world: World, o: AcrossOptions) {
    this.world = world
    this.o = o
    this.rng = world.rng.fork('across')
    this.chains = [...o.spokes.keys()]
  }

  static async start(world: World, o: AcrossOptions): Promise<Across> {
    const a = new Across(world, o)
    for (const [chain, spoke] of o.spokes) await a.watch(chain, spoke)
    for (const h of o.hosts ?? ['app.across.to']) world.gateway.route(h, (q) => a.api(q))
    return world.add(a)
  }

  /** A chain that joins after the start. */
  async add(chain: AcrossChain, spoke: Address): Promise<void> {
    this.o.spokes.set(chain, spoke)
    this.chains.push(chain)
    await this.watch(chain, spoke)
  }

  private async watch(chain: AcrossChain, spoke: Address): Promise<void> {
    await chain.place(sim.SimSpokePool, spoke)
    chain.onLog((log) => {
      if (isAddressEqual(log.address, spoke) && log.topics[0] === DEPOSITED && !this.byTx.has(log.transactionHash)) void this.carry(chain, spoke, log.transactionHash)
    })
  }

  readonly troubles: Part['troubles'] = [
    {
      text: 'nikt nie obsługuje przelewów',
      begin: () => {
        this.off++
        return () => void this.off--
      },
    },
  ]

  stop(): void {
    this.stopped = true
  }

  private async carry(origin: AcrossChain, spoke: Address, tx: Hex): Promise<void> {
    const r = this.rng.fork(tx)
    const clock = this.world.clock
    const t: Transfer = { origin, tx, deadline: Infinity }
    this.byTx.set(tx, t)
    const read = async (): Promise<Deposit> => {
      const receipt = await origin.landed(tx) // read again each time: a reorganisation may have given it another number
      return deposits(receipt.logs as Parameters<typeof deposits>[0])[0]
    }
    try {
      await clock.sleep(r.int(2, 20) * 1000)
      let d = await read()
      t.deadline = Number(d.args.fillDeadline)
      const to = this.chains.find((c) => c.id === Number(d.args.destinationChainId))
      const wanted = to && !r.chance(this.o.unfilled ?? 0.05)
      if (!wanted) this.untaken.add(`0x${d.args.depositor.slice(-40)}`.toLowerCase())
      while (wanted && !this.stopped && clock.now() / 1000 < t.deadline - 60) {
        if (this.off) {
          await clock.sleep(5_000)
          continue
        }
        d = await read()
        const a = d.args
        const hash = await to.invoke(this.o.spokes.get(to)!, sim.SimSpokePool.abi, 'fill', [
          BigInt(origin.id), a.depositId,
          { depositor: a.depositor, recipient: a.recipient, inputToken: a.inputToken, outputToken: a.outputToken, inputAmount: a.inputAmount, outputAmount: a.outputAmount,
            destinationChainId: a.destinationChainId, quoteTimestamp: a.quoteTimestamp, fillDeadline: a.fillDeadline, message: a.message, refunded: false },
        ])
        await to.landed(hash)
        t.fill = hash
        t.knownAt = clock.now() + r.int(1, 25) * 1000
        return
      }
      await clock.until((t.deadline + r.int(1_800, 7_200)) * 1000)
      if (this.stopped) return
      d = await read()
      await origin.landed(await origin.invoke(spoke, sim.SimSpokePool.abi, 'refund', [d.args.depositId]))
      t.refunded = true
      t.knownAt = clock.now() + r.int(5, 60) * 1000
    } catch (e) {
      if (!this.stopped) this.world.fail('symulator', `Most nie dokończył przelewu ${tx}: ${(e as Error).message}`)
    }
  }

  private api(q: GatewayRequest): Reply {
    const u = new URL(q.path, 'http://x')
    const now = Math.floor(this.world.clock.now() / 1000)
    if (u.pathname.endsWith('/suggested-fees')) {
      const amount = BigInt(u.searchParams.get('amount') ?? '0')
      const fee = bridgeFee(amount, u.searchParams.get('destinationChainId') === TRON)
      const low = amount < 500_000n
      // the real API quotes the time of a past block; "now" is ahead of a 12 s chain's head and the contract refuses it
      return {
        body: {
          estimatedFillTimeSec: 4, timestamp: String(now - 60), isAmountTooLow: low, spokePoolAddress: '', exclusiveRelayer: pad('0x', { size: 20 }), exclusivityDeadline: 0,
          totalRelayFee: { pct: '0', total: String(fee) }, limits: { minDeposit: '500000', maxDeposit: '5000000000000', maxDepositInstant: '1000000000000' },
          fillDeadline: String(now + 7_200), outputAmount: String(low ? 0n : amount - fee),
        },
      }
    }
    if (u.pathname.endsWith('/deposit/status')) {
      const t = this.byTx.get(u.searchParams.get('depositTxnRef') ?? u.searchParams.get('depositTxHash') ?? '')
      if (!t || t.deadline === Infinity) return { status: 404, body: { error: 'DepositNotFoundException', message: 'Deposit not found given the provided constraints' } }
      const known = t.knownAt !== undefined && t.knownAt <= this.world.clock.now()
      const status = known ? (t.fill ? 'filled' : 'refunded') : now > t.deadline ? 'expired' : 'pending'
      return { body: { status, originChainId: t.origin.id, depositTxnRef: t.tx, ...(known && t.fill ? { fillTxnRef: t.fill, fillTx: t.fill } : {}) } }
    }
    return { status: 404, body: { error: `grosz: Across ${u.pathname} is not simulated` } }
  }
}

const TRON = '728126428'
/** What the relayers take; delivering to Tron costs them a few dollars of energy. */
export const bridgeFee = (amount: bigint, intoTron = false) => (intoTron ? 5_500_000n : 12_000n) + amount / 8_000n
const DEPOSITED = '0x32ed1a409ef04c7b0227189c3a103dc5ac10e775a15b785dcc510201f7c25ad3'
