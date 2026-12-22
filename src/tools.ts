import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { cacheDir } from './paths.ts'

/** Anvil: an EVM chain in memory (about 60 MB, one download, no chain data). Older ones lack EIP-2935 on local blocks. */
const FOUNDRY = 'v1.8.6'
const SHA256: Record<string, string> = {
  darwin_arm64: 'd6bc05ee937b4308bded496068728c8ba140abe49dd7527f37e025bc335b91ec',
  linux_amd64: '58850106984038f3a7200f38a4182c8cb423d3a4f4c7848eacbc2453e6bc35fc',
}

export function anvilBinary(): string {
  if (process.env.GROSZ_ANVIL) return process.env.GROSZ_ANVIL
  const bin = join(cacheDir, 'tools', `anvil-${FOUNDRY}`)
  if (existsSync(bin)) return bin
  const target = `${process.platform === 'darwin' ? 'darwin' : 'linux'}_${process.arch === 'arm64' ? 'arm64' : 'amd64'}`
  const want = SHA256[target]
  if (!want) throw new Error(`no pinned anvil for ${target}: set GROSZ_ANVIL to one that is ${FOUNDRY} or newer`)
  mkdirSync(join(cacheDir, 'tools'), { recursive: true })
  const dir = mkdtempSync(join(cacheDir, 'tools', 'get-'))
  try {
    const tar = join(dir, 'foundry.tar.gz')
    const url = `https://github.com/foundry-rs/foundry/releases/download/${FOUNDRY}/foundry_${FOUNDRY}_${target}.tar.gz`
    execFileSync('curl', ['-fsSL', '-o', tar, url])
    const got = createHash('sha256').update(readFileSync(tar)).digest('hex')
    if (got !== want) throw new Error(`anvil ${FOUNDRY}: checksum ${got}, expected ${want}`)
    execFileSync('tar', ['-xzf', tar, '-C', dir, 'anvil'])
    renameSync(join(dir, 'anvil'), bin)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  return bin
}

/** Runs slow, once-per-input work: skipped while `key` stays the same. */
export async function once(name: string, key: string, work: () => Promise<void> | void): Promise<void> {
  const stamp = join(cacheDir, `${name}.stamp`)
  if (existsSync(stamp) && readFileSync(stamp, 'utf8') === key) return
  await work()
  mkdirSync(cacheDir, { recursive: true })
  writeFileSync(stamp, key)
}

/** One process at a time in `dir`; the others wait. A lock whose owner is gone does not count. */
export async function exclusive<T>(dir: string, work: () => Promise<T>): Promise<T> {
  mkdirSync(dir, { recursive: true })
  const lock = join(dir, 'lock')
  for (;;) {
    try {
      writeFileSync(lock, String(process.pid), { flag: 'wx' })
      break
    } catch (e) {
      if ((e as { code?: string }).code !== 'EEXIST') throw e
    }
    try {
      process.kill(Number(readFileSync(lock, 'utf8')) || process.pid, 0)
      await new Promise((r) => setTimeout(r, 300))
    } catch {
      rmSync(lock, { force: true })
    }
  }
  try {
    return await work()
  } finally {
    rmSync(lock, { force: true })
  }
}
