// A Solana network in memory: the real virtual machine (LiteSVM) behind a JSON-RPC written here. Slots follow the simulated
// clock, reads at confirmed/finalized see the past, and the network can stall, hold or drop transactions.
import { createHash } from 'node:crypto'
import {
  type AccountInfo, type AddressLookupTableAccount, Keypair, PublicKey, SystemProgram, TransactionInstruction, TransactionMessage, VersionedTransaction,
} from '@solana/web3.js'
import { Clock as SvmClock, FailedTransactionMetadata, LiteSVM, type TransactionMetadata } from 'litesvm'
import type { Account, Asset, Holding } from '../case.ts'
import type { Reply } from '../gateway.ts'
import type { Part, World } from '../world.ts'

export const TOKEN_PROGRAM = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA')
export const TOKEN_2022_PROGRAM = new PublicKey('TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb')
export const ATA_PROGRAM = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL')
export const ALT_PROGRAM = new PublicKey('AddressLookupTab1e1111111111111111111111111')
export const WSOL_MINT = new PublicKey('So11111111111111111111111111111111111111112')

const SLOT_MS = 400
const CONFIRMED_AFTER = 2
const FINALIZED_AFTER = 32
const BLOCKHASH_SLOTS = 150
const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
const TX_ERRORS = 'AccountInUse AccountLoadedTwice AccountNotFound ProgramAccountNotFound InsufficientFundsForFee InvalidAccountForFee AlreadyProcessed BlockhashNotFound CallChainTooDeep MissingSignatureForFee InvalidAccountIndex SignatureFailure InvalidProgramForExecution SanitizeFailure ClusterMaintenance AccountBorrowOutstanding WouldExceedMaxBlockCostLimit UnsupportedVersion InvalidWritableAccount WouldExceedMaxAccountCostLimit WouldExceedAccountDataBlockLimit TooManyAccountLocks AddressLookupTableNotFound InvalidAddressLookupTableOwner InvalidAddressLookupTableData InvalidAddressLookupTableIndex InvalidRentPayingAccount WouldExceedMaxVoteCostLimit WouldExceedAccountDataTotalLimit MaxLoadedAccountsDataSizeExceeded ResanitizationNeeded InvalidLoadedAccountsDataSizeLimit UnbalancedTransaction ProgramCacheHitMaxLimit CommitCancelled'.split(' ')
const IX_ERRORS = 'GenericError InvalidArgument InvalidInstructionData InvalidAccountData AccountDataTooSmall InsufficientFunds IncorrectProgramId MissingRequiredSignature AccountAlreadyInitialized UninitializedAccount UnbalancedInstruction ModifiedProgramId ExternalAccountLamportSpend ExternalAccountDataModified ReadonlyLamportChange ReadonlyDataModified DuplicateAccountIndex ExecutableModified RentEpochModified NotEnoughAccountKeys AccountDataSizeChanged AccountNotExecutable AccountBorrowFailed AccountBorrowOutstanding DuplicateAccountOutOfSync InvalidError ExecutableDataModified ExecutableLamportChange ExecutableAccountNotRentExempt UnsupportedProgramId CallDepth MissingAccount ReentrancyNotAllowed MaxSeedLengthExceeded InvalidSeeds InvalidRealloc ComputationalBudgetExceeded PrivilegeEscalation ProgramEnvironmentSetupFailure ProgramFailedToComplete ProgramFailedToCompile Immutable IncorrectAuthority AccountNotRentExempt InvalidAccountOwner ArithmeticOverflow UnsupportedSysvar IllegalOwner MaxAccountsDataAllocationsExceeded MaxAccountsExceeded MaxInstructionTraceLengthExceeded BuiltinProgramsMustConsumeComputeUnits'.split(' ')

export function base58(bytes: Uint8Array): string {
  let n = bytes.length ? BigInt(`0x${Buffer.from(bytes).toString('hex')}`) : 0n
  let out = ''
  for (; n > 0n; n /= 58n) out = BASE58[Number(n % 58n)] + out
  for (let i = 0; i < bytes.length && bytes[i] === 0; i++) out = `1${out}`
  return out
}

export const ata = (owner: PublicKey, mint: PublicKey, program = TOKEN_PROGRAM): PublicKey =>
  PublicKey.findProgramAddressSync([owner.toBytes(), program.toBytes(), mint.toBytes()], ATA_PROGRAM)[0]

