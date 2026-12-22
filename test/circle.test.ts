import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { type Hex, concat, encodeFunctionData, pad } from 'viem'
import { EvmChain, privateKeyToAccount, sim } from '../src/chains/evm.ts'
import { Circle, evmSide } from '../src/services/circle.ts'
import { World } from '../src/world.ts'

const MESSENGER = '0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d'
const TRANSMITTER = '0x81D40F21F12A8F0E3252Bccb954D722d4c464B64'
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'

test('burn, attestation, mint once; forwarding, expiry, reorganisation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'grosz-'))
  const w = new World(dir, 'circle')
  await w.gateway.start()
  w.clock.start()
  try {
    const chain = async (id: number, name: string, domain: number) => {
      const c = await EvmChain.start(w, { id, name, maxReorg: 3 })
      const usdc = await c.token({ symbol: 'USDC', decimals: 6, usd: 1, at: USDC })
      await c.place(sim.SimTokenMessenger, MESSENGER)
      return { c, usdc, side: evmSide(c, { domain, messenger: MESSENGER, transmitter: TRANSMITTER, usdc }) }
    }
    const from = await chain(8453, 'Base', 6)
    const to = await chain(42161, 'Arbitrum', 3)
    const options = { sides: [from.side, to.side], standard: 0, slow: 0, expiring: 0 }
    await Circle.start(w, options)
    w.clock.speed = 30
    const [a, b] = [privateKeyToAccount(w.rng.hex(32)), privateKeyToAccount(w.rng.hex(32))]
    await from.c.give(from.usdc, a.address, 100_000_000n)
    await from.c.landed(await from.c.send(a, { to: from.usdc.address, data: encodeFunctionData({ abi: sim.SimToken.abi, functionName: 'approve', args: [MESSENGER, 100_000_000n] }) }))
    const burn = async (amount: bigint, hook?: Hex, maxFee = 500_000n) => {
      const args = [amount, 3, pad(b.address), from.usdc.address, pad('0x'), maxFee, 1000] as const
      const data = hook
        ? encodeFunctionData({ abi: sim.SimTokenMessenger.abi, functionName: 'depositForBurnWithHook', args: [...args, hook] })
        : encodeFunctionData({ abi: sim.SimTokenMessenger.abi, functionName: 'depositForBurn', args })
      const hash = await from.c.send(a, { to: MESSENGER, data })
      await from.c.landed(hash)
      return hash
    }
    const iris = 'http://iris-api.circle.com'
    const ask = (path: string, method = 'GET') =>
      new Promise<{ status: number; body: any }>(async (resolve, reject) => {
        const { request } = await import('node:http')
        const proxy = new URL(w.gateway.proxyEnv().http_proxy)
        const q = request({ host: proxy.hostname, port: proxy.port, path: iris + path, method }, (r) => {
          let body = ''
          r.on('data', (c) => (body += c))
          r.on('end', () => resolve({ status: r.statusCode!, body: JSON.parse(body) }))
        })
        q.on('error', reject)
        q.end()
      })
    const attested = async (tx: Hex) => {
      for (let i = 0; i < 100; i++) {
        const r = await ask(`/v2/messages/6?transactionHash=${tx}`)
        const m = r.body.messages?.[0]
        if (m?.status === 'complete' && m.forwardState !== 'PENDING') return m
        await w.clock.sleep(5_000)
      }
      throw new Error('never attested')
    }
    const mint = async (message: Hex, attestation: Hex) =>
      to.c.landed(await to.c.invoke(TRANSMITTER, sim.SimTransmitter.abi, 'receiveMessage', [message, attestation]))

    assert.equal((await ask(`/v2/messages/6?transactionHash=${pad('0x1')}`)).status, 404)
    const m = await attested(await burn(10_000_000n))
    assert.equal(m.decodedMessage.decodedMessageBody.feeExecuted, '1300')
    await assert.rejects(mint(m.message, concat([pad('0x'), pad('0x'), '0x1b'])), 'a forged attestation')
    await mint(m.message, m.attestation)
    await assert.rejects(mint(m.message, m.attestation), 'the same message twice')
    assert.equal(await to.c.balance(to.usdc, b.address), 9_998_700n)

    // a lost answer: the mint happened, the caller never learnt, the second try does nothing
    const n = await attested(await burn(10_000_000n))
    const fix = w.gateway.break({ host: (h) => h === 'arbitrum.rpc', how: 'lose', p: 1, random: () => 0 })
    const relayer = privateKeyToAccount(w.rng.hex(32))
    const raw = await relayer.signTransaction({ to: TRANSMITTER, data: encodeFunctionData({ abi: sim.SimTransmitter.abi, functionName: 'receiveMessage', args: [n.message, n.attestation] }), gas: 500_000n, nonce: 0, maxFeePerGas: 0n, type: 'eip1559', chainId: 42161 })
    await assert.rejects(fetch(to.c.rpc, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_sendRawTransaction', params: [raw] }) }))
    fix()
    await w.clock.sleep(10_000)
    assert.equal(await to.side.deliver!(n.message, n.attestation), undefined)
    assert.equal(await to.c.balance(to.usdc, b.address), 19_997_400n)

    const f = await attested(await burn(10_000_000n, pad('0x636374702d666f7277617264', { dir: 'right' })))
    assert.equal(f.forwardState, 'CONFIRMED')
    assert.ok(f.forwardTxHash)
    assert.equal(await to.c.balance(to.usdc, b.address), 19_997_400n + 10_000_000n - 201_300n)

    // the burn is reorganised out and back before it is attested: still one message
    const hash = await burn(5_000_000n)
    await from.c.troubles![2].begin()
    await attested(hash)
    assert.equal((await ask(`/v2/messages/6?transactionHash=${hash}`)).body.messages.length, 1)
    assert.equal((await ask(`/v2/reattest/${m.eventNonce}`, 'POST')).status, 400)

    // an attestation left too long expires; Iris signs the same nonce again
    options.expiring = 1
    const late = await burn(1_000_000n)
    const old = await attested(late)
    await w.clock.sleep(90_000)
    await assert.rejects(mint(old.message, old.attestation), 'an expired message')
    assert.equal((await ask(`/v2/reattest/${old.eventNonce}`, 'POST')).status, 200)
    await w.clock.sleep(90_000)
    const fresh = await attested(late)
    assert.equal(fresh.eventNonce, old.eventNonce)
    await mint(fresh.message, fresh.attestation)
  } finally {
    await w.stop()
    rmSync(dir, { recursive: true })
  }
})
