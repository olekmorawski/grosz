// Flows A–E under the names the docs give them, for what the other parts do not already play: A from an exchange,
// Hyperliquid or Tron; B signed at creation with the recipient gone; C from a connected wallet; D with the shop deriving
// the address; E with a recipient who closes the page. A by QR is "zakup w sklepie", B by wallet "płatność z portfela".
import { Keypair } from '@solana/web3.js'
import { type Address, type Hex, erc20Abi, encodeFunctionData } from 'viem'
import type { EvmChain } from '../../src/chains/evm.ts'
import { toTron } from '../../src/chains/tron.ts'
import type { Account, Case, Claim, Rng, Scenario, World } from '../../src/index.ts'
import { bridgeFee } from '../../src/services/across.ts'
import { checkAlert, checkShop } from './checks.ts'
import { claimOf, everywhere, insist, open, reclaim, wallet } from './customer.ts'
import { type Place, SOLANA, type Source, TRON, base, dueFor, extraCost, floorKeys, fresh, holder, overBase, pay, startHyperliquid, stealthKeys, tronPay, tronPayer, withdraw, withdrawTron } from './flows-lib.ts'
import { costs, gross, http, newShop, now, units, withSession } from './more-lib.ts'
import { type Part, chosen } from './parts.ts'
import { STEALTH_FORWARDER } from './prepare.ts'
import { SOLANA_ID, type State } from './solana.ts'
import { browserFetch, payer, tronOf } from './tron.ts'
import { type Peltier, token, usdc } from './world.ts'

const DAY = 86_400_000
const paying = (rng: Rng) => ({
  usd: Math.round(rng.amount(25, 5_000) * 100) / 100, from: rng.int(0, 3), to: rng.int(0, 4), think: rng.amount(3_000, 600_000), pause: rng.amount(5_000, 1_200_000), part: 0.3 + rng.next() * 0.5,
})
type Paying = ReturnType<typeof paying>

const status = (world: World, p: Peltier, id: string, auth?: object) => async (): Promise<string> =>
  (await insist<any>(world, 'stan płatności', () => p.sdk.getSession(p.api, id, auth))).status

/** A Tron payment lands on Base first, Hyperliquid too; the rest pays on any chain. */
const nameOf = (source: Source, from: { name: string }) => (source === 'hl' ? 'Hyperliquid' : source === 'tron' ? 'Tron' : from.name)
const chainOf = (p: Peltier, source: Source, i: number) => (source === 'hl' || source === 'tron' ? base(p) : p.chains[i % p.chains.length])
/** Where a payment ends when the story names no place of its own. */
const placeOf = (p: Peltier, source: Source, i: number): Place => (source === 'tron' ? base(p) : p.dests[i % p.dests.length])
type Into = (p: Peltier) => Place
const HYPER: Into = (p) => p.dests.find((x) => x.id === 999)!

