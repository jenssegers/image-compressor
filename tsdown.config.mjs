import { defineConfig } from 'tsdown'

export default defineConfig([
  // The library entry ships the conventional dual-package layout:
  // index.js/.d.ts (ESM) + index.cjs/.d.cts (CJS). sharp stays external because it is native.
  {
    entry: ['src/index.ts'],
    format: ['esm', 'cjs'],
    dts: true,
    clean: true,
    platform: 'node',
    outExtensions: ({ format }) =>
      format === 'es' ? { js: '.js', dts: '.d.ts' } : { js: '.cjs', dts: '.d.cts' },
  },
  // The CLI is only ever launched through `bin`, so it needs neither a CJS copy nor types.
  // Its deps are bundled in so they can stay out of `dependencies`, keeping the
  // library install to sharp alone.
  {
    entry: ['src/cli.ts'],
    format: ['esm'],
    dts: false,
    platform: 'node',
    deps: { alwaysBundle: ['@clack/prompts', 'commander', 'picocolors', 'tinyglobby'] },
    // `bin` points at dist/cli.js, and the package is type: module, so keep the plain extension.
    outExtensions: () => ({ js: '.js' }),
  },
])
