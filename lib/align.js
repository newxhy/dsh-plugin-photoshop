/**
 * dsh-plugin-photoshop — estimate how a generated image drifted from its reference.
 *
 * An image model redraws the content slightly rescaled and shifted (1-2% is
 * normal, and it is enough to leave a visible rim when the result is pasted
 * back with a feathered edge). This module finds that drift: it downsamples
 * both images, matches bright-textured patches by normalised cross-correlation,
 * and fits a similarity transform with RANSAC.
 *
 * The fit is `generated = s * reference + (tx, ty)`, in the pixel coordinates
 * of the `width` x `height` reference the caller passes. `lib/index.js` turns
 * that into the rectangle to place into: x - tx/s, y - ty/s, w/s, h/s.
 *
 * Ported from ps-sensenova-bridge v0.15.0 (`estimateAlign` / `imageGrayFrom`),
 * which used a browser canvas for the resampling. This version decodes PNGs
 * through `lib/png.js` and averages pixels itself — the same algorithm, no
 * canvas, no dependencies.
 */

import { readPngPixels } from './png.js'

/** The widest working image the matcher searches — the bridge's number. */
const MAX_WORKING_WIDTH = 223
/** Patch side, in working pixels. */
const PATCH = 24
/** Half the patch side: a patch is centred on a sample point. */
const HALF = 12
/** Spacing between sample points. */
const STEP = 16
/** How far a patch may move when searched in the generated image. */
const SEARCH = 6
/** A patch is skipped when its variance is below this (flat areas correlate with anything). */
const MIN_VARIANCE = 36
/** Only matches at least this correlated take part in the RANSAC. */
const MIN_CORRELATION = 0.93
/** A match agrees with a candidate transform when it is within this many pixels. */
const INLIER_TOLERANCE = 1.2

/**
 * Convert one decoded PNG to a small grayscale image by area averaging.
 * Averaging (rather than sampling one pixel per destination) matters: nearest
 * neighbour aliases exactly the high-frequency texture the patch matcher looks
 * for.
 * @param decoded - `{width, height, channels, pixels}` from readPngPixels.
 * @param targetWidth - output width.
 * @param targetHeight - output height.
 * @returns {Float32Array} row-major luminance, 0-255.
 */
function toGrayscale(decoded, targetWidth, targetHeight) {
  const { width, height, channels, pixels } = decoded
  const gray = new Float32Array(targetWidth * targetHeight)
  for (let ty = 0; ty < targetHeight; ty += 1) {
    const y0 = Math.floor((ty * height) / targetHeight)
    const y1 = Math.max(y0 + 1, Math.floor(((ty + 1) * height) / targetHeight))
    for (let tx = 0; tx < targetWidth; tx += 1) {
      const x0 = Math.floor((tx * width) / targetWidth)
      const x1 = Math.max(x0 + 1, Math.floor(((tx + 1) * width) / targetWidth))
      let sum = 0
      let count = 0
      for (let y = y0; y < y1 && y < height; y += 1) {
        for (let x = x0; x < x1 && x < width; x += 1) {
          const i = (y * width + x) * channels
          let luminance
          if (channels >= 3) luminance = 0.299 * pixels[i] + 0.587 * pixels[i + 1] + 0.114 * pixels[i + 2]
          else luminance = pixels[i]
          sum += luminance
          count += 1
        }
      }
      gray[ty * targetWidth + tx] = count === 0 ? 0 : sum / count
    }
  }
  return gray
}

/**
 * Estimate the similarity transform between a reference image and the image
 * the model generated from it.
 *
 * @param referencePath - PNG of the reference region (what was sent to the model).
 * @param generatedPath - PNG the model returned.
 * @param width - reference width in document pixels (the `tx`/`ty` unit).
 * @param height - reference height in document pixels.
 * @returns {{ok: true, s: number, tx: number, ty: number, inliers: number, matches: number}
 *   | {ok: false, reason: string}} the transform, or why there is none.
 */
