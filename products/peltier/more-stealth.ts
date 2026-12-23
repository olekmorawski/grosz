// A stealth request: the payer sends to a one-time address, the money lands on an address only the recipient can derive,
// and the recipient finds it from the announcement and withdraws it through the StealthForwarder.
import type { Address, Hex } from 'viem'
import { type EvmChain, privateKeyToAccount } from '../../src/chains/evm.ts'
import type { Case, World } from '../../src/index.ts'
import { type Wallet, claimOf, everywhere, insist, open, send, wallet } from './customer.ts'
import { costs, gross, now, units } from './more-lib.ts'
import { STEALTH_FORWARDER } from './prepare.ts'
import { type Peltier, usdc } from './world.ts'
import type * as plans from './more-plans.ts'

export default async function play(c: Case, q: ReturnType<typeof plans.stealth>, world: World, p: Peltier): Promise<void> {
  const { sdk } = p
  const asked = Math.round(q.usd * 100) / 100
  const from = p.chains[q.from % p.chains.length]
  const to = p.dests[q.to % p.dests.length]
  c.route(from.name, to.name)
  const spend = c.rng.hex(32)
  const view = c.rng.hex(32)
  const pub = (k: Hex): Hex => {
    const full = privateKeyToAccount(k).publicKey.slice(4) // uncompressed, without the 04
    return `0x${BigInt(`0x${full.slice(64)}`) % 2n ? '03' : '02'}${full.slice(0, 64)}`
  }
  const meta = { spendPubkey: pub(spend), viewPubkey: pub(view) }
  const derived = sdk.deriveStealthAddress(meta, c.rng.hex(32))
  const stealth = derived.stealthAddress as Address
  const main = wallet(c).address
  c.track('transit', everywhere(p, 'adres stealth', stealth))
  c.track('recipient', everywhere(p, 'główny portfel odbiorcy', main))
  const since = await to.client.getBlockNumber({ cacheTime: 0 })

  // what useStealthRequest adds to the registration of an ordinary request
  const asStealth: Peltier = { ...p, sdk: { ...sdk, registerSession: (api: string, body: object) => sdk.registerSession(api, { ...body, flow: 'stealth_request', stealth: { ephemeral_pubkey: derived.ephemeralPubkey, view_tag: derived.viewTag } }) } }
  const page = await open(c, world, asStealth, { to: { chain: to, address: stealth }, ...(q.fixed ? { amount: units(asked) } : {}) })
  c.say(`prośba stealth: pieniądze mają trafić na ${stealth}`)
  let withdrawn = false
  const status = async (): Promise<string> => (await insist<any>(world, 'stan płatności', () => page.status())).status
  c.claim = async () => {
    const claim = claimOf(await status())
    if (claim === 'open' || !withdrawn) return 'open'
    // a bounce goes back to a proven sender; from an unproven one it stays on the stealth address, which is the recipient's
    return claim === 'returned' && (await c.count()).recipient > 0 ? 'paid' : claim
  }
  const payer = wallet(c)
  c.track('payer', everywhere(p, 'portfel płacącego', payer.address))
  await world.clock.sleep(q.think + (q.how === 'późno' ? 2_400_000 : 0))
  const sent = q.how === 'za dużo' ? gross(asked) * (1 + q.extra) : gross(asked)
  await send(c, from, payer, page.burner.address, q.token, sent)
  if (q.leaves) page.close()

  // the recipient comes back later and looks for their money
  await world.clock.sleep(q.away)
  // a late payment revives an expired request, so only swept or bounced ends the wait early
  const until = world.clock.now() + 26 * 3_600_000
  while (!['swept', 'bounced'].includes(await status()) && world.clock.now() < until) await world.clock.sleep(60_000)
  const session = page.id
  const found = await insist<any>(world, 'ogłoszenie stealth', () => sdk.getStealthAnnouncement(p.api, session))
  const a = found.announcements[0]
  const announcement = { stealthAddress: a.stealth_address ?? a.stealthAddress, ephemeralPubkey: a.ephemeral_pubkey ?? a.ephemeralPubkey, viewTag: a.view_tag ?? a.viewTag }
  if (!sdk.checkAnnouncement(view, meta.spendPubkey, announcement)) c.fail('stealth', `Odbiorca nie rozpoznaje ogłoszenia z serwera jako swojego (${announcement.stealthAddress}, oczekiwano ${stealth})`)
  const key = sdk.computeStealthKey(spend, view, announcement.ephemeralPubkey)
  if (key.stealthAddress.toLowerCase() !== stealth.toLowerCase()) c.fail('stealth', `Odbiorca wylicza inny adres (${key.stealthAddress}) niż ten, na który poszły pieniądze (${stealth})`)
  const owner = privateKeyToAccount(key.stealthPrivkey)

  const state = await status()
  const settled = state === 'swept'
  c.say(`płatność ma stan ${state}, na adresie stealth: ${(await Promise.all(p.dests.map(async (x) => `${x.name} ${Number(await x.balance(usdc(x), stealth)) / 1e6}`))).join(', ')}`)
  // the on-chain announcement is best effort: only a quiet day promises it
  if (settled && !world.timeline.some((l) => l.includes('KŁOPOT'))) {
    const scan = async () => (await sdk.scanStealthAnnouncements(to.client, { viewPrivkey: view, spendPubkey: meta.spendPubkey }, { fromBlock: since })) as any[]
    for (let i = 0; i < 20 && !(await scan()).length; i++) await world.clock.sleep(15_000)
    if (!(await scan()).length) c.fail('stealth', `Po udanej płatności skanowanie sieci ${to.name} nie znajduje ogłoszenia`)
  }

  for (const chain of p.dests) await takeOut(chain, owner)
  withdrawn = true
  const cost = costs(sent, { crossChain: from !== to, swaps: q.token !== 'USDC' }) + q.fee
  c.mayCost = cost
  c.due = Math.min(q.fixed ? asked - q.fee : sent, sent - cost)

  /** USDC leaves gaslessly; whatever else came back (a refund in another coin) the key's owner sends by hand. */
  async function takeOut(chain: EvmChain, who: Wallet): Promise<void> {
    const t = usdc(chain)
    for (let attempt = 0; ; attempt++) {
      const value = await chain.balance(t, who.address)
      if (value <= units(q.fee)) break
      const fee = units(q.fee)
      const nonce = c.rng.hex(32)
      const deadline = BigInt(now(world) + 3_600)
      const withdraw = await who.signTypedData({ domain: sdk.stealthForwarderDomain(chain.id, STEALTH_FORWARDER), types: sdk.STEALTH_WITHDRAW_TYPES, primaryType: 'Withdraw', message: { token: t.address, from: who.address, to: main, value, fee, nonce, deadline } } as never)
      const sig3009 = await who.signTypedData({ domain: sdk.usdcDomain(chain.id, t.address, 'USD Coin', '2'), types: sdk.RECEIVE_WITH_AUTHORIZATION_TYPES, primaryType: 'ReceiveWithAuthorization', message: { from: who.address, to: STEALTH_FORWARDER, value, validAfter: 0n, validBefore: deadline, nonce } } as never)
      try {
        await sdk.submitStealthWithdraw(p.api, { chainId: chain.id, from: who.address, to: main, value: String(value), fee: String(fee), nonce, deadline: Number(deadline), validAfter: 0, validBefore: Number(deadline), withdrawSig: withdraw, sig3009 })
        c.say(`wypłaca ${Number(value) / 1e6} USDC z adresu stealth w sieci ${chain.name} (opłata ${q.fee})`)
        break
      } catch (e) {
        if (attempt > 40) {
          c.fail('stealth', `Odbiorca nie może wypłacić ${Number(value) / 1e6} USDC z adresu stealth: ${(e as Error).message} ${(e as { body?: string }).body ?? ''}`)
          break
        }
        await world.clock.sleep(30_000)
      }
    }
    for (const h of await chain.holdings(who.address)) {
      if (h.amount === 0n || h.asset.symbol === 'USDC') continue
      await chain.landed(await chain.pay(who, h.asset, main, h.amount)).catch((e) => c.say(`ręczna wypłata ${h.asset.symbol}: ${(e as Error).message}`))
    }
  }
}