const meta = (pubkey: PublicKey, isWritable = false, isSigner = false) => ({ pubkey, isWritable, isSigner })
export const createAta = (payer: PublicKey, owner: PublicKey, mint: PublicKey, program = TOKEN_PROGRAM): TransactionInstruction =>
  new TransactionInstruction({
    programId: ATA_PROGRAM,
    keys: [meta(payer, true, true), meta(ata(owner, mint, program), true), meta(owner), meta(mint), meta(SystemProgram.programId), meta(program)],
    data: Buffer.from([1]), // idempotent
  })
const amountData = (op: number, amount: bigint, decimals?: number) => {
  const b = Buffer.alloc(decimals === undefined ? 9 : 10)
  b[0] = op
  b.writeBigUInt64LE(amount, 1)
  if (decimals !== undefined) b[9] = decimals
  return b
}
export const transferChecked = (from: PublicKey, mint: PublicKey, to: PublicKey, owner: PublicKey, amount: bigint, decimals: number, program = TOKEN_PROGRAM) =>
  new TransactionInstruction({ programId: program, keys: [meta(from, true), meta(mint), meta(to, true), meta(owner, false, true)], data: amountData(12, amount, decimals) })

export interface SolanaToken extends Asset {
  mint: PublicKey
  program: PublicKey
}
type Info = AccountInfo<Uint8Array>
interface Sent {
  signature: string
  wire: Uint8Array
  tx: VersionedTransaction
  /** Where it landed; 0 while it waits. */
  slot: number
  blockTime: number
  err: unknown
  logs: string[]
  detail?: Record<string, any>
  /** Set when it will never be confirmed: the slot it was seen in. */
  dropped?: number
  gone?: boolean
}
interface Call {
  id: number
  method: string
  params?: any[]
}
class RpcError extends Error {
  readonly code: number
  readonly data: unknown
  constructor(code: number, message: string, data?: unknown) {
    super(message)
    this.code = code
    this.data = data
  }
}

const isTokenProgram = (owner: PublicKey) => owner.equals(TOKEN_PROGRAM) || owner.equals(TOKEN_2022_PROGRAM)
const u64 = (d: Uint8Array, at: number) => Buffer.from(d.buffer, d.byteOffset, d.length).readBigUInt64LE(at)
const u32 = (d: Uint8Array, at: number) => Buffer.from(d.buffer, d.byteOffset, d.length).readUInt32LE(at)
const key = (d: Uint8Array, at: number) => new PublicKey(d.subarray(at, at + 32)).toBase58()
/** A token account, if that is what these bytes are. */
function tokenAccount(a: Info | null) {
  if (!a || !isTokenProgram(a.owner)) return
  const d = a.data
  if (d.length !== 165 && !(d.length > 165 && d[165] === 2)) return
  return {
    mint: key(d, 0), owner: key(d, 32), amount: u64(d, 64), delegate: u32(d, 72) ? key(d, 76) : undefined,
    state: ['uninitialized', 'initialized', 'frozen'][d[108]], native: u32(d, 109) === 1, delegated: u64(d, 121),
    closeAuthority: u32(d, 129) ? key(d, 133) : undefined,
  }
}
const uiAmount = (amount: bigint, decimals: number) => ({
  amount: String(amount), decimals, uiAmount: Number(amount) / 10 ** decimals, uiAmountString: String(Number(amount) / 10 ** decimals),
})

export class SolanaChain implements Part {
  readonly name: string
  readonly native: Asset
  readonly tokens: SolanaToken[] = []
  /** Give this one to the product: calls pass the gateway and can break. */
  readonly rpc: string
  readonly svm: LiteSVM
  readonly faucet: Keypair
  private readonly world: World
  private slot = 1_000
  private lastSlotAt: number
  private readonly blockTimes = new Map<number, number>()
  /** Blockhash → the slot it was current in. */
  private readonly hashes = new Map<string, number>()
  private readonly history = new Map<string, { slot: number; account: Info | null }[]>()
  private readonly sent = new Map<string, Sent>()
  private readonly byAddress = new Map<string, Sent[]>()
  private queue: Sent[] = []
  private stalled = 0
  private holding = 0
  private dropUntil = 0

