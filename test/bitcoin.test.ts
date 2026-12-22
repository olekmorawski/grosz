import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { schnorr } from '@noble/curves/secp256k1'
import { BitcoinChain, type Tx, encodeTx, hash160, leafHash, scriptTree, sighash, toAddress, toScript, txid, wallet } from '../src/chains/bitcoin.ts'
import { World } from '../src/world.ts'

test('Bitcoin: payments, replacement, reorganisation, a hash-time-locked output and the esplora API', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'grosz-'))
  const w = new World(dir, 'bitcoin')
  await w.gateway.start()
  w.clock.start()
  try {
    w.clock.speed = 2_000
    w.clock.maxJumpMs = 60_000
    // no block on its own: the test mines them

    const btc = BitcoinChain.start(w, { blockMs: 1e12 })
    const [a, b] = [wallet(Buffer.alloc(32, 1)), wallet(Buffer.alloc(32, 2))]
    // BIP-86's first test vector: the address of a known key
    assert.equal(wallet(Buffer.from('41f41d69260df4cf277826a9b65a3717e4eeddbeedf637f212ca096576479361', 'hex')).address, 'bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqkedrcr')
    assert.equal(toAddress(toScript(a.address)), a.address)

    // a payment, then a replacement of it, then a block
    btc.give(a.address, 100_000n)
    const coins = btc.utxos(a.address)
    const first = btc.pay(a, b.address, 40_000n, 5)
    assert.equal(btc.holdings(b.address)[0].amount, 40_000n)
    assert.throws(() => btc.pay(a, a.address, 90_000n, 5, coins), /insufficient fee/)
    const second = btc.pay(a, a.address, 90_000n, 30, coins)
    assert.equal(btc.get(first), undefined)
    assert.equal(btc.holdings(b.address)[0].amount, 0n)
    btc.mine()
    assert.equal(btc.confirmations(second), 1)
    btc.reorg(1)
    assert.equal(btc.confirmations(second), 0)
    btc.mine()
    assert.equal(btc.confirmations(second), 1)

    // a low fee waits while the network is busy
    void btc.congest(30, 3_600_000)
    const cheap = btc.pay(a, b.address, 20_000n, 2)
    btc.mine()
    assert.equal(btc.confirmations(cheap), 0)

    // claim with preimage and key; refund only after the locktime
    const [server, payer] = [Buffer.alloc(32, 3), Buffer.alloc(32, 4)]
    const preimage = Buffer.alloc(32, 5)
    const lock = btc.mtp() + 3_600
    const time = Buffer.alloc(5)
    time[0] = 4
    time.writeUInt32LE(lock, 1)
    const claim = Buffer.concat([Buffer.from([32]), Buffer.from(schnorr.getPublicKey(server)), Buffer.from([0xad, 0x82, 0x01, 32, 0x88, 0xa9, 20]), hash160(preimage), Buffer.from([0x87])])
    const refund = Buffer.concat([time, Buffer.from([0xb1, 0x75, 32]), Buffer.from(schnorr.getPublicKey(payer)), Buffer.from([0xac])])
    const tree = scriptTree(Buffer.from('50929b74c1a04954b78b4b6035e97a5e078a5a0f28ec96d547bfee9ace803ac0', 'hex'), claim, refund)
    const fund = () => {
      const id = btc.give(toAddress(tree.script), 50_000n)
      return { txid: id, vout: 0 }
    }
    const spend = (from: { txid: string; vout: number }, key: Buffer, leaf: Buffer, control: Buffer, locktime: number, extra: Buffer[]): string => {
      const t: Tx = { version: 2, locktime, inputs: [{ ...from, sequence: 0xfffffffe, witness: [] }], outputs: [{ value: 49_000n, script: b.script }] }
      const sig = Buffer.from(schnorr.sign(sighash(t, 0, [{ value: 50_000n, script: tree.script }], leafHash(leaf)), key))
      t.inputs[0].witness = [...extra, sig, leaf, control]
      assert.equal(btc.broadcast(encodeTx(t).toString('hex')), txid(t))
      return txid(t)
    }
    assert.throws(() => spend(fund(), server, claim, tree.control[0], 0, [Buffer.alloc(32, 6)]), /EQUAL|without success/)
    assert.throws(() => spend(fund(), payer, claim, tree.control[0], 0, [preimage]), /CHECKSIGVERIFY/)
    const claimed = fund()
    spend(claimed, server, claim, tree.control[0], 0, [preimage])
    const kept = fund()
    assert.throws(() => spend(kept, payer, refund, tree.control[1], lock, []), /non-final/)
    assert.throws(() => spend(kept, payer, refund, tree.control[1], 0, []), /Locktime/)
    await w.clock.sleep(3 * 3_600_000)
    for (let i = 0; i < 12; i++) btc.mine()
    spend(kept, payer, refund, tree.control[1], lock, [])

    const get = async (path: string) => (await fetch(`${btc.url}${path}`)).json() as Promise<any>
    assert.equal((await get(`/tx/${claimed.txid}/outspend/0`)).spent, true)
    assert.equal((await get(`/address/${b.address}/utxo`)).filter((u: { value: number }) => u.value === 49_000).length, 2)
    const tip = await (await fetch(`${btc.url}/blocks/tip/hash`)).text()
    assert.equal((await get(`/block/${tip}`)).mediantime, btc.mtp())
    const bad = await fetch(`${btc.url}/tx`, { method: 'POST', body: 'deadbeef' })
    assert.equal(bad.status, 400)
  } finally {
    await w.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})
