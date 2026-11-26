<p align="center">
  <img src="./assets/banner.svg" alt="image-compressor" width="600">
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@jenssegers/image-compressor"><img src="https://img.shields.io/npm/v/@jenssegers/image-compressor?color=8b5cf6" alt="npm version"></a>
  <a href="https://github.com/jenssegers/image-compressor/actions/workflows/ci.yml"><img src="https://github.com/jenssegers/image-compressor/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/npm/l/@jenssegers/image-compressor?color=8b5cf6" alt="license"></a>
</p>

Compress an image to a target file size. Give it an image and a ceiling ("keep
this under 200kb") and it finds the output quality that lands just under it,
picking it on a small sample of the image so large photos take one or two full
encodes instead of around five. The target is a hard limit, so the result never comes
back larger. Powered by [sharp](https://sharp.pixelplumbing.com); ships as a
library and a CLI.

## Install

```sh
npm install @jenssegers/image-compressor
```

Requires Node.js >= 24. sharp installs a prebuilt native binary for your
platform automatically.

## Usage

```ts
import { readFile, writeFile } from 'node:fs/promises'
import { compress } from '@jenssegers/image-compressor'

const input = await readFile('photo.png')
const { data, size, quality, targetMet } = await compress(input, '200kb')

await writeFile('photo.jpg', data)
console.log(`compressed to ${size} bytes at quality ${quality}`)
if (!targetMet) console.warn('could not get under 200kb')
```

`compress` accepts anything the `sharp()` constructor accepts, so a file path
works too:

```ts
const { data } = await compress('photo.png', 200 * 1024, { format: 'webp' })
```

### Many images at once

One encode already uses every core, so the win is across images, not within one.
`compressAll` runs several at a time and returns results in input order:

```ts
import { compressAll } from '@jenssegers/image-compressor'

const results = await compressAll(['a.jpg', 'b.jpg', 'c.jpg'], '200kb')
```

Each image keeps its decoded pixels in memory while it is compressed (about 136 MB
for a 45 MP photo), so lower `concurrency` for very large images on a small machine.

### API

```ts
function compress(
  input: CompressInput,        // path | Buffer | typed array (same as sharp())
  target: number | string,     // bytes, or "2mb" / "200kb" (binary, 1kb = 1024)
  options?: CompressOptions,
): Promise<CompressResult>

function compressAll(
  inputs: readonly CompressInput[],
  target: number | string,
  options?: CompressAllOptions, // CompressOptions + concurrency
): Promise<CompressResult[]>
```

`CompressResult` is `{ data: Buffer; size: number; quality?: number; targetMet: boolean }`.
`quality` is omitted when the input already fit and was returned unchanged.
`targetMet` is `false` when even `minQuality` stayed over the target; `data` then holds
the smallest result found, so check it before trusting a hard limit.

| Option        | Type                                   | Default  | Description                                             |
| ------------- | -------------------------------------- | -------- | ------------------------------------------------------- |
| `format`      | `'jpeg' \| 'webp' \| 'avif' \| 'png'`  | `'jpeg'` | Output format.                                          |
| `minQuality`  | `number`                               | `1`      | Lowest quality the search may use (1-100).              |
| `maxQuality`  | `number`                               | `95`     | Highest quality the search may use (1-100).             |
| `maxAttempts` | `number`                               | `8`      | Full-size encodes before giving up.                     |
| `tolerance`   | `number`                               | `0.08`   | Stop once a result lands this far *under* the target.   |
| `maxWidth`    | `number`                               | -        | Shrink to fit this width first. Never enlarges.         |
| `maxHeight`   | `number`                               | -        | Shrink to fit this height first. Never enlarges.        |
| `concurrency` | `number`                               | CPU count | `compressAll` only: images to encode at once.          |
| `sharp`       | `SharpConstructorOptions`              | -        | Forwarded to `sharp()` (density, pages, failOn, ...).   |

## CLI

```sh
# get every jpg in ./photos under 200kb, in place (writes *.compressed.jpg)
npx @jenssegers/image-compressor ./photos/*.jpg -t 200kb

# convert a png to a webp under 1mb, in dist/
npx @jenssegers/image-compressor hero.png -t 1mb -f webp -o dist/

# tight target on a photo: let it shed pixels too
npx @jenssegers/image-compressor ./photos/*.jpg -t 40kb -w 800
```

```
Options
  -t, --target <size>    Target size, e.g. 200kb, 1.5mb (required)
  -f, --format <fmt>     Output format: jpeg | webp | avif | png (default: jpeg)
  -o, --out <dir>        Output directory (default: alongside each source as
                         <name>.compressed.<ext>)
  -c, --concurrency <n>  Images to encode at once (default: CPU count)
  -w, --max-width <px>   Shrink to fit this width before encoding
  -H, --max-height <px>  Shrink to fit this height before encoding
  -h, --help             Show help
  -v, --version          Show the version
```

Without `-o`, output lands beside each source as `<name>.compressed.<ext>`, and a
later run over the same glob skips those files instead of compressing them again.

## How it works

No encoder can be asked for an exact file size, so `compress` searches for the
quality. Tools like ImageMagick's `jpeg:extent` bisect the quality range with a
full encode per step, which takes four to seven encodes and seconds each on a
large photo. `compress` searches a sample instead: a grid of 64 px tiles from
across the image, stitched into one small image of about 1/32 its size (32 to
256 tiles). The sample's encoded size, scaled up by area, estimates the full
image's at any quality, for a fraction of the cost.

1. Bisect on the sample for the highest quality whose estimate fits the target.
2. Encode the full image at that quality. Done if it lands within `tolerance`
   under the target.
3. Otherwise rescale the estimate by what the encode measured, and pick again.
   The sample gets the shape of the size curve right but not its exact scale, so
   one correction usually lands. When the next quality up is predicted to
   overshoot, the search stops instead of encoding it just to find out.

On 236 test images of 0.4 to 45 MP (photos, screenshots, graphics), that took
1.5 to 2 full encodes where bisection took 4 to 5.5, for half to 85% of the
encode time. Images under 1 MP, PNG output and animations still bisect full
encodes: small images encode quickly anyway, PNG palette sizes don't follow
quality closely enough to estimate, and animations keep their frame timing only
when encoded from the input. Except for PNG output and animations, the image is
decoded once and every encode starts from the decoded pixels.

Two things follow from treating the target as a ceiling rather than a midpoint.
The input comes back untouched when it is already in the requested format and
already under the target, because re-encoding would only lose detail. And when
even `minQuality` stays over the target, you get the smallest result found with
`targetMet: false` instead of an exception, so a batch never dies halfway.

Dimensions are left alone unless you set `maxWidth` or `maxHeight`. That is the
lever to reach for when quality bottoms out, because it sheds pixels instead of
detail.

### A note on PNG

PNG is a lossless container, so there is no quality dial to turn. To reach a
target at all, `compress` quantises to a palette of at most 256 colours, which
is close to free on screenshots, logos, and flat artwork, but visibly harsh on
photographs. `compressionLevel: 9` is applied either way since it costs nothing.

Even so, a quantised PNG has a floor: a 512x512 photo bottoms out around 46kb no
matter the quality. Targets below that floor need `maxWidth` or `maxHeight`, or a
format that was built for photos. Reach for `webp` or `avif` when the source is a
photograph and the target is tight.

## License

[MIT](./LICENSE) (c) Jens Segers
