#!/usr/bin/env node
import { readFileSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, join, relative, resolve } from 'node:path'
import { intro, log, outro, progress } from '@clack/prompts'
import { Command, Option } from 'commander'
import pc from 'picocolors'
import { glob } from 'tinyglobby'
import { mapConcurrent } from './concurrency.ts'
import { type CompressFormat, type CompressResult, compress } from './index.ts'

const EXTENSION: Record<CompressFormat, string> = {
  jpeg: 'jpg',
  webp: 'webp',
  avif: 'avif',
  png: 'png',
}

/** Marks our own output, so a second run over the same glob skips it instead of recompressing. */
const MARKER = '.compressed.'

interface CliOptions {
  target: string
  format: CompressFormat
  out?: string
  concurrency?: string
  maxWidth?: string
  maxHeight?: string
}

type Outcome =
  | { file: string; ok: true; inputSize: number; result: CompressResult }
  | { file: string; ok: false; message: string }

function formatBytes(byteCount: number): string {
  const units = ['b', 'kb', 'mb', 'gb']
  let value = byteCount
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value.toFixed(unit === 0 ? 0 : 1)}${units[unit]}`
}

/** Globs resolve relative to the cwd, which reads badly for sources outside it. */
function displayPath(file: string): string {
  const fromHere = relative(process.cwd(), file)
  return fromHere.startsWith('..') ? resolve(file) : fromHere
}

function savedPercent(input: number, output: number): string {
  const saved = Math.round((1 - output / input) * 100)
  return saved < 0 ? `+${-saved}%` : `-${saved}%`
}

function outputPath(file: string, options: CliOptions): string {
  const name = basename(file, extname(file))
  const extension = EXTENSION[options.format]
  return options.out
    ? join(options.out, `${name}.${extension}`)
    : join(dirname(file), `${name}${MARKER}${extension}`)
}

async function run(patterns: string[], options: CliOptions): Promise<void> {
  const matched = await glob(patterns, { expandDirectories: false })
  // Without --out we write beside the source, so our own output matches the same glob next run.
  const files = options.out ? matched : matched.filter((file) => !basename(file).includes(MARKER))

  if (files.length === 0) {
    throw new Error(`No files matched: ${patterns.join(', ')}`)
  }

  const readPositiveInt = (flag: string, value: string | undefined): number | undefined => {
    if (value === undefined) return undefined
    const parsed = Number(value)
    if (!Number.isInteger(parsed) || parsed < 1) {
      throw new Error(`${flag} must be a positive integer, got ${value}`)
    }
    return parsed
  }

  const concurrency = readPositiveInt('--concurrency', options.concurrency)
  const maxWidth = readPositiveInt('--max-width', options.maxWidth)
  const maxHeight = readPositiveInt('--max-height', options.maxHeight)

  intro(pc.magenta(pc.bold('image-compressor')))
  const bar = progress({ style: 'heavy', max: files.length })
  bar.start('Compressing images')

  const outcomes = await mapConcurrent(
    files,
    async (file): Promise<Outcome> => {
      try {
        const input = await readFile(file)
        const result = await compress(input, options.target, {
          format: options.format,
          maxWidth,
          maxHeight,
        })
        const destination = outputPath(file, options)
        await mkdir(dirname(destination), { recursive: true })
        await writeFile(destination, result.data)
        return { file, ok: true, inputSize: input.length, result }
      } catch (error) {
        return { file, ok: false, message: (error as Error).message }
      } finally {
        bar.message(displayPath(file))
        bar.advance(1)
      }
    },
    concurrency,
  )

  const failures = outcomes.filter((outcome) => !outcome.ok).length
  const missed = outcomes.filter((outcome) => outcome.ok && !outcome.result.targetMet).length
  bar.stop(failures > 0 ? `Done, ${failures} failed` : 'Done')

  let totalInput = 0
  let totalOutput = 0
  for (const outcome of outcomes) {
    if (!outcome.ok) {
      log.error(`${displayPath(outcome.file)}: ${outcome.message}`)
      continue
    }
    const { inputSize, result } = outcome
    totalInput += inputSize
    totalOutput += result.size
    const note = !result.targetMet
      ? pc.yellow('over target')
      : result.quality === undefined
        ? pc.dim('unchanged')
        : pc.magenta(`q${result.quality}`)
    log.success(
      `${pc.cyan(displayPath(outcome.file))}  ${formatBytes(inputSize)} ${pc.dim('->')} ${pc.green(formatBytes(result.size))}  ${pc.dim(`(${savedPercent(inputSize, result.size)})`)}  ${note}`,
    )
  }

  if (missed > 0) {
    log.warn(
      `${missed} image${missed === 1 ? '' : 's'} stayed over the target. Shed pixels with --max-width, or try -f webp or -f avif.`,
    )
  }

  const done = files.length - failures
  if (done > 0) {
    outro(
      pc.bold(
        `${done} image${done === 1 ? '' : 's'}  ${formatBytes(totalInput)} -> ${formatBytes(totalOutput)}  (${savedPercent(totalInput, totalOutput)})`,
      ),
    )
  }
  if (failures > 0) {
    process.exitCode = 1
  }
}

const version = (
  JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
    version: string
  }
).version

const program = new Command()
program
  .name('image-compressor')
  .description('Compress images toward a target file size.')
  .version(version, '-v, --version')
  .argument('<files...>', 'image files or globs to compress')
  .requiredOption('-t, --target <size>', 'target size, e.g. 200kb, 1.5mb')
  .addOption(
    new Option('-f, --format <format>', 'output format')
      .choices(['jpeg', 'webp', 'avif', 'png'])
      .default('jpeg'),
  )
  .option(
    '-o, --out <dir>',
    'output directory (default: alongside each source as <name>.compressed.<ext>)',
  )
  .option('-c, --concurrency <n>', 'images to encode at once (default: CPU count)')
  .option('-w, --max-width <px>', 'shrink to fit this width before encoding')
  .option('-H, --max-height <px>', 'shrink to fit this height before encoding')
  .action(run)

program.parseAsync().catch((error: unknown) => {
  console.error(pc.red(error instanceof Error ? error.message : String(error)))
  process.exit(1)
})
