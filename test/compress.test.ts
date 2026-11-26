import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { describe, expect, it } from 'vitest'
import { type CompressFormat, compress, compressAll } from '../src/index.ts'

// Deterministic high-entropy RGB noise (xorshift32) so the source is genuinely
// incompressible and encoded size varies with quality. No binary fixtures needed.
function noise(width: number, height: number): Buffer {
  const buffer = Buffer.allocUnsafe(width * height * 3)
  let state = 0x9e3779b9
  for (let i = 0; i < buffer.length; i++) {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    state >>>= 0
    buffer[i] = state & 0xff
  }
  return buffer
}

async function makeImage(width = 512, height = 512): Promise<Buffer> {
  return sharp(noise(width, height), { raw: { width, height, channels: 3 } })
    .blur(1.5)
    .png()
    .toBuffer()
}

// A detailed region on a flat background, like a product shot, at 1.9 MP: large enough that
// the quality is picked on a sample, and uneven enough that a careless sample mispredicts it.
async function makeScene(): Promise<Buffer> {
  const detail = await makeImage(800, 600)
  return sharp({ create: { width: 1600, height: 1200, channels: 3, background: '#f4f1ea' } })
    .composite([{ input: detail, left: 400, top: 300 }])
    .png()
    .toBuffer()
}

