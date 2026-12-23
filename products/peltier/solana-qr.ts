// The QR page (SolanaQrDeposit) without its React: the same SDK functions in the same order, and a payer with any wallet.
import { Keypair, PublicKey } from '@solana/web3.js'
import type { Case, World } from '../../src/index.ts'
import { ALT_PROGRAM, ATA_PROGRAM, type SolanaChain, TOKEN_2022_PROGRAM, TOKEN_PROGRAM, WSOL_MINT, ata, base58 } from '../../src/chains/solana.ts'
import { insist } from './customer.ts'
import type { Peltier } from './world.ts'

const WHIRLPOOL = new PublicKey('whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc')
export const U64_MAX = 2n ** 64n - 1n

/** An Orca pool at the market price: the page checks every Jupiter quote against the pools on its route. */
export function pool(chain: SolanaChain, mint: PublicKey, usd: number, decimals: number, usdc: PublicKey): PublicKey {
  const at = PublicKey.findProgramAddressSync([Buffer.from('grosz-pool'), mint.toBytes()], WHIRLPOOL)[0]
  const data = Buffer.alloc(653)
  data.set([63, 149, 209, 12, 225, 128, 99, 9])
  const sqrt = BigInt(Math.round(Math.sqrt((usd * 1e6) / 10 ** decimals) * 2 ** 64))
  data.writeBigUInt64LE(sqrt & U64_MAX, 65)
  data.writeBigUInt64LE(sqrt >> 64n, 73)
  data.set(mint.toBytes(), 101)
  data.set(usdc.toBytes(), 181)
  chain.setAccount(at, { lamports: 10_000_000, data, owner: WHIRLPOOL, executable: false })
  return at
}

/** The address lookup table the operator creates once, so that a swap fits one transaction. */
export function lookupTable(chain: SolanaChain, addresses: PublicKey[]): PublicKey {
  const at = Keypair.fromSeed(Buffer.alloc(32, 7)).publicKey
  const data = Buffer.alloc(56 + 32 * addresses.length)
  data.writeUInt32LE(1, 0)
  data.writeBigUInt64LE(U64_MAX, 4)
  addresses.forEach((a, i) => data.set(a.toBytes(), 56 + 32 * i))
  chain.setAccount(at, { lamports: 10_000_000, data, owner: ALT_PROGRAM, executable: false })
  return at
}

export const COMMON = (usdc: PublicKey, more: PublicKey[]) => [TOKEN_PROGRAM, TOKEN_2022_PROGRAM, ATA_PROGRAM, PublicKey.default, usdc, WSOL_MINT, new PublicKey('Sysvar1nstructions1111111111111111111111111'), ...more]

export interface Qr {
  pay: any
  chain: SolanaChain
  programId: string
  /** The page's session; `burner` is the key it keeps. */
  session: any
  burner: Keypair
  /** USDC due, undefined for an open amount. */
  requested?: bigint
}