  constructor(world: World, o: { name?: string; usd?: number } = {}) {
    this.world = world
    this.name = o.name ?? 'Solana'
    this.native = { symbol: 'SOL', chain: this.name, decimals: 9, usd: o.usd ?? 150 }
    this.svm = new LiteSVM().withBlockhashCheck(false).withTransactionHistory(0n).withLogBytesLimit(100_000n) // blockhashes and repeats are judged here
    this.lastSlotAt = world.clock.now()
    this.newSlot(this.slot, this.lastSlotAt)
    this.faucet = Keypair.fromSeed(createHash('sha256').update('grosz solana faucet').digest())
    this.setAccount(this.faucet.publicKey, { lamports: 1_000_000_000_000_000, data: new Uint8Array(), owner: SystemProgram.programId, executable: false })
    const wsol = Buffer.alloc(82)
    wsol[44] = 9
    wsol[45] = 1
    this.setAccount(WSOL_MINT, { lamports: this.rent(82), data: wsol, owner: TOKEN_PROGRAM, executable: false })
    const host = `${this.name.toLowerCase().replaceAll(' ', '-')}.rpc`
    world.gateway.route(host, (q) => this.answer(q.json()))
    this.rpc = world.gateway.url(host)
  }

  static async start(world: World, options: { name?: string; usd?: number } = {}): Promise<SolanaChain> {
    const chain = new SolanaChain(world, options)
    world.clock.onTick((now) => chain.tick(now))
    return world.add(chain)
  }

  stop(): void {}

  readonly troubles: Part['troubles'] = [
    {
      text: 'nie ma nowych bloków',
      begin: () => {
        this.stalled++
        return () => {
          if (--this.stalled) return
          this.lastSlotAt = this.world.clock.now()
          this.flush()
        }
      },
    },
    {
      text: 'transakcje przyjęte, ale wiszą w kolejce',
      begin: () => {
        this.holding++
        return () => {
          this.holding--
          this.flush()
        }
      },
    },
    {
      text: 'transakcje z najbliższych 30 s przetworzone, ale nigdy niepotwierdzone i porzucone',
      begin: () => {
        this.dropUntil = this.world.clock.now() + 30_000
        return () => {}
      },
    },
  ]

  // ── slots ────────────────────────────────────────────────────────────────────

  private tick(now: number): void {
    if (this.stalled) return
    const n = Math.floor((now - this.lastSlotAt) / SLOT_MS)
    if (n < 1) return
    for (let i = 1; i <= n; i++) this.newSlot(this.slot + 1, this.lastSlotAt + i * SLOT_MS)
    this.lastSlotAt += n * SLOT_MS
  }

  private newSlot(slot: number, at: number): void {
    this.slot = slot
    this.blockTimes.set(slot, Math.floor(at / 1000))
    this.hashes.set(base58(createHash('sha256').update(`${this.name} ${slot}`).digest()), slot)
    this.svm.setClock(new SvmClock(BigInt(slot), 0n, 0n, 0n, BigInt(Math.floor(at / 1000))))
  }

  private latestHash(): string {
    return base58(createHash('sha256').update(`${this.name} ${this.slot}`).digest())
  }

  private at(commitment?: string): number {
    return this.slot - (commitment === 'processed' ? 0 : commitment === 'confirmed' ? CONFIRMED_AFTER : FINALIZED_AFTER)
  }

  private level(slot: number): 'processed' | 'confirmed' | 'finalized' {
    return this.slot - slot >= FINALIZED_AFTER ? 'finalized' : this.slot - slot >= CONFIRMED_AFTER ? 'confirmed' : 'processed'
  }

  // ── accounts ─────────────────────────────────────────────────────────────────

  private read(address: PublicKey | string, slot = this.slot): Info | null {
    const past = this.history.get(String(address))
    if (!past) return this.svm.getAccount(new PublicKey(address)) // programs and sysvars: never changed by transactions here
    for (let i = past.length - 1; i >= 0; i--) if (past[i].slot <= slot) return past[i].account
    return null
  }

  private remember(address: PublicKey, slot: number): void {
    const a = this.svm.getAccount(address)
    const account = a && a.lamports > 0 ? { ...a, data: Uint8Array.from(a.data) } : null
    let past = this.history.get(address.toBase58())
    if (!past) this.history.set(address.toBase58(), (past = []))
    if (past.at(-1)?.slot === slot) past.pop()
    past.push({ slot, account })
  }

  /** World building: writes an account as it is, visible at once at every commitment. */
  setAccount(address: PublicKey, account: Info): void {
    this.svm.setAccount(address, account)
    this.remember(address, 0)
  }

  addProgram(id: PublicKey, soPath: string): void {
    this.svm.addProgramFromFile(id, soPath)
  }

