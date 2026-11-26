import { readFile, stat } from 'node:fs/promises'
import sharp from 'sharp'
import { mapConcurrent } from './concurrency.ts'
import { createSizeEstimate, type Pixels, type SizeEstimate } from './sample.ts'

type SharpInstance = ReturnType<typeof sharp>
type SharpMetadata = Awaited<ReturnType<SharpInstance['metadata']>>

/** Accepts the same input as the `sharp()` constructor: a file path, Buffer, or typed array. */
export type CompressInput = Parameters<typeof sharp>[0]

/** Options forwarded verbatim to the `sharp()` constructor (density, pages, failOn, ...). */
export type SharpConstructorOptions = NonNullable<Parameters<typeof sharp>[1]>

/** A byte count, or a human-readable size such as `"2mb"` or `"200kb"` (`"kb"` is binary, 1024). */
export type Target = number | string

export type CompressFormat = 'jpeg' | 'webp' | 'avif' | 'png'

export interface CompressOptions {
  /** Output format. Defaults to `'jpeg'`. */
  format?: CompressFormat
  /** Lowest quality the search may use (1-100). Defaults to 1, so small targets stay reachable. */
  minQuality?: number
  /** Highest quality the search may use (1-100). Defaults to 95. */
  maxQuality?: number
  /**
   * Maximum number of full-size encodes. Defaults to 8. The small sample encodes that pick the
   * quality don't count.
   */
  maxAttempts?: number
  /**
   * Stop early once a result lands within this fraction *under* the target. Defaults to 0.08.
   * The target is a hard ceiling, so this band is one-sided: a result never exceeds it.
   */
  tolerance?: number
  /** Shrink to fit these bounds before encoding. Never enlarges, never goes below them. */
  maxWidth?: number
  maxHeight?: number
  /** Options forwarded to the `sharp()` constructor. */
  sharp?: SharpConstructorOptions
}

export interface CompressResult {
  /** The encoded image bytes, ready to write to disk. */
  data: Buffer
  /** Size of `data` in bytes. Never above the target when `targetMet` is true. */
  size: number
  /** Quality used to encode `data`, or `undefined` when the input already fit and was returned unchanged. */
  quality?: number
  /**
   * Whether `data` fits the target. When false, even `minQuality` overshot and `data` holds the
   * smallest result found; lower `minQuality`, or set `maxWidth`/`maxHeight` to shed pixels.
   */
  targetMet: boolean
}

export interface CompressAllOptions extends CompressOptions {
  /** How many images to encode at once. Defaults to `os.availableParallelism()`. */
  concurrency?: number
}

const DEFAULTS = {
  format: 'jpeg',
  minQuality: 1,
  maxQuality: 95,
  maxAttempts: 8,
  tolerance: 0.08,
} as const

// After rescaling the estimate by a full encode, aim this far under the target. The rescaled
// estimate stays within about 2% of the real size five qualities away (p90, 66 photos at
// 24-45 MP, 2026-10-29), and the search rarely moves further than that.
const CALIBRATED_MARGIN = 0.01

type SearchOptions = Required<
  Pick<CompressOptions, 'minQuality' | 'maxQuality' | 'maxAttempts' | 'tolerance'>
>

/** One full-size encode. */
interface Encoded {
  quality: number
  data: Buffer
}

const UNITS: Record<string, number> = {
  b: 1,
  kb: 1024,
  mb: 1024 ** 2,
  gb: 1024 ** 3,
  tb: 1024 ** 4,
}

function parseTarget(target: Target): number {
  const bytes =
    typeof target === 'number'
      ? target
      : (() => {
          const match = /^\s*(\d+(?:\.\d+)?)\s*(b|kb|mb|gb|tb)?\s*$/i.exec(target)
          const unit = UNITS[match?.[2]?.toLowerCase() ?? 'b']
          return match?.[1] === undefined ? Number.NaN : Number(match[1]) * (unit ?? Number.NaN)
        })()

  if (!Number.isFinite(bytes) || bytes <= 0) {
    throw new TypeError(`Invalid target size: ${JSON.stringify(target)}`)
  }
  return Math.floor(bytes)
}

function readQuality(name: string, value: number): number {
  if (!Number.isInteger(value) || value < 1 || value > 100) {
    throw new RangeError(`${name} must be an integer between 1 and 100, got ${value}`)
  }
  return value
}

/**
 * PNG is a lossless container, so `quality` only bites once the image is quantised to a
 * palette of at most 256 colours. `compressionLevel: 9` is a free lossless win either way.
 */
function encode(image: SharpInstance, format: CompressFormat, quality: number): SharpInstance {
  switch (format) {
    case 'jpeg':
      return image.jpeg({ quality, mozjpeg: true })
    case 'webp':
      return image.webp({ quality })
    case 'avif':
      return image.avif({ quality })
    case 'png':
      return image.png({ quality, palette: true, compressionLevel: 9 })
  }
}