// ── Flow A and D: checkout ──────────────────────────────────────────────────
async function checkout(c: Case, q: Paying & { tamper?: boolean }, world: World, p: Peltier, source: Source, stealth: boolean, into?: Into): Promise<void> {
  const { sdk } = p
  const shop = await newShop(c, world, p)
  const to = into?.(p) ?? placeOf(p, source, q.to)
  // from Base to Tron there is one step, from the others two
  const from = to === TRON && source === 'qr' ? p.chains[1 + (q.from % (p.chains.length - 1))] : chainOf(p, source, q.from)
  c.route(nameOf(source, from), to.name)
  const asked = q.usd
  const me = fresh(c, to)
  const refundTo = wallet(c).address
  c.track('payer', everywhere(p, 'adres zwrotu', refundTo))
  const keys = stealth ? stealthKeys(c) : undefined
  let session: any
  if (keys) {
    session = await insist<any>(world, 'sklep tworzy płatność stealth', () => sdk.createPaymentSession(p.api, shop.sk, { amount: units(asked), order_id: c.id, stealth: { meta: keys.meta } }))
  } else session = await insist<any>(world, 'sklep tworzy płatność', () => sdk.createPaymentSession(p.api, shop.sk, { amount: units(asked), order_id: c.id }))
  // into Tron the money lands in the vault of the one-time address, which the page works out itself
  const dest: string = !keys ? (shop.settlesTo[to.id] ?? me) : to === TRON ? sdk.hexToTron(sdk.tronStealthVault(session.stealth.stealthAddress, 'live')) : session.stealth.stealthAddress
  if (dest === me) await insist(world, 'sklep podaje portfel', () => http(p, 'PUT', `/v1/destinations/${to.id}`, { address: me }, shop.sk))
  if (keys) {
    c.track('transit', holder(p, to, 'adres stealth sklepu', dest))
    c.track('recipient', holder(p, to, 'główny portfel sklepu', me))
  } else c.track('recipient', holder(p, to, 'sklep', dest))
  const auth = { publishableKey: shop.pk, clientSecret: session.clientSecret }
  const id: string = session.sessionId
  let read = status(world, p, id, auth)
  let done = !keys
  c.claim = async () => {
    const claim = claimOf(await read())
    return !done && claim === 'paid' ? 'open' : claim
  }
  c.say(`${keys ? 'Flow D' : 'Flow A'}: zamówienie na ${asked} USDC w sieci ${to.name} (sesja ${id})`)

  if (source === 'tron') {
    const payer = tronPayer(c, p)
    const floor = floorKeys(c)
    let burner: unknown // the page keeps it for the next try: a checkout takes one, ever
    const s = await insist<any>(world, 'adres Tron dla zamówienia', async () =>
      to === base(p)
        ? sdk.attachTronVault(p.api, id, { mode: 'live', route: 'direct', destinationAddress: dest, destinationChainId: to.id, refundAddress: payer.address, floorSigner: floor.floorSigner }, auth, 'usdt')
        : (await sdk.createTronHop(p.api, {
            mode: 'live', destinationAddress: dest, destinationChainId: to.id, refundAddress: payer.address, amount: String(units(asked)), floorSigner: floor.floorSigner, asset: 'usdt',
            checkout: { sessionId: id, auth }, burner, saveBurner: (b: unknown) => void (burner = b), tronRpcUrls: [p.extra.tron.chain.rpc, p.extra.tron.chain.rpc],
          })).session)
    if (to !== base(p)) read = overBase(c, world, p, payer, s, auth)
    const sent = await tronPay(c, world, p, payer, s, asked, read, q.think)
    if (to !== base(p)) c.mayCost += sent * 0.001 + 0.1 + extraCost(to, sent)
    c.due = asked
    c.after(() => checkShop(c, world, p, shop, { id, status: () => sdk.getSession(p.api, id, auth) } as never, asked))
  } else {
    // D: a buyer who edits the page's destination only gets the commit refused
    const attacker = q.tamper ? wallet(c).address : undefined
    if (attacker) c.after(async () => {
      for (const chain of p.dests) if ((await chain.balance(usdc(chain), attacker)) > 0n) c.fail('stealth', 'Kupujący podmienił adres docelowy w przeglądarce i pieniądze tam poszły')
    })
    const order = { to: { chain: to as EvmChain, address: attacker ?? (dest as Address) }, amount: units(asked), shop, refundTo }
    const page = await open(c, world, withSession(p, { sessionId: id, clientSecret: session.clientSecret }), order)
    void reclaim(c, world, p, order, page)
    c.after(() => checkAlert(c, p, page))
    // the shop pays 3 USDT to move money out of its Tron vault, so its wallet does not show what the webhook says
    const toVault = keys && to === TRON
    if (!attacker && !toVault) c.after(() => checkShop(c, world, p, shop, page, asked))
    await world.clock.sleep(q.think)
    const sent = await pay(c, world, p, source, from, page.burner.address, await dueFor(world, p, source, asked, from, to))
    c.mayCost += costs(sent, { crossChain: from !== to, swaps: false }) + extraCost(to, sent)
    c.due = attacker ? 0 : asked - (toVault ? 3 : 0)
    if (attacker) c.say('kupujący podmienił adres docelowy na swój')
  }

  if (!keys) return
  const until = world.clock.now() + 14 * 3_600_000
  while (!['swept', 'bounced', 'failed'].includes(await read()) && world.clock.now() < until) await world.clock.sleep(60_000)
  if ((await read()) !== 'swept') return
  // the shop recovers from what it stored itself; Peltier's copy must say the same
  const theirs = (await insist<any>(world, 'ogłoszenie stealth', () => sdk.getStealthAnnouncement(p.api, id, auth))).announcements[0]
  const eph = session.stealth.ephemeralPubkey as Hex
  if ((theirs.ephemeral_pubkey ?? theirs.ephemeralPubkey)?.toLowerCase() !== eph.toLowerCase()) c.fail('stealth', 'Peltier przechowuje inne ogłoszenie niż to, które sklep sam wyliczył')
  if (to === TRON) {
    c.mayCost += 3
    await withdrawTron(c, world, p, keys, eph, dest, me)
  } else await withdraw(c, world, p, keys, eph, dest as Address, me as Address, STEALTH_FORWARDER)
  done = true
}

// ── Flow B: the recipient signs at creation and leaves ──────────────────────
const B_HOW = ['dokładnie', 'za mało', 'za dużo', 'dwa razy', 'token bez ceny'] as const
const requested = (rng: Rng) => ({
  ...paying(rng), fixed: rng.chance(0.7), how: rng.weighted([[8, B_HOW[0]], [2, B_HOW[1]], [3, B_HOW[2]], [2, B_HOW[3]], [2, B_HOW[4]]]),
  token: rng.weighted([[6, 'USDC'], [2, 'NATIVE'], [1, 'USDT']]),
})
type Requested = ReturnType<typeof requested> & { late?: number }

