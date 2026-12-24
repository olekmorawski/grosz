import { existsSync, mkdirSync } from 'node:fs'
import net from 'node:net'
import { join } from 'node:path'
import { freePort } from '../net.ts'
import type { Program } from '../processes.ts'
import type { Part, World } from '../world.ts'

function binary(): string {
  const dirs = [process.env.GROSZ_MONGO_BIN, '/opt/homebrew/bin', '/usr/local/bin', ...(process.env.PATH ?? '').split(':')]
  const hit = dirs.map((d) => d && join(d, 'mongod')).find((p) => p && existsSync(p))
  if (!hit) throw new Error('mongod not found: install MongoDB or set GROSZ_MONGO_BIN')
  return hit
}

/**
 * A throwaway MongoDB with transactions (a replica set of one). The product talks to it through a small relay: while a
 * question is waiting for its answer the clock does not jump, and the connections can be cut like in real life. The database
 * itself keeps real time, so records with an expiry date live longer here than they would.
 */
export class Mongo implements Part {
  readonly name = 'mongo'
  readonly url: string
  /** Past the relay, for the simulator itself. */
  readonly direct: string
  private program: Program | undefined
  private readonly sockets = new Set<net.Socket>()
  private readonly relay: net.Server

  private constructor(world: World, port: number, relayPort: number) {
    this.url = `mongodb://127.0.0.1:${relayPort}/sim?directConnection=true&serverMonitoringMode=poll`
    this.direct = `mongodb://127.0.0.1:${port}/sim?directConnection=true`
    let waiting = 0
    const busy = world.clock.busy
    world.clock.busy = () => waiting > 0 || busy()
    this.relay = net.createServer((client) => {
      const server = net.connect(port, '127.0.0.1')
      const asked = new Set<number>()
      const over = () => {
        waiting -= asked.size
        asked.clear()
        client.destroy()
        server.destroy()
        this.sockets.delete(client)
      }
      this.sockets.add(client)
      client.on('data', messages((id) => void (asked.has(id) || (asked.add(id), waiting++))))
      server.on('data', messages((_id, answers) => void (asked.delete(answers) && waiting--)))
      client.pipe(server).pipe(client)
      for (const s of [client, server]) s.on('error', over).on('close', over)
    })
    this.relay.listen(relayPort, '127.0.0.1')
  }

  static async start(world: World): Promise<Mongo> {
    const [port, relayPort] = [await freePort(), await freePort()]
    const db = new Mongo(world, port, relayPort)
    const data = world.path('mongo')
    mkdirSync(data)
    const args = ['--dbpath', data, '--port', String(port), '--bind_ip', '127.0.0.1', '--replSet', 'sim', '--nounixsocket', '--quiet',
      '--wiredTigerCacheSizeGB', '0.25', '--setParameter', 'diagnosticDataCollectionEnabled=false', '--setParameter', 'ttlMonitorEnabled=false',
      // the locks of a program killed mid-transaction: a minute in real life, which here would be hours of simulated time
      '--setParameter', 'transactionLifetimeLimitSeconds=2']
    const config = { _id: 'sim', writeConcernMajorityJournalDefault: false, members: [{ _id: 0, host: `127.0.0.1:${port}` }] }
    let asked = false
    const ready = async () => {
      if (!asked) asked = (await command(port, { replSetInitiate: config, $db: 'admin' })).includes('\x01ok\0')
      return (await command(port, { hello: 1, $db: 'admin' })).includes('\x08isWritablePrimary\0\x01')
    }
    db.program = await world.run({ name: 'mongo', command: binary(), args, simulatedTime: false, ready }, { breakable: false })
    return world.add(db)
  }

  readonly troubles: Part['troubles'] = [
    {
      text: 'zerwane wszystkie połączenia',
      begin: () => {
        for (const s of this.sockets) s.destroy()
        return () => {}
      },
    },
  ]

  stop(): void {
    this.relay.close()
    for (const s of this.sockets) s.destroy()
    this.program?.kill()
  }
}

/** One command to the database without its driver; the answer as raw bytes. */
function command(port: number, doc: object): Promise<string> {
  const body = bson(doc)
  const head = Buffer.alloc(21)
  for (const [i, n] of [21 + body.length, 1, 0, 2013 /* OP_MSG */].entries()) head.writeInt32LE(n, i * 4)
  return new Promise((resolve, reject) => {
    const s = net.connect(port, '127.0.0.1', () => s.write(Buffer.concat([head, body])))
    let got = Buffer.alloc(0)
    s.on('error', reject).on('data', (d) => {
      got = Buffer.concat([got, d])
      if (got.length < 4 || got.length < got.readInt32LE(0)) return
      s.destroy()
      resolve(got.toString('latin1'))
    })
  })
}

/** Just enough of the format for the commands above. */
function bson(doc: object): Buffer {
  const int = (n: number) => (Buffer.from(new Int32Array([n]).buffer))
  const items = Object.entries(doc).map(([k, v]) => {
    const [type, data] = typeof v === 'number' ? [16, int(v)] : typeof v === 'boolean' ? [8, Buffer.from([Number(v)])]
      : typeof v === 'string' ? [2, Buffer.concat([int(Buffer.byteLength(v) + 1), Buffer.from(`${v}\0`)])] : [Array.isArray(v) ? 4 : 3, bson(v)]
    return Buffer.concat([Buffer.from([type as number]), Buffer.from(`${k}\0`), data as Buffer])
  })
  const body = Buffer.concat(items)
  return Buffer.concat([int(body.length + 5), body, Buffer.from([0])])
}

/** Splits a stream into MongoDB messages: length, request id and "in answer to", 4 bytes each. */
function messages(seen: (id: number, answers: number) => void): (chunk: Buffer) => void {
  let head = Buffer.alloc(0)
  let left = 0
  return (chunk) => {
    for (let at = 0; at < chunk.length; ) {
      if (left) {
        const n = Math.min(left, chunk.length - at)
        left -= n
        at += n
        continue
      }
      const n = Math.min(12 - head.length, chunk.length - at)
      head = Buffer.concat([head, chunk.subarray(at, at + n)])
      at += n
      if (head.length < 12) return
      left = head.readInt32LE(0) - 12
      seen(head.readInt32LE(4), head.readInt32LE(8))
      head = Buffer.alloc(0)
    }
  }
}
