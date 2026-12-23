// Solana: the real vault program on an in-memory network, a mock Jupiter, the Solana workers, and a customer who does what
// the payment widget's wallet leg does (SolanaDeposit → useSolanaIntentSession → payNonCustodialIntent).
import { createHash } from 'node:crypto'
import { copyFileSync, cpSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Keypair, PublicKey, SystemProgram, TransactionInstruction, TransactionMessage, VersionedTransaction } from '@solana/web3.js'
import { privateKeyToAccount } from '../../src/chains/evm.ts'
import { type Account, type Case, type Claim, type Rng, type Scenario, type World, root } from '../../src/index.ts'
import { SolanaChain, type SolanaToken, TOKEN_PROGRAM, WSOL_MINT, ata, base58, createAta } from '../../src/chains/solana.ts'
import { COMMON, lookupTable, pool as orcaPool, qrPage } from './solana-qr.ts'
import flowC from './solana-c.ts'
import { claimOf, everywhere, insist, open, send as sendEvm, wallet as evmWallet } from './customer.ts'
import { type Part, chosen } from './parts.ts'
import { PELTIER } from './prepare.ts'
import type { Merchant, Peltier } from './world.ts'

export const SOLANA_ID = 7565164
const PROGRAM = new PublicKey('Fg6PaFpoGXkYsidMpWTK6W2BeZ7FEfcYkg476zPFsLnS') // the id the SDK pins
const JUPITER = new PublicKey('JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4')
export const USDC = new PublicKey('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v')
const BONK = new PublicKey('DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263')
const TOKEN_MESSENGER = new PublicKey('CCTPV2vPZJS2u2BBsUoscuikbYjnpFmbFsvVuJdgUMQe')
const MESSAGE_TRANSMITTER = new PublicKey('CCTPV2Sm4AdWt5296sk4P66VBZ7bEhcARwFaaS9YPbeC')
/** SOL a customer has on top of the payment, for network fees and account rent. */
export const RESERVE = 20_000_000n

export interface State {
  chain: SolanaChain
  usdc: SolanaToken
  /** The payment widget's own modules, built from peltier-web. */
  pay: any
}

/** What Peltier's deployment guide tells the operator to put in the address table: a gap there is a gap here. */
function guideTable(): PublicKey[] {
  const guide = readFileSync(join(PELTIER, 'peltier-backend/DEPLOYMENT.md'), 'utf8')
  const list = guide.slice(guide.indexOf('SOLANA_PELTIER_ALT')).match(/```\n([\s\S]*?)```/)?.[1] ?? ''
  return list.trim().split(/\s+/).map((k) => new PublicKey(k))
}

const seeded = (...of: string[]) => Keypair.fromSeed(createHash('sha256').update(of.join('/')).digest())

// ── Jupiter ──────────────────────────────────────────────────────────────────

/** A router that pays USDC from its own pool at the market price less 0.1%. */
function jupiter(world: World, chain: SolanaChain): void {
  const [pool] = PublicKey.findProgramAddressSync([Buffer.from('pool')], JUPITER)
  const asset = (mint: string) => (mint === WSOL_MINT.toBase58() ? { usd: chain.native.usd, decimals: 9 } : chain.tokens.find((t) => t.mint.toBase58() === mint))
  const usdc = chain.tokens[0]
  chain.give(usdc, pool, 10n ** 15n)
  for (const mint of [WSOL_MINT, BONK]) chain.now([createAta(chain.faucet.publicKey, pool, mint)])

  const pools = new Map<string, string>()
  for (const [mint, a] of [[WSOL_MINT, asset(WSOL_MINT.toBase58())!], [BONK, asset(BONK.toBase58())!]] as const) pools.set(mint.toBase58(), orcaPool(chain, mint, a.usd, a.decimals, USDC).toBase58())
  const meta = (pubkey: PublicKey, isWritable = false, isSigner = false) => ({ pubkey, isWritable, isSigner })
  const swapIx = (user: PublicKey, mint: PublicKey, dest: PublicKey, out: string) => {
    const poolIn = ata(pool, mint)
    const data = Buffer.alloc(9)
    data.writeBigUInt64LE(BigInt(out), 1)
    return new TransactionInstruction({
      programId: JUPITER,
      keys: [meta(user, false, true), meta(ata(user, mint), true), meta(poolIn, true), meta(ata(pool, USDC), true), meta(dest, true), meta(pool),
        meta(TOKEN_PROGRAM), meta(TOKEN_PROGRAM), meta(mint), meta(USDC), meta(pool), meta(poolIn, true), meta(pool), meta(pool)],
      data,
    })
  }

  world.gateway.route('lite-api.jup.ag', (q) => {
    const u = new URL(q.path, 'http://x')
    if (u.pathname === '/swap/v1/quote') {
      const p = Object.fromEntries(u.searchParams)
      const from = asset(p.inputMint)
      if (!from || p.outputMint !== USDC.toBase58()) return { status: 400, body: { error: 'Could not find any route', errorCode: 'COULD_NOT_FIND_ANY_ROUTE' } }
      const rate = (from.usd / 10 ** from.decimals) * 1e6 * 0.999
      const out = p.swapMode === 'ExactOut' ? p.amount : String(Math.floor(Number(p.amount) * rate))
      const inAmount = p.swapMode === 'ExactOut' ? String(Math.ceil(Number(p.amount) / rate)) : p.amount
      return { body: { inputMint: p.inputMint, outputMint: p.outputMint, inAmount, outAmount: out, otherAmountThreshold: out, swapMode: p.swapMode ?? 'ExactIn', slippageBps: Number(p.slippageBps ?? 50), priceImpactPct: '0', routePlan: [{ swapInfo: { ammKey: pools.get(p.inputMint), label: 'Whirlpool', inputMint: p.inputMint, outputMint: p.outputMint }, percent: 100 }] } }
    }
    if (u.pathname === '/swap/v1/swap-instructions') {
      const { quoteResponse: quote, userPublicKey, destinationTokenAccount } = q.json()
      const ix = swapIx(new PublicKey(userPublicKey), new PublicKey(quote.inputMint), new PublicKey(destinationTokenAccount), quote.outAmount)
      return { body: { swapInstruction: { programId: JUPITER.toBase58(), accounts: ix.keys.map((k) => ({ ...k, pubkey: k.pubkey.toBase58() })), data: ix.data.toString('base64') }, addressLookupTableAddresses: [] } }
    }
    if (u.pathname === '/swap/v1/swap') {
      const { quoteResponse: quote, userPublicKey, destinationTokenAccount } = q.json()
      const user = new PublicKey(userPublicKey)
      const mint = new PublicKey(quote.inputMint)
      const temp = ata(user, mint)
      const swap = swapIx(user, mint, new PublicKey(destinationTokenAccount), quote.outAmount)
      // SOL is wrapped for the swap and the temporary account closed again, so its rent comes back
      const native = mint.equals(WSOL_MINT)
      const instructions = native
        ? [createAta(user, user, mint), SystemProgram.transfer({ fromPubkey: user, toPubkey: temp, lamports: BigInt(quote.inAmount) }),
          new TransactionInstruction({ programId: TOKEN_PROGRAM, keys: [meta(temp, true)], data: Buffer.from([17]) }), swap,
          new TransactionInstruction({ programId: TOKEN_PROGRAM, keys: [meta(temp, true), meta(user, true), meta(user, false, true)], data: Buffer.from([9]) })]
        : [swap]
      const tx = new VersionedTransaction(new TransactionMessage({ payerKey: user, recentBlockhash: chain.blockhash(), instructions }).compileToV0Message())
      return { body: { swapTransaction: Buffer.from(tx.serialize()).toString('base64') } }
    }
    return { status: 404, body: { error: `grosz: Jupiter ${u.pathname} is not simulated` } }
  })
}

