// Tron's wire formats: base58check addresses and the protobuf transaction (raw_data, txID = sha256(raw), r‖s‖v over the txID).
import { type Address, type Hex, bytesToHex, concat, getAddress, hexToBytes, recoverAddress, sha256 } from 'viem'

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
const check = (b: Uint8Array): Uint8Array => sha256(sha256(b, 'bytes'), 'bytes').subarray(0, 4)

export function toTron(a: Address): string {
  const body = hexToBytes(concat(['0x41', a]))
  let n = BigInt(bytesToHex(concat([body, check(body)])))
  let s = ''
  for (; n; n /= 58n) s = B58[Number(n % 58n)] + s
  return s
}

/** `T…` or `41…` hex → the 20-byte body. */
export function fromTron(t: string): Address {
  if (/^41[0-9a-fA-F]{40}$/.test(t)) return getAddress(`0x${t.slice(2)}`)
  let n = 0n
  for (const c of t) {
    const i = B58.indexOf(c)
    if (i < 0) throw new Error(`not a Tron address: ${t}`)
    n = n * 58n + BigInt(i)
  }
  const b = hexToBytes(`0x${n.toString(16).padStart(50, '0')}`)
  if (b.length !== 25 || b[0] !== 0x41 || bytesToHex(check(b.subarray(0, 21))) !== bytesToHex(b.subarray(21))) throw new Error(`not a Tron address: ${t}`)
  return getAddress(bytesToHex(b.subarray(1, 21)))
}

export const hex41 = (a: Address): string => `41${a.slice(2).toLowerCase()}`

// ── protobuf ─────────────────────────────────────────────────────────────────

function varint(v: bigint, out: number[]): void {
  for (; v >= 0x80n; v >>= 7n) out.push(Number(v & 0x7fn) | 0x80)
  out.push(Number(v))
}
type Field = [number, bigint | Uint8Array]
/** Fields in ascending order; zero and empty are omitted, as java-tron serialises them. */
function write(fields: Field[]): Uint8Array {
  const out: number[] = []
  for (const [n, v] of fields) {
    if (typeof v === 'bigint') {
      if (!v) continue
      varint(BigInt(n << 3), out)
      varint(v, out)
    } else {
      if (!v.length) continue
      varint(BigInt((n << 3) | 2), out)
      varint(BigInt(v.length), out)
      for (const x of v) out.push(x)
    }
  }
  return Uint8Array.from(out)
}
function read(b: Uint8Array): Map<number, (bigint | Uint8Array)[]> {
  const out = new Map<number, (bigint | Uint8Array)[]>()
  let i = 0
  const next = () => {
    let v = 0n
    for (let s = 0n; ; s += 7n) {
      if (i >= b.length) throw new Error('truncated protobuf')
      const x = b[i++]
      v |= BigInt(x & 0x7f) << s
      if (!(x & 0x80)) return v
    }
  }
  while (i < b.length) {
    const key = Number(next())
    let v: bigint | Uint8Array
    if ((key & 7) === 0) v = next()
    else if ((key & 7) === 2) {
      const len = Number(next())
      if (i + len > b.length) throw new Error('truncated protobuf')
      v = b.subarray(i, (i += len))
    } else throw new Error('unknown protobuf wire type')
    out.set(key >> 3, [...(out.get(key >> 3) ?? []), v])
  }
  return out
}

const TRANSFER = 1
const TRIGGER = 31

export interface TronTx {
  /** Bare hex, no 0x. */
  id: string
  type: 'TransferContract' | 'TriggerSmartContract' | 'CreateSmartContract'
  owner: Address
  /** Receiver of TRX, or the contract called; undefined = a deployment (only the simulator itself deploys). */
  to?: Address
  value: bigint
  data: Hex
  feeLimit: bigint
  expiration: number
  timestamp: number
  refBytes: Hex
  refHash: Hex
  /** Bytes on the wire: what bandwidth is paid for. */
  size: number
}
export interface NewTx {
  owner: Address
  to: Address
  /** With data (or `call`) a contract call, without a plain TRX transfer. */
  data?: Hex
  value?: bigint
  feeLimit?: bigint
  /** The reference block: its number and id. */
  ref: { number: number; id: Hex }
  now: number
  expiration: number
}

