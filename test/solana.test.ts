import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Keypair, SystemProgram, VersionedTransaction } from '@solana/web3.js'
import { SolanaChain, ata } from '../src/chains/solana.ts'
import { World } from '../src/world.ts'

test('Solana: SOL and token transfers, commitments, a dropped transaction, an expired blockhash, a queue', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'grosz-'))
  const w = new World(dir, 'solana')
  await w.gateway.start()
  w.clock.start()
  try {
    const c = await SolanaChain.start(w)
    const usdc = c.token({ symbol: 'USDC', decimals: 6, usd: 1 })
    w.clock.speed = 30
    const [a, b] = [Keypair.generate(), Keypair.generate()]
    const has = (who: Keypair, symbol: string) => c.holdings(who.publicKey).find((h) => h.asset.symbol === symbol)!.amount
    const rpc = async (method: string, params: unknown[] = []) => {
      const r = (await (await fetch(c.rpc, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json()) as { result?: any; error?: any }
      if (r.error) throw new Error(r.error.message)
      return r.result
    }

    c.give(c.native, a.publicKey, 1_000_000_000n)
    c.give(usdc, a.publicKey, 5_000_000n)
    await c.landed(await c.pay(a, c.native, b.publicKey, 100_000_000n))
    const paid = await c.pay(a, usdc, b.publicKey, 2_000_000n)
    assert.notEqual((await rpc('getSignatureStatuses', [[paid]])).value[0].confirmationStatus, 'finalized')
    assert.equal((await rpc('getTokenAccountsByOwner', [b.publicKey.toBase58(), { mint: usdc.mint.toBase58() }, { encoding: 'jsonParsed', commitment: 'finalized' }])).value.length, 0, 'finalized does not see it yet')
    await c.landed(paid)
    await w.clock.sleep(20_000)
    assert.equal((await rpc('getSignatureStatuses', [[paid]])).value[0].confirmationStatus, 'finalized')
    assert.deepEqual([has(b, 'SOL'), has(b, 'USDC'), has(a, 'USDC')], [100_000_000n, 2_000_000n, 3_000_000n])
    const [mine] = (await rpc('getTokenAccountsByOwner', [b.publicKey.toBase58(), { programId: usdc.program.toBase58() }, { encoding: 'jsonParsed' }])).value
    assert.equal(mine.account.data.parsed.info.tokenAmount.amount, '2000000')
    assert.equal(mine.pubkey, ata(b.publicKey, usdc.mint).toBase58())
    assert.equal((await rpc('getSignaturesForAddress', [mine.pubkey, { limit: 1 }]))[0].signature, paid)
    const tx = await rpc('getTransaction', [paid])
    assert.equal(tx.meta.postTokenBalances.find((x: any) => x.owner === b.publicKey.toBase58()).uiTokenAmount.amount, '2000000')
    assert.ok(tx.meta.innerInstructions.length, 'opening the token account runs inner instructions')

    // the same wire through the RPC, the way the product sends
    const transfer = () => [SystemProgram.transfer({ fromPubkey: a.publicKey, toPubkey: b.publicKey, lamports: 1_000_000 })]
    const wire = (t: VersionedTransaction) => Buffer.from(t.serialize()).toString('base64')
    const old = wire(c.build(a, transfer()))
    assert.equal((await rpc('simulateTransaction', [old, { encoding: 'base64', sigVerify: true }])).value.err, null)
    await w.clock.sleep(80_000)
    await assert.rejects(rpc('sendTransaction', [old, { encoding: 'base64' }]), /BlockhashNotFound/)
    await assert.rejects(rpc('sendTransaction', [wire(c.build(a, [SystemProgram.transfer({ fromPubkey: a.publicKey, toPubkey: b.publicKey, lamports: 10_000_000_000 })])), { encoding: 'base64' }]), /Custom/)

    await c.troubles![2].begin()
    const dropped = await rpc('sendTransaction', [wire(c.build(a, transfer())), { encoding: 'base64' }])
    assert.equal((await rpc('getSignatureStatuses', [[dropped]])).value[0].confirmationStatus, 'processed')
    await assert.rejects(c.landed(dropped), /dropped/)
    assert.equal(has(b, 'SOL'), 100_000_000n)
    await w.clock.sleep(30_000)

    const release = await c.troubles![1].begin()
    const waiting = await c.pay(a, c.native, b.publicKey, 3_000_000n)
    await w.clock.sleep(5_000)
    assert.equal((await rpc('getSignatureStatuses', [[waiting]])).value[0], null)
    await release()
    await c.landed(waiting)
    assert.equal(has(b, 'SOL'), 103_000_000n)

    const resume = await c.troubles![0].begin()
    const slot = await rpc('getSlot')
    await w.clock.sleep(10_000)
    assert.equal(await rpc('getSlot'), slot, 'no new blocks')
    await resume()
    await w.clock.sleep(2_000)
    assert.ok((await rpc('getSlot')) > slot)
  } finally {
    await w.stop()
    rmSync(dir, { recursive: true })
  }
})