// ── Circle ───────────────────────────────────────────────────────────────────

/** Puts the stand-in CCTP programs on Solana and tells the simulated Circle what is burned here. */
function cctp(chain: SolanaChain, p: Peltier, program: string): void {
  const pda = (of: PublicKey, ...seeds: (string | Uint8Array)[]) => PublicKey.findProgramAddressSync(seeds.map((s) => Buffer.from(s)), of)[0]
  const usdc = chain.tokens[0]
  chain.addProgram(TOKEN_MESSENGER, program)
  chain.addProgram(MESSAGE_TRANSMITTER, program)
  const account = (at: PublicKey, data: Buffer, owner: PublicKey) => chain.setAccount(at, { lamports: 10_000_000, data, owner, executable: false })
  const feeRecipient = seeded('circle fee').publicKey
  const tokenMessenger = Buffer.alloc(200)
  tokenMessenger.set(feeRecipient.toBytes(), 109)
  account(pda(TOKEN_MESSENGER, 'token_messenger'), tokenMessenger, TOKEN_MESSENGER)
  chain.give(usdc, feeRecipient, 0n)
  const custody = Buffer.alloc(165)
  custody.set(USDC.toBytes(), 0)
  custody.set(pda(MESSAGE_TRANSMITTER, 'message_transmitter_authority', TOKEN_MESSENGER.toBytes()).toBytes(), 32)
  custody.writeBigUInt64LE(10n ** 18n, 64)
  custody[108] = 1
  account(pda(TOKEN_MESSENGER, 'custody', USDC.toBytes()), custody, TOKEN_PROGRAM)

  const burn = createHash('sha256').update('global:deposit_for_burn').digest().subarray(0, 8)
  const attested = new Set<string>()
  const u32 = (n: number) => {
    const b = Buffer.alloc(4)
    b.writeUInt32BE(n)
    return b
  }
  const u256 = (n: bigint) => Buffer.from(n.toString(16).padStart(64, '0'), 'hex')
  const zero = Buffer.alloc(32)
  p.extra.circle.add({
    domain: 5,
    recipient: `0x${Buffer.from(TOKEN_MESSENGER.toBytes()).toString('hex')}`,
    height: async () => BigInt(chain.currentSlot()),
    // shortcut: Circle's forwarder writes the result itself (its transaction needs a lookup table); Peltier's own delivery plays the program, so some forwards fail
    async deliver(message: string) {
      const m = Buffer.from(message.slice(2), 'hex')
      const nonce = m.subarray(12, 44)
      const used = pda(MESSAGE_TRANSMITTER, 'used_nonce', nonce)
      if (nonce[0] < 64 || m.length < 441) throw new Error('forwarder gave up')
      if (chain.svm.getAccount(used)) return
      account(used, Buffer.alloc(1), MESSAGE_TRANSMITTER)
      chain.give(usdc, new PublicKey(m.subarray(409, 441)), m.readBigUInt64BE(240) - m.readBigUInt64BE(336))
    },
    async burns() {
      return chain.calls(TOKEN_MESSENGER).filter((x) => !attested.has(x.signature) && burn.equals(x.data.subarray(0, 8))).map((x) => {
        const d = Buffer.from(x.data)
        const message = Buffer.concat([
          u32(1), u32(5), u32(d.readUInt32LE(16)), zero, TOKEN_MESSENGER.toBytes(), zero, d.subarray(52, 84), u32(d.readUInt32LE(92)), u32(0),
          u32(1), x.accounts[10].toBytes(), d.subarray(20, 52), u256(d.readBigUInt64LE(8)), x.accounts[0].toBytes(), u256(d.readBigUInt64LE(84)), zero, zero,
        ])
        if (x.final) attested.add(x.signature)
        return { tx: x.signature, message: `0x${message.toString('hex')}`, final: x.final }
      })
    },
  })
}