  private rent(bytes: number): number {
    return Number(this.svm.minimumBalanceForRentExemption(BigInt(bytes)))
  }

  // ── transactions ─────────────────────────────────────────────────────────────

  private parse(wire: Uint8Array): Sent {
    const tx = VersionedTransaction.deserialize(wire)
    return { signature: base58(tx.signatures[0]), wire, tx, slot: 0, blockTime: 0, err: null, logs: [] }
  }

  private usable(tx: VersionedTransaction): boolean {
    const { recentBlockhash, compiledInstructions: [first], staticAccountKeys: keys } = tx.message
    const born = this.hashes.get(recentBlockhash)
    if (born !== undefined) return this.slot - born <= BLOCKHASH_SLOTS
    // a durable nonce: the transaction begins by advancing it
    if (!first || !keys[first.programIdIndex].equals(SystemProgram.programId) || first.data[0] !== 4) return false
    const nonce = this.read(keys[first.accountKeyIndexes[0]])
    return !!nonce && nonce.data.length === 80 && key(nonce.data, 40) === recentBlockhash
  }

  private keysOf(tx: VersionedTransaction): { all: PublicKey[]; writable: PublicKey[]; readonly: PublicKey[] } {
    const writable: PublicKey[] = []
    const readonly: PublicKey[] = []
    for (const l of tx.message.addressTableLookups) {
      const data = this.read(l.accountKey)?.data
      if (!data) continue
      const at = (i: number) => new PublicKey(data.subarray(56 + 32 * i, 88 + 32 * i))
      writable.push(...l.writableIndexes.map(at))
      readonly.push(...l.readonlyIndexes.map(at))
    }
    return { all: [...tx.message.staticAccountKeys, ...writable, ...readonly], writable, readonly }
  }

  private simulate(tx: VersionedTransaction, verify: boolean) {
    this.svm.withSigverify(verify)
    try {
      return this.svm.simulateTransaction(tx)
    } finally {
      this.svm.withSigverify(true)
    }
  }

  private fault(f: FailedTransactionMetadata): { err: unknown; logs: string[] } {
    const e = f.err() as any
    let err: unknown
    if (typeof e === 'number') err = TX_ERRORS[e]
    else if (typeof e.err === 'function') {
      const inner = e.err()
      err = { InstructionError: [e.index, typeof inner === 'number' ? IX_ERRORS[inner] : 'code' in inner ? { Custom: inner.code } : { BorshIoError: inner.msg }] }
    } else err = 'accountIndex' in e ? { InsufficientFundsForRent: { account_index: e.accountIndex } } : { DuplicateInstruction: e.index }
    return { err, logs: f.meta().logs() }
  }

  /** Takes a signed transaction into the network, or says why not (as `sendTransaction` does). */
  submit(wire: Uint8Array, { preflight = true } = {}): string {
    const s = this.parse(wire)
    if (this.sent.has(s.signature) && !this.sent.get(s.signature)!.gone) return s.signature
    if (preflight) {
      const bad = !this.usable(s.tx) ? { err: 'BlockhashNotFound', logs: [] } : undefined
      const sim = bad ? undefined : this.simulate(s.tx, true)
      const failed = bad ?? (sim instanceof FailedTransactionMetadata ? this.fault(sim) : undefined)
      if (failed) throw new RpcError(-32002, `Transaction simulation failed: ${JSON.stringify(failed.err)}`, { ...failed, accounts: null, unitsConsumed: 0 })
    }
    this.sent.set(s.signature, s)
    if (this.world.clock.now() < this.dropUntil) s.dropped = this.slot
    else if (this.stalled || this.holding) this.queue.push(s)
    else this.execute(s)
    return s.signature
  }

  private flush(): void {
    if (this.stalled || this.holding) return
    for (const s of this.queue.splice(0)) this.execute(s)
  }