async function request(c: Case, q: Requested, world: World, p: Peltier, source: Source, into?: Into): Promise<void> {
  const { sdk } = p
  const to = into?.(p) ?? placeOf(p, source, q.to)
  const from = to === TRON ? base(p) : chainOf(p, source, q.from) // nobody knows the payer yet, so Base is the only way in
  c.route(nameOf(source, from), to.name)
  const asked = q.usd
  const fixed = q.fixed || source === 'tron' || to === TRON
  const me = fresh(c, to)
  c.track('recipient', holder(p, to, 'proszący o pieniądze', me))
  const valid = q.late === undefined ? null : 3_600
  const made = await insist<any>(world, 'tworzenie prośby', async () => {
    const burner = await sdk.createBurnerWallet(p.built.delegate, sdk.pinnedChainIds('live'), c.rng.hex(32))
    c.track('transit', everywhere(p, 'jednorazowy adres prośby', burner.address))
    const r = await sdk.createRequestSession({
      apiUrl: p.api, burner, destinationAddress: me, destinationChainId: to.id, sourceChainIds: to === TRON ? [base(p).id] : Object.keys(burner.signedAuths).map(Number),
      ...(fixed ? { amount: units(asked) } : {}), validForSeconds: valid, nowSeconds: now(world),
    })
    return { id: r.session.id as string, burner }
  })
  const read = status(world, p, made.id)
  c.say(`Flow B: prosi o ${fixed ? `${asked} USDC` : 'dowolną kwotę'} w sieci ${to.name}${valid ? ', ważne godzinę' : ''}, podpisuje i zamyka stronę (sesja ${made.id})`)
  let sent = 0
  let payment: (() => Promise<string>) | undefined
  c.claim = async () => {
    const claim = claimOf(await read())
    // the Tron payer has a payment of their own; when that one is sent back, the request rightly stays open for the next try
    if (claim === 'open' && payment && claimOf(await payment()) === 'returned') return 'returned'
    // a link that ran out is "expired" and not a failure of anything while nobody has paid
    if (claim === 'failed' && sent === 0) return 'returned'
    // a payment that cannot be settled goes back to a proven sender, from an unproven one to the recipient; the page says so
    return claim === 'returned' && (await c.count()).recipient > 0 ? 'paid' : claim
  }
  c.after(() => checkAlert(c, p, made as never))
  const veryLate = (q.late ?? 0) > 25 * 3_600_000
  if (veryLate) c.say('płacący trzyma stary adres i płaci ponad dobę po terminie')

  if (source === 'tron') {
    const payer = tronPayer(c, p)
    const floor = floorKeys(c)
    // the /p2p page: the recipient's own signature on the request is checked before a Tron address is built
    const v = await insist<any>(world, 'weryfikacja prośby', async () => {
      const data = await (await fetch(`${p.api}/sessions/${made.id}`)).json() as any
      const signed = { ...data, expires_at: data.expires_at ? Math.floor(Date.parse(data.expires_at) / 1000) : null }
      // exactly what the page passes; a refusal is a finding, and the story goes on with the prefix added to test the rest
      return sdk.verifyRequestIntent(signed, made.burner.address).catch(async (e: Error) => {
        const v = await sdk.verifyRequestIntent({ ...signed, intent_sig: `0x${signed.intent_sig}` }, made.burner.address)
        c.fail('obietnica', `Strona /p2p odmawia opłacenia prawdziwej prośby z Trona („${e.message}”): serwer oddaje intent_sig bez „0x”, a z dopisanym „0x” ta sama prośba przechodzi weryfikację`)
        return v
      })
    })
    const { session: s } = await insist<any>(world, 'adres Tron dla prośby', () =>
      sdk.payTronRequest(p.api, v, { refundAddress: payer.address, floorSigner: floor.floorSigner, asset: 'usdt', tronRpcUrls: [p.extra.tron.chain.rpc, p.extra.tron.chain.rpc] }))
    payment = to === base(p) ? status(world, p, s.id) : overBase(c, world, p, payer, s)
    const paid = await tronPay(c, world, p, payer, s, asked, payment, q.think)
    if (to !== base(p)) c.mayCost += paid * 0.001 + 0.1 + extraCost(to, paid)
    sent = asked
    c.due = asked
    return
  }

  await world.clock.sleep(q.late ?? q.think)
  const unpriced = q.how === 'token bez ceny' && source === 'qr'
  // after a day only the daily scan sees the money: the native coin, USDC and the tokens used most, which USDT may not be here
  const symbol = unpriced ? 'OBCY' : source === 'qr' && !(veryLate && q.token === 'USDT') ? q.token : 'USDC'
  const full = fixed ? (await dueFor(world, p, source, asked, from, to)) * (to === TRON && symbol !== 'USDC' ? 1.03 : 1) : asked
  const under = q.how === 'za mało' && fixed
  const first = under ? Math.round(full * q.part * 100) / 100 : q.how === 'za dużo' ? full * (1.1 + q.part) : full
  sent += await pay(c, world, p, source, from, made.burner.address, first, symbol)
  if (q.how === 'dwa razy' && source !== 'hl') {
    await world.clock.sleep(q.pause)
    sent += await pay(c, world, p, source, from, made.burner.address, full, symbol, 'płaci drugi raz:')
    c.mayCost += extraCost(to, full) // the second payment crosses the bridge on its own
  }
  c.mayCost += costs(sent, { crossChain: from !== to, swaps: symbol !== 'USDC' }) + extraCost(to, sent)
  const net = first - costs(first, { crossChain: from !== to, swaps: symbol !== 'USDC' }) - extraCost(to, first)
  c.due = unpriced ? 0 : fixed ? Math.max(0, Math.min(asked, under ? net : asked)) : net
  if (unpriced) {
    // flow-b: without a fair price settlement is retried for up to an hour, then the payment is refunded
    await world.clock.sleep(3 * 3_600_000)
    const left = await from.balance(token(from, 'OBCY') as never, made.burner.address)
    if (left > 0n) c.say(`po 3 godzinach token bez ceny nadal leży na adresie prośby (stan: ${await read()})`)
    if (left > 0n && !world.timeline.some((l) => l.includes('KŁOPOT'))) c.fail('obietnica', 'Flow B obiecuje zwrot po godzinie prób dla tokenu bez ceny, a po 3 godzinach pieniądze nadal leżą na adresie prośby')
  }
}

// ── Flow E: the recipient's browser signs when the payment shows up ─────────
const E_PAGE = ['otwarta', 'zamyka i wraca', 'nie wraca'] as const
const asking = (rng: Rng) => ({ ...paying(rng), page: rng.weighted([[4, E_PAGE[0]], [3, E_PAGE[1]], [2, E_PAGE[2]]]), away: rng.amount(120_000, 7_200_000) })