// ── the customer ─────────────────────────────────────────────────────────────

const HOW = ['dokładnie', 'za mało', 'za dużo', 'dwa razy', 'późno'] as const
interface Paying {
  usd: number
  token: 'USDC' | 'SOL' | 'BONK' | 'NATIVE' | 'USDT'
  how: (typeof HOW)[number]
  part: number
  think: number
  pause: number
  shop: boolean
  flow: 'A' | 'B' | 'D' | 'E'
  /** Paying by scanning the QR code instead of from a connected wallet. */
  qr?: boolean
  /** The page is closed right after the payment. */
  leaves?: boolean
  /** The QR payer sends a token they did not pick. */
  other?: boolean
  /** A request with no amount. */
  open?: boolean
  /** EVM chain to pay to (from Solana) or from (to Solana). */
  to?: number
  from?: number
}
const paying = (rng: Rng, token: Paying['token']): Paying => ({
  usd: rng.amount(12, 5_000), token, part: 0.1 + rng.next() * 0.8,
  how: rng.weighted([[8, HOW[0]], [2, HOW[1]], [2, HOW[2]], [2, HOW[3]], [2, HOW[4]]]),
  think: rng.amount(3_000, 600_000), pause: rng.amount(1_000, 3_600_000), shop: false, flow: 'B',
})

export async function call(p: Peltier, method: string, path: string, body?: object, headers: Record<string, string> = {}): Promise<any> {
  const r = await fetch(`${p.api}${path}`, { method, headers: { 'content-type': 'application/json', ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) })
  const text = await r.text()
  if (!r.ok) throw Object.assign(new Error(`${method} ${path}: ${r.status}`), { status: r.status, body: text })
  return text ? JSON.parse(text) : undefined
}

const key32 = (c: Case) => Keypair.fromSeed(Buffer.from(c.rng.hex(32).slice(2), 'hex'))

/** A recipient who publishes a Solana stealth meta-address, and the one-time address derived for this payment. */
function stealthSol(c: Case, world: World, p: Peltier) {
  const { chain } = p.extra.solana as State
  const keys = p.sdk.generateStealthMetaSol()
  const main = key32(c).publicKey
  c.track('recipient', chain.account('główny portfel odbiorcy', main))
  let withdrawn = false
  return {
    meta: keys.meta,
    done: () => withdrawn,
    /** The recipient finds the money from the announcement and takes it out. */
    async withdraw(a: { stealthAddress: string; ephemeralPubkey: string; viewTag: number }, status: () => Promise<any>, expected: number) {
      const until = world.clock.now() + 26 * 3_600_000
      let state = ''
      while (!['swept', 'bounced'].includes(state) && world.clock.now() < until) {
        await world.clock.sleep(30_000)
        state = (await status().catch(() => undefined))?.status ?? state
      }
      if (state !== 'swept') return
      const found = p.sdk.computeStealthKeySol(keys.spendPrivkey, keys.viewPrivkey, a.ephemeralPubkey)
      if (found.stealthAddress !== a.stealthAddress) c.fail('stealth', `Odbiorca wylicza inny adres (${found.stealthAddress}) niż ten z płatności (${a.stealthAddress})`)
      for (let attempt = 0; ; attempt++) {
        // a sweep whose answer got lost may have gone through: the wallet says
        if ((await chain.holdings(main)).some((h) => h.asset.symbol === 'USDC' && h.amount > 0n)) return void (withdrawn = true)
        try {
          const r = await p.sdk.sweepSolanaStealth(p.api, found.stealthPrivkey, main.toBase58())
          await world.clock.sleep(30_000)
          const got = (await chain.holdings(main)).find((h) => h.asset.symbol === 'USDC')!.amount
          if (got === 0n) continue
          withdrawn = true
          c.say(`odbiorca wypłaca ${Number(r.amount) / 1e6} USDC z adresu stealth (płatność na ${expected.toFixed(2)})`)
          return
        } catch (e) {
          if (attempt > 40) return void c.fail('stealth', `Odbiorca nie może wypłacić z adresu stealth ${a.stealthAddress}: ${(e as Error).message} ${(e as { body?: string }).body ?? ''}`)
          await world.clock.sleep(30_000)
        }
      }
    },
  }
}

