// The customer pays by withdrawing from an exchange: a hot wallet or a contract they do not control sends to the one-time
// address, later and short of the exchange's fee. A refund must go to the address they gave, never back to the sender.
import { type Address, encodeFunctionData, zeroAddress } from 'viem'
import { type Case, type World, usd } from '../../src/index.ts'
import { checkAlert } from './checks.ts'
import { claimOf, everywhere, insist, open, reclaim, wallet } from './customer.ts'
import { contracts } from './more-contracts.ts'
import { costs, gross, units } from './more-lib.ts'
import { type Peltier, token } from './world.ts'
import type * as plans from './more-plans.ts'

export default async function play(c: Case, q: ReturnType<typeof plans.exchange>, world: World, p: Peltier): Promise<void> {
  const asked = Math.round(q.usd * 100) / 100
  const from = p.chains[q.from % p.chains.length]
  const to = p.dests[q.to % p.dests.length]
  c.route(from.name, to.name)
  const me = wallet(c).address
  const back = wallet(c).address
  c.track('recipient', everywhere(p, 'odbiorca', me))
  c.track('payer', everywhere(p, 'adres zwrotu', back))
  const order = { to: { chain: to, address: me }, amount: units(asked), refundTo: back }
  const page = await open(c, world, p, order)
  void reclaim(c, world, p, order, page)
  c.after(() => checkAlert(c, p, page))
  c.claim = async () => claimOf((await insist<any>(world, 'stan płatności', () => page.status())).status)
  // the exchange pays from its own wallet
  const hot = wallet(c)
  let sender = hot.address as Address
  if (q.sender === 'kontrakt giełdy') {
    sender = wallet(c).address
    await from.place({ code: contracts(world.path('more')).HotWallet.code }, sender)
  }
  const t = token(from, q.token)
  const price = gross(asked)
  const withdraw = q.how === 'wlicza opłatę giełdy' ? price + q.fee : q.how === 'wysyła za dużo' ? price * (1 + q.extra) : asked
  const arrives = withdraw - q.fee
  const amount = BigInt(Math.round((arrives / t.usd) * 1e6)) * 10n ** BigInt(t.decimals - 6)
  c.say(`zamawia wypłatę z giełdy (${q.sender}), dotrze po ${Math.round(q.delay / 60_000)} min, opłata giełdy ${q.fee} USD`)
  await world.clock.sleep(q.delay)
  await from.give(t, sender, amount)
  const hash = q.sender === 'kontrakt giełdy'
    ? await from.send(hot, { to: sender, data: encodeFunctionData({ abi: contracts(world.path('more')).HotWallet.abi, functionName: 'withdraw', args: ['address' in t ? t.address : zeroAddress, page.burner.address, amount] }) })
    : await from.pay(hot, t, page.burner.address, amount)
  await from.landed(hash)
  c.paid(t, amount, 'giełda wysyła')
  const cost = costs(arrives, { crossChain: from !== to, swaps: q.token !== 'USDC' })
  c.mayCost = cost
  c.due = Math.min(asked, arrives - cost)
  // Peltier's QR warning: "anything extra goes back to the address it was sent from" (a proven sender). The surplus is
  // therefore a disclosed cost of not sending the exact amount; the payment itself must never go back there.
  c.track('payer', everywhere(p, 'portfel giełdy', sender))
  c.after(async () => {
    const back = (await Promise.all(p.chains.map((x) => x.holdings(sender)))).flat().reduce((t, h) => t + usd(h), 0)
    if (back < 0.01) return
    c.say(`na adres giełdy wróciło ${back.toFixed(2)} USD`)
    if (back > Math.max(0, arrives - asked) + 0.01) c.fail('zwrot do nadawcy', `Na adres giełdy, nad którym klient nie ma władzy, wróciło ${back.toFixed(2)} USD, choć nadwyżka ponad zamówienie to najwyżej ${Math.max(0, arrives - asked).toFixed(2)} USD, a klient podał adres zwrotu`)
  })
}
