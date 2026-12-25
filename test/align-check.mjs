/**
 * Synthetic check for lib/align.js: build a textured image, make a copy that
 * is scaled by 1.02 and shifted by (-3, 2), and see whether the estimator
 * recovers the transform. No Photoshop, no network.
 */
import { deflateSync } from 'node:zlib'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { estimateAlign, alignedRect } from '../lib/align.js'

const CRC_TABLE = new Uint32Array(256)
for (let n = 0; n < 256; n += 1) {
  let c = n
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  CRC_TABLE[n] = c >>> 0
}
function crc32(buffer) {
  let c = 0xffffffff
  for (const byte of buffer) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}
function chunk(type, data) {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body))
  return Buffer.concat([length, body, crc])
}
function writePng(path, width, height, rgb) {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = 2
  const stride = width * 3
  const raw = Buffer.alloc((stride + 1) * height)
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0
    rgb.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride)
  }
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ])
  writeFileSync(path, png)
}

const W = 400
const H = 300
let seed = 42
const rnd = () => {
  seed = (seed * 1664525 + 1013904223) % 4294967296
  return seed / 4294967296
}
// A fairly busy texture with large-scale structure and fine detail.
const reference = Buffer.alloc(W * H * 3)
for (let y = 0; y < H; y += 1) {
  for (let x = 0; x < W; x += 1) {
    const g = 128 + 60 * Math.sin(x / 11) * Math.cos(y / 17) + 40 * (rnd() - 0.5)
    const i = (y * W + x) * 3
    reference[i] = Math.max(0, Math.min(255, g + 25 * Math.sin(y / 7)))
    reference[i + 1] = Math.max(0, Math.min(255, g))
    reference[i + 2] = Math.max(0, Math.min(255, g - 25 * Math.sin(x / 5)))
  }
}
const trueS = 1.02
const trueTx = -3
const trueTy = 2
const generated = Buffer.alloc(W * H * 3)
for (let u = 0; u < W; u += 1) {
  for (let v = 0; v < H; v += 1) {
    const sx = Math.max(0, Math.min(W - 1, Math.round((u - trueTx) / trueS)))
    const sy = Math.max(0, Math.min(H - 1, Math.round((v - trueTy) / trueS)))
    const from = (sy * W + sx) * 3
    const to = (v * W + u) * 3
    generated[to] = reference[from]
    generated[to + 1] = reference[from + 1]
    generated[to + 2] = reference[from + 2]
  }
}

const dir = mkdtempSync(join(tmpdir(), 'dsh-align-'))
const refPath = join(dir, 'ref.png')
const genPath = join(dir, 'gen.png')
writePng(refPath, W, H, reference)
writePng(genPath, W, H, generated)

const started = Date.now()
const result = estimateAlign(refPath, genPath, W, H)
const elapsed = Date.now() - started
console.log('estimate:', JSON.stringify(result), `in ${elapsed}ms`)

let ok = result.ok === true
if (ok) {
  const sError = Math.abs(result.s - trueS)
  const txError = Math.abs(result.tx - trueTx)
  const tyError = Math.abs(result.ty - trueTy)
  console.log(`error: s=${sError.toFixed(4)} tx=${txError.toFixed(2)} ty=${tyError.toFixed(2)}`)
  ok = sError < 0.01 && txError < 3 && tyError < 3
}
const rect = alignedRect({ x: 100, y: 50, w: 400, h: 300 }, result.ok ? result : { s: 1, tx: 0, ty: 0 })
console.log('aligned rect:', JSON.stringify(rect))

// Negative: two unrelated images must not produce a confident transform.
const unrelated = Buffer.alloc(W * H * 3)
for (let i = 0; i < unrelated.length; i += 1) unrelated[i] = Math.floor(rnd() * 256)
const noisePath = join(dir, 'noise.png')
writePng(noisePath, W, H, unrelated)
const negative = estimateAlign(refPath, noisePath, W, H)
console.log('unrelated images:', JSON.stringify(negative))
if (negative.ok === true) ok = false

rmSync(dir, { recursive: true, force: true })
if (!ok) {
  console.error('ALIGN CHECK FAILED')
  process.exit(1)
}
console.log('align check passed')