/** A shop of one customer alone, so that its takings are that case's takings. */
async function newShop(world: World, p: Peltier, c: Case, chainId: number, address: string): Promise<Merchant> {
  let tries = 0 // a lost answer leaves an account behind, so the next try uses another address
  const { secret_key: sk, publishable_key: pk } = await insist(world, 'sklep zakłada konto', () => call(p, 'POST', '/v1/merchants', { email: `sol-${c.id}-${tries++}@example.com`, name: 'Sklep' }))
  const key = { authorization: `Bearer ${sk}` }
  await insist(world, 'sklep ustawia adres', () => call(p, 'PUT', `/v1/destinations/${chainId}`, { address }, key))
  const hook = await insist<any>(world, 'sklep ustawia powiadomienia', () => call(p, 'PUT', '/v1/webhook_endpoints', { url: world.gateway.url('shop').replace('127.0.0.1', 'localhost') }, key))
  return { sk, pk, secret: hook.signing_secret, appFeeBps: 0, appFeeTo: `0x${'0'.repeat(40)}`, settlesTo: {} }
}

/** The shop is told exactly what happened: too little is never a success, enough is never too little. */
function checkShop(c: Case, p: Peltier, id: string, how: Paying['how']): void {
  c.after(async () => {
    const types = p.events.filter((e) => JSON.stringify(e.data).includes(id)).map((e) => e.type).filter((t) => /succeeded|overpaid|underpaid/.test(t))
    const wrong = how === 'za mało' ? types.find((t) => t !== 'payment.underpaid') : types.find((t) => t === 'payment.underpaid')
    if (wrong) c.fail('nieprawda', `Sklep dostał „${wrong}”, a klient zapłacił ${how}`)
    if (!types.length && (await c.claim!()) === 'paid') c.fail('sklep nie wie', 'Płatność zakończona, a sklep nie dostał żadnego powiadomienia o wpłacie')
  })
}

/** A secp256k1 public key nobody will ever use: the EVM leg of a stealth session. */
const compressed = (c: Case): `0x${string}` => {
  const full = privateKeyToAccount(c.rng.hex(32)).publicKey.slice(4)
  return `0x${BigInt(`0x${full.slice(64)}`) % 2n ? '03' : '02'}${full.slice(0, 64)}`
}

/** What a Solana browser wallet gives the SDK. */
export function standardWallet(chain: SolanaChain, keys: Keypair, sent: (signature: string) => void) {
  return {
    name: 'Portfel testowy',
    accounts: [{ address: keys.publicKey.toBase58() }],
    features: {
      'solana:signAndSendTransaction': {
        supportedTransactionVersions: ['legacy', 0],
        signAndSendTransaction: async ({ transaction }: { transaction: Uint8Array }) => {
          const tx = VersionedTransaction.deserialize(transaction)
          tx.sign([keys])
          sent(chain.submit(tx.serialize()))
          return [{ signature: tx.signatures[0] }]
        },
      },
    },
  }
}

/** The customer's wallet, without the SOL that was only there for fees. */
export function walletAccount(chain: SolanaChain, label: string, owner: PublicKey, reserve: bigint): Account {
  return { label: `${label} ${owner.toBase58()} (${chain.name})`, read: async () => chain.holdings(owner).map((h) => (h.asset === chain.native ? { ...h, amount: h.amount - reserve } : h)) }
}

