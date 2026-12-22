// A tiny shop that takes USDC: one address per order, pays the merchant, returns what is left. It is the simulator's own
// test subject: correct as it stands, and wrong in one chosen way with BUG=<name>.
import { createServer } from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import { type Address, type Hex, createPublicClient, encodeFunctionData, erc20Abi, http, keccak256 } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'

const { RPC_URL = '', USDC = '', TREASURY = '', DB = 'shop.db', PORT = '0', CHAIN_ID = '1', BUG = '' } = process.env
const FEE_BPS = 100n
const TTL = 30 * 60_000
const CONFIRMATIONS = 5n

const db = new DatabaseSync(DB)
db.exec(`pragma busy_timeout = 5000; pragma journal_mode = wal;
  create table if not exists orders (id text primary key, key text, address text, amount text, pay_to text, refund_to text, status text, expires integer);
  create table if not exists payouts (id integer primary key, order_id text, nonce integer, raw text, hash text, done integer default 0)`)
const rpc = createPublicClient({ transport: http(RPC_URL, { retryCount: 0, timeout: 10_000 }) })

type Order = { id: string; key: Hex; address: Address; amount: string; pay_to: Address; refund_to: Address; status: string; expires: number }
type Payout = { id: number; order_id: string; nonce: number; raw: Hex; hash: Hex }

const balance = async (who: Address): Promise<bigint> =>
  rpc.readContract({ address: USDC as Address, abi: erc20Abi, functionName: 'balanceOf', args: [who], blockNumber: (await rpc.getBlockNumber({ cacheTime: 0 })) - CONFIRMATIONS })

/** Signs the transfers and stores them before anything is sent: a restart or a lost answer repeats the same transaction. */
async function plan(o: Order, to: [Address, bigint][], status: string): Promise<void> {
  const account = privateKeyToAccount(o.key)
  const first = await rpc.getTransactionCount({ address: o.address, blockNumber: (await rpc.getBlockNumber({ cacheTime: 0 })) - CONFIRMATIONS })
  const raws = await Promise.all(to.filter(([, v]) => v > 0n).map(([who, v], i) =>
    account.signTransaction({ type: 'eip1559', chainId: Number(CHAIN_ID), nonce: first + i, gas: 100_000n, maxFeePerGas: 0n, maxPriorityFeePerGas: 0n,
      to: USDC as Address, data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [who, v] }) }).then((raw) => [first + i, raw] as const)))
  db.exec('begin')
  for (const [nonce, raw] of raws) db.prepare('insert into payouts (order_id, nonce, raw, hash) values (?, ?, ?, ?)').run(o.id, nonce, raw, keccak256(raw))
  db.prepare('update orders set status = ? where id = ?').run(status, o.id)
  db.exec('commit')
}

/** BUG=double_payout: collects in one wallet and pays from it, noting the payment only when the node has answered. */
const hot = privateKeyToAccount(keccak256('0x686f74'))
async function payFromHot(o: Order): Promise<void> {
  const nonce = await rpc.getTransactionCount({ address: hot.address, blockTag: 'pending' })
  const raw = await hot.signTransaction({ type: 'eip1559', chainId: Number(CHAIN_ID), nonce, gas: 100_000n, maxFeePerGas: 0n, maxPriorityFeePerGas: 0n,
    to: USDC as Address, data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [o.pay_to, (BigInt(o.amount) * (10_000n - FEE_BPS)) / 10_000n] }) })
  const hash = await rpc.sendRawTransaction({ serializedTransaction: raw })
  db.prepare('insert into payouts (order_id, nonce, raw, hash) values (?, -1, ?, ?)').run(o.id, raw, hash)
}

const BOOT = Date.now()

async function work(o: Order): Promise<void> {
  const open = db.prepare('select * from payouts where order_id = ? and done = 0 order by nonce').all(o.id) as unknown as Payout[]
  if (open.length) {
    for (const p of open) {
      const r = await rpc.getTransactionReceipt({ hash: p.hash }).catch(() => undefined)
      const head = await rpc.getBlockNumber({ cacheTime: 0 })
      if (r && head - r.blockNumber >= CONFIRMATIONS) db.prepare('update payouts set done = 1 where id = ?').run(p.id)
      else if (!r) await rpc.sendRawTransaction({ serializedTransaction: p.raw }).catch(() => {})
    }
    if (BUG !== 'says_paid') return
  }
  if (o.status === 'paying' && BUG === 'double_payout' && !db.prepare('select 1 from payouts where order_id = ? and nonce = -1').get(o.id)) return payFromHot(o)
  if (o.status === 'paying') db.prepare("update orders set status = 'paid' where id = ?").run(o.id)
  if (o.status === 'returning') db.prepare("update orders set status = 'returned' where id = ?").run(o.id)
  if (open.length) return
  if (BUG === 'forget_on_restart' && o.expires - TTL < BOOT) return
  const has = await balance(o.address)
  if (has === 0n) {
    if (o.status === 'waiting' && Date.now() > o.expires) db.prepare("update orders set status = 'expired' where id = ?").run(o.id)
    return
  }
  const amount = BigInt(o.amount)
  if (o.status === 'waiting' && has >= amount) {
    const fee = (amount * FEE_BPS) / 10_000n
    const surplus = BUG === 'keeps_surplus' ? ([TREASURY as Address, has - amount] as [Address, bigint]) : ([o.refund_to, has - amount] as [Address, bigint])
    await plan(o, BUG === 'double_payout' ? [[hot.address, amount], surplus] : [[o.pay_to, amount - fee], [TREASURY as Address, fee], surplus], 'paying')
  } else if (o.status === 'waiting' && Date.now() > o.expires) {
    await plan(o, [[o.refund_to, has]], 'returning')
  } else if (o.status === 'expired' && BUG !== 'ignore_late') {
    await plan(o, [[o.refund_to, has]], 'returning')
  } else if (o.status === 'paid' || o.status === 'returned') {
    await plan(o, [[o.refund_to, has]], o.status) // money that came after the end goes back
  }
}

async function loop(): Promise<void> {
  for (;;) {
    for (const o of db.prepare('select * from orders').all() as unknown as Order[]) await work(o).catch((e) => console.log(o.id, e.shortMessage ?? e.message))
    await new Promise((r) => setTimeout(r, 1_000))
  }
}
if (process.argv[2] === 'worker') void loop()
else
  createServer(async (req, res) => {
    let body = ''
    for await (const c of req) body += c
    const say = (status: number, x: object) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(x))
    try {
      const id = /^\/orders\/(\w+)$/.exec(req.url ?? '')?.[1]
      if (req.method === 'POST' && req.url === '/orders') {
        const { id, amount, payTo, refundTo } = JSON.parse(body)
        const old = db.prepare('select id, address from orders where id = ?').get(id)
        if (old) return say(200, old)
        const key = generatePrivateKey()
        const address = privateKeyToAccount(key).address
        db.prepare("insert into orders values (?, ?, ?, ?, ?, ?, 'waiting', ?)").run(id, key, address, amount, payTo, refundTo, Date.now() + TTL)
        return say(200, { id, address })
      }
      const o = id && db.prepare('select id, status from orders where id = ?').get(id)
      say(o ? 200 : 404, o || {})
    } catch (e) {
      say(500, { error: (e as Error).message })
    }
  }).listen(Number(PORT), '127.0.0.1')
