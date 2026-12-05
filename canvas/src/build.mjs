// Rebuilds ../app (the page the helper serves) from this folder.
//
//   cd canvas/src && npm install && node build.mjs
//
// The built page ships with the mod, so this is only needed to change the
// page or to move to a newer Excalidraw.
import { build } from 'esbuild'
import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const out = path.join(here, '..', 'app')
const excalidraw = path.join(
  here,
  'node_modules',
  '@excalidraw',
  'excalidraw',
  'dist',
  'prod',
)

await rm(out, { recursive: true, force: true })
await mkdir(out, { recursive: true })

await build({
  entryPoints: { app: path.join(here, 'app.jsx') },
  outdir: out,
  bundle: true,
  // One script, not two hundred chunks: the page is served from this machine,
  // so there is nothing to gain from loading it piecemeal, and a folder of a
  // few files is easier to copy and to check.
  splitting: false,
  format: 'esm',
  minify: true,
  jsx: 'automatic',
  // The mod's own tsconfig.json (two folders up, written by Claude Code)
  // compiles JSX against the mod API's `h`. This page is React: ignore it.
  tsconfigRaw: '{}',
  target: ['chrome110', 'firefox110', 'safari16'],
  conditions: ['production'],
  define: { 'process.env.NODE_ENV': '"production"' },
  loader: { '.woff2': 'file' },
  legalComments: 'linked',
  logLevel: 'info',
})

// Excalidraw lists a second source for every font, its copy on esm.sh, and
// Chromium requests such fallback sources as soon as the fonts are registered:
// some 230 requests to the internet each time the page opens. The fonts are
// served from this machine, so the fallback is taken out and the page asks
// nobody else for anything.
const FALLBACK = /return (\w+)\.push\(new URL\(\w+,\w+\.ASSETS_FALLBACK_URL\)\),\1\}/g
let removed = 0
for (const name of await readdir(out)) {
  if (!name.endsWith('.js')) {
    continue
  }
  const file = path.join(out, name)
  const source = await readFile(file, 'utf8')
  const patched = source.replace(FALLBACK, (match, list) => {
    removed += 1

    return `return ${list}}`
  })
  if (patched !== source) {
    await writeFile(file, patched)
  }
}
if (removed !== 1) {
  throw new Error(
    `Expected to remove one font fallback from the Excalidraw bundle, removed ${removed}: ` +
      'this Excalidraw version builds its font URLs differently, so check createUrls.',
  )
}

// The fonts Excalidraw draws text with. Xiaolai (the 13 MB hand-drawn CJK
// face) is left out: Chinese, Japanese and Korean text falls back to a
// system font.
await cp(path.join(excalidraw, 'fonts'), path.join(out, 'fonts'), {
  recursive: true,
  filter: source => !source.includes(`${path.sep}Xiaolai`),
})
await cp(path.join(here, 'index.html'), path.join(out, 'index.html'))
await cp(path.join(here, 'assets.js'), path.join(out, 'assets.js'))