/** sharp reports AVIF as the HEIF container it rides in, so the codec decides the match. */
function isFormat(metadata: SharpMetadata, format: CompressFormat): boolean {
  return format === 'avif'
    ? metadata.format === 'heif' && metadata.compression === 'av1'
    : metadata.format === format
}

/** sharp reports `metadata.size` for Buffer and Stream input only, so measure the source directly. */
async function sourceSize(input: CompressInput): Promise<number | undefined> {
  if (typeof input === 'string') return (await stat(input)).size
  if (ArrayBuffer.isView(input)) return input.byteLength
  if (input instanceof ArrayBuffer) return input.byteLength
  return undefined
}

async function sourceBytes(input: CompressInput): Promise<Buffer> {
  if (typeof input === 'string') return readFile(input)
  if (ArrayBuffer.isView(input)) {
    return Buffer.from(input.buffer, input.byteOffset, input.byteLength)
  }
  return Buffer.from(input as ArrayBuffer)
}

/**
 * Encode an image under a target file size, at the highest quality that fits.
 *
 * The target is a hard ceiling: `size` never exceeds `target` while `targetMet` is true. The
 * quality is picked on a small sample of the image and confirmed with one or two full encodes.
 * Images under 1 MP, PNG output and animations bisect full encodes instead. Dimensions are left
 * alone unless you set `maxWidth` or `maxHeight`.
 *
 * @param input  Anything the `sharp()` constructor accepts (path, Buffer, typed array).
 * @param target Desired ceiling in bytes, or a string like `"2mb"` or `"200kb"` (`"kb"` is binary, 1024).
 */
export async function compress(
  input: CompressInput,
  target: Target,
  options: CompressOptions = {},
): Promise<CompressResult> {
  const targetBytes = parseTarget(target)
  const format = options.format ?? DEFAULTS.format
  const minQuality = readQuality('minQuality', options.minQuality ?? DEFAULTS.minQuality)
  const maxQuality = readQuality('maxQuality', options.maxQuality ?? DEFAULTS.maxQuality)
  const maxAttempts = options.maxAttempts ?? DEFAULTS.maxAttempts
  const tolerance = options.tolerance ?? DEFAULTS.tolerance

  if (minQuality > maxQuality) {
    throw new RangeError(`minQuality (${minQuality}) must not exceed maxQuality (${maxQuality})`)
  }
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new RangeError(`maxAttempts must be a positive integer, got ${maxAttempts}`)
  }
  if (!Number.isFinite(tolerance) || tolerance < 0 || tolerance >= 1) {
    throw new RangeError(`tolerance must be between 0 and 1, got ${tolerance}`)
  }

  const bounded = options.maxWidth !== undefined || options.maxHeight !== undefined

  // A sharp pipeline is single-use once executed, so every read of the input opens it again.
  const open = (): SharpInstance => {
    const image = sharp(input, options.sharp)
    return bounded
      ? image.resize({
          width: options.maxWidth,
          height: options.maxHeight,
          fit: 'inside',
          withoutEnlargement: true,
        })
      : image
  }

  // Return the input untouched when it is already in the target format and under the ceiling:
  // re-encoding would only lose detail. Skipped when bounds may still shrink the image.
  const currentSize = await sourceSize(input)
  if (!bounded && currentSize !== undefined && currentSize <= targetBytes) {
    const metadata = await sharp(input, options.sharp).metadata()
    if (isFormat(metadata, format)) {
      const data = await sourceBytes(input)
      return { data, size: data.length, targetMet: true }
    }
  }

  const search = { minQuality, maxQuality, maxAttempts, tolerance }

  // PNG palette sizes jump around with quality, too much for a sample to predict, and frame
  // timing only survives the original pipeline, not decoded pixels. Both encode the input for
  // every probe, as the whole-image search always did.
  const multiPage = options.sharp?.animated === true || (options.sharp?.pages ?? 1) !== 1
  if (format === 'png' || multiPage) {
    const encodeInput = (quality: number) => encode(open(), format, quality).toBuffer()
    return searchWholeImage(encodeInput, targetBytes, search)
  }

  // Decode once and encode from the pixels from here on, which gives the same bytes as encoding
  // the input. The pixels stay in memory until the search ends.
  const decoded = await open().raw().toBuffer({ resolveWithObject: true })
  const { width, height, channels } = decoded.info
  const pixels: Pixels = { data: decoded.data, info: { width, height, channels } }
  // The input already passed sharp's pixel limit when it was decoded.
  const encodePixels = (source: Pixels, quality: number) =>
    encode(
      sharp(source.data, { raw: source.info, limitInputPixels: false }),
      format,
      quality,
    ).toBuffer()
  const encodeImage = (quality: number) => encodePixels(pixels, quality)

  const estimate = createSizeEstimate(
    pixels,
    async (source, quality) => (await encodePixels(source, quality)).length,
  )
  return estimate === undefined
    ? searchWholeImage(encodeImage, targetBytes, search)
    : searchWithEstimate(encodeImage, estimate, targetBytes, search)
}