async function stealthRequest(c: Case, q: ReturnType<typeof asking>, world: World, p: Peltier, source: Source, into?: Into): Promise<void> {
  const { sdk } = p
  const to = into?.(p) ?? placeOf(p, source, q.to)
  const from = to === TRON ? base(p) : chainOf(p, source, q.from) // nobody knows the payer yet, so Base is the only way in
  c.route(nameOf(source, from), to.name)
  const asked = q.usd
  const keys = stealthKeys(c)
  const main = fresh(c, to)
  c.track('recipient', holder(p, to, 'główny portfel odbiorcy', main))
  let announcement: { ephemeralPubkey: Hex; viewTag: number }
  let stealth: string
  let id: string
  let burner: any
  let read: () => Promise<string>
  const ephemeral = c.rng.hex(32)
  if (source === 'tron') {
    const d = sdk.deriveStealthAddress(keys.meta, ephemeral)
    ;[stealth, announcement] = [d.stealthAddress, { ephemeralPubkey: d.ephemeralPubkey, viewTag: d.viewTag }]
    const payer = tronPayer(c, p)
    const floor = floorKeys(c)
    const o = { mode: 'live', destinationAddress: stealth, refundAddress: payer.address, floorSigner: floor.floorSigner, asset: 'usdt', stealth: { ephemeral_pubkey: d.ephemeralPubkey, view_tag: d.viewTag } }
    const direct = to === base(p)
    const s = await insist<any>(world, 'adres Tron dla prośby stealth', async () =>
      direct ? sdk.createTronSession(p.api, o) : (await sdk.createTronHop(p.api, { ...o, destinationChainId: to.id, amount: '0', tronRpcUrls: [p.extra.tron.chain.rpc, p.extra.tron.chain.rpc] })).session)
    id = direct ? s.id : s.parent_id
    c.track('transit', holder(p, to, 'adres stealth', stealth))
    read = direct ? status(world, p, id) : overBase(c, world, p, payer, s)
    await tronPay(c, world, p, payer, s, asked, read, q.think)
    if (!direct) c.mayCost += asked * 0.001 + 0.1
  } else {
    const made = await insist<any>(world, 'tworzenie prośby stealth', async () => {
      const b = await sdk.createBurnerWallet(p.built.delegate, to === TRON ? [base(p).id] : sdk.pinnedChainIds('live'), c.rng.hex(32))
      c.track('transit', everywhere(p, 'jednorazowy adres prośby', b.address))
      return { b, ...(await sdk.createStealthRequest({ apiUrl: p.api, burner: b, destinationChainId: to.id, meta: keys.meta, ephemeralPrivkey: ephemeral })) }
    })
    ;[id, burner, stealth, announcement] = [made.session.id, made.b, made.tronVault ?? made.stealthAddress, made.announcement]
    c.track('transit', holder(p, to, 'adres stealth', stealth))
    read = status(world, p, id)
  }
  // createStealthRequest takes no amount: a stealth request is always open
  c.say(`Flow E: prośba stealth o ${asked} USDC, odbiorca: ${source === 'tron' ? 'może zniknąć (Tron jest przypięty)' : q.page} (sesja ${id})`)
  let withdrawn = false
  c.claim = async () => {
    const claim = claimOf(await read())
    if (!withdrawn && claim !== 'open') return 'open'
    // a refund goes back to a proven sender, from an unproven one to the stealth address, which is the recipient's
    return claim === 'returned' && (await c.count()).recipient > 0 ? 'paid' : claim
  }

  let sent = asked
  if (source !== 'tron') {
    let online = q.page === 'otwarta'
    let gone = false
    void (async () => {
      const signed = new Map<number, { intent: any; sig: Hex }>()
      const closes = world.clock.now() + 6 * 3_600_000
      while (!gone && world.clock.now() < closes) {
        await world.clock.sleep(3_000)
        if (!online) continue
        const u = await sdk.getSession(p.api, id).catch(() => undefined)
        if (u?.status === 'swept' || u?.status === 'bounced') break
        if (!u || u.status !== 'detected' || !u.detectedToken || u.sourceChainId == null) continue
        let s = signed.get(u.sourceChainId)
        if (!s) {
          const intent = {
            destChainId: BigInt(to.id), destAddr: sdk.intentDestAddr(stealth, to.id, 'live'), amount: 0n, deadline: BigInt(now(world) + 1_800),
            salt: sdk.deriveIntentSalt(id, burner.address, u.detectedToken, BigInt(u.detectedAmount)), inToken: u.detectedToken, maxIn: BigInt(u.detectedAmount),
            appFeeBps: 0n, appFeeRecipient: `0x${'0'.repeat(40)}`, maxSlippageBps: 200n, minOut: 0n,
          }
          s = { intent, sig: await sdk.signIntent(burner.privateKey, burner.address, u.sourceChainId, intent) }
          signed.set(u.sourceChainId, s)
        }
        await sdk.commitIntent(p.api, id, { burner: burner.address, signedAuths: burner.signedAuths, intent: sdk.intentToJson(s.intent, stealth), intentSigs: { [u.sourceChainId]: s.sig } }).then(
          () => (gone = true),
          (e: Error & { status?: number; body?: string }) => e.status && e.status < 500 && c.say(`strona odbiorcy dostaje odmowę: ${e.body ?? e.message}`),
        )
      }
    })()
    if (q.page !== 'otwarta') c.say('odbiorca zamyka stronę, zanim ktokolwiek zapłacił')
    await world.clock.sleep(q.think)
    sent = await pay(c, world, p, source, from, burner.address, await dueFor(world, p, source, asked, from, to))
    if (q.page === 'zamyka i wraca') {
      await world.clock.sleep(q.away)
      online = true
      c.say('odbiorca wraca na stronę')
    }
  }
  // an unsigned deposit is refunded only about a day later, and the session shows "failed" until then
  const until = world.clock.now() + 26 * 3_600_000
  while (!['swept', 'bounced'].includes(await read()) && world.clock.now() < until) await world.clock.sleep(600_000)
  const found = (await insist<any>(world, 'ogłoszenie stealth', () => sdk.getStealthAnnouncement(p.api, id))).announcements[0]
  const eph = (found.ephemeral_pubkey ?? found.ephemeralPubkey) as Hex
  if (eph.toLowerCase() !== announcement.ephemeralPubkey.toLowerCase()) c.fail('stealth', 'Peltier przechowuje inne ogłoszenie niż wysłane przy tworzeniu prośby')
  if (source !== 'tron') {
    c.mayCost += costs(sent, { crossChain: from !== to, swaps: false }) + extraCost(to, sent)
    // without the recipient's signature the money can only come back raw, to the stealth address
    c.due = sent - c.mayCost
  } else c.due = asked - c.mayCost
  c.say(`płatność ma stan ${await read()}`)
  if (to === TRON) {
    c.mayCost += 3
    c.due -= 3
    await withdrawTron(c, world, p, keys, eph, stealth, main)
  } else await withdraw(c, world, p, keys, eph, stealth as Address, main as Address, STEALTH_FORWARDER)
  withdrawn = true
}