  private execute(s: Sent): void {
    if (!this.usable(s.tx)) return void (s.gone = true)
    const { message } = s.tx
    const { all, writable, readonly } = this.keysOf(s.tx)
    if (message.compiledInstructions[0]?.data[0] === 4) this.svm.expireBlockhash() // a nonce cannot advance within one blockhash
    const before = all.map((k) => this.svm.getAccount(k))
    const result = this.svm.sendTransaction(s.tx)
    let done: TransactionMetadata
    if (result instanceof FailedTransactionMetadata) {
      const { err } = this.fault(result)
      if (typeof err === 'string') return void (s.gone = true) // never made it into a block
      s.err = err
      done = result.meta()
    } else done = result
    s.slot = this.slot
    s.blockTime = this.blockTimes.get(this.slot)!
    s.logs = done.logs()
    for (const k of all) this.remember(k, this.slot)
    const after = all.map((k) => this.svm.getAccount(k))
    const balances = (accounts: (Info | null)[]) =>
      accounts.flatMap((a, accountIndex) => {
        const t = tokenAccount(a)
        return t ? [{ accountIndex, mint: t.mint, owner: t.owner, programId: a!.owner.toBase58(), uiTokenAmount: uiAmount(t.amount, this.decimals(t.mint)) }] : []
      })
    s.detail = {
      fee: 5_000 * s.tx.signatures.length,
      preBalances: before.map((a) => a?.lamports ?? 0),
      postBalances: after.map((a) => a?.lamports ?? 0),
      preTokenBalances: balances(before),
      postTokenBalances: balances(after),
      innerInstructions: done.innerInstructions().flatMap((list, index) => list.length ? [{ index, instructions: list.map((i) => {
        const ix = i.instruction()
        return { programIdIndex: ix.programIdIndex(), accounts: [...ix.accounts()], data: base58(ix.data()), bytes: Uint8Array.from(ix.data()), stackHeight: i.stackHeight() }
      }) }] : []),
      loadedAddresses: { writable: writable.map(String), readonly: readonly.map(String) },
      computeUnitsConsumed: Number(done.computeUnitsConsumed()),
    }
    for (const k of new Set(all.map(String))) {
      let list = this.byAddress.get(k)
      if (!list) this.byAddress.set(k, (list = []))
      list.push(s)
    }
  }

  /** Every instruction a program has run in transactions that succeeded, inner ones too: how a simulated service watches the chain. */
  calls(program: PublicKey): { signature: string; final: boolean; accounts: PublicKey[]; data: Uint8Array }[] {
    return [...new Set(this.byAddress.get(program.toBase58()) ?? [])].filter((s) => !s.err).flatMap((s) => {
      const { all } = this.keysOf(s.tx)
      const outer = s.tx.message.compiledInstructions.map((i) => ({ programIdIndex: i.programIdIndex, accounts: [...i.accountKeyIndexes], data: i.data }))
      const inner = (s.detail!.innerInstructions as { instructions: { programIdIndex: number; accounts: number[]; bytes: Uint8Array }[] }[]).flatMap((x) => x.instructions.map((i) => ({ ...i, data: i.bytes })))
      return [...outer, ...inner].filter((i) => all[i.programIdIndex].equals(program))
        .map((i) => ({ signature: s.signature, final: this.level(s.slot) === 'finalized', accounts: i.accounts.map((n) => all[n]), data: i.data }))
    })
  }

  private status(signature: string) {
    const s = this.sent.get(signature)
    if (!s) return null
    if (s.dropped !== undefined) return this.slot - s.dropped > 30 ? null : { slot: s.dropped, confirmations: 0, err: null, status: { Ok: null }, confirmationStatus: 'processed' }
    if (!s.slot) return null
    const level = this.level(s.slot)
    return { slot: s.slot, confirmations: level === 'finalized' ? null : this.slot - s.slot, err: s.err, status: s.err ? { Err: s.err } : { Ok: null }, confirmationStatus: level }
  }

  currentSlot(): number {
    return this.slot
  }

  // ── people ───────────────────────────────────────────────────────────────────

  blockhash(): string {
    return this.latestHash()
  }

  build(payer: Keypair, instructions: TransactionInstruction[], signers: Keypair[] = [], tables: AddressLookupTableAccount[] = []): VersionedTransaction {
    const tx = new VersionedTransaction(new TransactionMessage({ payerKey: payer.publicKey, recentBlockhash: this.latestHash(), instructions }).compileToV0Message(tables))
    tx.sign([payer, ...signers])
    return tx
  }

  /** Signs and submits the way a wallet does; `landed` says how it ended. */
  async send(payer: Keypair, instructions: TransactionInstruction[], signers: Keypair[] = []): Promise<string> {
    return this.submit(this.build(payer, instructions, signers).serialize(), { preflight: false })
  }

