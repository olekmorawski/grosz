// Pay with Bitcoin: the Bitcoin network, the swap provider and its contracts on every hub that runs today, AWS KMS for the seal key,
// the btc-relayer, and customers doing what the payment widget (useBitcoinDeposit) and the refund page (useBitcoinRefund) do.
import { createECDH } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { entropyToMnemonic } from '@scure/bip39'
import { wordlist } from '@scure/bip39/wordlists/english'
import { type Abi, type Address, type Hex, createPublicClient, encodeDeployData, getAddress, http, keccak256, toHex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import type { Account, Case, Claim, Rng, World } from '../../src/index.ts'
import { BitcoinChain, wallet, walletVsize } from '../../src/chains/bitcoin.ts'
import { type EvmChain, sim } from '../../src/chains/evm.ts'
import * as htlc from '../../src/chains/htlc-contracts.gen.ts'
import { type Mood, Satora } from '../../src/services/satora.ts'
import { insist } from './customer.ts'
import { type Place, SOLANA, fresh, holder, stealthKeys } from './flows-lib.ts'
import { type Part, chosen } from './parts.ts'
import type { Peltier } from './world.ts'

const HUB = 42161
/** Where a bridged payment usually ends: Circle takes the hub's USDC there. */
const FAR = (p: Peltier): Place => p.chains.find((c) => c.id === 8453)!
/** The other places Bitcoin can pay to, as far as they run today; Solana always does. */
const RARE = (i: number) => (p: Peltier): Place => {
  const today: Place[] = [...p.chains.filter((c) => [1, 10, 137].includes(c.id)), ...(chosen.includes('solana') ? [SOLANA] : [])]
  return today[i % today.length] ?? FAR(p)
}
const BTC_USD = 100_000
const RELAYER = keccak256(toHex('grosz peltier btc relayer'))
const ADAPTER: Address = getAddress('0x00000000000000000000000000000000000adab7')
/** The seal key "in AWS KMS": only the fake KMS knows it, Peltier gets the public half as its pin. */
const seal = createECDH('prime256v1')
seal.setPrivateKey(Buffer.from(keccak256(toHex('grosz peltier btc seal')).slice(2), 'hex'))

interface Extra {
  btc: BitcoinChain
  satora: Satora
  arb: EvmChain
  /** The chains where a swap can end: Arbitrum always, Ethereum and Polygon on the days they run. */
  hubs: Map<number, EvmChain>
  /** What one bitcoin is worth at Arbitrum's venue, as a share of its usual price. */
  price(share: number): Promise<void>
  /** The venue is the world's: until this time a price drop touches every payment in flight. */
  lowUntil: number
}

function kms(world: World): void {
  world.gateway.route('kms', (q) => {
    const reply = (body: object) => ({ headers: { 'content-type': 'application/x-amz-json-1.1' }, body })
    const { KeyId, PublicKey } = q.json()
    const op = String(q.headers['x-amz-target']).split('.')[1]
    if (op === 'DescribeKey') return reply({ KeyMetadata: { KeyId, KeySpec: 'ECC_NIST_P256', KeyUsage: 'KEY_AGREEMENT' } })
    if (op === 'DeriveSharedSecret') {
      // the SPKI ends with the uncompressed point
      const secret = seal.computeSecret(Buffer.from(PublicKey, 'base64').subarray(-65))
      return reply({ KeyId, KeyAgreementAlgorithm: 'ECDH', SharedSecret: secret.toString('base64') })
    }
    return { status: 400, body: { __type: 'UnsupportedOperationException' } }
  })
}

async function start(world: World, rng: Rng, p: Peltier) {
  const { pins } = p.built.extra.bitcoin
  // the SDK asks Circle for the bridge fee with the global fetch
  ;(globalThis as { groszIris?: string }).groszIris = world.gateway.url('iris-api.circle.com')
  const arb = p.chains.find((c) => c.id === HUB)!
  const btc = BitcoinChain.start(world, { usd: BTC_USD })
  const openHub = async (chain: EvmChain) => {
    const hub = pins.hubs[chain.id]
    const lock = await chain.token({ symbol: 'tBTC', decimals: hub.lockDecimals, usd: BTC_USD, at: hub.lockToken })
    await chain.place(htlc.SimHtlc, pins.htlcErc20)
    await chain.place(htlc.SimCoordinator, pins.coordinator)
    await chain.act(pins.coordinator, htlc.SimCoordinator.abi, 'init', [pins.htlcErc20])
    const venues: Address[] = [hub.quoterV2, hub.universalRouter, hub.swapRouter02]
    for (const at of venues) await chain.place(htlc.SimBtcDex, at)
    const price = async (share: number) => {
      const rate = BigInt(Math.round(BTC_USD * share * 0.999 * 1e6))
      for (const at of venues) await chain.act(at, htlc.SimBtcDex.abi, 'set', [rate, 10n ** BigInt(hub.lockDecimals)])
    }
    await price(1)
    return { chain, price, swaps: { htlc: pins.htlcErc20, coordinator: pins.coordinator, token: lock.address, decimals: hub.lockDecimals, version: pins.htlcVersion } }
  }
  const open = await Promise.all(p.chains.filter((c) => pins.hubs[c.id]).map(openHub))
  const { price } = open.find((h) => h.chain === arb)!
  // the real adapter; its immutables are in the runtime code, so deploy first and copy that to the pinned address
  const made = await arb.deploy(encodeDeployData({ ...p.built.extra.bitcoin.adapter, args: [p.row[HUB].venues.cctpTokenMessengerV2, pins.hubs[HUB].usdc] }))
  await arb.place({ code: (await arb.call('eth_getCode', [made, 'latest'])) as Hex }, ADAPTER)
  // it watches its gas on every pinned hub, used here or not
  for (const chain of p.chains) if (pins.hubs[chain.id]) await chain.call('anvil_setBalance', [privateKeyToAccount(RELAYER).address, toHex(10n ** 22n)])
  const satora = Satora.start(world, { btc, hubs: new Map(open.map((h) => [h.chain, h.swaps])) })
  kms(world)
  p.extra.bitcoin = { btc, satora, arb, hubs: new Map(open.map((h) => [h.chain.id, h.chain])), price, lowUntil: 0 } satisfies Extra

  // the relayer wants a second provider per hub on another host
  const reads = Object.keys(pins.hubs).map((id) => {
    const name = p.built.chains.find((c) => c.chainId === Number(id))!.name.toLowerCase().replaceAll(' ', '-')
    world.gateway.route(`${name}-read.rpc`, () => world.gateway.url(`${name}.rpc`))
    return [`RPC_URL_${id}_READ`, `http://${name}-read.rpc`]
  })
  return {
    env: {
      ...Object.fromEntries(reads),
      RPC_URL_1_PRIVATE: world.gateway.url('ethereum.rpc'),
      BTC_ENABLED: 'true',
      SATORA_API_URL: world.gateway.url('api.satora.io'),
      BTC_ESPLORA_URL: btc.url,
      // every simulated customer has the same address, so each says its own in X-Forwarded-For
      TRUSTED_PROXY_HOPS: '1',
    },
    programs: [{
      name: 'btc-relayer',
      args: ['btc-relayer'],
      env: {
        RELAYER_PRIVATE_KEY: '', // the btc-relayer refuses to hold the keeper key
        BTC_RELAYER_PRIVATE_KEY: RELAYER, BTC_SEAL_KMS_KEY_ID: 'alias/peltier-btc-seal', AWS_ENDPOINT_URL_KMS: world.gateway.url('kms'),
        AWS_REGION: 'eu-central-1', AWS_ACCESS_KEY_ID: 'sim', AWS_SECRET_ACCESS_KEY: 'sim', AWS_EC2_METADATA_DISABLED: 'true',
      },
    }],
  }
}

// ── customers ──────────────────────────────────────────────────────────────────

const HOW = ['dokładnie', 'za mało', 'za dużo', 'dwa razy', 'późno', 'niska opłata', 'rozmyśla się'] as const
interface Paying {
  usd: number
  how: (typeof HOW)[number]
  part: number
  think: number
  pause: number
  open: boolean
  appFee: boolean
  provider: 'zwyczajny' | 'odmawia' | 'bierze BTC z dużym opóźnieniem'
}
const paying = (rng: Rng): Paying => ({
  usd: Math.round(rng.amount(45, 4_000)), how: rng.weighted([[8, HOW[0]], [2, HOW[1]], [2, HOW[2]], [2, HOW[3]], [2, HOW[4]], [2, HOW[5]], [1, HOW[6]]]),
  part: rng.next(), think: rng.amount(10_000, 600_000), pause: rng.amount(60_000, 3_600_000), open: rng.chance(0.15), appFee: rng.chance(0.3),
  provider: rng.weighted([[9, 'zwyczajny'], [1, 'odmawia'], [1, 'bierze BTC z dużym opóźnieniem']]),
})

interface Story {
  /** A: shop checkout, B: request link, D: checkout to the shop's stealth address, E: stealth request. */
  flow: 'A' | 'B' | 'D' | 'E'
  /** The first answer to the refund page's broadcast never arrives. */
  lost?: boolean
  /** Where the money ends; Arbitrum when not said. */
  dest?: (p: Peltier) => Place
  mood?: Mood
  /** Something that happens to the world once the customer has paid. */
  after?: (x: Extra, to: Address, world: World) => Promise<void>
}

const tokensOf = (chain: EvmChain, label: string, address: Address): Account => ({
  label: `${label} ${address} (${chain.name})`,
  read: () => Promise.all(chain.tokens.map(async (asset) => ({ asset, amount: await chain.balance(asset, address) }))),
})

async function play(c: Case, q: Paying, world: World, p: Peltier, story: Story): Promise<void> {
  const x = p.extra.bitcoin as Extra
  const { btc } = x
  const { sdk } = p
  const far = story.dest?.(p) ?? x.arb
  c.route('Bitcoin', far.name)
  const hub = x.hubs.get(sdk.resolveRoute(far.id, Math.floor(world.clock.now() / 1000)).hub)!
  const ip = `10.${[1, 2, 3].map(() => Number(c.rng.hex(1)) % 250).join('.')}`
  const cfg = { apiUrl: p.api, fetch: ((u: any, init: any) => fetch(u, { ...init, headers: { ...init?.headers, 'x-forwarded-for': ip } })) as typeof fetch }
  const account = () => privateKeyToAccount(c.rng.hex(32)).address
  const shop = story.flow === 'A' || story.flow === 'D'
  const meta = story.flow === 'D' || story.flow === 'E' ? stealthKeys(c).meta : undefined
  // a stealth checkout or request pays a one-time address derived from the recipient's meta-address
  const stealth = story.flow === 'E' ? sdk.deriveStealthAddress(meta!, c.rng.hex(32)) : undefined
  let to: string = stealth?.stealthAddress ?? (far === SOLANA ? fresh(c, far) : account())
  let recipient: Account
  const appFee = shop && q.appFee ? { bps: 150, recipient: account() } : { bps: 0, recipient: null }
  const follow = () => {
    recipient = far === SOLANA ? holder(p, far, 'odbiorca', to) : tokensOf(far as EvmChain, meta ? 'adres stealth' : 'odbiorca', to as Address)
    c.track('recipient', recipient)
  }
  if (story.flow !== 'D') follow()
  if (appFee.recipient) c.track('fee', tokensOf(hub, 'opłata sklepu', appFee.recipient))
  // a stealth request always names its amount when paid with Bitcoin
  const open = q.open && story.flow !== 'E'
  const net = open ? 0n : BigInt(q.usd) * 1_000_000n
  const mood: Mood = { ...(q.provider === 'odmawia' ? { refuse: true } : q.provider === 'zwyczajny' ? {} : { claimAfterMs: q.pause * 3 }), ...story.mood }
  // Flow B: the recipient makes the request once and the payer's page only reads its link
  let request: string | undefined
  if (story.flow === 'B') {
    request = await insist(world, 'tworzenie prośby', async () => {
      const burner = await sdk.createBurnerWallet(p.built.delegate, sdk.pinnedChainIds('live'), c.rng.hex(32))
      const r = await sdk.createRequestSession({ apiUrl: p.api, burner, destinationAddress: to, destinationChainId: far.id, sourceChainIds: Object.keys(burner.signedAuths).map(Number), ...(net ? { amount: net } : {}), validForSeconds: null, nowSeconds: Math.floor(world.clock.now() / 1000) })
      return r.session.id as string
    })
  }
  const hubRpc = createPublicClient({ transport: http(hub.rpc) })

  // the payment page: a new order, the refund code, the swap, the signed ladder, then the address
  const openPage = async () => {
    const keys = sdk.deriveSwapKeys(entropyToMnemonic(Buffer.from(c.rng.hex(16).slice(2), 'hex'), wordlist))
    x.satora.expect(Buffer.from(keys.hashLock).toString('hex'), mood)
    let id: string
    let auth: { clientSecret: string; publishableKey?: string }
    let feeBps: number
    if (shop) {
      const call = async (method: string, path: string, body: object, key?: string) => {
        const r = await cfg.fetch(`${p.api}${path}`, { method, headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) }, body: JSON.stringify(body) })
        if (!r.ok) throw Object.assign(new Error(`${method} ${path}: ${r.status}`), { status: r.status, body: await r.text() })
        return (await r.json()) as any
      }
      // a shop of this story alone, so that what it receives belongs to this story
      const m = await insist<any>(world, 'sklep zakłada konto', () => call('POST', '/v1/merchants', { email: `btc${c.rng.hex(6)}@example.com`, name: 'Sklep' }))
      if (!meta) await insist(world, 'sklep podaje portfel', () => call('PUT', `/v1/destinations/${far.id}`, { address: to }, m.secret_key))
      if (appFee.recipient) await insist(world, 'sklep ustawia prowizję', () => call('PUT', '/v1/app-fee', { app_fee_bps: appFee.bps, app_fee_address_evm: appFee.recipient }, m.secret_key))
      const s = await sdk.createPaymentSession(p.api, m.secret_key, { amount: net || 0n, order_id: c.id, ...(meta ? { stealth: { meta } } : {}) }, cfg)
      if (meta) {
        to = s.stealth!.stealthAddress
        follow()
      }
      ;[id, auth] = [s.sessionId, { clientSecret: s.clientSecret, publishableKey: m.publishable_key }]
      feeBps = (await sdk.getBtcSession(cfg, id, auth)).fee_bps ?? 80
    } else if (stealth) {
      // the recipient's page opens the session and hands the payer a link; the payer's own device reads it
      const s = await sdk.createBtcSession(cfg, { destination_address: to, destination_chain: far.id, amount: String(net), flow: 'stealth_request', stealth: { ephemeral_pubkey: stealth.ephemeralPubkey, view_tag: stealth.viewTag }, mode: 'live' })
      ;[id, auth] = [s.id, { clientSecret: s.client_secret }]
      feeBps = (await sdk.getBtcSession(cfg, id, auth)).fee_bps
    } else {
      const s = await sdk.createBtcSession(cfg, { destination_address: to, destination_chain: far.id, ...(net ? { amount: String(net) } : {}), pays_request_id: request, mode: 'live' })
      ;[id, auth, feeBps] = [s.id, { clientSecret: s.client_secret }, s.fee_bps]
    }
    const st = await sdk.getBtcStatus(cfg)
    const prepared = await sdk.prepareBitcoinSwap({
      hubClient: hubRpc, hubClientCheck: createPublicClient({ transport: http(hub.rpc.replace('127.0.0.1', 'localhost')) }),
      keys, mode: 'live', destChainId: far.id, destination: to, solanaAtaMissing: far === SOLANA, net, ...(open ? { payAmount: BigInt(q.usd) * 1_000_000n } : {}),
      feeBps, appFee, inflight: BigInt(st.hubs[hub.id].inflight_lock), nowSecs: Math.floor(world.clock.now() / 1000), satoraBase: world.gateway.url('api.satora.io'),
    })
    await sdk.attachBtcSwap(cfg, id, auth, prepared.attach)
    return { id, auth, keys, htlc: prepared.htlcAddress as string, sats: prepared.sats as bigint, payBy: prepared.payBy as number, refundAfter: prepared.refundAfter as number }
  }

  let page: Awaited<ReturnType<typeof openPage>> | undefined
  for (let attempt = 1; !page && attempt <= 3; attempt++) {
    try {
      page = await openPage()
    } catch (e) {
      const why = `${(e as Error).message} ${(e as { body?: string }).body ?? ''}`
      c.say(`strona płatności Bitcoin nie pokazała adresu: ${why}`)
      await world.clock.sleep(120_000)
    }
  }
  if (!page) return c.say('rezygnuje, nic nie wysłał')
  const { id, auth, keys, htlc: address, sats, refundAfter } = page
  c.say(`Flow ${story.flow}: dostaje adres Bitcoin na ${net ? `${q.usd} USDC` : 'dowolną kwotę'} (${Number(sats) / 1e8} BTC, sesja ${id})`)

  c.track('transit', btc.account('adres płatności Bitcoin', address))
  const payer = wallet(Buffer.from(c.rng.hex(32).slice(2), 'hex'))
  const back = wallet(Buffer.from(c.rng.hex(32).slice(2), 'hex'))
  const own = account()
  c.track('payer', btc.account('adres zwrotu', back.address))
  c.track('payer', tokensOf(hub, 'adres ratunkowy', keys.claimAddress))
  c.track('payer', tokensOf(hub, 'portfel EVM płacącego', own))

  const started = world.clock.now()
  let failed = false
  const session = () => sdk.getSession(p.api, id, auth)
  c.claim = async (): Promise<Claim> => {
    cost()
    const s = await session()
    if (s.status === 'failed') failed = true
    if (s.status === 'swept') return 'paid'
    if (s.status === 'bounced') return 'returned'
    if (s.status === 'failed') return s.btc?.state === 'recovered' || s.btc?.state === 'refunded' ? 'returned' : 'failed'
    return s.status === 'expired' ? 'failed' : 'open'
  }
  c.after(async () => {
    const got = (await recipient.read()).some((h) => h.amount > 10_000n)
    if (failed && got) c.fail('obietnica', 'Peltier powiedział „nieudane”, a potem pieniądze jednak dotarły do odbiorcy')
    // flow-b: "The request completes when the USDC arrives"
    if (request && (await session()).status === 'swept') {
      const s = await sdk.getSession(p.api, request)
      if (s.status !== 'swept') {
        const again = await sdk.createBtcSession(cfg, { destination_address: to, destination_chain: far.id, ...(net ? { amount: String(net) } : {}), pays_request_id: request, mode: 'live' }).then(() => true, () => false)
        c.fail('prośba', `Płatność Bitcoin dotarła, a prośba, którą opłaca, ma dalej stan „${s.status}”${again ? ' i Peltier pozwala ją opłacić drugi raz' : ''}`)
      }
    }
  })

  // the books: the provider keeps 0.5%, Peltier 0.8%, the venue 0.1%
  c.due = Number(net) / 1e6
  let paid = 0n
  // Circle's forwarding fee on top when bridged
  let refundFee = 0
  const cost = () => (c.mayCost = (Number(paid) / 1e8) * BTC_USD * (x.lowUntil > started ? 0.085 : 0.015) + 0.1 + (far === hub ? 0 : 0.5) + refundFee)

  const send = async (amount: bigint, feeRate: number, how: string) => {
    const fee = BigInt(Math.ceil(walletVsize(1, 1) * feeRate))
    btc.give(payer.address, amount + fee)
    const coins = btc.utxos(payer.address)
    const tx = btc.pay(payer, address, amount, feeRate, coins)
    c.say(`${how} ${Number(amount) / 1e8} BTC (opłata ${feeRate} sat/vB)`)
    return { tx, amount, coins, has: amount + fee }
  }
  const arrived = async (s: Awaited<ReturnType<typeof send>>) => {
    const book = (how: string) => {
      c.paid(btc.asset, s.amount, how)
      paid += s.amount
      cost()
    }
    if (await btc.landed(s.tx, 2 * 86_400_000)) return book('w bloku:')
    c.say('jego transakcja od dwóch dni nie wchodzi do bloku')
    void btc.landed(s.tx, 30 * 86_400_000).then((late) => late && book('w bloku, bardzo późno:'))
  }

  await world.clock.sleep(q.how === 'późno' ? 1_800_000 + q.pause : q.think)
  const amount = q.how === 'za mało' ? (sats * BigInt(50 + Math.floor(q.part * 49))) / 100n : q.how === 'za dużo' ? (sats * BigInt(102 + Math.floor(q.part * 50))) / 100n : sats
  const slow = q.how === 'niska opłata' || q.how === 'rozmyśla się'
  if (slow) void btc.congest(30, q.pause * (q.how === 'niska opłata' ? 5 : 1))
  const first = await send(amount, slow ? 2 : btc.floor() + 2, q.how === 'późno' ? 'płaci po czasie' : 'płaci')
  c.say('zamyka stronę')
  await story.after?.(x, to as Address, world)
  if (q.how === 'rozmyśla się') {
    await world.clock.sleep(120_000)
    if (!btc.confirmations(first.tx)) {
      btc.pay(payer, payer.address, first.has - 6_000n, 40, first.coins)
      c.say('rozmyślił się: podmienia transakcję i wysyła BTC z powrotem do siebie')
    } else await arrived(first)
  } else {
    await arrived(first)
    if (q.how === 'dwa razy') {
      await world.clock.sleep(q.pause)
      await arrived(await send(sats, btc.floor() + 2, 'płaci drugi raz'))
    }
  }

  // waits for the end; what is still on the Bitcoin address after the timelock is taken back with the refund page
  const giveUp = world.clock.now() + 4 * 86_400_000
  while (world.clock.now() < giveUp) {
    const s = await session().catch(() => undefined)
    const left = btc.utxos(address)
    if (s?.status === 'swept' && q.how !== 'dwa razy') return
    if (!left.length && (s?.status === 'failed' || s?.status === 'expired' || s?.status === 'bounced' || s?.status === 'swept')) break
    if (left.length && btc.mtp() > refundAfter) break
    await world.clock.sleep(300_000)
  }
  while (btc.utxos(address).length && world.clock.now() < giveUp) {
    try {
      const l = await sdk.lookupBtcSwap(cfg, Buffer.from(keys.hashLock).toString('hex'))
      const utxo = (await sdk.htlcUtxos(address, btc.url)).sort((a: any, b: any) => (b.value > a.value ? 1 : -1))[0]
      if (utxo && sdk.refundOpen(refundAfter, await sdk.medianTimePast(btc.url)) && sdk.swapHtlcAddress(l.swap, keys) === address) {
        const fees = await sdk.recommendedFees(btc.url)
        const tx = sdk.buildRefundTx({ keys, serverPk: Buffer.from(l.swap.btc_server_pk, 'hex'), locktime: l.swap.btc_refund_locktime, utxo, to: back.address, feeRate: Math.ceil(fees.hour) })
        refundFee = (Number(tx.fee) / 1e8) * BTC_USD
        if (story.lost) {
          const mend = world.gateway.break({ host: (h) => h.includes('mempool'), writes: true, how: 'lose', p: 1, random: () => 0, onHit: () => mend() })
        }
        await sdk.broadcast(tx.hex, btc.url)
        c.say(`bierze BTC z powrotem stroną zwrotów (opłata ${tx.fee} sat)`)
        await btc.landed(tx.txid)
      }
    } catch (e) {
      c.say(`strona zwrotów: ${(e as Error).message}`)
    }
    await world.clock.sleep(600_000)
  }
  // the recovery rung left wrapped bitcoin on the payer's own address: the refund page moves it out
  const s = await insist<any>(world, 'płacący sprawdza płatność', session)
  if (s.btc?.state !== 'recovered') return
  const r = await sdk.readRecovery(hubRpc, keys, hub.id)
  if (r.balance === 0n) return
  c.say(`strona zwrotów pokazuje ${Number(r.balance) / 10 ** p.built.extra.bitcoin.pins.hubs[hub.id].lockDecimals} tBTC na adresie ratunkowym; wysyła je do siebie`)
  const hash: Hex = await insist(world, 'wysłanie tBTC', () => sdk.sendFromRecovery(hubRpc, keys, hub.id, sdk.buildSweepTx(keys, hub.id, own, r.balance)))
  await hub.landed(hash)
}

