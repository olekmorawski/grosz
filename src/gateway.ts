import http from 'node:http'
import net from 'node:net'
import type { Clock } from './clock.ts'

export interface GatewayRequest {
  /** Name of the upstream: a real host (`app.across.to`) or a short name (`base.rpc`). */
  host: string
  method: string
  /** Path with the query string. */
  path: string
  headers: http.IncomingHttpHeaders
  body: string
  json<T = any>(): T
}
export interface Reply {
  status?: number
  headers?: Record<string, string>
  body: string | object
}
/** Answers a request itself, or names the base URL that should. */
export type Handler = (req: GatewayRequest) => Promise<Reply | string> | Reply | string

/**
 * What a broken network does to a request:
 * - `refuse`: it never arrives;  `error`: the server answers 503;  `garbage`: the answer is not what was asked for;
 * - `slow`: it arrives late;  `lose`: it ARRIVES AND WORKS, but the caller never hears back (the classic double payment).
 */
export type Breakage = 'refuse' | 'error' | 'garbage' | 'slow' | 'lose'
export interface Rule {
  host: (host: string) => boolean
  /** Only requests that move money: the moments right after them are where payments get doubled or forgotten. */
  writes?: boolean
  how: Breakage
  /** Share of matching requests that break. */
  p: number
  random: () => number
  /** Runs once the request has done its work, before the caller could learn about it. */
  onHit?: () => void
}
const WRITE = /sendRawTransaction|sendTransaction|sendBundle|broadcast/i
/** The last one is how Bitcoin explorers take a transaction. */
const movesMoney = (method: string | undefined, path: string, body: string) => WRITE.test(path) || WRITE.test(body) || (method === 'POST' && /\/tx$/.test(path))

/**
 * Everything the product says to the outside passes here: chain nodes (`url('base.rpc')`) and web APIs, reached as a plain
 * HTTP proxy with their real host names. Nothing gets out: an address nobody simulates is refused and reported.
 */
export class Gateway {
  readonly unknown = new Map<string, number>()
  inFlight = 0
  requests = 0
  private readonly upstreams = new Map<string, Handler | string>()
  private readonly patient = new Set<string>()
  /** Where WebSockets of a host go, and those open now. */
  private readonly sockets = new Map<string, string>()
  private readonly lines = new Set<{ host: string; cut: () => void }>()
  private readonly rules = new Set<Rule>()
  private readonly agent = new http.Agent({ keepAlive: true, maxSockets: 64 })
  private readonly server: http.Server
  private readonly clock: Clock
  private port = 0

  constructor(clock: Clock) {
    this.clock = clock
    this.server = http.createServer((req, res) => void this.handle(req, res))
    this.server.on('connect', (req, socket) => {
      this.miss(String(req.url).replace(/:\d+$/, ''))
      socket.end('HTTP/1.1 502 Not simulated\r\n\r\n')
    })
    this.server.on('upgrade', (req, socket, head) => this.tunnel(req, socket as net.Socket, head))
    this.server.on('clientError', (_e, socket) => socket.destroy())
  }