export function estimateAlign(referencePath, generatedPath, width, height) {
  if (!(width >= 80 && height >= 60)) {
    return { ok: false, reason: `the region is too small to align (${Math.round(width)}x${Math.round(height)})` }
  }
  const reference = readPngPixels(referencePath)
  if (reference === undefined) return { ok: false, reason: 'the reference is not a readable PNG' }
  const generated = readPngPixels(generatedPath)
  if (generated === undefined) return { ok: false, reason: 'the generated image is not a readable PNG' }

  let workWidth = Math.min(MAX_WORKING_WIDTH, width)
  if (workWidth < 80) return { ok: false, reason: 'the region is too small to align' }
  let workHeight = Math.round((workWidth * height) / width)
  if (workHeight > 360) {
    workWidth = Math.max(80, Math.round((workWidth * 360) / workHeight))
    workHeight = 360
  }
  if (workHeight < 60) return { ok: false, reason: 'the region is too small to align' }

  const referenceGray = toGrayscale(reference, workWidth, workHeight)
  const generatedGray = toGrayscale(generated, workWidth, workHeight)

  // 1. Match patches: where did each reference patch go in the generated image?
  const patch = new Float32Array(PATCH * PATCH)
  const matches = []
  for (let centerY = HALF; centerY + HALF <= workHeight; centerY += STEP) {
    for (let centerX = HALF; centerX + HALF <= workWidth; centerX += STEP) {
      let sum = 0
      let sumSquares = 0
      let k = 0
      for (let py = -HALF; py < HALF; py += 1) {
        const base = (centerY + py) * workWidth + centerX - HALF
        for (let px = 0; px < PATCH; px += 1) {
          const value = referenceGray[base + px]
          patch[k] = value
          k += 1
          sum += value
          sumSquares += value * value
        }
      }
      const referenceVariance = sumSquares - (sum * sum) / (PATCH * PATCH)
      if (referenceVariance < MIN_VARIANCE * PATCH * PATCH) continue

      let best = -2
      let bestDx = 0
      let bestDy = 0
      for (let dy = -SEARCH; dy <= SEARCH; dy += 1) {
        const y0 = centerY + dy - HALF
        if (y0 < 0 || y0 + PATCH > workHeight) continue
        for (let dx = -SEARCH; dx <= SEARCH; dx += 1) {
          const x0 = centerX + dx - HALF
          if (x0 < 0 || x0 + PATCH > workWidth) continue
          let generatedSum = 0
          let generatedSquares = 0
          let cross = 0
          let cursor = 0
          for (let yy = 0; yy < PATCH; yy += 1) {
            const offset = (y0 + yy) * workWidth + x0
            for (let xx = 0; xx < PATCH; xx += 1) {
              const q = generatedGray[offset + xx]
              generatedSum += q
              generatedSquares += q * q
              cross += q * patch[cursor]
              cursor += 1
            }
          }
          const generatedVariance = generatedSquares - (generatedSum * generatedSum) / (PATCH * PATCH)
          if (generatedVariance <= 1e-6) continue
          const correlation = (cross - (generatedSum * sum) / (PATCH * PATCH))
            / Math.sqrt(referenceVariance * generatedVariance)
          if (correlation > best) {
            best = correlation
            bestDx = dx
            bestDy = dy
          }
        }
      }
      if (best > MIN_CORRELATION) matches.push([centerX, centerY, bestDx, bestDy])
    }
  }
  if (matches.length < 10) {
    return { ok: false, reason: `too few matching patches (${matches.length}); the image changed too much to align` }
  }

  // 2. RANSAC over pairs of matches: generated = s * reference + (tx, ty).
  let seed = 1234567
  const random = () => {
    seed = (seed * 1664525 + 1013904223) % 4294967296
    return seed / 4294967296
  }
  let bestS = 1
  let bestTx = 0
  let bestTy = 0
  let bestCount = 0
  const iterations = Math.min(3000, matches.length * matches.length * 3)
  for (let iteration = 0; iteration < iterations; iteration += 1) {
    const first = matches[Math.floor(random() * matches.length)]
    const second = matches[Math.floor(random() * matches.length)]
    if (first === second) continue
    const vx = first[0] - second[0]
    const vy = first[1] - second[1]
    const distanceSquared = vx * vx + vy * vy
    if (distanceSquared < 64) continue
    const s = ((first[0] + first[2] - second[0] - second[2]) * vx
      + (first[1] + first[3] - second[1] - second[3]) * vy) / distanceSquared
    if (!(s > 0.95 && s < 1.05)) continue
    const tx = first[0] + first[2] - s * first[0]
    const ty = first[1] + first[3] - s * first[1]
    let count = 0
    for (const match of matches) {
      if (Math.abs(s * match[0] + tx - match[0] - match[2]) <= INLIER_TOLERANCE
        && Math.abs(s * match[1] + ty - match[1] - match[3]) <= INLIER_TOLERANCE) count += 1
    }
    if (count > bestCount) {
      bestCount = count
      bestS = s
      bestTx = tx
      bestTy = ty
    }
  }
  if (bestCount < 10) return { ok: false, reason: 'no consistent transform found' }

  // 3. Refit on the inliers, three rounds of least squares.
  let inliers = []
  let fittedS = bestS
  let fittedTx = bestTx
  let fittedTy = bestTy
  for (let round = 0; round < 3; round += 1) {
    inliers = matches.filter((match) => Math.abs(fittedS * match[0] + fittedTx - match[0] - match[2]) <= 1.3
      && Math.abs(fittedS * match[1] + fittedTy - match[1] - match[3]) <= 1.3)
    if (inliers.length < 8) return { ok: false, reason: 'too few consistent patches' }
    let meanX = 0
    let meanY = 0
    let meanU = 0
    let meanV = 0
    for (const match of inliers) {
      meanX += match[0]
      meanY += match[1]
      meanU += match[0] + match[2]
      meanV += match[1] + match[3]
    }
    meanX /= inliers.length
    meanY /= inliers.length
    meanU /= inliers.length
    meanV /= inliers.length
    let numerator = 0
    let denominator = 0
    for (const match of inliers) {
      const rx = match[0] - meanX
      const ry = match[1] - meanY
      const ru = match[0] + match[2] - meanU
      const rv = match[1] + match[3] - meanV
      numerator += rx * ru + ry * rv
      denominator += rx * rx + ry * ry
    }
    if (denominator < 1) return { ok: false, reason: 'degenerate match geometry' }
    fittedS = numerator / denominator
    fittedTx = meanU - fittedS * meanX
    fittedTy = meanV - fittedS * meanY
  }

  // 4. Scale the translation from working pixels to the reference's pixels,
  // and reject a fit that would move the image implausibly far.
  const tx = fittedTx * (width / workWidth)
  const ty = fittedTy * (height / workHeight)
  if (Math.abs(1 - fittedS) > 0.06 || Math.abs(tx) > width * 0.08 || Math.abs(ty) > height * 0.08) {
    return { ok: false, reason: 'the estimated shift is too large to trust' }
  }
  return { ok: true, s: fittedS, tx, ty, inliers: inliers.length, matches: matches.length }
}

/**
 * Turn a fitted transform into the rectangle the generated image should be
 * placed into. The generated image lands where `s * reference + t` says, so the
 * rectangle is divided by `s` and shunted back by `t`.
 *
 * @param {{x: number, y: number, w: number, h: number}} rect - the original region.
 * @param {{s: number, tx: number, ty: number}} align - from estimateAlign.
 * @returns {{x: number, y: number, w: number, h: number}} the aligned rectangle.
 */
export function alignedRect(rect, align) {
  return {
    x: rect.x - align.tx / align.s,
    y: rect.y - align.ty / align.s,
    w: rect.w / align.s,
    h: rect.h / align.s,
  }
}