const scenario = (name: string, weight: number, story: (q: any) => Story, extra: (rng: Rng) => object = () => ({})) => ({
  name,
  weight,
  plan: (rng: Rng) => ({ ...paying(rng), ...extra(rng) }),
  play: (c: Case, q: any, world: World, p: Peltier) => play(c, q, world, p, story(q)),
})
/** Stories about one thing going wrong: the customer pays properly and the provider takes the swap. */
const proper = { how: 'dokładnie', provider: 'zwyczajny' }

export default {
  name: 'bitcoin',
  needs: [HUB],
  rewrite(path, text) {
    const must = (from: string, to: string) => {
      if (!text.includes(from)) throw new Error(`Peltier się zmienił: brak "${from}" w ${path}, popraw products/peltier/bitcoin.ts`)
      return text.replaceAll(from, to)
    }
    // the production build holds the seal key in AWS KMS
    if (path === 'backend/backend/Cargo.toml') return must('\nkms = [', '\ndefault = ["kms"]\nkms = [')
    // as in schema.rs: the database answers in real time, and 5 simulated seconds are a few real milliseconds
    if (path === 'backend/backend/src/btc/relayer.rs') return must('timeout(LOCK_CHECK, sqlx::query', 'timeout(LOCK_CHECK * 720, sqlx::query')
    if (path === 'web/sdk/packages/core/src/bitcoin/prepare.ts') return must('${IRIS}/v2', '${(globalThis as { groszIris?: string }).groszIris ?? IRIS}/v2')
    return text
  },
  pins(table) {
    table.bitcoin.enabled = true
    table.bitcoin.sealPubkey = `0x${seal.getPublicKey('hex', 'compressed')}`
    table.bitcoin.hubs[HUB].cctpAdapter = ADAPTER
  },
  build: async (b) => {
    const read = (file: string) => JSON.parse(readFileSync(join(b.copy, file), 'utf8'))
    const { abi, bytecode } = read('peltier-contracts/out/CCTPBridgeAdapter.sol/CCTPBridgeAdapter.json') as { abi: Abi; bytecode: { object: Hex } }
    return { pins: read('peltier-backend/docs/chains.json').bitcoin, adapter: { abi, bytecode: bytecode.object } }
  },
  start,
  scenarios: [
    scenario('Flow A: zakup w sklepie, płaci Bitcoinem', 3, () => ({ flow: 'A' })),
    scenario('Flow B: prośba o pieniądze, płaci Bitcoinem', 3, () => ({ flow: 'B' })),
    scenario('Flow D: zakup na adres stealth, płaci Bitcoinem', 2, () => ({ flow: 'D' })),
    scenario('Flow E: prośba stealth, płaci Bitcoinem', 2, () => ({ flow: 'E' })),
    scenario('Flow A: dostawca wymiany nie blokuje pieniędzy (Bitcoin)', 1, (q) => ({ flow: 'A', mood: { never: q.never } }), (rng) => ({ ...proper, never: rng.pick(['says', 'silent']) })),
    scenario('Flow B: dostawca wymiany blokuje w ostatniej chwili (Bitcoin)', 1, (q) => ({ flow: 'B', mood: { lockBeforeEndMs: q.before } }), (rng) => ({ ...proper, before: rng.int(90, 330) * 60_000 })),
    scenario('Flow B: odbiorca zablokowany przez Circle po pokazaniu adresu Bitcoin', 1, () => ({
      flow: 'B',
      after: (x, to) => x.arb.act(x.arb.tokens[0].address, sim.SimToken.abi, 'setBlacklisted', [to, true]).then(() => {}),
    }), () => proper),
    scenario('Flow A: kurs nagle spada po wpłacie Bitcoinem', 1, (q) => ({
      flow: 'A',
      after: async (x, _to, world) => {
        x.lowUntil = world.clock.now() + q.drop
        await x.price(0.93)
        void world.clock.sleep(q.drop).then(() => x.price(1))
      },
    }), (rng) => ({ ...proper, drop: rng.int(20, 720) * 60_000 })),
    scenario('Flow A: odpowiedź na zwrot BTC ginie (Bitcoin)', 1, () => ({ flow: 'A', lost: true }), () => ({ ...proper, how: 'za dużo' })),
    // without the circle part nobody attests the hub's burn
    ...(chosen.includes('circle') ? [
      scenario('Flow A: zakup Bitcoinem z dostawą na inną sieć', 2, () => ({ flow: 'A', dest: FAR })),
      scenario('Flow B: prośba płacona Bitcoinem z dostawą na inną sieć', 2, () => ({ flow: 'B', dest: FAR })),
      // Ethereum takes 50 USDC or more
      scenario('trasa: Flow A, Bitcoinem na rzadszą sieć', 3, (q) => ({ flow: 'A', dest: RARE(q.to) }), (rng) => ({ usd: rng.int(60, 4_000), to: rng.int(0, 11) })),
      scenario('trasa: Flow B, Bitcoinem na rzadszą sieć', 3, (q) => ({ flow: 'B', dest: RARE(q.to) }), (rng) => ({ usd: rng.int(60, 4_000), to: rng.int(0, 11) })),
    ] : []),
  ],
} satisfies Part
