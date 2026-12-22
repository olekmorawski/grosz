import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { type Address, concat, encodeFunctionData, getAddress, keccak256, toHex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import * as sim from '../src/chains/tron-contracts.gen.ts'
import { decodeSigned, encodeRaw, encodeSigned, fromTron, hex41, toTron, txid } from '../src/chains/tron-wire.ts'
import { TronChain, evmCode } from '../src/chains/tron.ts'
import { World } from '../src/world.ts'

test('addresses and signed transactions', async () => {
  assert.equal(toTron('0x0000000000000000000000000000000000000000'), 'T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb')
  const usdt = getAddress('0xa614f803b6fd780986a42c78ec9c7f77e6ded13c')
  assert.equal(toTron(usdt), 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t')
  assert.equal(fromTron('TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t'), usdt)
  const me = privateKeyToAccount(keccak256('0x01'))
  const raw = encodeRaw({ owner: me.address, to: usdt, value: 5n, ref: { number: 70_000, id: keccak256('0x02') }, now: 1_000, expiration: 61_000 })
  const { tx, signedBy } = await decodeSigned(encodeSigned(raw, await me.sign({ hash: `0x${txid(raw)}` })))
  assert.deepEqual([tx.id, tx.type, tx.owner, tx.to, tx.value, tx.expiration, signedBy], [txid(raw), 'TransferContract', me.address, usdt, 5n, 61_000, me.address])
})

test('Tron: TRX and TRC-20 payments, CREATE2 at 0x41, expiry, energy, solidification and a reorganisation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'grosz-'))
  const w = new World(dir, 'tron')
  await w.gateway.start()
  w.clock.start()
  try {
    const tron = await TronChain.start(w, { maxReorg: 6 })
    const usdt = await tron.token({ symbol: 'USDT', decimals: 6, usd: 1, at: '0xa614f803b6fd780986a42c78ec9c7f77e6ded13c', usdt: true })
    const [a, b, c] = [0, 1, 2].map(() => privateKeyToAccount(w.rng.hex(32)))
    const has = async (who: Address, s: string) => (await tron.holdings(who)).find((h) => h.asset.symbol === s)!.amount
    const post = async (path: string, body: object) => (await (await fetch(`${tron.rpc}${path}`, { method: 'POST', body: JSON.stringify(body) })).json()) as any
    w.clock.speed = 50

    await tron.give(tron.native, a.address, 100_000_000n)
    await tron.give(usdt, a.address, 50_000_000n)
    assert.deepEqual(await post('/wallet/getaccount', { address: hex41(b.address) }), {}, 'never paid: not there yet')
    const sent = await tron.pay(a, tron.native, b.address, 10_000_000n)
    await tron.landed(sent)
    assert.equal(await has(b.address, 'TRX'), 10_000_000n)
    assert.equal(await has(a.address, 'TRX'), 88_900_000n, 'activating a new account costs 1.1 TRX')
    assert.deepEqual(await post('/walletsolidity/gettransactioninfobyid', { value: sent }), {}, 'not solid yet')
    const seen = (await (await fetch(`${tron.rpc}/v1/accounts/${toTron(b.address)}/transactions?only_to=true&order_by=block_timestamp,asc&min_timestamp=0`)).json()) as any
    assert.equal(seen.data[0].raw_data.contract[0].parameter.value.amount, 10_000_000)

    const moved = await tron.pay(a, usdt, b.address, 20_000_000n)
    await tron.landed(moved)
    assert.equal(await has(b.address, 'USDT'), 20_000_000n)
    const transfer = encodeFunctionData({ abi: sim.TronUsdt.abi, functionName: 'transfer', args: [c.address, 1n] })
    const said = await post('/wallet/triggerconstantcontract', { owner_address: hex41(b.address), contract_address: hex41(usdt.address), data: transfer.slice(2) })
    assert.equal(BigInt(`0x${said.constant_result[0]}`), 0n, 'Tron USDT answers false')
    assert.ok(said.energy_used > 0)

    // an address that is paid before it exists
    const sweeper = await tron.deploy(creationCode(sim.SimSweeper.code))
    const factory = await tron.deploy(creationCode(sim.SimTronFactory.code))
    const salt = toHex(7n, { size: 32 })
    const predicted = getAddress(`0x${keccak256(concat(['0x41', factory, salt, keccak256(concat(['0x3d602d80600a3d3981f3363d3d373d3d3d363d73', sweeper, '0x5af43d82803e903d91602b57fd5bf3']))])).slice(26)}`)
    await tron.landed(await tron.pay(a, usdt, predicted, 5_000_000n))
    const call = encodeFunctionData({ abi: sim.SimSweeper.abi, functionName: 'sweep', args: [usdt.address, c.address] })
    await tron.landed(await tron.send(a, { to: factory, data: encodeFunctionData({ abi: sim.SimTronFactory.abi, functionName: 'deployAndCall', args: [sweeper, salt, call] }), feeLimit: 50_000_000n }))
    assert.equal(await has(c.address, 'USDT'), 5_000_000n, 'the factory deploys exactly where the money was sent')

    // out of energy: included, paid for, nothing moved
    const before = await has(a.address, 'TRX')
    const starved = await tron.pay(a, usdt, b.address, 1_000_000n, { feeLimit: 100_000n })
    await assert.rejects(tron.landed(starved), /OUT_OF_ENERGY/)
    assert.equal(await has(b.address, 'USDT'), 20_000_000n)
    assert.ok((await has(a.address, 'TRX')) < before)

    // expiry: accepted, stuck, never in a block
    const release = await tron.troubles![1].begin()
    const late = await tron.pay(a, usdt, b.address, 1_000_000n)
    await w.clock.sleep(70_000)
    await release()
    await assert.rejects(tron.landed(late), /expired/)
    await assert.rejects(tron.send(a, { to: b.address, value: 1n, ttlMs: -60_000 }), /TRANSACTION_EXPIRATION_ERROR/)

    // a reorganisation of unsolidified blocks
    await w.clock.sleep(120_000)
    const info = await post('/walletsolidity/gettransactioninfobyid', { value: moved })
    assert.equal(info.receipt.result, 'SUCCESS')
    const logs = await post('/jsonrpc', { jsonrpc: '2.0', id: 1, method: 'eth_getLogs', params: [{ fromBlock: '0x0', toBlock: toHex(info.blockNumber), address: [usdt.address], topics: [null, null, [toHex(BigInt(b.address), { size: 32 })]] }] })
    assert.ok(logs.result.some((l: any) => l.transactionHash === `0x${moved}`))
    const recent = await tron.pay(a, usdt, c.address, 2_000_000n, { feeLimit: 90_000_000n })
    await tron.landed(recent)
    await tron.reorg(3)
    assert.equal(await has(c.address, 'USDT'), 5_000_000n, 'gone with its block')
    await tron.landed(recent)
    assert.equal(await has(c.address, 'USDT'), 7_000_000n, 'back in a later block')
    assert.equal(await has(b.address, 'USDT'), 20_000_000n, 'solid payments stay')
  } finally {
    await w.stop()
    rmSync(dir, { recursive: true })
  }
})

/** Init code that returns `runtime`: enough for contracts without a constructor. */
function creationCode(runtime: string): `0x${string}` {
  const n = (runtime.length - 2) / 2
  return `0x61${n.toString(16).padStart(4, '0')}80600a3d393df3${runtime.slice(2)}`
}

test('tron: solc-tron opcodes become PUSH0, push data stays', () => {
  assert.equal(evmCode('0xd3d261d3d2d3'), '0x5f5f61d3d25f')
  assert.equal(evmCode('0x7f64736f6c634300081c0041d3'), '0x7f64736f6c634300081c00415f')
})