/** A payment from Solana, from a connected wallet or by QR, to a Solana or (over CCTP) an EVM recipient. */
async function fromSolana(c: Case, q: Paying, world: World, p: Peltier): Promise<void> {
  const { chain, usdc, pay } = p.extra.solana as State
  const wallet = key32(c)
  const to = q.to === undefined ? undefined : p.dests[q.to % p.dests.length]
  const destId = to?.id ?? SOLANA_ID
  c.route('Solana', to?.name ?? 'Solana')
  const shopFlow = q.flow === 'A' || q.flow === 'D'
  const secret = q.flow === 'D' || q.flow === 'E'
  chain.give(chain.native, wallet.publicKey, RESERVE)
  c.track('payer', walletAccount(chain, 'portfel płacącego', wallet.publicKey, RESERVE))

  const asked = BigInt(Math.round(q.usd * 100)) * 10_000n
  const sol = secret && !to ? stealthSol(c, world, p) : undefined
  let announcement: any
  let destinationAddress: string
  let auth: { publishableKey: string; clientSecret: string } | undefined
  let sessionId: string | undefined
  let shopAddress = ''
  if (sol) announcement = p.sdk.deriveStealthAddressSol(sol.meta)
  const solRecipient = key32(c).publicKey
  // a stealth recipient on an EVM chain: only the arrival is checked here, withdrawing is the EVM story's job
  const evm = secret && to ? p.sdk.deriveStealthAddress({ spendPubkey: compressed(c), viewPubkey: compressed(c) }, c.rng.hex(32)).stealthAddress : evmWallet(c).address
  destinationAddress = to ? evm : sol ? announcement.stealthAddress : solRecipient.toBase58()

  if (shopFlow) {
    // a stealth session takes its destination from the announcement, not from the shop's settings
    shopAddress = to ? destinationAddress : solRecipient.toBase58()
    const shop = await newShop(world, p, c, destId, shopAddress)
    const stealth = sol ? { meta: { spendPubkey: compressed(c), viewPubkey: compressed(c) }, solanaMeta: sol.meta } : secret ? { meta: { spendPubkey: compressed(c), viewPubkey: compressed(c) } } : undefined
    const made = await insist<any>(world, 'sklep tworzy płatność', () => p.sdk.createPaymentSession(p.api, shop.sk, { amount: asked, order_id: c.id, ...(stealth ? { stealth } : {}) }))
    auth = { publishableKey: shop.pk, clientSecret: made.clientSecret }
    sessionId = made.sessionId
    if (sol) {
      announcement = made.stealthSolana
      destinationAddress = announcement.stealthAddress
    } else if (secret) destinationAddress = made.stealth.stealthAddress
  }
  if (sol) c.track('transit', chain.account('adres stealth', new PublicKey(destinationAddress)))
  else c.track('recipient', to ? everywhere(p, 'odbiorca', destinationAddress as any) : chain.account('odbiorca', solRecipient))

  const refundAddress = wallet.publicKey.toBase58()
  const burner = q.qr ? key32(c) : undefined
  const guard: Record<string, string> = auth ? { authorization: `Bearer ${auth.publishableKey}`, 'x-client-secret': auth.clientSecret } : {}
  const body = { refund_address: refundAddress, max_slippage_bps: 100, ...(burner ? { burner: burner.publicKey.toBase58() } : {}) }
  const fixedAmount = q.open ? {} : { amount: String(asked) }
  const session: any = await insist(world, 'otwarcie płatności', () =>
    sessionId
      ? call(p, 'POST', `/sessions/${sessionId}/solana-burner`, { dest_chain_id: destId, ...body }, guard)
      : call(p, 'POST', '/sessions/solana', { destination_address: destinationAddress, destination_chain: destId, ...fixedAmount, ...body })).catch((e: Error) => {
    // the answer to the first attach was lost: the checkout already has an address the page never saw. Nothing was paid.
    if (!e.message.includes('already has a deposit address')) throw e
    c.say('sklep nie da się już opłacić z Solany (odpowiedź z adresem zginęła), klient rezygnuje')
  })
  if (!session) return
  const expected = { destinationAddress, destinationChainId: destId, refundAddress, sessionId, burner: burner?.publicKey.toBase58() }
  try {
    pay.verifyIntentSession(session, expected)
  } catch (e) {
    if (!(secret && shopFlow)) throw e
    const pinned = String(session.init_intent.dest_recipient)
    const hex = to ? shopAddress.slice(2) : Buffer.from(new PublicKey(shopAddress).toBytes()).toString('hex')
    const shopOwn = Buffer.from(new PublicKey(pinned).toBytes()).toString('hex').endsWith(hex.toLowerCase())
    c.fail('zakup stealth z Solany', `Nie da się zapłacić: serwer przypiął ${shopOwn ? `publiczny adres sklepu ${shopAddress}` : `adres ${pinned}`} zamiast jednorazowego adresu stealth ${destinationAddress}, więc strona płatności odmawia (nic nie wysłano)`)
    c.claim = async () => 'returned'
    return
  }
  // the vault (and what the intent account holds above its rent) has to be empty in the end
  c.track('transit', chain.account('skrytka płatności', new PublicKey(session.intent_pda)))
  if (burner) c.track('transit', chain.account('adres z kodu QR', burner.publicKey))
  const id = session.id
  const status = () => p.sdk.getSession(p.api, id, auth)
  c.claim = async () => {
    const claim = claimOf((await status()).status)
    return sol && claim === 'paid' && !sol.done() ? 'open' : claim
  }
  c.say(`Flow ${q.flow}: ${q.qr ? 'kod QR na Solanie' : 'portfel Solany'}, cel ${to?.name ?? 'Solana'}${secret ? ' (stealth)' : ''}, ${q.how} (sesja ${id})`)

  // what the page shows as due: the price with every fee on top
  const fixed: bigint | undefined = q.open ? undefined : pay.fixedUsdcDue(pay.grossFor(asked, 0, !!to), destId, session.ata_fee, session.init_intent.app_fee_bps)
  const due: bigint = fixed ?? asked
  const asset: any = q.token === 'SOL' ? chain.native : chain.tokens.find((t) => t.symbol === q.token)!
  const mintOf = (a: any) => (a === chain.native ? WSOL_MINT.toBase58() : a.mint.toBase58())
  const inputMint = q.token === 'SOL' ? pay.NATIVE_SOL : asset.mint.toBase58()
  const page = burner && (await qrPage(c, world, p, { pay, chain, programId: PROGRAM.toBase58(), session, burner, requested: fixed },
    [...new Set([USDC.toBase58(), q.other ? USDC.toBase58() : mintOf(asset)])],
    (method, path, b) => call(p, method, path, b, guard)))
  let signature = ''
  const standard = standardWallet(chain, wallet, (s) => (signature = s))
  let sent = 0
  const send = async (usdcUnits: bigint, how = 'płaci') => {
    let amount = usdcUnits
    if (q.token !== 'USDC') {
      // no quote while the swap service is down: the page offers the token again once there is one
      const quote = await insist<any>(world, 'wycena tokena', async () => {
        const got = await pay.jupiterQuoter()({ inputMint: pay.inputMintOf(inputMint), outputMint: USDC.toBase58(), amount: usdcUnits, swapMode: 'ExactOut' })
        if (!got) throw new Error('brak wyceny')
        return got
      })
      amount = pay.fixedApproval(BigInt(quote.inAmount), 100)
    }
    chain.give(asset, wallet.publicKey, amount)
    const usdcWorth = (Number(amount) / 10 ** asset.decimals) * asset.usd
    const unpaid = (e: unknown): never => {
      c.paid(asset, amount, 'nie udało się zapłacić, w portfelu zostaje') // it is the payer's own money, so the books still balance
      throw e
    }
    for (let tries = 1; ; tries++) {
      try {
        if (burner) signature = await chain.pay(wallet, asset, burner.publicKey, amount)
        else await pay.payNonCustodialIntent({
          wallet: standard, account: refundAddress, session, expected, inputMint: pay.inputMintOf(inputMint), amount, slippageBps: 50,
          expectedUsdcFloor: BigInt(Math.floor(usdcWorth * 0.97 * 1e6)),
          getBlockhash: () => insist(world, 'blockhash', async () => (await call(p, 'GET', '/solana/blockhash')).blockhash),
        })
        await chain.landed(signature)
        break
      } catch (e) {
        if (tries === 5) unpaid(e) // a person tries a few times, then gives up
        c.say(`płatność nie przeszła (${(e as Error).message.slice(0, 120)}), próbuje jeszcze raz`)
        await world.clock.sleep(20_000)
      }
    }
    sent += usdcWorth
    c.paid(asset, amount, how)
  }

  const first = q.how === 'za mało' ? (due * BigInt(Math.round(q.part * 1000))) / 1000n : q.how === 'za dużo' ? (due * BigInt(1100 + Math.round(q.part * 1000))) / 1000n : due
  await world.clock.sleep(q.how === 'późno' ? 1_800_000 + q.pause : q.think)
  await send(first, q.how === 'późno' ? 'płaci po terminie:' : undefined)
  if (page && q.leaves) {
    await world.clock.sleep(2_000)
    page.close()
    c.say('klient zamyka stronę')
  }
  if (q.how === 'dwa razy') {
    await world.clock.sleep(q.pause)
    // the vault may be gone by now: a refused payment costs the customer nothing
    await send(due, 'płaci drugi raz:').catch((e) => c.say(`drugi przelew odrzucony: ${(e as Error).message.slice(0, 120)}`))
  }
  // only the customer's browser holds the key of the QR address, so somebody who paid too much has to come back for it
  if (page && q.leaves && (q.how === 'dwa razy' || q.how === 'za dużo')) {
    await world.clock.sleep(2 * 3_600_000)
    c.say('klient wraca na stronę po nadwyżkę')
    page.reopen()
  }

  // 0.8% platform fee, 0.1% the router; then either the setup of the recipient's USDC account or CCTP (0.1% at most)
  c.mayCost = sent * ((q.token === 'USDC' ? 0.008 : 0.01) + (to ? 0.001 : 0)) + (to ? 0 : 0.51) + 0.02 + (q.qr && q.token === 'SOL' ? 0.01 : 0)
  // Peltier opens the accounts of the tokens picked on the page; for any other one the payer's wallet does (0.00204 SOL)
  // the same for a second payment to an address whose account was closed after the first
  if (q.other || q.how === 'dwa razy') c.mayCost += 0.31
  // the payer's own USDC account, opened out of the excess that comes back to it
  if (q.token !== 'USDC') c.mayCost += 0.51
  if (!q.open && q.how !== 'za mało') c.due = Number(asked) / 1e6
  if (!q.open) c.after(async () => {
    // what stays with the recipient: an excess too small to open that account, and Circle taking less than its limit
    const most = Number(asked) / 1e6 + 1.02 + (to ? Number(asked) * 0.0015e-6 : 0)
    const got = (await c.count()).recipient
    if (got > most) c.fail('nadwyżka', `Odbiorca prosił o ${(Number(asked) / 1e6).toFixed(2)}, a dostał ${got.toFixed(2)}: nadwyżka nie wróciła do płacącego`)
  })
  // the exact price, the page left open, nothing broken: money that comes back a day later is a payment that does not work
  if (q.how === 'dokładnie' && !q.leaves && !q.other) c.after(async () => {
    if (!world.timeline.some((l) => l.includes('KŁOPOT')) && (await status()).status === 'bounced') c.fail('zwrot bez powodu', `Dobra płatność w ${q.token} wróciła do płacącego, choć nic się nie zepsuło`)
  })
  if (q.flow === 'A') checkShop(c, p, id, q.how)
  if (sol) await sol.withdraw(announcement, status, Number(asked) / 1e6)
}