  /** Waits (in simulated time) until a transaction is confirmed; throws if it failed or never will be. */
  async landed(signature: string): Promise<void> {
    for (;;) {
      const s = this.sent.get(signature)
      if (!s) throw new Error(`transaction ${signature} was never sent`)
      if (s.err) throw new Error(`transaction ${signature} failed on ${this.name}: ${JSON.stringify(s.err)} ${s.logs.slice(-3).join(' | ')}`)
      if (s.slot && this.slot - s.slot >= CONFIRMED_AFTER) return
      const born = this.hashes.get(s.tx.message.recentBlockhash)
      if (s.gone || (s.dropped !== undefined && this.slot - s.dropped > 30) || (!s.slot && born !== undefined && this.slot - born > BLOCKHASH_SLOTS && !this.stalled && !this.holding)) {
        s.gone = true
        throw new Error(`transaction ${signature} expired or was dropped on ${this.name}`)
      }
      await this.world.clock.sleep(500)
    }
  }

  /** The faucet acts at once, whatever trouble the network is in: this is how the world is built and people get money. */
  now(instructions: TransactionInstruction[], signers: Keypair[] = []): void {
    this.svm.expireBlockhash()
    const s = this.parse(this.build(this.faucet, instructions, signers).serialize())
    this.sent.set(s.signature, s)
    this.execute(s)
    if (s.err || !s.slot) throw new Error(`setup transaction failed on ${this.name}: ${JSON.stringify(s.err)} ${s.logs.join(' | ')}`)
    // setup is history: everyone sees it at once
    for (const k of this.keysOf(s.tx).all) {
      const past = this.history.get(k.toBase58())!
      this.history.set(k.toBase58(), [{ slot: 0, account: past.at(-1)!.account }])
    }
  }

  private decimals(mint: string): number {
    return this.read(mint)?.data[44] ?? 0
  }

  /** An SPL mint the faucet can print. `at` puts it where the real one lives. */
  token(t: { symbol: string; decimals: number; usd: number; at?: PublicKey; program?: PublicKey }): SolanaToken {
    const program = t.program ?? TOKEN_PROGRAM
    const mint = t.at ?? Keypair.fromSeed(createHash('sha256').update(`${this.name} mint ${t.symbol}`).digest()).publicKey
    if (mint.equals(WSOL_MINT)) throw new Error('wrapped SOL is built in')
    const data = Buffer.alloc(82)
    data.writeUInt32LE(1, 0)
    data.set(this.faucet.publicKey.toBytes(), 4)
    data[44] = t.decimals
    data[45] = 1
    this.setAccount(mint, { lamports: this.rent(82), data, owner: program, executable: false })
    const token = { symbol: t.symbol, chain: this.name, decimals: t.decimals, usd: t.usd, mint, program }
    this.tokens.push(token)
    return token
  }

  /** New money for someone. */
  give(asset: Asset | SolanaToken, to: PublicKey, amount: bigint): void {
    if (!('mint' in asset)) return this.now([SystemProgram.transfer({ fromPubkey: this.faucet.publicKey, toPubkey: to, lamports: amount })])
    const mintTo = new TransactionInstruction({ programId: asset.program, keys: [meta(asset.mint, true), meta(ata(to, asset.mint, asset.program), true), meta(this.faucet.publicKey, false, true)], data: amountData(7, amount) })
    this.now([createAta(this.faucet.publicKey, to, asset.mint, asset.program), mintTo])
  }

  /** A plain transfer, the way a wallet sends it; the payer opens the receiver's token account if needed. */
  pay(from: Keypair, asset: Asset | SolanaToken, to: PublicKey, amount: bigint): Promise<string> {
    if (!('mint' in asset)) return this.send(from, [SystemProgram.transfer({ fromPubkey: from.publicKey, toPubkey: to, lamports: amount })])
    return this.send(from, [
      createAta(from.publicKey, to, asset.mint, asset.program),
      transferChecked(ata(from.publicKey, asset.mint, asset.program), asset.mint, ata(to, asset.mint, asset.program), from.publicKey, amount, asset.decimals, asset.program),
    ])
  }

  /** Everything `owner` holds here, straight from the chain. */
  account(label: string, owner: PublicKey): Account {
    return { label: `${label} ${owner.toBase58()} (${this.name})`, read: async () => this.holdings(owner) }
  }

  /** SOL above the rent an account with data must keep, plus every token account it owns. */
  holdings(owner: PublicKey): Holding[] {
    const own = this.read(owner)
    const lamports = BigInt(Math.max(0, (own?.lamports ?? 0) - (own?.data.length ? this.rent(own.data.length) : 0)))
    const of = this.tokenAccounts(owner.toBase58(), this.slot)
    return [
      { asset: this.native, amount: lamports },
      ...this.tokens.map((asset) => ({ asset, amount: of.filter((x) => x.t.mint === asset.mint.toBase58()).reduce((n, x) => n + x.t.amount, 0n) })),
    ]
  }