/** Setup of the picked tokens, the two signed messages, the on-chain check and the first rates; returns the page's watch loop. */
export async function qrPage(c: Case, world: World, p: Peltier, q: Qr, picked: string[], call: (method: string, path: string, body?: object) => Promise<any>) {
  const { pay, chain, session, burner, programId } = q
  const ii = session.init_intent
  const rpc = pay.httpRpc(chain.rpc)
  const rpcs = [rpc, rpc] as const
  const quote = pay.jupiterQuoter()
  const usdc = chain.tokens[0].mint.toBase58()
  const b58 = burner.publicKey.toBase58()
  const post = (path: string, body: object) => call('POST', `/sessions/${session.id}/${path}`, body)
  const approved: any[] = []
  let durable = false

  const setup = async (mints: any[]) => {
    const body = { mints: mints.map((m) => ({ mint: m.mint, amount: m.amount.toString() })) }
    const base = { relayer: ii.relayer, burner: b58, intentPda: ii.intent_pda, programId }
    const check = { ii, programId, burner: b58, mints, nonceAccount: session.nonce_account }
    const prepared = await post('solana-setup/prepare', body)
    const v = pay.verifySetupMessage(prepared.setup_message_b64, { ...base, blockhash: prepared.blockhash, mints })
    const exists = await pay.burnerAccountsExist(rpcs, b58, mints)
    if (v.handOver.some((h: boolean, i: number) => h === exists[i])) throw new Error('setup_changed')
    const durableSig = prepared.durable_message_b64
      ? pay.signMessage(burner.secretKey, pay.verifyDurableSweepMessage(prepared.durable_message_b64, { ...base, nonceAccount: prepared.nonce_account, nonce: prepared.nonce }))
      : undefined
    const sent = await post('solana-setup', { mints: body.mints.map((m, i) => ({ ...m, hand_over: v.handOver[i] })), blockhash: prepared.blockhash, setup_signature: pay.signMessage(burner.secretKey, v.bytes), durable_signature: durableSig })
    durable ||= !!sent.durable_tx_b64
    await pay.waitForOnChainSetup(rpcs, { ...check, mints: mints.map((m, i) => ({ ...m, handOver: v.handOver[i] })) })
    approved.push(...mints)
  }

  const rateRound = async (mint: string, fixedIn?: bigint) => {
    const tp = approved.find((x) => x.mint === mint)?.tokenProgram
    const seen = async (r: any): Promise<bigint> => {
      if (mint === WSOL_MINT.toBase58()) {
        const [atB, atI, rent] = await Promise.all([pay.getAccount(r, b58), pay.getAccount(r, ii.intent_pda), r('getMinimumBalanceForRentExemption', [307])])
        const surplus = (atI?.lamports ?? 0n) - BigInt(rent)
        return (atB?.lamports ?? 0n) + (surplus > 0n ? surplus : 0n)
      }
      if (!tp) return 0n
      let total = 0n
      for (const owner of [burner.publicKey, new PublicKey(ii.intent_pda)]) {
        const a = await pay.getAccount(r, ata(owner, new PublicKey(mint), new PublicKey(tp)).toBase58())
        if (a) total += pay.decodeTokenAccount(a.data).amount
      }
      return total
    }
    const aRef = await pay.referenceAmount({ mint, rpcs, seen, fixedAmount: fixedIn, quote })
    if (!aRef) return false
    const round = await pay.floorRound({ mint, aRef, rpcs, quote })
    if (!('rate' in round)) {
      c.say(`strona nie podpisuje kursu: ${round.skip}`)
      return false
    }
    await post('solana-floor', await pay.signRate({ secretKey: burner.secretKey, programId, intentPda: ii.intent_pda, mint, rate: round.rate, r1: rpc }))
    return true
  }

  const account = async (mint: string) => pay.getAccount(rpc, mint)
  const shown = new Map<string, bigint | undefined>()
  // a failed setup shows an error and the button again: a person clicks once more
  await insist(world, 'strona szykuje adres', async () => {
    const mints: any[] = []
    for (const m of picked) {
      let fixedIn: bigint | undefined
      if (q.requested && m !== usdc) {
        const x = await quote({ inputMint: m, outputMint: usdc, amount: q.requested, swapMode: 'ExactOut' })
        fixedIn = pay.fixedApproval(BigInt(x.inAmount), 100)
      }
      shown.set(m, m === usdc ? q.requested : fixedIn)
      if (m === WSOL_MINT.toBase58()) continue
      const a = await account(m)
      const policy = pay.mintPolicy(m, a.owner, a.data)
      mints.push({ mint: m, tokenProgram: policy.tokenProgram, decimals: policy.decimals, amount: m === usdc ? (q.requested ?? U64_MAX) : (fixedIn ?? U64_MAX) })
    }
    await setup(mints)
  })
  for (const [m, amount] of shown) if (m !== usdc) await rateRound(m, amount).catch((e) => c.say(`kurs niepodpisany: ${(e as Error).message.slice(0, 120)}`))

  let open = true
  let status = 'pending'
  const settled = () => ['bridging', 'swept', 'bounced'].includes(status)
  const watch = async () => {
    let tick = 0
    while (open && !settled() && world.clock.now() / 1000 <= ii.deadline) {
      await world.clock.sleep(5_000)
      try {
        status = (await call('GET', `/sessions/${session.id}`)).status
        const lamports = (await pay.getAccount(rpc, b58))?.lamports ?? 0n
        if (lamports > 5_000n) {
          const { value } = await rpc('getLatestBlockhash', [{ commitment: 'confirmed' }])
          const tx = pay.buildSweepSolTx(burner, ii.intent_pda, programId, value.blockhash)
          await rpc('sendTransaction', [Buffer.from(tx).toString('base64'), { encoding: 'base64' }])
        }
        for (const t of chain.tokens) {
          const m = t.mint.toBase58()
          const r = await rpc('getTokenAccountsByOwner', [b58, { mint: m }, { encoding: 'jsonParsed', commitment: 'confirmed' }])
          const info = r?.value[0]?.account.data.parsed.info
          if (!info || info.tokenAmount.amount === '0' || info.delegate || approved.some((x) => x.mint === m)) continue
          await setup([{ mint: m, tokenProgram: t.program.toBase58(), decimals: t.decimals, amount: q.requested ? BigInt(info.tokenAmount.amount) : U64_MAX }])
        }
        if (tick % 6 === 0) for (const m of [WSOL_MINT.toBase58(), ...approved.map((x) => x.mint).filter((x) => x !== usdc)]) await rateRound(m, q.requested ? approved.find((x) => x.mint === m)?.amount : undefined)
      } catch {
        // a skipped round; the next tick retries
      } finally {
        tick++
      }
    }
    // what the settle left behind goes back to the refund wallet: the page's own code, at its own pace (useLeftovers)
    for (let delay = 30_000; open && world.clock.now() / 1000 <= ii.deadline; delay = Math.min(delay * 2, 600_000)) {
      const back = await pay.returnLeftovers(rpc, burner, ii, (body: object) => post('solana-return', body)).catch(() => undefined)
      if (back?.returned) {
        c.say('strona odsyła nadwyżkę na adres zwrotu')
        delay = 30_000
      }
      await world.clock.sleep(delay)
    }
  }
  void watch()
  const reopen = () => {
    open = true
    void watch()
  }
  return { durable: () => durable, shown, close: () => (open = false), reopen, address: base58(burner.publicKey.toBytes()) }
}