// ── EVM → Solana ─────────────────────────────────────────────────────────────

/** The ordinary payment page on an EVM chain, with a Solana recipient: the delegate burns through CCTP, the backend mints. */
async function toSolana(c: Case, q: Paying, world: World, p: Peltier): Promise<void> {
  const { chain } = p.extra.solana as State
  const from = p.chains[(q.from ?? 0) % p.chains.length]
  c.route(from.name, 'Solana')
  const payer = evmWallet(c)
  const shopFlow = q.flow === 'A' || q.flow === 'D'
  const sol = q.flow === 'D' || q.flow === 'E' ? stealthSol(c, world, p) : undefined
  let announcement = sol && p.sdk.deriveStealthAddressSol(sol.meta)
  const plain = key32(c).publicKey
  const asked = BigInt(Math.round(q.usd * 100)) * 10_000n
  c.track('payer', everywhere(p, 'portfel płacącego', payer.address))
  const shop = shopFlow ? await newShop(world, p, c, SOLANA_ID, plain.toBase58()) : undefined
  const refundTo = evmWallet(c).address
  c.track('payer', everywhere(p, 'adres zwrotu', refundTo))
  let sdk = p.sdk
  if (sol && shop) {
    const made = await insist<any>(world, 'sklep tworzy płatność', () => p.sdk.createPaymentSession(p.api, shop.sk, { amount: asked, order_id: c.id, stealth: { meta: { spendPubkey: compressed(c), viewPubkey: compressed(c) }, solanaMeta: sol.meta } }))
    announcement = made.stealthSolana
    sdk = { ...sdk, createPaymentSession: async () => made }
  } else if (sol) {
    const stealth = { ephemeral_pubkey: announcement.ephemeralPubkey, view_tag: announcement.viewTag }
    sdk = { ...sdk, registerSession: (api: string, body: object) => p.sdk.registerSession(api, { ...body, flow: 'stealth_request', stealth }) }
  }
  const address = sol ? announcement.stealthAddress : plain.toBase58()
  c.track(sol ? 'transit' : 'recipient', chain.account(sol ? 'adres stealth' : 'odbiorca', new PublicKey(address)))
  const dest = { chain: { id: SOLANA_ID, name: 'Solana' } as any, address: address as any }
  const page = await open(c, world, { ...p, sdk }, { to: dest, amount: asked, shop, refundTo })
  c.claim = async () => {
    const claim = claimOf((await page.status()).status)
    return sol && claim === 'paid' && !sol.done() ? 'open' : claim
  }
  c.say(`Flow ${q.flow}: z ${from.name} (${q.token}) na Solanę${sol ? ' (stealth)' : ''}, ${q.how}`)
  // the price with the platform fee, the bridge and the account setup on top
  const gross = q.usd * 1.045 + 0.6
  const first = q.how === 'za mało' ? gross * q.part : q.how === 'za dużo' ? gross * (1.1 + q.part) : gross
  await world.clock.sleep(q.how === 'późno' ? 1_800_000 + q.pause : q.think)
  let sent = first
  await sendEvm(c, from, payer, page.burner.address, q.token, first, q.how === 'późno' ? 'płaci po terminie:' : undefined)
  if (q.how === 'dwa razy') {
    await world.clock.sleep(q.pause)
    await sendEvm(c, from, payer, page.burner.address, q.token, gross, 'płaci drugi raz:')
    sent += gross
  }
  c.mayCost = sent * (q.token === 'USDC' ? 0.01 : 0.03) + 0.52
  if (q.how !== 'za mało') c.due = q.usd
  if (q.flow === 'A') checkShop(c, p, page.id, q.how)
  if (sol) await sol.withdraw(announcement, page.status, q.usd)
}