  private tokenAccounts(owner: string, slot: number) {
    return [...this.history.keys()].flatMap((address) => {
      const a = this.read(address, slot)
      const t = tokenAccount(a)
      return t && t.owner === owner ? [{ address, a: a!, t }] : []
    })
  }

  // ── JSON-RPC ─────────────────────────────────────────────────────────────────

  private answer(q: Call | Call[]): Reply {
    const one = ({ id, method, params }: Call) => {
      try {
        const result = this.call(method, params ?? [])
        if (result === undefined) return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } }
        return { jsonrpc: '2.0', id, result }
      } catch (e) {
        const { code = -32602, message, data } = e as RpcError
        return { jsonrpc: '2.0', id, error: { code, message, data } }
      }
    }
    return { body: Array.isArray(q) ? q.map(one) : one(q) }
  }

  private encode(address: string, a: Info | null, encoding?: string) {
    if (!a) return null
    let data: unknown = [Buffer.from(a.data).toString('base64'), 'base64']
    if (encoding === 'jsonParsed' && isTokenProgram(a.owner)) {
      const t = tokenAccount(a)
      const program = a.owner.equals(TOKEN_PROGRAM) ? 'spl-token' : 'spl-token-2022'
      if (t) {
        const d = this.decimals(t.mint)
        data = { program, space: a.data.length, parsed: { type: 'account', info: {
          mint: t.mint, owner: t.owner, state: t.state, isNative: t.native, tokenAmount: uiAmount(t.amount, d),
          ...(t.delegate ? { delegate: t.delegate, delegatedAmount: uiAmount(t.delegated, d) } : {}), ...(t.closeAuthority ? { closeAuthority: t.closeAuthority } : {}),
        } } }
      } else if (a.data.length >= 82 && a.data[45] === 1) {
        data = { program, space: a.data.length, parsed: { type: 'mint', info: {
          decimals: a.data[44], supply: String(u64(a.data, 36)), isInitialized: true,
          mintAuthority: u32(a.data, 0) ? key(a.data, 4) : null, freezeAuthority: u32(a.data, 46) ? key(a.data, 50) : null,
        } } }
      }
    }
    return { data, executable: a.executable, lamports: a.lamports, owner: a.owner.toBase58(), rentEpoch: 0, space: a.data.length }
  }

  private call(method: string, params: any[]): unknown {
    const [p0, p1] = params
    const last = params.at(-1)
    const options: Record<string, any> = last && typeof last === 'object' && !Array.isArray(last) ? last : {}
    const slot = this.at(options.commitment)
    const value = (v: unknown, at = slot) => ({ context: { apiVersion: '2.3.13', slot: at }, value: v })
    const height = (s: number) => s - 100
    switch (method) {
      case 'getHealth': return 'ok'
      case 'getVersion': return { 'solana-core': '2.3.13', 'feature-set': 1 }
      case 'getGenesisHash': return '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d'
      case 'getSlot': return slot
      case 'getBlockHeight': return height(slot)
      case 'getBlockTime': return this.blockTimes.get(p0) ?? null
      case 'getEpochInfo': return { epoch: Math.floor(slot / 432_000), slotIndex: slot % 432_000, slotsInEpoch: 432_000, absoluteSlot: slot, blockHeight: height(slot), transactionCount: this.sent.size }
      case 'getLatestBlockhash': return value({ blockhash: this.latestHash(), lastValidBlockHeight: height(this.slot) + BLOCKHASH_SLOTS })
      case 'isBlockhashValid': return value(this.hashes.has(p0) && this.slot - this.hashes.get(p0)! <= BLOCKHASH_SLOTS)
      case 'getRecentPrioritizationFees': return Array.from({ length: 20 }, (_, i) => ({ slot: this.slot - i, prioritizationFee: 1_000 }))
      case 'getFeeForMessage': return value(5_000)
      case 'getMinimumBalanceForRentExemption': return this.rent(p0)
      case 'getBalance': return value(this.read(p0, slot)?.lamports ?? 0)
      case 'getAccountInfo': return value(this.encode(p0, this.read(p0, slot), options.encoding))
      case 'getMultipleAccounts': return value((p0 as string[]).map((k) => this.encode(k, this.read(k, slot), options.encoding)))
      case 'getTokenAccountsByOwner':
        return value(this.tokenAccounts(p0, slot)
          .filter((x) => (p1.programId ? x.a.owner.toBase58() === p1.programId : x.t.mint === p1.mint))
          .map((x) => ({ pubkey: x.address, account: this.encode(x.address, x.a, options.encoding) })))
      case 'getTokenAccountBalance': {
        const t = tokenAccount(this.read(p0, slot))
        if (!t) throw new RpcError(-32602, 'Invalid param: could not find account')
        return value(uiAmount(t.amount, this.decimals(t.mint)))
      }
      case 'getTokenSupply': {
        const mint = this.read(p0, slot)
        if (!mint) throw new RpcError(-32602, 'Invalid param: could not find account')
        return value(uiAmount(u64(mint.data, 36), mint.data[44]))
      }
      case 'getSignatureStatuses': return value((p0 as string[]).map((s) => this.status(s)), this.slot)
      case 'getSignaturesForAddress': {
        let list = (this.byAddress.get(p0) ?? []).filter((s) => s.slot <= slot).reverse()
        const from = list.findIndex((s) => s.signature === options.before)
        if (from >= 0) list = list.slice(from + 1)
        const to = list.findIndex((s) => s.signature === options.until)
        if (to >= 0) list = list.slice(0, to)
        return list.slice(0, options.limit ?? 1_000).map((s) => ({ signature: s.signature, slot: s.slot, err: s.err, memo: null, blockTime: s.blockTime, confirmationStatus: this.level(s.slot) }))
      }
      case 'getTransaction': {
        const s = this.sent.get(p0)
        if (!s?.slot || s.slot > slot) return null
        const m = s.tx.message
        return {
          slot: s.slot, blockTime: s.blockTime, version: m.version,
          meta: { ...s.detail, innerInstructions: (s.detail!.innerInstructions as { index: number; instructions: any[] }[]).map((x) => ({ index: x.index, instructions: x.instructions.map(({ bytes: _, ...i }) => i) })), err: s.err, status: s.err ? { Err: s.err } : { Ok: null }, logMessages: s.logs },
          transaction: options.encoding === 'base64' ? [Buffer.from(s.wire).toString('base64'), 'base64'] : {
            signatures: s.tx.signatures.map(base58),
            message: {
              accountKeys: m.staticAccountKeys.map(String), header: m.header, recentBlockhash: m.recentBlockhash,
              instructions: m.compiledInstructions.map((i) => ({ programIdIndex: i.programIdIndex, accounts: i.accountKeyIndexes, data: base58(i.data) })),
              ...(m.version === 0 ? { addressTableLookups: m.addressTableLookups.map((l) => ({ ...l, accountKey: l.accountKey.toBase58() })) } : {}),
            },
          },
        }
      }
      case 'sendTransaction':
      case 'simulateTransaction': {
        if (options.encoding !== 'base64') throw new RpcError(-32602, 'only base64 transactions are simulated')
        const wire = Buffer.from(p0, 'base64')
        if (method === 'sendTransaction') return this.submit(wire, { preflight: !options.skipPreflight })
        const tx = VersionedTransaction.deserialize(wire)
        const bad = !options.replaceRecentBlockhash && !this.usable(tx)
        const sim = bad ? undefined : this.simulate(tx, !!options.sigVerify)
        const failed = bad ? { err: 'BlockhashNotFound', logs: [] } : sim instanceof FailedTransactionMetadata ? this.fault(sim) : undefined
        const ok = failed ? undefined : (sim as Exclude<typeof sim, FailedTransactionMetadata | undefined>)!
        const post = new Map(ok?.postAccounts().map(([k, a]) => [k.toBase58(), a]))
        const accounts = options.accounts
          ? (options.accounts.addresses as string[]).map((k) => {
              const a = post.get(k)
              if (!a) return this.encode(k, this.read(k), options.accounts.encoding)
              return a.lamports() ? this.encode(k, { lamports: Number(a.lamports()), data: a.data(), owner: new PublicKey(a.owner()), executable: a.executable() }, options.accounts.encoding) : null
            })
          : null
        return value({ err: failed?.err ?? null, logs: failed?.logs ?? ok!.meta().logs(), accounts: failed ? null : accounts, unitsConsumed: ok ? Number(ok.meta().computeUnitsConsumed()) : 0, returnData: null }, this.slot)
      }
    }
  }
}