// ── Flow C: from a connected wallet, no session, no Peltier fee ─────────────
const sending = (rng: Rng) => ({ usd: Math.round(rng.amount(3, 3_000) * 100) / 100, from: rng.int(0, 3), to: rng.int(0, 4), think: rng.amount(1_000, 30_000), bad: rng.pick(['swap w tej samej sieci', 'inny token do innej sieci', 'obcy odbiorca w tej samej sieci', 'za mała kwota'] as const) })

async function sendFlow(c: Case, q: ReturnType<typeof sending>, world: World, p: Peltier, refused?: ReturnType<typeof sending>['bad'], intoTron?: boolean): Promise<void> {
  const { sdk } = p
  const from = p.chains[q.from % p.chains.length]
  const same = refused === 'swap w tej samej sieci' || refused === 'obcy odbiorca w tej samej sieci'
  const others = p.dests.filter((x) => x.id !== from.id)
  const to = same ? from : others[q.to % others.length]
  const tron = intoTron ? tronOf(p) : undefined
  const destName = tron ? 'Tron' : to.name
  const hop = !!tron && from.id !== 8453
  const me = wallet(c)
  const who = refused === 'swap w tej samej sieci' ? me.address : wallet(c).address
  const recipient: string = tron ? toTron(who) : who
  const symbol = refused === 'inny token do innej sieci' || refused === 'swap w tej samej sieci' ? 'USDT' : 'USDC'
  const input = token(from, symbol) as ReturnType<typeof usdc>
  // into Tron at least 20 USDT must arrive after fees of about 5.5, and through Base no more than one hop carries
  let usd = tron ? Math.max(30, q.usd) : q.usd
  if (hop) {
    let limit: string | null = null
    // the sender waits for the button while the bridge does not answer
    for (let i = 0; limit === null && i < 60; i++) {
      if (i) await world.clock.sleep(60_000)
      limit = (await insist<any>(world, 'czy można wysłać na Tron', () => sdk.getTronDestination(p.api))).maxHopAmount
    }
    if (limit === null) return c.fail('obietnica', `Flow C: wysyłka na Tron z sieci ${from.name} jest niedostępna`)
    usd = Math.min(usd, Math.floor(Number(limit) / 1e6))
  }
  const amount = units(refused === 'za mała kwota' ? 0.6 + (q.usd % 0.5) : usd)
  c.track('payer', everywhere(p, 'portfel wysyłającego', me.address))
  if (who !== me.address) c.track('recipient', tron ? tron.chain.account('odbiorca na Tronie', who) : everywhere(p, 'odbiorca', who))
  if (!refused) c.route(from.name, destName)
  await from.give(input, me.address, amount)
  c.say(`Flow C: chce wysłać ${Number(amount) / 1e6} ${symbol} z ${from.name} do ${destName}${refused ? ` (${refused})` : ''}`)
  await world.clock.sleep(q.think)
  const chain = sdk.chainById(from.id)
  const destChainId: number = tron ? sdk.TRON_CHAIN_ID : to.id
  let hopBurner: Address | undefined
  if (hop) {
    // the widget first proves that the wallet can take a refund on Base, then makes the one-time Base address
    const signature = await me.signMessage({ message: sdk.PLAIN_EOA_PROOF_MESSAGE })
    if (!(await sdk.isPlainEoa({ address: me.address, code: '0x', signature }))) return c.fail('obietnica', 'Flow C: zwykły portfel nie przechodzi dowodu dla zwrotu na Base')
    hopBurner = (await insist<any>(world, 'adres przesiadki na Base', () => sdk.createSendHopBurner(p.api, { mode: 'live', recipient, refundEvm: me.address, ttl: 1800 }))).baseBurner
    c.track('transit', everywhere(p, 'jednorazowy adres na Base', hopBurner!))
  }
  let plan: any, check: any
  for (let attempt = 0; !check && attempt < 20; attempt++) {
    try {
      plan = await sdk.fetchQuote(p.api, { wallet: me.address, src_chain_id: from.id, token: input.address, amount: String(amount), dest_chain_id: destChainId, recipient, ...(hopBurner ? { hop_burner: hopBurner } : {}) })
      check = sdk.verifySendPlan(plan, {
        signer: me.address, recipient, srcChainId: from.id, destChainId, inputToken: input.address, amountIn: amount,
        allowedRouters: [chain.universalRouter, chain.acrossSpokePool], spokePool: chain.acrossSpokePool, tokenMessenger: chain.cctpTokenMessenger, universalRouter: chain.universalRouter,
        ...(symbol === 'USDC' ? {} : { swapFloor: (amount * 98n) / 100n }), nowSeconds: now(world), ...(hopBurner ? { hopBurner } : {}),
      })
    } catch (e) {
      const http = (e as { status?: number }).status
      if (refused) check = { ok: false, error: `${(e as Error).message}` }
      else if (http && http < 500 && http !== 429) return c.fail('obietnica', `Flow C: USDC do innej sieci ma działać, a serwer odmawia: ${(e as { body?: string }).body ?? (e as Error).message}`)
      else {
        if (!attempt) c.say(`wycena: ${(e as { body?: string }).body ?? (e as Error).message}`)
        await world.clock.sleep(5_000)
      }
    }
  }
  const untouched = async () => (await from.balance(input, me.address)) === amount
  if (!check?.ok) {
    c.say(`nic nie podpisuje: ${check?.error ?? 'brak wyceny'}`)
    if (!(await untouched())) c.fail('obietnica', 'Flow C odmówił, a z portfela ubyły pieniądze')
    if (!refused && check && amount >= units(3)) c.fail('obietnica', `Flow C: USDC do innej sieci ma działać, a sprawdzenie planu odmawia: ${check.error}`)
    c.paid(input, amount, 'zostaje u niego')
    c.claim = async () => 'returned'
    return
  }
  if (refused) return c.fail('obietnica', `Flow C: „${refused}” ma kończyć się błędem, a plan przeszedł sprawdzenie i portfel dostałby go do podpisu`)
  const [step] = plan.transactions
  if (plan.transactions.length !== 1 || step.kind !== 'bridge') c.fail('obietnica', `Flow C: USDC do innej sieci to jeden przelew mostem, a plan ma ${plan.transactions.map((s: any) => s.kind)}`)
  await from.landed(await from.send(me, { to: input.address, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [step.tx.to, amount] }) }))
  await from.landed(await from.send(me, { to: step.tx.to, data: step.tx.data }))
  c.paid(input, amount, 'wysyła')
  // through Base there are two bridges and nothing else: Peltier takes no fee for the step in between
  c.mayCost = Number(hop ? bridgeFee(amount) + bridgeFee(amount, true) : amount - check.deliveredMin) / 1e6
  // the contract's own caps: 1%, and into Tron 10 USDC when that is more
  if (c.mayCost > Math.max(Number(amount) / 1e8, tron ? 10 : 0) + 1e-6) c.fail('obietnica', `Flow C: opłata mostu ${c.mayCost} USDC przekracza dozwolony limit`)
  const got = () => (tron ? tron.chain.balance(tron.usdt, who) : to.balance(usdc(to), who))
  // a refund comes back where the money left from, or on Base when the second bridge failed
  const back = async () => (await Promise.all(p.dests.map((x) => x.balance(usdc(x), me.address)))).reduce((a, b) => a + b, 0n)
  c.claim = async (): Promise<Claim> => ((await got()) > 0n ? 'paid' : (await back()) >= (amount * 98n) / 100n ? 'returned' : 'open')
  c.due = Number(check.deliveredMin) / 1e6
  c.after(async () => {
    const n = await got()
    if (n > 0n && n < check.deliveredMin) c.fail('obietnica', `Flow C: odbiorca dostał ${Number(n) / 1e6} USDC, mniej niż obiecane ${Number(check.deliveredMin) / 1e6}`)
  })
}