// ── the part ─────────────────────────────────────────────────────────────────

const scenario = (name: string, weight: number, tokens: Paying['token'][], extra: (rng: Rng) => Partial<Paying> = () => ({}), play: typeof fromSolana = fromSolana): Scenario<Peltier> => ({
  name,
  weight,
  plan: (rng) => ({ ...paying(rng, rng.pick(tokens)), ...extra(rng) }),
  play,
  simpler: (q: Paying) => [...(q.how === 'dokładnie' ? [] : [{ ...q, how: HOW[0] }]), ...(q.shop ? [{ ...q, shop: false }] : []), ...(q.token === 'USDC' ? [] : [{ ...q, token: 'USDC' as const }])],
})

const WHAT = { A: 'zakup w sklepie', B: 'prośba o płatność', D: 'zakup stealth', E: 'prośba stealth' } as const
/** One row per cell of the flow table that has a Solana leg. */
const cells = (['A', 'B', 'D', 'E'] as const).flatMap((flow) => {
  const w = flow === 'A' || flow === 'B' ? 2 : 1
  const name = `Flow ${flow}: ${WHAT[flow]}`
  const open = (rng: Rng) => flow === 'B' && rng.chance(0.3)
  return [
    scenario(`${name}, z portfela Solany na Solanę`, w, ['USDC', 'USDC', 'BONK'], () => ({ flow })),
    scenario(`${name}, kodem QR z Solany na Solanę`, w, ['USDC', 'USDC', 'SOL', 'BONK'], (rng) => ({ flow, qr: true, leaves: rng.chance(0.3), open: open(rng) })),
    // both directions between Solana and EVM need Circle
    ...(chosen.includes('circle') ? [
      scenario(`${name}, z portfela Solany do sieci EVM`, 1, ['USDC', 'BONK'], (rng) => ({ flow, to: rng.int(0, 4) })),
      scenario(`${name}, kodem QR z Solany do sieci EVM`, 1, ['USDC', 'SOL'], (rng) => ({ flow, qr: true, to: rng.int(0, 4) })),
      scenario(`${name}, z sieci EVM na Solanę`, w, ['USDC', 'USDC', 'NATIVE', 'USDT'], (rng) => ({ flow, from: rng.int(0, 3) }), toSolana),
    ] : []),
  ]
})