/**
 * Bisect the quality range with full encodes. Keeps the highest quality that fits, and stops
 * once one lands within tolerance under the target.
 */
async function searchWholeImage(
  encodeAt: (quality: number) => Promise<Buffer>,
  targetBytes: number,
  { minQuality, maxQuality, maxAttempts, tolerance }: SearchOptions,
): Promise<CompressResult> {
  let low = minQuality
  let high = maxQuality
  let fits: Encoded | undefined
  let smallest: Encoded | undefined

  for (let attempt = 1; attempt <= maxAttempts && low <= high; attempt++) {
    const quality = Math.round((low + high) / 2)
    const data = await encodeAt(quality)
    if (smallest === undefined || data.length < smallest.data.length) smallest = { quality, data }

    if (data.length > targetBytes) {
      high = quality - 1
      continue
    }

    // Fits. Keep the largest such quality, but stop once it is close enough under the target.
    fits = { quality, data }
    if (data.length >= targetBytes * (1 - tolerance)) break
    low = quality + 1
  }

  return toResult(fits, smallest)
}

/**
 * Pick the quality on the estimate, encode it, then rescale the estimate by what that encode
 * measured and pick again. The rescaled estimate also tells when the next quality up would
 * overshoot, so that encode is skipped instead of made just to find out.
 */
async function searchWithEstimate(
  encodeAt: (quality: number) => Promise<Buffer>,
  estimate: SizeEstimate,
  targetBytes: number,
  { minQuality, maxQuality, maxAttempts, tolerance }: SearchOptions,
): Promise<CompressResult> {
  let quality = Math.max(
    minQuality,
    await highestFitting(estimate, targetBytes, minQuality, maxQuality),
  )
  let fits: Encoded | undefined
  let smallest: Encoded | undefined
  let lowestOver = maxQuality + 1

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const data = await encodeAt(quality)
    if (smallest === undefined || data.length < smallest.data.length) smallest = { quality, data }

    // Done at a fit inside the tolerance band or at the top, or at an overshoot at the bottom.
    const fitsTarget = data.length <= targetBytes
    if (fitsTarget) {
      fits = { quality, data }
      if (data.length >= targetBytes * (1 - tolerance) || quality === maxQuality) break
    } else {
      lowestOver = Math.min(lowestOver, quality)
      if (quality === minQuality) break
    }

    // Only the qualities between the best fit and the lowest overshoot are left to try.
    const low = fits === undefined ? minQuality : fits.quality + 1
    const high = lowestOver - 1
    if (low > high) break

    // The estimate gets the shape of the size curve right but not its scale, so rescale it.
    const scale = data.length / (await estimate(quality))
    const next = await highestFitting(
      async (candidate) => scale * (await estimate(candidate)),
      targetBytes * (1 - CALIBRATED_MARGIN),
      low,
      high,
    )
    // The next quality up is predicted to overshoot, so this fit is the answer.
    if (next < low && fitsTarget) break
    quality = Math.max(next, low)
  }

  return toResult(fits, smallest)
}

/**
 * Highest quality in [low, high] whose size is at most `goal`, or `low - 1` when none is. Tries
 * `high` first, since a generous goal ends there, then bisects. Interpolating log size instead
 * took 8.1 probes on average and up to 36, against 6.6 and at most 7 for bisection, because
 * real size curves step and bend (220 searches on JPEG and WebP curves, 2026-11-03).
 */
async function highestFitting(
  size: (quality: number) => Promise<number>,
  goal: number,
  low: number,
  high: number,
): Promise<number> {
  let fits = low - 1
  let over = high + 1
  let quality = high
  while (over - fits > 1) {
    if ((await size(quality)) <= goal) fits = quality
    else over = quality
    quality = Math.floor((fits + over) / 2)
  }
  return fits
}

/** The fit, or the smallest encode when nothing fit. Both searches always encode at least once. */
function toResult(fits: Encoded | undefined, smallest: Encoded | undefined): CompressResult {
  const { quality, data } = fits ?? (smallest as Encoded)
  return { data, size: data.length, quality, targetMet: fits !== undefined }
}

/**
 * Compress many images at once, encoding several in parallel.
 *
 * One encode already saturates the CPU, so the win is across images, not within one.
 * Results come back in input order. Rejects on the first failure, like `Promise.all`.
 */
export async function compressAll(
  inputs: readonly CompressInput[],
  target: Target,
  options: CompressAllOptions = {},
): Promise<CompressResult[]> {
  return mapConcurrent(inputs, (input) => compress(input, target, options), options.concurrency)
}