// ── Flow C from a Tron wallet: useSendFromTronWallet's steps ────────────────
const fromTronPlan = (rng: Rng) => ({ usd: Math.round(rng.amount(25, 3_000) * 100) / 100, to: rng.int(0, 6), asset: rng.weighted([[4, 'usdt' as const], [1, 'trx' as const]]), has: rng.chance(0.5), think: rng.amount(1_000, 30_000) })

async function fromTronWallet(c: Case, q: ReturnType<typeof fromTronPlan>, world: World, p: Peltier): Promise<void> {
  const { sdk } = p
  const { chain, usdt } = tronOf(p)
  const solana = chosen.includes('solana') ? (p.extra.solana as State) : undefined
  const dests = [...p.dests, 'Tron' as const, ...(solana ? ['Solana' as const] : [])]
  const to = dests[q.to % dests.length]
  const destName = typeof to === 'string' ? to : to.name
  const destChainId: number = to === 'Tron' ? sdk.TRON_CHAIN_ID : to === 'Solana' ? SOLANA_ID : to.id
  const hop = to !== 'Tron' && destChainId !== 8453
  c.route('Tron', destName)
  const from = await payer(c, p, q.asset)
  c.track('payer', everywhere(p, 'adres płacącego na EVM', from.me.address)) // where the Base step refunds
  let recipient: string
  let account: Account
  if (to === 'Solana') {
    const key = Keypair.fromSeed(Buffer.from(c.rng.hex(32).slice(2), 'hex')).publicKey
    if (q.has) solana!.chain.give(solana!.usdc, key, 0n)
    recipient = key.toBase58()
    account = solana!.chain.account('odbiorca', key)
  } else {
    const who = wallet(c).address
    recipient = to === 'Tron' ? toTron(who) : who
    account = to === 'Tron' ? chain.account('odbiorca na Tronie', who) : everywhere(p, 'odbiorca', who)
  }
  c.track('recipient', account)

  const d = sdk.TRON_DEPLOYMENTS.live
  const urls = [chain.rpc, chain.rpc] as const
  const fetchFn = browserFetch(world)
  const asset = q.asset === 'trx' ? chain.native : usdt
  // the simulated TRX is worth a quarter of a dollar
  const amountIn: bigint = q.asset === 'trx' ? sdk.tronTrxDue(units(q.usd), 250_000_000_000_000_000n) : units(q.usd)
  await chain.give(asset, from.me.address, amountIn)
  c.say(`Flow C: chce wysłać z Trona ${q.usd} USD (${q.asset.toUpperCase()}) do ${destName}`)
  await world.clock.sleep(q.think)
  const stays = (why: string) => {
    c.say(why)
    c.paid(asset, amountIn, 'zostaje u niego')
    c.claim = async () => 'returned'
  }

  let plan: any
  for (let review = 0; ; review++) {
    let floor: any
    try {
      plan = await insist<any>(world, 'plan wysyłki z Trona', () => sdk.buildTronSendPlan({ signer: from.address, recipient, destChainId, asset: q.asset, amountIn, mode: 'live', tronRpcUrls: urls, apiUrl: p.api, fetchFn }))
      if (q.asset === 'trx') floor = await insist<any>(world, 'cena TRX', () => sdk.tronWalletSwapFloor(amountIn, d, urls, fetchFn))
    } catch (e) {
      c.fail('obietnica', `Flow C z Trona do ${destName} ma działać, a planu nie da się zbudować: ${(e as Error).message}`)
      return stays('nic nie podpisuje')
    }
    const last = plan.steps.at(-1)
    const bridgeIn = q.asset === 'trx' && last.kind === 'bridge' ? BigInt(`0x${sdk.decodeTronRaw(last.tx.raw_data_hex).data.slice(10 + 64 * 4, 10 + 64 * 5)}`) : amountIn
    const v = sdk.verifyTronSendPlan(plan, { signer: from.address, recipient, destChainId, mode: 'live', asset: q.asset, amountIn, bridgeIn, swapFloor: floor?.floor, hopBurner: plan.hop?.burner, nowSec: now(world) })
    if (!v.ok) {
      c.fail('obietnica', `Flow C z Trona do ${destName}: sprawdzenie planu odmawia: ${v.error}`)
      return stays('nic nie podpisuje')
    }
    let sent = 0
    try {
      for (const step of plan.steps) {
        const signed = { ...step.tx, signature: [(await from.me.sign({ hash: `0x${step.tx.txID}` })).slice(2)] }
        await sdk.verifySignedTronTx(signed, step.tx, from.address)
        await insist(world, 'wysłanie z portfela', () => sdk.broadcastTronTx(signed, urls))
        await chain.landed(step.tx.txID)
        sent++
      }
      break
    } catch (e) {
      if (!/expired/.test((e as Error).message)) throw e
      // nothing sent: reviews again; half a plan: stops, and the money is still in the wallet
      if (sent || review > 3) return stays('przelew wygasł, rezygnuje')
      c.say('plan wygasł, przegląda jeszcze raz')
    }
  }
  if (plan.hop) c.track('transit', everywhere(p, 'jednorazowy adres na Base', plan.hop.burner))
  c.paid(asset, amountIn, 'wysyła z Trona')

  // bridge fees only, never a Peltier fee; TRX also pays the pool up to the 2% it signs; Solana: Circle's 0.1% and the new account
  const bridged = to === 'Tron' ? 0n : bridgeFee(units(q.usd)) * (hop && to !== 'Solana' ? 2n : 1n)
  c.mayCost = Number(bridged + (to === 'Solana' ? units(q.usd) / 1_000n + (plan.hop.ataFee ?? 0n) : 0n)) / 1e6 + (q.asset === 'trx' ? q.usd * 0.02 : 0)
  const inUsd = async (a: Account) => (await a.read()).reduce((s, h) => s + (Number(h.amount) / 10 ** h.asset.decimals) * h.asset.usd, 0)
  const wallets = [chain.account('portfel', from.me.address), everywhere(p, 'portfel', from.me.address)]
  c.claim = async (): Promise<Claim> => {
    if ((await inUsd(account)) > 0) return 'paid'
    const back = (await Promise.all(wallets.map(inUsd))).reduce((a, b) => a + b, 0)
    return back >= q.usd * 0.97 ? 'returned' : 'open'
  }
  c.due = Number(plan.deliveredMin) / 1e6
  c.after(async () => {
    const n = await inUsd(account)
    if (n > 0 && n < c.due - 0.01) c.fail('obietnica', `Flow C z Trona: odbiorca dostał ${n.toFixed(2)} USD, mniej niż obiecane ${c.due.toFixed(2)}`)
  })
}

