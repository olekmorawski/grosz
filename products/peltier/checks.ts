// What a shop is told must be signed, said once, delivered, and true on the chain.
import { type Case, type World, money, usd } from '../../src/index.ts'
import type { Checkout } from './customer.ts'
import type { Merchant, Peltier, WebhookEvent } from './world.ts'

const PAID = ['payment.succeeded', 'payment.overpaid', 'payment.underpaid']
const FINAL = [...PAID, 'payment.failed', 'payment.bounced', 'payment.expired']
/** What the shop must have heard about a session that ended in this status. */
const ENDS: Record<string, string[]> = { swept: PAID, bounced: ['payment.bounced'], failed: ['payment.failed'], expired: ['payment.expired'] }

/** Money left at a one-time address must at least reach a human: the watchdog names the payment. */
export async function checkAlert(c: Case, p: Peltier, page: Checkout): Promise<void> {
  // what the watchdog's daily scan reads: the native coin, USDC and the wrapped coin
  const seen = await Promise.all(p.chains.map(async (chain) => (await chain.holdings(page.burner.address)).filter((h) => (h.asset === chain.native || h.asset === chain.tokens[0] || h.asset === chain.tokens[1]) && usd(h) >= 1)))
  if (!seen.flat().length) return
  // a long list is cut ("i jeszcze N"), so then the id may rightly be missing
  if (!p.alerts.some((a) => a.includes(page.id) || a.includes('i jeszcze'))) c.fail('cisza', `Pieniądze zostały na adresie płatności, a strażnik ani razu nie wymienił płatności ${page.id}`)
}

export async function checkShop(c: Case, world: World, p: Peltier, shop: Merchant, page: Checkout, asked: number): Promise<void> {
  const mine = () => p.events.filter((e) => e.data.session_id === page.id)
  const ask = async (method: string, path: string): Promise<any> => (await fetch(`${p.api}${path}`, { method, headers: { authorization: `Bearer ${shop.sk}` } })).json()
  const status: string = (await page.status()).status
  const want = ENDS[status]
  const arrived = async (ms: number) => {
    const until = world.clock.now() + ms
    while (!mine().some((e) => want.includes(e.type)) && world.clock.now() < until) await world.clock.sleep(5_000)
    return mine().some((e) => want.includes(e.type))
  }
  if (want && !(await arrived(120_000))) {
    const lost = ((await ask('GET', '/v1/webhook_deliveries?limit=200')).deliveries as any[]).find((d) => d.session_id === page.id && want.includes(d.event_type))
    if (!lost) c.fail('webhook', `Płatność skończyła się jako „${status}”, a sklep nie dostał i nie dostanie o tym powiadomienia`)
    else {
      c.fail('webhook', `Sklep nie dostał ${lost.event_type}: po ${lost.attempts} próbach Peltier ma je za „${lost.status}” (${lost.last_error}) i sam nie ponowi`)
      await ask('POST', `/v1/webhook_deliveries/${lost.id}/resend`)
      if (!(await arrived(120_000))) c.fail('webhook', `Ręczne ponowienie ${lost.event_type} też nic nie dało`)
    }
  }

  const events = mine()
  const keys = new Map<string, string>()
  // wider than the SDK's 300 s: the fast clock may move between signing and arrival
  for (const e of events) {
    if (!(await p.sdk.verifyWebhookSignature(e.signature, e.raw, shop.secret, { now: e.at, toleranceSeconds: 900 }))) c.fail('webhook', `Zły podpis powiadomienia ${e.type}`)
    if (keys.has(e.type) && keys.get(e.type) !== e.id) c.fail('webhook', `Powtórzone ${e.type} ma inny Idempotency-Key: ${keys.get(e.type)} i ${e.id}`)
    keys.set(e.type, e.id)
  }
  if (new Set(keys.values()).size < keys.size) c.fail('webhook', `Ten sam Idempotency-Key dla różnych zdarzeń: ${[...keys.values()].join(', ')}`)

  const said = [...keys.keys()].filter((t) => FINAL.includes(t))
  const paid = said.filter((t) => PAID.includes(t))
  // failed then bounced is one story: the money went back
  if (paid.length > 1 || (paid.length && said.some((t) => t === 'payment.failed' || t === 'payment.bounced'))) c.fail('webhook', `Sklep dostał sprzeczne końce tej płatności: ${said.join(', ')}`)

  const got = (await c.count()).recipient
  const once = new Map<string, WebhookEvent>(events.map((e) => [e.type, e]))
  for (const [type, e] of once) {
    if (PAID.includes(type)) {
      const settled = Number(e.data.settled_amount) / 1e6
      const due = Number(e.data.amount) / 1e6
      const right = type === 'payment.succeeded' ? settled === due : type === 'payment.overpaid' ? settled > due : settled < due
      if (!right || due !== asked) c.fail('webhook', `${type}: kwota ${money(settled)} przy zamówieniu na ${money(asked)} (w powiadomieniu ${money(due)})`)
      if (Math.abs(got - settled) > 0.01) c.fail('webhook', `${type} mówi, że doszło ${money(settled)}, a sklep ma ${money(got)}`)
    } else if (FINAL.includes(type) && !paid.length && got > 0.01) c.fail('webhook', `${type}, a sklep dostał ${money(got)}`)
  }

  if (got < asked - 0.01) {
    const outcome: string | undefined = (await p.sdk.getPaymentSession(p.api, shop.sk, page.id)).paymentOutcome
    if (outcome === 'succeeded' || outcome === 'overpaid') c.fail('nieprawda', `Zamówienie na ${money(asked)} ma wynik „${outcome}”, a sklep dostał tylko ${money(got)}`)
  }
}
