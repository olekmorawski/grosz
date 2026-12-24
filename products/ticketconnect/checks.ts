import { type Address, isAddressEqual, parseAbiItem } from 'viem'
import type { World } from '../../src/index.ts'
import { cardFinish } from './cards.ts'
import { HOT, SAFE, type Shop } from './world.ts'

const TRANSFER = parseAbiItem('event Transfer(address indexed from, address indexed to, uint256 value)')
const REFUNDED = parseAbiItem('event TicketRefunded(uint256 indexed tokenId, address indexed refundedTo, uint256 amount)')
const VALID = ['active', 'minted', 'transferred', 'used']
const dollars = (n: bigint | number) => `${(Number(n) / 1e6).toFixed(2)} USDC`

/** What must be true of the whole platform, whoever paid whatever. */
export async function finish(world: World, shop: Shop): Promise<void> {
  const { chain, contract, abi, usdc, db } = shop
  await cardFinish(world, shop)
  const read = <T>(functionName: string, args: unknown[] = []) => chain.client.readContract({ address: contract, abi, functionName, args }) as Promise<T>

  const [held, escrowed, inContract, hot, safe] = await Promise.all([read<bigint>('totalProceedsHeld'), read<bigint>('totalMarkupEscrowed'), chain.balance(usdc, contract), chain.balance(usdc, HOT.address), chain.balance(usdc, SAFE.address)])
  if (inContract < held + escrowed) world.fail('kasa', `Kontrakt ma ${dollars(inContract)}, a jest winien ${dollars(held + escrowed)}`)
  const rows = await db.collection('organizer_proceeds').find({}).toArray()
  const owed = rows.reduce((s: number, r: any) => s + r.net / (r.currency === 'pln' ? 3.7 : 1), 0) * 1e6
  // when the organizer was paid at once, the platform adds what a contract refund lacks: its own risk by design
  const refunds = await chain.client.getLogs({ address: contract, event: REFUNDED, fromBlock: 0n })
  const topUps = (await chain.client.getLogs({ address: usdc.address, event: TRANSFER, args: { from: HOT.address }, fromBlock: 0n }))
    .filter((l) => refunds.some((r) => r.transactionHash === l.transactionHash)).reduce((s, l) => s + l.args.value!, 0n)
  if (Number(hot + topUps) < owed - 10_000) world.fail('kasa', `Portfel platformy ma ${dollars(hot)}, a organizatorom należy się ${dollars(owed)}`)
  const payouts = rows.filter((r: any) => r.kind === 'disbursement' && r.state === 'completed').reduce((s: number, r: any) => s + r.sentUsd, 0) * 1e6
  const logs = await chain.client.getLogs({ address: usdc.address, event: TRANSFER, args: { from: HOT.address, to: SAFE.address }, fromBlock: 0n })
  // a resale by card sends the organizer a royalty from the same wallet
  const royaltyTxs = new Set((await db.collection('marketplace').find({}).toArray()).flatMap((l: any) => (l.settlement?.legs ?? []).filter((x: any) => x.kind === 'royalty').map((x: any) => x.txHash)))
  const paidOut = logs.filter((l) => !royaltyTxs.has(l.transactionHash)).reduce((s, l) => s + l.args.value!, 0n)
  if (Math.abs(Number(paidOut) - payouts) > 10_000) world.fail('kasa', `Organizatorom wysłano ${dollars(paidOut)}, a w księgach wypłat jest ${dollars(payouts)}`)
  const royalties = Number(safe) - payouts
  if (royalties < -10_000) world.fail('kasa', `Organizator dostał ${dollars(safe)}, a w księgach jest ${dollars(payouts)}`)

  for (const e of await db.collection('events').find({}).toArray()) for (const pool of e.ticketPools ?? []) {
    const sold = await db.collection('tickets').countDocuments({ eventId: e.eventId, section: pool.name, status: { $in: [...VALID, 'processing'] } })
    if (sold > pool.totalSupply) world.fail('liczba biletów', `Sprzedano ${sold} biletów z ${pool.totalSupply}`)
    if (pool.minted !== sold && e.status !== 'cancelled') world.fail('liczba biletów', `W puli zapisano ${pool.minted} sprzedanych, a ważnych biletów jest ${sold}`)
  }

  for (const t of await db.collection('tickets').find({}).toArray()) {
    const [owner, gone] = t.tokenId ? await Promise.all([read<Address>('ownerOf', [BigInt(t.tokenId)]).catch(() => undefined), read<boolean>('isRedeemed', [BigInt(t.tokenId)])]) : []
    if (t.status === 'processing') world.fail('bilet', `Bilet opłacony, ale nigdy niewydany (${t.ticketId})`)
    else if (VALID.includes(t.status) && t.tokenId && !(owner && isAddressEqual(owner, t.ownerAddress))) world.fail('bilet', 'Bilet ma w bazie innego właściciela niż w sieci')
    else if (t.status === 'refunded' && t.tokenId && !gone) world.fail('bilet', 'Pieniądze za bilet oddane, a w sieci bilet jest dalej ważny')
  }
  for (const l of await db.collection('marketplace').find({ status: 'active' }).toArray()) {
    const ticket = await db.collection('tickets').findOne({ ticketId: l.ticketId })
    if (ticket && ticket.ownerAddress !== l.sellerAddress) world.fail('odsprzedaż', 'Sprzedany bilet dalej wisi w sklepie jako do kupienia')
  }
  for (const op of await db.collection('chainoperations').find({ status: 'failed' }).toArray()) world.fail('kolejka', `Operacja w sieci porzucona: ${op.kind}, ${op.lastError}`)
}