export function encodeRaw(t: NewTx): Uint8Array {
  const call = t.data !== undefined
  const owner: Field = [1, hexToBytes(concat(['0x41', t.owner]))]
  const to: Field = [2, hexToBytes(concat(['0x41', t.to]))]
  const value = write(call ? [owner, to, [3, t.value ?? 0n], [4, hexToBytes(t.data!)]] : [owner, to, [3, t.value ?? 0n]])
  const name = call ? 'TriggerSmartContract' : 'TransferContract'
  const any = write([[1, new TextEncoder().encode(`type.googleapis.com/protocol.${name}`)], [2, value]])
  const num = new Uint8Array(8)
  new DataView(num.buffer).setBigUint64(0, BigInt(t.ref.number))
  return write([
    [1, num.subarray(6)], [4, hexToBytes(t.ref.id).subarray(8, 16)], [8, BigInt(t.expiration)],
    [11, write([[1, BigInt(call ? TRIGGER : TRANSFER)], [2, any]])], [14, BigInt(t.now)], [18, t.feeLimit ?? 0n],
  ])
}

export const txid = (raw: Uint8Array): string => sha256(raw).slice(2)
/** `Transaction { 1: raw_data, 2: signature }`, the bytes `broadcasthex` takes. */
export const encodeSigned = (raw: Uint8Array, signature: Hex): Hex => bytesToHex(write([[1, raw], [2, hexToBytes(signature)]]))

/** Throws on anything that is not a signed one-contract transaction of a kind simulated here. */
export async function decodeSigned(hex: string): Promise<{ tx: TronTx; signedBy: Address | undefined }> {
  const whole = hexToBytes(`0x${hex.replace(/^0x/, '')}`)
  const outer = read(whole)
  const raw = outer.get(1)![0] as Uint8Array
  const sigs = (outer.get(2) ?? []) as Uint8Array[]
  const r = read(raw)
  const num = (m: Map<number, (bigint | Uint8Array)[]>, n: number): bigint => (m.get(n)?.[0] as bigint) ?? 0n
  const bytes = (m: Map<number, (bigint | Uint8Array)[]>, n: number): Uint8Array => (m.get(n)?.[0] as Uint8Array) ?? new Uint8Array()
  const address = (b: Uint8Array): Address => {
    if (b.length !== 21 || b[0] !== 0x41) throw new Error('bad address in transaction')
    return getAddress(bytesToHex(b.subarray(1)))
  }
  if (r.get(11)?.length !== 1) throw new Error('exactly one contract per transaction')
  const c = read(bytes(r, 11))
  const kind = Number(num(c, 1))
  if (kind !== TRANSFER && kind !== TRIGGER) throw new Error(`contract type ${kind} is not simulated`)
  const v = read(bytes(read(bytes(c, 2)), 2))
  const id = txid(raw)
  const tx: TronTx = {
    id,
    type: kind === TRANSFER ? 'TransferContract' : 'TriggerSmartContract',
    owner: address(bytes(v, 1)),
    to: address(bytes(v, 2)),
    value: num(v, 3),
    data: kind === TRIGGER ? bytesToHex(bytes(v, 4)) : '0x',
    feeLimit: num(r, 18),
    expiration: Number(num(r, 8)),
    timestamp: Number(num(r, 14)),
    refBytes: bytesToHex(bytes(r, 1)),
    refHash: bytesToHex(bytes(r, 4)),
    size: whole.length + 64,
  }
  let signedBy: Address | undefined
  if (sigs.length === 1 && sigs[0].length === 65) signedBy = await recoverAddress({ hash: `0x${id}`, signature: bytesToHex(sigs[0]) }).catch(() => undefined)
  return { tx, signedBy }
}