export default {
  name: 'solana',
  scenarios: [...cells,
    scenario('Flow A: zakup, płatność z portfela Solany w SOL', 1, ['SOL'], () => ({ flow: 'A' })),
    scenario('Flow A: zakup, kodem QR przychodzi inny token niż wybrany', 1, ['BONK'], () => ({ flow: 'A', qr: true, other: true, how: 'dokładnie' })),
    ...flowC,
    // the last of `dests` is the network that only receives; random days hardly get there from here
    ...(chosen.includes('circle') ? [
      scenario('trasa: Flow A, z portfela Solany na HyperEVM', 1, ['USDC'], () => ({ flow: 'A', to: 4 })),
      scenario('trasa: Flow B, kodem QR z Solany na HyperEVM', 1, ['USDC', 'SOL'], () => ({ flow: 'B', qr: true, to: 4 })),
    ] : []),
  ],
  async build(b) {
    const out = join(b.home, 'solana')
    const target = join(b.home, 'sbf-target')
    const sbf = join(homedir(), '.local/share/solana/install/releases/2.3.13/solana-release/bin/cargo-build-sbf')
    if (!existsSync(sbf)) throw new Error(`Brak narzędzia do kompilacji programów Solany: ${sbf}`)
    const env = { CARGO_TARGET_DIR: target, PATH: `${join(homedir(), '.cargo/bin')}:${process.env.PATH}` } // build-sbf needs rustup's cargo
    console.log('  peltier: kompiluję programy Solany')
    for (const dir of ['peltier-svm', 'mock-jupiter']) b.run(sbf, ['--sbf-out-dir', out, '--', '--quiet'], join(b.copy, 'peltier-backend/programs', dir), env)
    const cctp = join(b.home, 'cctp')
    cpSync(join(root, 'src/chains/solana-cctp'), cctp, { recursive: true })
    copyFileSync(join(b.copy, 'peltier-backend/programs/peltier-svm/Cargo.lock'), join(cctp, 'Cargo.lock')) // versions that are on this machine already
    b.run(sbf, ['--sbf-out-dir', out, '--', '--quiet', '--offline'], cctp, env)
    rmSync(target, { recursive: true, force: true })

    const web = join(b.original, 'peltier-web/sdk/packages')
    const entry = join(out, 'entry.ts')
    const from = (file: string) => JSON.stringify(join(web, 'react/src/pay', file))
    writeFileSync(entry, `export * from ${from('solana-intent.ts')}\nexport { fixedUsdcDue, fixedApproval, jupiterQuoter } from ${from('solana-qr.ts')}\nexport { inputMintOf } from ${from('solana-push.ts')}\nexport { NATIVE_SOL } from ${from('solana.ts')}\nexport { grossFor } from '@peltier/core'\nexport { httpRpc, getAccount, decodeTokenAccount, mintPolicy, verifySetupMessage, verifyDurableSweepMessage, burnerAccountsExist, signMessage, waitForOnChainSetup, buildSweepSolTx, referenceAmount, floorRound, signRate } from ${from('solana-qr.ts')}\nexport { returnLeftovers } from ${from('SolanaLeftovers.tsx')}\nexport { planSolanaPush, executeSolanaPush } from ${from('solana-push.ts')}\n`)
    const bundle = join(out, 'pay.mjs')
    b.run(join(web, '../node_modules/.bin/esbuild'), [entry, '--bundle', '--jsx=automatic', '--platform=node', '--format=esm', `--outfile=${bundle}`, '--log-level=error',
      `--alias:@peltier/core=${join(b.copy, 'peltier-web/sdk/packages/core/src/index.ts')}`, '--external:@solana/web3.js',
      '--define:Date.now=globalThis.__groszNow', `--alias:@peltier/react-core=${join(web, 'react-core/src/index.ts')}`], b.copy) // the page checks deadlines against the time of the world it is in
    // the browser asks Jupiter over https; here the address is only known when a world starts
    const text = readFileSync(bundle, 'utf8')
    if (!text.includes('"https://lite-api.jup.ag')) throw new Error('Strona płatności nie woła już lite-api.jup.ag, popraw products/peltier/solana.ts')
    writeFileSync(bundle, text.replaceAll('"https://lite-api.jup.ag', 'globalThis.__groszJupiter + "'))
    return { dir: out }
  },

  async start(world, _rng, p) {
    const { dir } = p.built.extra.solana as { dir: string }
    const chain = await SolanaChain.start(world)
    const usdc = chain.token({ symbol: 'USDC', decimals: 6, usd: 1, at: USDC })
    chain.token({ symbol: 'BONK', decimals: 5, usd: 0.00002, at: BONK })
    chain.addProgram(PROGRAM, join(dir, 'peltier_svm.so'))
    chain.addProgram(JUPITER, join(dir, 'mock_jupiter.so'))
    jupiter(world, chain)
    const relayer = seeded('relayer')
    const treasury = seeded('treasury').publicKey
    chain.give(chain.native, relayer.publicKey, 1_000_000_000_000n)
    chain.give(usdc, treasury, 0n)
    if (p.extra.circle) cctp(chain, p, join(dir, 'fake_cctp.so'))
    ;(globalThis as any).__groszNow = () => world.clock.now()
    ;(globalThis as any).__groszJupiter = world.gateway.url('lite-api.jup.ag')
    p.extra.solana = { chain, usdc, pay: await import(pathToFileURL(join(dir, 'pay.mjs')).href) } satisfies State
    return {
      env: {
        SOLANA_RPC_URL: chain.rpc, SOLANA_RELAYER_PRIVATE_KEY: base58(relayer.secretKey), SOLANA_TREASURY: treasury.toBase58(),
        SOLANA_INTENT_PROGRAM_ID: PROGRAM.toBase58(), SOLANA_JUPITER_URL: world.gateway.url('lite-api.jup.ag'),
        SOLANA_PELTIER_ALT: lookupTable(chain, COMMON(USDC, [...guideTable(), PROGRAM, JUPITER, treasury, ata(treasury, USDC), PublicKey.findProgramAddressSync([Buffer.from('pool')], JUPITER)[0]])).toBase58(),
      },
      programs: ['solana-indexer', 'solana-sweeper'].map((name) => ({ name, args: [name] })),
    }
  },
} satisfies Part
