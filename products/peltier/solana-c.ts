// Flow C with a Solana end: a push straight from the sender's wallet, no session, no Peltier fee.
import { Keypair, PublicKey } from '@solana/web3.js'
import type { Address, Hex } from 'viem'
import type { Case, Rng, Scenario, World } from '../../src/index.ts'
import { ata } from '../../src/chains/solana.ts'
import type { Token } from '../../src/chains/evm.ts'
import { everywhere, insist, wallet as evmWallet } from './customer.ts'
import { chosen } from './parts.ts'
import { RESERVE, SOLANA_ID, type State, call, standardWallet, walletAccount } from './solana.ts'
import { type Peltier, token } from './world.ts'

interface Push {
  usd: number
  to?: number
  from?: number
  /** The recipient already has a USDC account. */
  has: boolean
  think: number
}
const push = (rng: Rng): Push => ({ usd: rng.amount(30, 5_000), has: rng.chance(0.5), think: rng.amount(3_000, 600_000) })
const key32 = (c: Case) => Keypair.fromSeed(Buffer.from(c.rng.hex(32).slice(2), 'hex'))

/** Asks Peltier to deliver until it says it did; busy or unreachable means ask again. */
async function delivered(c: Case, world: World, p: Peltier, path: string, body: object): Promise<boolean> {
  const until = world.clock.now() + 3 * 3_600_000
  while (world.clock.now() < until) {
    try {
      const r = await call(p, 'POST', path, body)
      if (r.status === 'minted') return true
      if (r.status === 'needs_account') c.say('dostawa: odbiorca nie ma konta USDC')
    } catch (e) {
      const { status, body: why } = e as { status?: number; body?: string }
      if (status === 400 && !why?.includes('no bridge transfer was found')) {
        c.say(`dostawa odrzucona: ${why}`)
        return false
      }
    }
    await world.clock.sleep(30_000)
  }
  return false
}

/** Solana wallet → Solana wallet, or → an EVM address over CCTP. */
async function fromWallet(c: Case, q: Push, world: World, p: Peltier): Promise<void> {
  const { chain, usdc, pay } = p.extra.solana as State
  const sender = key32(c)
  const to = q.to === undefined ? undefined : p.dests[q.to % p.dests.length]
  c.route('Solana', to?.name ?? 'Solana')
  const solTo = key32(c).publicKey
  const recipient: string = to ? evmWallet(c).address : solTo.toBase58()
  const amount = BigInt(Math.round(q.usd * 100)) * 10_000n
  chain.give(chain.native, sender.publicKey, RESERVE)
  chain.give(usdc, sender.publicKey, amount)
  if (!to && q.has) chain.give(usdc, solTo, 0n)
  c.track('payer', walletAccount(chain, 'portfel wysyłającego', sender.publicKey, RESERVE))
  c.track('recipient', to ? everywhere(p, 'odbiorca', recipient as Address) : chain.account('odbiorca', solTo))
  let done = false
  c.claim = async () => (done ? 'paid' : 'open')
  await world.clock.sleep(q.think)
  const rpc = pay.httpRpc(chain.rpc)
  let signature = ''
  const wallet = standardWallet(chain, sender, (s) => (signature = s))
  c.paid(usdc, amount, 'wysyła z portfela Solany')
  c.say(`Flow C: ${q.usd.toFixed(2)} USDC do ${to?.name ?? 'Solany'}`)
  // a failed attempt says so and the sender tries again; one that was signed may still have landed, so it is looked up first
  for (let tries = 1; !done; tries++) {
    try {
      const plan = await pay.planSolanaPush({ account: sender.publicKey.toBase58(), recipient, destChainId: to?.id ?? SOLANA_ID, inputMint: usdc.mint.toBase58(), amountIn: amount, symbol: 'USDC', decimals: 6, rpcs: [rpc, rpc] })
      await pay.executeSolanaPush({ wallet, plan, apiUrl: p.api, rpcs: [rpc, rpc], assertBound: () => {} })
      done = true
    } catch (e) {
      await world.clock.sleep(30_000)
      done = !!signature && (await chain.landed(signature).then(() => true, () => false))
      if (!done && tries === 5) {
        // the books say whether that is true: a transfer that still lands after this is a finding
        c.claim = async () => 'returned'
        return void c.say(`rezygnuje: ${(e as Error).message.slice(0, 200)}`)
      }
    }
  }
  if (to) done = await delivered(c, world, p, '/solana/cctp/mint', { burn_signature: signature })
  // no Peltier fee: at most 0.1% to the bridge, plus about 0.004 SOL of rent the widget announces
  c.mayCost = to ? q.usd * 0.001 + 0.75 : 0.35
  c.due = to ? q.usd - Math.floor(q.usd * 1000) / 1e6 : q.usd
}

