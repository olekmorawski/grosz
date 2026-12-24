import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { EvmChain } from '../src/chains/evm.ts'
import { Mongo } from '../src/services/mongo.ts'
import { World } from '../src/world.ts'

test('a database behind the relay and a WebSocket through the gateway, both cut by an outage', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'grosz-'))
  const world = new World(dir, 'x')
  await world.gateway.start()
  world.clock.start()
  try {
    const db = await Mongo.start(world)
    const { port } = new URL(db.url)
    // a header that says "100 more bytes to come" and nothing after it: a question without an answer
    const ask = Buffer.alloc(16)
    for (const [i, n] of [116, 7, 0, 2013].entries()) ask.writeInt32LE(n, i * 4)
    const s = net.connect(Number(port), '127.0.0.1', () => s.write(ask))
    await new Promise((r) => setTimeout(r, 100))
    assert.equal(world.clock.busy(), true, 'time stands still while a question waits')
    const gone = new Promise((r) => s.on('close', r))
    db.troubles![0].begin()
    await gone
    await new Promise((r) => setTimeout(r, 50))
    assert.equal(world.clock.busy(), false)

    const chain = await EvmChain.start(world, { id: 1, name: 'Eth' })
    const ws = new WebSocket(chain.rpc.replace('http', 'ws'))
    const heads: string[] = []
    ws.onmessage = (m) => heads.push(String(m.data))
    await new Promise((r) => (ws.onopen = r))
    ws.send(JSON.stringify({ id: 1, jsonrpc: '2.0', method: 'eth_subscribe', params: ['newHeads'] }))
    await new Promise((r) => setTimeout(r, 200))
    await chain.mine()
    await new Promise((r) => setTimeout(r, 200))
    assert.ok(heads.some((h) => h.includes('eth_subscription')), heads.join())
    const cut = new Promise((r) => (ws.onclose = r))
    world.gateway.break({ host: (h) => h === 'eth.rpc', how: 'refuse', p: 1, random: () => 0 })
    await cut
  } finally {
    await world.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})