// ── the part ────────────────────────────────────────────────────────────────
const story = <Q>(name: string, weight: number, plan: (rng: Rng) => Q, play: (c: Case, q: Q, world: World, p: Peltier) => Promise<void>): Scenario<Peltier> => ({
  name, weight, plan: plan as never,
  async play(c, q, world, p) {
    if (process.env.FLOWS_STORY) c.after(async () => (await import('node:fs')).appendFileSync(process.env.FLOWS_STORY!, `${name} ${c.id} claim=${await c.claim?.()} due=${c.due.toFixed(2)} ${JSON.stringify(await c.count())}\n${c.story.join('\n')}\n\n`))
    await play(c, q as Q, world, p)
  },
})
const tron = chosen.includes('tron')
const solana = chosen.includes('solana') && chosen.includes('circle')

/** The routes that random days hardly reach; `--only trasa` plays nothing else. */
const EXACT = { how: 'dokładnie' as const, fixed: true }
const paid: Record<string, Source> = { 'z Hyperliquid': 'hl', 'z sieci EVM': 'qr', 'z Trona': 'tron' }
const route = (by: keyof typeof paid, where: string, into: Into, flows: string) => [
  ...(flows.includes('A') ? [story(`trasa: Flow A, ${by} ${where}`, 1, paying, (c, q, w, p) => checkout(c, q, w, p, paid[by], false, into))] : []),
  ...(flows.includes('B') ? [story(`trasa: Flow B, ${by} ${where}`, 1, (rng) => ({ ...requested(rng), ...EXACT }), (c, q, w, p) => request(c, q, w, p, paid[by], into))] : []),
  ...(flows.includes('D') ? [story(`trasa: Flow D, ${by} ${where}`, 1, paying, (c, q, w, p) => checkout(c, q, w, p, paid[by], true, into))] : []),
  ...(flows.includes('E') ? [story(`trasa: Flow E, ${by} ${where}`, 1, asking, (c, q, w, p) => stealthRequest(c, q, w, p, paid[by], into))] : []),
]
/** Off the EVM a request has no refund address of its own for the second payment. */
const twice = (where: string, into: Into) =>
  story(`trasa: Flow B, zapłacone dwa razy ${where}`, 1, (rng) => ({ ...requested(rng), ...EXACT, how: 'dwa razy' as const, token: 'USDC' }), (c, q, w, p) => request(c, q, w, p, 'qr', into))

