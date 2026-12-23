// A payment request paid from a connected wallet, in the order of the /p2p page: the requester creates and signs the
// request, the payer's wallet has the burner activated (gasless for them) and calls pay() on it.
import type { Address, Hex } from 'viem'
import type { Asset } from '../../src/case.ts'
import type { EvmChain } from '../../src/chains/evm.ts'
import type { Case, World } from '../../src/index.ts'
import { type Wallet, claimOf, everywhere, insist, send, wallet } from './customer.ts'
import { costs, gross, now, units } from './more-lib.ts'
import { type Peltier, token } from './world.ts'


/** What a browser wallet gives the SDK. `sent` counts what left the wallet through it. */
function provider(chain: EvmChain, from: Wallet) {
  return {
    async request({ method, params = [] }: { method: string; params?: any[] | object }): Promise<any> {
      const a = params as any[]
      if (method === 'eth_chainId') return `0x${chain.id.toString(16)}`
      if (method === 'eth_sendTransaction') {
        const hash = await chain.send(from, { to: a[0].to as Address, data: a[0].data as Hex, value: BigInt(a[0].value ?? 0) })
        await chain.landed(hash)
        return hash
      }
      if (method.startsWith('wallet_')) throw new Error('method not supported') // a plain wallet: approve, then pay
      return chain.call(method, a)
    },
  }
}
import type * as plans from './more-plans.ts'

export default async function play(c: Case, q: ReturnType<typeof plans.wallet>, world: World, p: Peltier): Promise<void> {
  const { sdk } = p
  const asked = Math.round(q.usd * 100) / 100
  const from = p.chains[q.from % p.chains.length]
  const to = p.dests[q.to % p.dests.length]
  c.route(from.name, to.name)
  const requester = wallet(c).address
  c.track('recipient', everywhere(p, 'proszący o pieniądze', requester))
  // the request: a lost answer means a new one-time address, as in the app
  const made = await insist<any>(world, 'tworzenie prośby o płatność', async () => {
    const burner = await sdk.createBurnerWallet(p.built.delegate, sdk.pinnedChainIds('live'), c.rng.hex(32))
    c.track('transit', everywhere(p, 'jednorazowy adres prośby', burner.address))
    const r = await sdk.createRequestSession({
      apiUrl: p.api, burner, destinationAddress: requester, destinationChainId: to.id, sourceChainIds: Object.keys(burner.signedAuths).map(Number),
      ...(q.fixed ? { amount: units(asked) } : {}), nowSeconds: now(world),
    })
    return { id: r.session.id as string, burner: burner.address as Address }
  })
  c.say(`prosi o ${q.fixed ? `${asked} USDC` : 'dowolną kwotę'} w sieci ${to.name} (sesja ${made.id})`)
  const status = () => insist<any>(world, 'stan płatności', () => sdk.getSession(p.api, made.id))
  c.claim = async () => {
    const s = await status()
    // a payment that failed goes to the requester when the sender is not proven, and the page names that address
    return s.status === 'bounced' && s.refundAddress?.toLowerCase() === requester.toLowerCase() ? 'paid' : claimOf(s.status)
  }
  await world.clock.sleep(q.think)

  // the amounts the page itself would ask the wallet for
  const need = q.fixed ? (sdk.usdcNeed(units(asked), 0n, from !== to) as bigint) : units(q.how === 'za dużo' ? asked * (1 + q.extra) : asked)
  let sent = 0
  let native = false
  const pay = async (who: Wallet, amount: bigint, how: string): Promise<void> => {
    // whether it left the wallet or not, it is the payer's own money: the books balance either way
    const unsure = (asset: Asset, n: bigint) => (e: unknown): never => {
      c.paid(asset, n, 'próbuje zapłacić z portfela')
      throw e
    }
    const wp = provider(from, who)
    await insist(world, 'aktywacja adresu', () => sdk.activateBurner(p.api, made.id, from.id))
    await sdk.waitForDelegation(wp, made.burner, { pollMs: 200, timeoutMs: 60_000 })
    if (await sdk.payerLocked(wp, made.burner, who.address)) return void c.say('strona: ktoś inny już płacił, zostaje kod QR')
    const plan = q.native ? await sdk.nativeValue(wp, from.id, amount, 200) : null
    let hash: Hex | undefined
    if (plan?.kind === 'twap') {
      native = true
      await from.give(from.native, who.address, plan.value)
      hash = await sdk.sendRequestPayment(wp, who.address, from.id, made.burner, 'native', plan.value).catch(unsure(from.native, plan.value))
      c.paid(from.native, plan.value, how)
      sent += (Number(plan.value) / 1e18) * from.native.usd
    } else {
      const usdc = token(from, 'USDC')
      await from.give(usdc, who.address, amount)
      hash = await sdk.sendRequestPayment(wp, who.address, from.id, made.burner, 'usdc', amount).catch(unsure(usdc, amount))
      c.paid(usdc as never, amount, how)
      sent += Number(amount) / 1e6
    }
    if (hash) void sdk.sendDepositHint(p.api, made.id, from.id, hash)
  }

  const payer = wallet(c)
  c.track('payer', everywhere(p, 'portfel płacącego', payer.address))
  try {
    await pay(payer, q.how === 'za dużo' && q.fixed ? (need * BigInt(Math.round((1 + q.extra) * 100))) / 100n : need, 'płaci z portfela')
  } catch (e) {
    // wallet payment unavailable (activation refused): the page shows the QR code and the payer sends by hand
    c.say(`płatność z portfela nieudana (${(e as Error).message.slice(0, 120)}), płaci kodem QR`)
    const usd = gross(q.fixed ? asked : Number(need) / 1e6)
    await send(c, from, payer, made.burner, 'USDC', usd)
    sent += usd
  }
  if (q.how === 'dwa razy' || q.how === 'potem ktoś inny') {
    await world.clock.sleep(q.pause)
    const again = q.how === 'dwa razy' ? payer : wallet(c)
    if (again !== payer) c.track('payer', everywhere(p, 'drugi portfel', again.address))
    await pay(again, need, 'płaci jeszcze raz').catch((e) => c.say(`drugi raz się nie udał: ${(e as Error).message.slice(0, 120)}`))
  }
  const cost = costs(sent, { crossChain: from !== to, swaps: native || q.native })
  c.mayCost = cost
  const nominal = q.fixed ? asked : Number(need) / 1e6
  c.due = Math.min(nominal, sent - cost)
  // the page's promise: whatever is above the request goes back to the paying wallet
  if (q.how === 'za dużo' && q.fixed)
    c.after(async () => {
      if (claimOf((await status()).status) !== 'paid') return
      const at = await c.count()
      const surplus = sent - asked - cost
      if (surplus > 1 && at.payer < surplus) c.fail('nadwyżka', `Płacący wysłał o ${surplus.toFixed(2)} USD za dużo, a do niego wróciło tylko ${at.payer.toFixed(2)} USD`)
    })
}