/** EVM wallet → Solana wallet: the plan from POST /quote, run step by step, then delivery. */
async function toWallet(c: Case, q: Push, world: World, p: Peltier): Promise<void> {
  const { chain: solana, usdc: solUsdc } = p.extra.solana as State
  const from = p.chains[(q.from ?? 0) % p.chains.length]
  c.route(from.name, 'Solana')
  const sender = evmWallet(c)
  const to = key32(c).publicKey
  const usdc = token(from, 'USDC') as Token
  const amount = BigInt(Math.round(q.usd * 100)) * 10_000n
  if (q.has) solana.give(solUsdc, to, 0n)
  c.track('payer', everywhere(p, 'portfel wysyłającego', sender.address))
  c.track('recipient', solana.account('odbiorca', to))
  await from.give(usdc, sender.address, amount)
  let done = false
  c.claim = async () => (done ? 'paid' : 'open')
  await world.clock.sleep(q.think)
  const quote = await insist<any>(world, 'wycena', () => call(p, 'POST', '/quote', { wallet: sender.address, src_chain_id: from.id, token: usdc.address, amount: String(amount), dest_chain_id: SOLANA_ID, recipient: to.toBase58() }))
  c.paid(usdc, amount, 'wysyła z portfela EVM')
  c.say(`Flow C: ${q.usd.toFixed(2)} USDC z ${from.name} na Solanę, kroki ${quote.transactions.map((s: any) => s.kind).join('+')}`)
  const hashes: Record<string, Hex> = {}
  // as the SDK sends them: the setup fee goes last, Peltier matches it to the burn by the very next nonce
  for (const step of [...quote.transactions].sort((a: any, b: any) => Number(a.kind === 'fee') - Number(b.kind === 'fee'))) {
    if (step.approve_token) {
      const data: Hex = `0x095ea7b3${step.tx.to.slice(2).padStart(64, '0')}${BigInt(step.approve_amount).toString(16).padStart(64, '0')}`
      await from.landed(await from.send(sender, { to: step.approve_token, data, value: 0n }))
    }
    hashes[step.kind] = await from.send(sender, { to: step.tx.to, data: step.tx.data, value: BigInt(step.tx.value) })
    await from.landed(hashes[step.kind])
  }
  done = await delivered(c, world, p, '/cctp/solana-mint', { chain_id: from.id, tx_hash: hashes.bridge, recipient: to.toBase58(), ...(hashes.fee ? { fee_tx: hashes.fee } : {}) })
  const setup = hashes.fee ? 0.5 : 0
  c.mayCost = setup + q.usd * 0.01 + 0.01
  c.due = q.usd - setup - q.usd * 0.01
}

/** A token account given as the recipient must be refused, by the widget and by the quote: the money would be lost there. */
async function tokenAccount(c: Case, q: Push, world: World, p: Peltier): Promise<void> {
  const { chain, usdc, pay } = p.extra.solana as State
  const owner = key32(c).publicKey
  chain.give(usdc, owner, 0n)
  const bad = ata(owner, usdc.mint).toBase58()
  const sender = key32(c).publicKey.toBase58()
  const rpc = pay.httpRpc(chain.rpc)
  c.claim = async () => 'returned'
  await world.clock.sleep(q.think)
  for (const destChainId of [SOLANA_ID]) {
    const refused = await insist<boolean>(world, 'plan w portfelu', () => pay.planSolanaPush({ account: sender, recipient: bad, destChainId, inputMint: usdc.mint.toBase58(), amountIn: 30_000_000n, symbol: 'USDC', decimals: 6, rpcs: [rpc, rpc] }).then(
      () => false,
      (e: Error) => (/token|wallet/i.test(e.message) ? true : Promise.reject(e))))
    if (!refused) c.fail('nieprawda', `Strona przyjmuje konto tokenowe ${bad} jako odbiorcę`)
  }
  const from = p.chains[0]
  const quote = () => call(p, 'POST', '/quote', { wallet: evmWallet(c).address, src_chain_id: from.id, token: (token(from, 'USDC') as Token).address, amount: '30000000', dest_chain_id: SOLANA_ID, recipient: bad })
  const refused = await insist<boolean>(world, 'wycena', () => quote().then(() => false, (e: { status?: number }) => (e.status === 400 ? true : Promise.reject(e))))
  if (!refused) c.fail('nieprawda', `POST /quote przyjmuje konto tokenowe ${bad} jako odbiorcę`)
}

const story = (name: string, weight: number, play: (c: Case, q: Push, world: World, p: Peltier) => Promise<void>, extra: (rng: Rng) => Partial<Push> = () => ({})): Scenario<Peltier> => ({
  name, weight, plan: (rng) => ({ ...push(rng), ...extra(rng) }), play: play as never,
})

export default [
  story('Flow C: wysyłka z portfela Solany na Solanę', 2, fromWallet),
  story('Flow C: konto tokenowe jako odbiorca', 1, tokenAccount),
  ...(chosen.includes('circle') ? [
    story('Flow C: wysyłka z portfela Solany do sieci EVM', 2, fromWallet, (rng) => ({ to: rng.int(0, 4) })),
    story('Flow C: wysyłka z portfela EVM na Solanę', 2, toWallet, (rng) => ({ from: rng.int(0, 3) })),
  ] : []),
]