export default {
  name: 'flows',
  scenarios: [
    story('Flow A: kasa opłacona z giełdy', 2, paying, (c, q, w, p) => checkout(c, q, w, p, 'giełda', false)),
    story('Flow A: kasa, Pay from Hyperliquid', 2, paying, (c, q, w, p) => checkout(c, q, w, p, 'hl', false)),
    story('Flow B: prośba o zapłatę', 6, requested, (c, q, w, p) => request(c, q, w, p, 'qr')),
    story('Flow B: prośba z terminem, płatność po terminie', 2, (rng) => ({ ...requested(rng), how: 'dokładnie' as const, late: rng.weighted([[4, 1_800_000], [4, 2 * 3_600_000], [1, DAY + 3 * 3_600_000]]) }), (c, q, w, p) => request(c, q, w, p, 'qr')),
    story('Flow B: prośba opłacona z giełdy', 2, requested, (c, q, w, p) => request(c, q, w, p, 'giełda')),
    story('Flow B: prośba, Pay from Hyperliquid', 2, requested, (c, q, w, p) => request(c, q, w, p, 'hl')),
    story('Flow C: obcy odbiorca w tej samej sieci', 1, sending, (c, q, w, p) => sendFlow(c, q, w, p, 'obcy odbiorca w tej samej sieci')),
    story('Flow D: kasa stealth', 3, (rng) => ({ ...paying(rng), tamper: rng.chance(0.12) }), (c, q, w, p) => checkout(c, q, w, p, 'qr', true)),
    story('Flow D: kasa stealth z giełdy', 1, paying, (c, q, w, p) => checkout(c, q, w, p, 'giełda', true)),
    story('Flow D: kasa stealth, Pay from Hyperliquid', 1, paying, (c, q, w, p) => checkout(c, q, w, p, 'hl', true)),
    story('Flow E: prośba stealth', 4, asking, (c, q, w, p) => stealthRequest(c, q, w, p, 'qr')),
    story('Flow E: prośba stealth opłacona z giełdy', 1, asking, (c, q, w, p) => stealthRequest(c, q, w, p, 'giełda')),
    story('Flow E: prośba stealth, Pay from Hyperliquid', 1, asking, (c, q, w, p) => stealthRequest(c, q, w, p, 'hl')),
    ...(tron
      ? [
          story('Flow A: kasa opłacona z Trona', 2, paying, (c, q, w, p) => checkout(c, q, w, p, 'tron', false)),
          story('Flow B: prośba opłacona z Trona', 2, requested, (c, q, w, p) => request(c, q, w, p, 'tron')),
          story('Flow D: kasa stealth opłacona z Trona', 2, paying, (c, q, w, p) => checkout(c, q, w, p, 'tron', true)),
          story('Flow E: prośba stealth opłacona z Trona', 2, asking, (c, q, w, p) => stealthRequest(c, q, w, p, 'tron')),
          story('trasa: Flow C na Trona', 2, sending, (c, q, w, p) => sendFlow(c, q, w, p, undefined, true)),
          story('trasa: Flow C z portfela Trona', 3, fromTronPlan, fromTronWallet),
          ...route('z Trona', 'na HyperEVM', HYPER, 'ABDE'),
          ...route('z Hyperliquid', 'na Trona', () => TRON, 'ABDE'),
          ...route('z sieci EVM', 'na Trona', () => TRON, 'ABDE'),
          twice('na Trona', () => TRON),
          ...(solana ? route('z Trona', 'na Solanę', () => SOLANA, 'AB') : []),
        ]
      : []),
    story('trasa: Flow C do innej sieci', 3, sending, (c, q, w, p) => sendFlow(c, q, w, p)),
    ...route('z sieci EVM', 'na HyperEVM', HYPER, 'ABDE'),
    ...route('z Hyperliquid', 'na HyperEVM', HYPER, 'ABDE'),
    ...(solana ? route('z Hyperliquid', 'na Solanę', () => SOLANA, 'AB') : []),
    ...(solana ? [twice('na Solanę', () => SOLANA)] : []),
  ],
  async start(world, _rng, p) {
    startHyperliquid(world, p)
    return {}
  },
} satisfies Part
