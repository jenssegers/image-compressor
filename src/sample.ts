import type sharp from 'sharp'

/** Decoded pixels, and the `raw` options that describe them to the `sharp()` constructor. */
export interface Pixels {
  data: Buffer
  info: NonNullable<NonNullable<Parameters<typeof sharp>[1]>['raw']>
}

/** Encoded size of `pixels` at `quality`, in the output format. */
export type EncodedSize = (pixels: Pixels, quality: number) => Promise<number>

/** Estimated encoded size of the whole image at `quality`. */
export type SizeEstimate = (quality: number) => Promise<number>

// The sample is a grid of 64 px tiles covering about 1/32 of the image, between 32 and 256
// tiles. Measured against bisecting full encodes on 236 images of 0.4-45 MP (photos,
// screenshots, synthetic graphics) in JPEG, WebP and AVIF, 2026-11-03:
// - Fewer tiles miss parts of the image. Smaller tiles add seams between unrelated tiles that
//   cost bits the image doesn't pay: 32 px tiles overestimate by 8-19%. 64 and 128 px tiles do
//   equally well for the same pixel count, and 64 px allows a smaller sample.
// - The cheapest tile count grows with the image, roughly with its area to the power 2/3. This
//   clamped share comes within 2% of the best count at every size. A fixed count costs more
//   than bisecting full encodes on 1-4 MP images, where the sample is most of the image.
// - Under 1 MP, the sample costs more than it saves, so the whole image is searched instead.
// Result: 1.5-2 full encodes instead of 4-5.5, for 0.5-0.85x the encode CPU of bisection.
const TILE_PIXELS = 64
const SAMPLE_SHARE = 1 / 32
const MIN_TILES = 32
const MAX_TILES = 256
const MIN_SAMPLED_IMAGE_PIXELS = 1_000_000

// Tiles start on this grid so their 8x8 JPEG blocks, 16x16 with chroma subsampling, and 16x16
// WebP macroblocks line up with the full encode's.
const BLOCK_GRID_PIXELS = 16

// Headers, tables and container boxes cost the same bytes whatever the image size, so an encode
// of this small corner measures them, and only the rest of the sample scales with area. Without
// it, flat images, whose sample is mostly those fixed bytes, needed up to 8 full encodes instead
// of 4 (2026-11-03).
const FIXED_BYTES_PROBE_PIXELS = 16

/**
 * Estimate the encoded size of the whole image at any quality from a sample of it: a grid of
 * full-resolution tiles from across the image, stitched into one small image. Returns
 * undefined when the image is too small or too narrow for a sample to pay off.
 */
export function createSizeEstimate(
  pixels: Pixels,
  encodedSize: EncodedSize,
): SizeEstimate | undefined {
  const sample = sampleOf(pixels)
  if (sample === undefined) return undefined

  const corner = cornerOf(pixels, FIXED_BYTES_PROBE_PIXELS)
  const estimates = new Map<number, number>()
  return async (quality) => {
    let estimate = estimates.get(quality)
    if (estimate === undefined) {
      const fixedBytes = await encodedSize(corner, quality)
      const sampleBytes = await encodedSize(sample.pixels, quality)
      estimate = Math.max(0, sampleBytes - fixedBytes) * sample.areaRatio + fixedBytes
      estimates.set(quality, estimate)
    }
    return estimate
  }
}

function sampleOf({ data, info }: Pixels): { pixels: Pixels; areaRatio: number } | undefined {
  const { width, height, channels } = info
  const area = width * height
  if (area < MIN_SAMPLED_IMAGE_PIXELS) return undefined

  // Lay the tiles out on a grid shaped like the image. A very wide or tall image can't hold it.
  const tiles = Math.min(
    MAX_TILES,
    Math.max(MIN_TILES, Math.round((area * SAMPLE_SHARE) / TILE_PIXELS ** 2)),
  )
  const columns = Math.max(1, Math.round(Math.sqrt((tiles * width) / height)))
  const rows = Math.max(1, Math.round(tiles / columns))
  if (columns * TILE_PIXELS > width || rows * TILE_PIXELS > height) return undefined

  // Copy each tile, centered in its cell of the grid, into the sample row by row.
  const sampleWidth = columns * TILE_PIXELS
  const sampleHeight = rows * TILE_PIXELS
  const sample = Buffer.alloc(sampleWidth * sampleHeight * channels)
  const tileRowBytes = TILE_PIXELS * channels
  for (let row = 0; row < rows; row++) {
    const top = tileStart(row, rows, height)
    for (let column = 0; column < columns; column++) {
      const left = tileStart(column, columns, width)
      for (let y = 0; y < TILE_PIXELS; y++) {
        const from = ((top + y) * width + left) * channels
        const to = ((row * TILE_PIXELS + y) * sampleWidth + column * TILE_PIXELS) * channels
        data.copy(sample, to, from, from + tileRowBytes)
      }
    }
  }

  return {
    pixels: { data: sample, info: { width: sampleWidth, height: sampleHeight, channels } },
    areaRatio: area / (sampleWidth * sampleHeight),
  }
}

/** Where tile `index` of `count` starts along `length`: centered in its cell, on the block grid. */
function tileStart(index: number, count: number, length: number): number {
  const centered = ((index + 0.5) * length) / count - TILE_PIXELS / 2
  const snapped = Math.floor(centered / BLOCK_GRID_PIXELS) * BLOCK_GRID_PIXELS
  return Math.min(length - TILE_PIXELS, Math.max(0, snapped))
}

function cornerOf({ data, info }: Pixels, size: number): Pixels {
  const { width, channels } = info
  const corner = Buffer.alloc(size * size * channels)
  for (let y = 0; y < size; y++) {
    data.copy(corner, y * size * channels, y * width * channels, (y * width + size) * channels)
  }
  return { data: corner, info: { width: size, height: size, channels } }
}