  async start(): Promise<void> {
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r))
    this.port = (this.server.address() as { port: number }).port
  }

  stop(): void {
    this.agent.destroy()
    for (const l of this.lines) l.cut()
    this.server.closeAllConnections()
    this.server.close()
  }

  /**
   * `to`: a base URL to forward to, or a function that answers. `patient`: its answer may take minutes of simulated time
   * (the product's own API waiting for a block), so time does not stand still for it.
   */
  route(host: string, to: Handler | string, options: { patient?: boolean } = {}): void {
    this.upstreams.set(host, to)
    if (options.patient) this.patient.add(host)
  }

  /** Lets WebSockets of `host` through to a base URL. */
  routeSockets(host: string, to: string): void {
    this.sockets.set(host, to)
  }

  hosts(): string[] {
    return [...this.upstreams.keys()]
  }

  /** The address to give the product for `host`. */
  url(host: string): string {
    return `http://127.0.0.1:${this.port}/~${host}`
  }

  /** Sends the product's plain-HTTP calls here under their real host names; HTTPS ones are refused and reported. */
  proxyEnv(): Record<string, string> {
    const proxy = `http://127.0.0.1:${this.port}`
    const local = '127.0.0.1,localhost'
    return { HTTP_PROXY: proxy, http_proxy: proxy, HTTPS_PROXY: proxy, https_proxy: proxy, NO_PROXY: local, no_proxy: local }
  }

  /** Breaks matching requests until the returned function is called. */
  break(rule: Rule): () => void {
    this.rules.add(rule)
    if (!rule.writes && rule.how !== 'slow') for (const l of this.lines) if (rule.host(l.host)) l.cut()
    return () => this.rules.delete(rule)
  }

  /** A WebSocket to an upstream given as a base URL. An outage of that host cuts the line; subscriptions do not hold up time. */
  private tunnel(req: http.IncomingMessage, client: net.Socket, head: Buffer): void {
    const { host, path } = target(req)
    const to = this.sockets.get(host)
    client.on('error', () => client.destroy())
    if (!to) return (this.miss(host), void client.destroy())
    const down = () => [...this.rules].some((r) => r.host(host) && !r.writes && r.how !== 'slow' && r.random() < r.p)
    if (down()) return void client.destroy()
    const u = new URL(to)
    const server = net.connect(Number(u.port), u.hostname, () => {
      const headers = req.rawHeaders.map((h, i) => (i % 2 ? `${h}\r\n` : `${h}: `)).join('')
      server.write(`${req.method} ${path} HTTP/1.1\r\n${headers}\r\n`)
      server.write(head)
      client.pipe(server).pipe(client)
    })
    const line = { host, cut: () => (client.destroy(), server.destroy()) }
    this.lines.add(line)
    for (const s of [client, server]) s.on('error', line.cut).on('close', () => (line.cut(), this.lines.delete(line)))
  }

  private miss(host: string): void {
    this.unknown.set(host, (this.unknown.get(host) ?? 0) + 1)
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c as Buffer)
    const body = Buffer.concat(chunks).toString('utf8')
    const { host, path } = target(req)
    const upstream = this.upstreams.get(host)
    if (upstream === undefined) {
      this.miss(host)
      return void res.writeHead(502).end(`grosz: ${host} is not simulated`)
    }
    const rule = [...this.rules].find(
      (r) => r.host(host) && (!r.writes || movesMoney(req.method, path, body)) && r.random() < r.p,
    )
    this.requests++
    if (rule?.how === 'refuse') return void req.socket.destroy()
    if (rule?.how === 'error') return void res.writeHead(503).end('service unavailable')
    if (rule?.how === 'garbage') return void res.writeHead(200, { 'content-type': 'text/html' }).end('<html>Just a moment...</html>')
    if (rule?.how === 'slow') await this.clock.sleep(5_000 + rule.random() * 40_000)
    const counts = this.patient.has(host) ? 0 : 1
    this.inFlight += counts
    try {
      const said = typeof upstream === 'string' ? upstream : await upstream({ host, method: req.method ?? 'GET', path, headers: req.headers, body, json: () => JSON.parse(body) })
      const reply = typeof said === 'string' ? await this.forward(said, req, path, body) : said
      if (rule?.how === 'lose') {
        rule.onHit?.()
        return void req.socket.destroy()
      }
      const text = typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body, bigints)
      res.writeHead(reply.status ?? 200, { 'content-type': 'application/json', ...reply.headers }).end(text)
    } catch (e) {
      res.writeHead(502).end(`grosz: ${host}: ${(e as Error).message}`)
    } finally {
      this.inFlight -= counts
    }
  }

  private forward(base: string, req: http.IncomingMessage, path: string, body: string): Promise<Reply> {
    const u = new URL(base)
    const headers = { 'content-type': req.headers['content-type'] ?? 'application/json', 'content-length': Buffer.byteLength(body) }
    return new Promise((resolve, reject) => {
      const out = http.request(
        { host: u.hostname, port: u.port, path: u.pathname.replace(/\/$/, '') + path, method: req.method, headers, agent: this.agent },
        (r) => {
          const parts: Buffer[] = []
          r.on('data', (c) => parts.push(c))
          r.on('end', () =>
            resolve({ status: r.statusCode, headers: { 'content-type': r.headers['content-type'] ?? 'application/json' }, body: Buffer.concat(parts).toString('utf8') }),
          )
          r.on('error', reject)
        },
      )
      out.on('error', reject)
      out.end(body)
    })
  }
}

const bigints = (_k: string, v: unknown) => (typeof v === 'bigint' ? v.toString() : v)

/** `/~name/path` (our own URL) or `http://host/path` (proxied). */
function target(req: http.IncomingMessage): { host: string; path: string } {
  const url = req.url ?? '/'
  const own = /^\/~([^/?]+)(.*)$/.exec(url)
  if (own) return { host: own[1], path: own[2].startsWith('/') ? own[2] : `/${own[2]}` }
  if (/^http:\/\//.test(url)) {
    const u = new URL(url)
    return { host: u.host, path: u.pathname + u.search }
  }
  return { host: req.headers.host ?? '?', path: url }
}
