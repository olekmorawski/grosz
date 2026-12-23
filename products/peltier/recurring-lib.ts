import type { Case, World } from '../../src/index.ts'
import type { Peltier } from './world.ts'

/** A way to the API of this story alone: it can be broken here without touching anybody else, and by the world's network trouble. */
export function apiFor(c: Case, world: World, p: Peltier): { url: string; host: string } {
  const host = `${c.id}.peltier`
  world.gateway.route(host, async (q) => {
    const headers = Object.fromEntries(['content-type', 'authorization'].flatMap((h) => (q.headers[h] ? [[h, String(q.headers[h])]] : [])))
    const r = await fetch(`${p.api}${q.path}`, { method: q.method, headers, ...(q.body ? { body: q.body } : {}) })
    return { status: r.status, body: await r.text() }
  }, { patient: true })
  return { url: world.gateway.url(host), host }
}

/** The next matching request does its work and its answer is lost. */
export function loseOnce(world: World, host: string, writes: boolean, then?: () => void): () => void {
  const forget: () => void = world.gateway.break({ host: (h) => h === host, how: 'lose', p: 1, writes, random: () => 0, onHit: () => (forget(), then?.()) })
  return forget
}
