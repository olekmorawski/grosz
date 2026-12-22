import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { encodeAbiParameters, type Hex } from 'viem'
import { EvmChain, privateKeyToAccount } from '../src/chains/evm.ts'
import { World } from '../src/world.ts'

for (const [id, name] of [[1, 'Ethereum'], [8453, 'Base'], [143, 'Monad'], [137, 'Polygon']] as const) {
  test(`${name}: payments, a reorganisation, broken calls and old block hashes`, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'grosz-'))
    const w = new World(dir, 'evm')
    await w.gateway.start()
    w.clock.start()
    try {
      const c = await EvmChain.start(w, { id, name, maxReorg: 3 })
      const usdc = await c.token({ symbol: 'USDC', decimals: 6, usd: 1, at: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' })
      const weth = await c.wrapped('0x4200000000000000000000000000000000000006')
      await c.pool('0x33128a8fC17869897dcE68Ed026d694621f6FDfD', usdc, weth)
      w.clock.speed = 30
      const [a, b] = [privateKeyToAccount(w.rng.hex(32)), privateKeyToAccount(w.rng.hex(32))]
      const has = async (s: string) => (await c.holdings(b.address)).find((h) => h.asset.symbol === s)!.amount

      await c.give(usdc, a.address, 5_000_000n)
      await c.landed(await c.pay(a, usdc, b.address, 5_000_000n))
      assert.equal(await has('USDC'), 5_000_000n)
      await c.troubles![1].begin()
      await w.clock.sleep(10_000)
      assert.equal(await has('USDC'), 5_000_000n, 'a payment comes back after a reorganisation')
      await c.give(weth, b.address, 10n ** 18n)
      await c.give(c.native, b.address, 7n)
      assert.deepEqual([await has('WETH').catch(() => has(`W${c.native.symbol}`)), await has(c.native.symbol)], [10n ** 18n, 7n])

      const ask = () => fetch(c.rpc, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' })
      assert.equal(((await (await ask()).json()) as { result: string }).result, `0x${id.toString(16)}`)
      const fix = w.gateway.break({ host: (h) => h.endsWith('.rpc'), how: 'refuse', p: 1, random: () => 0 })
      await assert.rejects(ask())
      fix()
      assert.equal((await ask()).status, 200)

      const n = (await c.client.getBlockNumber()) - 2n
      const old = await c.client.call({ to: '0x0000F90827F1C53a10cb7A02335B175320002935', data: encodeAbiParameters([{ type: 'uint256' }], [n]) as Hex })
      assert.equal(old.data, (await c.client.getBlock({ blockNumber: n })).hash)
    } finally {
      await w.stop()
      rmSync(dir, { recursive: true })
    }
  })
}
