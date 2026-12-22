import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { freePort } from '../net.ts'
import { cacheDir } from '../paths.ts'
import type { Program } from '../processes.ts'
import type { Part, World } from '../world.ts'

function tool(name: string): string {
  const dirs = [process.env.GROSZ_PG_BIN, '/opt/homebrew/bin', '/usr/local/bin', ...(process.env.PATH ?? '').split(':'),
    ...[18, 17, 16, 15].map((v) => `/usr/lib/postgresql/${v}/bin`)]
  const hit = dirs.map((d) => d && join(d, name)).find((p) => p && existsSync(p))
  if (!hit) throw new Error(`${name} not found: install PostgreSQL or set GROSZ_PG_BIN`)
  return hit
}

/** A throwaway PostgreSQL on the simulated clock. It is copied from a ready-made empty one, so it starts at once. */
export class Postgres implements Part {
  readonly name = 'postgres'
  readonly url: string
  private program: Program | undefined

  private constructor(port: number) {
    this.url = `postgres://sim@127.0.0.1:${port}/sim`
  }

  static async start(world: World): Promise<Postgres> {
    const template = join(cacheDir, 'postgres')
    if (!existsSync(template)) {
      const fresh = `${template}.${process.pid}`
      mkdirSync(cacheDir, { recursive: true })
      execFileSync(tool('initdb'), ['-D', fresh, '-U', 'sim', '--auth=trust', '--no-sync', '-E', 'UTF8', '--locale=C'], { stdio: 'ignore' })
      try {
        renameSync(fresh, template)
      } catch {
        rmSync(fresh, { recursive: true }) // another world was faster
      }
    }
    const data = world.path('postgres')
    cpSync(template, data, { recursive: true, mode: 2 /* copy on write where the disk can */ })
    const port = await freePort()
    const db = new Postgres(port)
    const args = ['-D', data, '-p', String(port), '-c', 'listen_addresses=127.0.0.1', '-c', 'unix_socket_directories=', '-c', 'fsync=off',
      '-c', 'full_page_writes=off', '-c', 'synchronous_commit=off', '-c', 'max_connections=200', '-c', 'shared_buffers=32MB', '-c', 'autovacuum=off']
    db.program = await world.run({ name: 'postgres', command: tool('postgres'), args, stopSignal: 'SIGQUIT' /* as sudden, but it gives its shared memory back */, ready: async () => db.query('select 1', 'postgres') === '1' }, { breakable: false })
    db.query('create database sim', 'postgres')
    return world.add(db)
  }

  /** Runs one statement and returns psql's unaligned text; for set-up, checks and debugging. */
  query(sql: string, database = 'sim'): string {
    return execFileSync(tool('psql'), ['-X', '-v', 'ON_ERROR_STOP=1', '-tA', '-d', this.url.replace(/sim$/, database), '-c', sql], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  }

  readonly troubles: Part['troubles'] = [
    {
      text: 'zerwane wszystkie połączenia',
      begin: () => {
        this.query("select pg_terminate_backend(pid) from pg_stat_activity where datname = 'sim' and pid <> pg_backend_pid()")
        return () => {}
      },
    },
  ]

  stop(): void {
    this.program?.kill()
  }
}
