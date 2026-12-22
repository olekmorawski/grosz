import { createHash } from 'node:crypto'

/** Seeded random numbers: the same seed always gives the same plan. `fork` makes streams that do not disturb each other. */
export class Rng {
  private s: Uint32Array
  readonly seed: string
  constructor(seed: string) {
    this.seed = seed
    const h = createHash('sha256').update(seed).digest()
    this.s = new Uint32Array([h.readUInt32LE(0), h.readUInt32LE(4), h.readUInt32LE(8), 1])
    for (let i = 0; i < 12; i++) this.next()
  }
  /** sfc32, in [0, 1). */
  next(): number {
    const s = this.s
    const t = (s[0] + s[1] + s[3]) >>> 0
    s[3] = s[3] + 1
    s[0] = s[1] ^ (s[1] >>> 9)
    s[1] = s[2] + (s[2] << 3)
    s[2] = ((s[2] << 21) | (s[2] >>> 11)) + t
    return t / 2 ** 32
  }
  fork(label: string): Rng {
    return new Rng(`${this.seed}/${label}`)
  }
  chance(p: number): boolean {
    return this.next() < p
  }
  /** Inclusive on both ends. */
  int(min: number, max: number): number {
    return min + Math.floor(this.next() * (max - min + 1))
  }
  /** Spread over orders of magnitude, so small and large amounts are equally likely. Inclusive. */
  amount(min: number, max: number): number {
    return Math.min(max, Math.max(min, Math.round(Math.exp(Math.log(min) + this.next() * (Math.log(max) - Math.log(min))))))
  }
  pick<T>(xs: readonly T[]): T {
    if (xs.length === 0) throw new Error('pick from an empty list')
    return xs[this.int(0, xs.length - 1)]
  }
  weighted<T>(xs: readonly (readonly [weight: number, value: T])[]): T {
    let left = this.next() * xs.reduce((n, [w]) => n + w, 0)
    for (const [w, v] of xs) if ((left -= w) < 0) return v
    return xs[xs.length - 1][1]
  }
  /** 0x-prefixed bytes, e.g. a private key. */
  hex(bytes: number): `0x${string}` {
    return `0x${createHash('shake256', { outputLength: bytes }).update(`${this.seed}#${this.next()}`).digest('hex')}`
  }
}