describe('compress', () => {
  // AVIF rides in a HEIF container, so that is what sharp reports back for it.
  const DETECTED: Record<CompressFormat, string> = {
    jpeg: 'jpeg',
    webp: 'webp',
    avif: 'heif',
    png: 'png',
  }

  it('never exceeds the target, whatever the format', async () => {
    const image = await makeImage()

    for (const format of Object.keys(DETECTED) as CompressFormat[]) {
      for (const target of [60 * 1024, 150 * 1024]) {
        const result = await compress(image, target, { format })

        expect(result.targetMet, `${format} @ ${target}`).toBe(true)
        expect(result.size, `${format} @ ${target}`).toBeLessThanOrEqual(target)
        expect((await sharp(result.data).metadata()).format).toBe(DETECTED[format])
      }
    }
  })

  it('reaches targets the lossy formats can hit at full dimensions', async () => {
    const image = await makeImage()

    for (const format of ['jpeg', 'webp', 'avif'] as CompressFormat[]) {
      const result = await compress(image, 20 * 1024, { format })

      expect(result.targetMet, format).toBe(true)
      expect(result.size, format).toBeLessThanOrEqual(20 * 1024)
    }
  })

  it('reports a miss for a png target below what palette quantising can reach', async () => {
    const image = await makeImage()

    // PNG stays lossless until quantised, and even a 256-colour palette has a floor.
    const asIs = await compress(image, 20 * 1024, { format: 'png' })
    const smaller = await compress(image, 20 * 1024, { format: 'png', maxWidth: 200 })

    expect(asIs.targetMet).toBe(false)
    expect(smaller.targetMet).toBe(true)
    expect(smaller.size).toBeLessThanOrEqual(20 * 1024)
  })

  it('passes an avif input through, despite its heif container', async () => {
    const smallAvif = await sharp(await makeImage(64, 64))
      .avif({ quality: 60 })
      .toBuffer()

    const result = await compress(smallAvif, smallAvif.length * 10, { format: 'avif' })

    expect(result.data.equals(smallAvif)).toBe(true)
    expect(result.quality).toBeUndefined()
  })

  it('lands close under the target rather than far below it', async () => {
    const image = await makeImage()
    const target = 80 * 1024

    const result = await compress(image, target)

    expect(result.size).toBeLessThanOrEqual(target)
    expect(result.size).toBeGreaterThan(target * 0.7)
  })

  it.each([
    ['jpeg', 60],
    ['jpeg', 120],
    ['webp', 60],
    ['webp', 120],
    ['avif', 60],
    ['avif', 120],
  ] as const)('lands inside the tolerance band on a large %s image at %skb', async (format, kb) => {
    const target = kb * 1024

    const result = await compress(await makeScene(), target, { format })

    expect(result.targetMet).toBe(true)
    expect(result.size).toBeLessThanOrEqual(target)
    expect(result.size).toBeGreaterThanOrEqual(target * (1 - 0.08))
  })

  it('returns the input encoded at the reported quality', async () => {
    const scene = await makeScene()

    const result = await compress(scene, '120kb')

    // The search decodes once and encodes the decoded pixels; that must not change the bytes.
    const direct = await sharp(scene).jpeg({ quality: result.quality, mozjpeg: true }).toBuffer()
    expect(result.data.equals(direct)).toBe(true)
  })

  it.each([
    [{}, 95],
    [{ maxQuality: 90 }, 90],
  ])('uses the top quality when a large image fits there (%o)', async (options, quality) => {
    const result = await compress(await makeScene(), '5mb', options)

    expect(result.quality).toBe(quality)
    expect(result.targetMet).toBe(true)
  })

  it('compresses a strip too thin to hold the sample grid', async () => {
    // 1.2 MP, but shorter than one row of sample tiles.
    const strip = await makeImage(25_000, 48)

    const result = await compress(strip, '200kb')

    expect(result.targetMet).toBe(true)
    expect(result.size).toBeLessThanOrEqual(200 * 1024)
  })

  it('flags an unreachable target on a large image too', async () => {
    const result = await compress(await makeScene(), 1024, { minQuality: 40 })

    expect(result.targetMet).toBe(false)
    expect(result.quality).toBe(40)
    expect(result.size).toBeGreaterThan(1024)
  })

  it('keeps the frames and timing of an animation', async () => {
    // Three distinct frames cut from one tall image: libwebp merges identical frames.
    const frames = await sharp(await makeImage(256, 768))
      .raw()
      .toBuffer()
    const animation = await sharp(frames, {
      raw: { width: 256, height: 768, channels: 3, pageHeight: 256 },
    })
      .webp({ quality: 95, delay: [100, 200, 300], loop: 2 })
      .toBuffer()
    const target = Math.floor(animation.length / 2)

    const result = await compress(animation, target, { format: 'webp', sharp: { animated: true } })

    expect(result.size).toBeLessThanOrEqual(target)
    expect(await sharp(result.data, { animated: true }).metadata()).toMatchObject({
      pages: 3,
      delay: [100, 200, 300],
      loop: 2,
    })
  })

  it('treats a string target the same as the equivalent byte count', async () => {
    const image = await makeImage()

    // Sizes are binary: "100kb" == 100 * 1024.
    const fromString = await compress(image, '100kb')
    const fromNumber = await compress(image, 100 * 1024)

    expect(fromString.size).toBe(fromNumber.size)
    expect(fromString.quality).toBe(fromNumber.quality)
  })

  it('returns the input untouched when it already fits the target format and size', async () => {
    const image = await makeImage(64, 64)
    const smallJpeg = await sharp(image).jpeg({ quality: 80 }).toBuffer()

    const result = await compress(smallJpeg, smallJpeg.length * 10)

    // Passthrough: the same bytes come back, with no reported quality.
    expect(result.data.equals(smallJpeg)).toBe(true)
    expect(result.quality).toBeUndefined()
    expect(result.targetMet).toBe(true)
  })

  it('passes a file path through untouched too', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'image-compressor-'))
    const file = join(directory, 'already-small.jpg')
    const smallJpeg = await sharp(await makeImage(64, 64))
      .jpeg({ quality: 80 })
      .toBuffer()
    await writeFile(file, smallJpeg)

    const result = await compress(file, smallJpeg.length * 10)

    expect(result.data.equals(smallJpeg)).toBe(true)
    expect(result.quality).toBeUndefined()
  })

  it('re-compresses an in-format input that is over the target', async () => {
    const image = await makeImage()
    const bigJpeg = await sharp(image).jpeg({ quality: 92 }).toBuffer()
    const target = Math.floor(bigJpeg.length / 3)

    const result = await compress(bigJpeg, target)

    expect(result.size).toBeLessThanOrEqual(target)
    expect(result.quality).toBeDefined()
  })

  it('flags an unreachable target instead of returning an oversized image', async () => {
    const image = await makeImage(1024, 1024)

    // 200 bytes is below what any quality can produce at these dimensions.
    const result = await compress(image, 200, { minQuality: 40 })

    expect(result.targetMet).toBe(false)
    expect(result.size).toBeGreaterThan(200)
    expect(result.quality).toBe(40)
  })

  it('reaches a target that quality alone cannot, once dimensions may shrink', async () => {
    const image = await makeImage(1024, 1024)
    const target = 3 * 1024

    const withoutBounds = await compress(image, target, { minQuality: 40 })
    const withBounds = await compress(image, target, { minQuality: 40, maxWidth: 256 })

    expect(withoutBounds.targetMet).toBe(false)
    expect(withBounds.targetMet).toBe(true)
    expect(withBounds.size).toBeLessThanOrEqual(target)
    expect(await sharp(withBounds.data).metadata()).toMatchObject({ width: 256 })
  })

  it('never enlarges a source smaller than the bounds', async () => {
    const image = await makeImage(128, 128)

    const result = await compress(image, '500kb', { maxWidth: 2000 })

    expect(await sharp(result.data).metadata()).toMatchObject({ width: 128 })
  })

  it('accepts the same input shapes sharp does', async () => {
    const smallJpeg = await sharp(await makeImage(64, 64))
      .jpeg({ quality: 80 })
      .toBuffer()
    const generous = smallJpeg.length * 10

    // A bare ArrayBuffer, and a view sitting at a non-zero offset inside a larger buffer.
    const standalone = smallJpeg.buffer.slice(
      smallJpeg.byteOffset,
      smallJpeg.byteOffset + smallJpeg.byteLength,
    ) as ArrayBuffer
    const padded = new Uint8Array(smallJpeg.length + 8)
    padded.set(smallJpeg, 8)
    const offsetView = padded.subarray(8)

    for (const [label, input] of [
      ['ArrayBuffer', standalone],
      ['offset view', offsetView],
    ] as const) {
      const result = await compress(input, generous)

      expect(result.data.equals(smallJpeg), label).toBe(true)
      expect(result.quality, label).toBeUndefined()
    }
  })

  it('rejects an unparseable target', async () => {
    const image = await makeImage(32, 32)

    await expect(compress(image, 'not-a-size')).rejects.toThrow(TypeError)
    await expect(compress(image, -100)).rejects.toThrow(TypeError)
    await expect(compress(image, '0kb')).rejects.toThrow(TypeError)
  })

  it('rejects out-of-range options', async () => {
    const image = await makeImage(32, 32)

    await expect(compress(image, '10kb', { minQuality: 0 })).rejects.toThrow(RangeError)
    await expect(compress(image, '10kb', { maxQuality: 101 })).rejects.toThrow(RangeError)
    await expect(compress(image, '10kb', { minQuality: 80, maxQuality: 20 })).rejects.toThrow(
      RangeError,
    )
    await expect(compress(image, '10kb', { maxAttempts: 0 })).rejects.toThrow(RangeError)
    await expect(compress(image, '10kb', { tolerance: 1 })).rejects.toThrow(RangeError)
  })
})

describe('compressAll', () => {
  it('compresses every input and keeps them in order', async () => {
    const images = await Promise.all([
      makeImage(320, 320),
      makeImage(480, 480),
      makeImage(640, 640),
    ])

    const results = await compressAll(images, '30kb', { concurrency: 3 })

    expect(results).toHaveLength(3)
    for (const result of results) {
      expect(result.size).toBeLessThanOrEqual(30 * 1024)
      expect(result.targetMet).toBe(true)
    }
    // Order follows the input, so each result still matches its own source dimensions.
    const widths = await Promise.all(
      results.map(async (result) => (await sharp(result.data).metadata()).width),
    )
    expect(widths).toEqual([320, 480, 640])
  })
})
