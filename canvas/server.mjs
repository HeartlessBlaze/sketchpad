#!/usr/bin/env node
// Sketchpad's helper: serves the Excalidraw page in ./app to this machine
// only, saves what the page sends, and tells the mod about it on stdout.
//
// The mod (hooks/register.ts) starts it and reads its stdout: one line per
// event, `@@sketchpad {json}`. It needs nothing but Node 18+ (or Bun).
//
//   node server.mjs --dir <folder for sketches> [--project <name>] [--no-open]
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const MARK = '@@sketchpad '
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const MAX_BODY_BYTES = 40 * 1024 * 1024
const MAX_PNG_BYTES = 15 * 1024 * 1024
const MAX_NOTE = 2000
const MAX_BRIEF = 500
const MAX_LABELS = 40
const MAX_LABEL = 120

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
}

// What the page may load and talk to: itself, and nothing on the internet.
const POLICY = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self' data: blob:",
  "worker-src 'self' blob:",
  "frame-ancestors 'none'",
].join('; ')

const option = name => {
  const at = process.argv.indexOf(name)

  return at === -1 ? undefined : process.argv[at + 1]
}

const here = path.dirname(fileURLToPath(import.meta.url))
const pageRoot = path.join(here, 'app')
const directory = path.resolve(option('--dir') ?? path.join(process.cwd(), '.claude', 'sketches'))
const project = option('--project') ?? path.basename(process.cwd())
const shouldOpen = !process.argv.includes('--no-open')
const token = randomBytes(16).toString('hex')

let brief = ''
let keptScene = null
let port = 0

const emit = event => {
  process.stdout.write(`${MARK}${JSON.stringify(event)}\n`)
}

const reply = (response, status, body, type = 'application/json; charset=utf-8') => {
  const payload = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body)
  response.writeHead(status, {
    'content-type': type,
    'cache-control': 'no-store',
    'content-security-policy': POLICY,
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  })
  response.end(payload)
}

const refuse = (response, status, error) => reply(response, status, { error })

const readBody = request =>
  new Promise((resolve, reject) => {
    const pieces = []
    let size = 0
    request.on('data', piece => {
      size += piece.length
      if (size > MAX_BODY_BYTES) {
        reject(new Error('That drawing is too large to send.'))
        request.destroy()

        return
      }
      pieces.push(piece)
    })
    request.on('end', () => resolve(Buffer.concat(pieces).toString('utf8')))
    request.on('error', reject)
  })

const readJson = async request => {
  const parsed = JSON.parse(await readBody(request))
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Expected a JSON object.')
  }

  return parsed
}

const pad = number => String(number).padStart(2, '0')

const stamp = () => {
  const now = new Date()

  return (
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-` +
    `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  )
}

// The text the person wrote in the drawing, in drawing order: handwriting
// fonts are the part of a sketch a vision model is most likely to misread.
const labelsOf = scene => {
  const elements = Array.isArray(scene?.elements) ? scene.elements : []
  const labels = []
  for (const element of elements) {
    const isText = element?.type === 'text' && element.isDeleted !== true
    const text =
      isText && typeof element.text === 'string'
        ? element.text.replace(/\s+/g, ' ').trim().slice(0, MAX_LABEL)
        : ''
    if (text !== '' && !labels.includes(text)) {
      labels.push(text)
    }
  }

  return labels.slice(0, MAX_LABELS)
}

const countOf = scene =>
  (Array.isArray(scene?.elements) ? scene.elements : []).filter(
    element => element?.isDeleted !== true,
  ).length

const parseScene = text => {
  if (typeof text !== 'string') {
    return null
  }
  try {
    const scene = JSON.parse(text)

    return scene?.type === 'excalidraw' ? scene : null
  } catch {
    return null
  }
}

const freeName = async base => {
  for (let attempt = 1; attempt < 100; attempt += 1) {
    const name = attempt === 1 ? base : `${base}-${attempt}`
    try {
      await writeFile(path.join(directory, `${name}.png`), '', { flag: 'wx' })

      return name
    } catch (error) {
      if (error.code !== 'EEXIST') {
        throw error
      }
    }
  }
  throw new Error('Could not find a free file name for the sketch.')
}

const submit = async body => {
  if (typeof body.png !== 'string' || body.png === '') {
    throw new Error('The drawing arrived without its image.')
  }
  const png = Buffer.from(body.png, 'base64')
  const isPng = png.length > 24 && png.subarray(0, 8).equals(PNG_SIGNATURE)
  if (!isPng || png.length > MAX_PNG_BYTES) {
    throw new Error('The drawing did not arrive as a PNG of a sendable size.')
  }
  const scene = parseScene(body.scene)
  const note = typeof body.note === 'string' ? body.note.trim().slice(0, MAX_NOTE) : ''

  await mkdir(directory, { recursive: true })
  // Sketches are working files: keep them out of commits unless the person
  // decides otherwise (deleting this file is all it takes).
  await writeFile(path.join(directory, '.gitignore'), '*\n', { flag: 'wx' }).catch(() => {})

  const name = await freeName(`sketch-${stamp()}`)
  const pngPath = path.join(directory, `${name}.png`)
  await writeFile(pngPath, png)
  let scenePath
  if (scene !== null) {
    scenePath = path.join(directory, `${name}.excalidraw`)
    await writeFile(scenePath, body.scene)
    keptScene = scene
  }

  emit({
    event: 'sketch',
    png: pngPath,
    scene: scenePath,
    note,
    width: png.readUInt32BE(16),
    height: png.readUInt32BE(20),
    elements: countOf(scene),
    labels: labelsOf(scene),
  })

  return { ok: true, name: `${name}.png` }
}

const openBrowser = url => {
  const [command, args] =
    process.platform === 'darwin'
      ? ['open', [url]]
      : process.platform === 'win32'
        ? ['rundll32', ['url.dll,FileProtocolHandler', url]]
        : ['xdg-open', [url]]
  try {
    const child = spawn(command, args, { stdio: 'ignore', detached: true })
    child.on('error', () => emit({ event: 'open-failed' }))
    child.on('exit', code => {
      if (code !== 0 && code !== null) {
        emit({ event: 'open-failed' })
      }
    })
    child.unref()
  } catch {
    emit({ event: 'open-failed' })
  }
}

const serveFile = async (response, relative) => {
  const file = path.normalize(path.join(pageRoot, relative === '' ? 'index.html' : relative))
  if (file !== pageRoot && !file.startsWith(pageRoot + path.sep)) {
    refuse(response, 404, 'Not found.')

    return
  }
  try {
    const content = await readFile(file)
    reply(response, 200, content, TYPES[path.extname(file)] ?? 'application/octet-stream')
  } catch {
    refuse(response, 404, 'Not found.')
  }
}

const server = http.createServer(async (request, response) => {
  // This machine's own browser, on the address this helper gave out, and
  // nothing else: no other site's page can reach in and post a "sketch".
  const hosts = [`127.0.0.1:${port}`, `localhost:${port}`]
  const origin = request.headers.origin
  const isOurs =
    hosts.includes(request.headers.host ?? '') &&
    (origin === undefined || hosts.some(host => origin === `http://${host}`))
  const url = new URL(request.url ?? '/', `http://127.0.0.1:${port}`)
  const route = url.pathname.slice(token.length + 1)
  const isOnToken =
    url.pathname.startsWith(`/${token}`) && (route === '' || route.startsWith('/'))
  if (!isOurs || !isOnToken) {
    refuse(response, 403, 'Forbidden.')

    return
  }
  if (route === '') {
    response.writeHead(302, { location: `/${token}/` })
    response.end()

    return
  }

  try {
    const name = decodeURIComponent(route.slice(1))
    if (request.method === 'GET') {
      if (name === 'info') {
        reply(response, 200, { project, brief })
      } else if (name === 'scene') {
        reply(response, 200, JSON.stringify(keptScene))
      } else {
        await serveFile(response, name)
      }

      return
    }
    if (request.method !== 'POST') {
      refuse(response, 405, 'Method not allowed.')

      return
    }
    const body = await readJson(request)
    if (name === 'submit') {
      reply(response, 200, await submit(body))
    } else if (name === 'autosave') {
      keptScene = parseScene(body.scene) ?? keptScene
      reply(response, 200, { ok: true })
    } else if (name === 'control') {
      if (typeof body.brief === 'string') {
        brief = body.brief.trim().slice(0, MAX_BRIEF)
      }
      if (body.action === 'open') {
        openBrowser(`http://127.0.0.1:${port}/${token}/`)
      }
      reply(response, 200, { ok: true })
      if (body.action === 'quit') {
        server.close()
        setTimeout(() => process.exit(0), 50)
      }
    } else {
      refuse(response, 404, 'Not found.')
    }
  } catch (error) {
    refuse(response, 400, error instanceof Error ? error.message : 'Bad request.')
  }
})

server.on('error', error => {
  emit({ event: 'error', message: error.message })
  process.exit(1)
})

// The built page (app/app.js) is not kept in the shared repository, so the
// first run on a new machine builds it: `npm install` and `node build.mjs` in
// ./src. It needs Node with npm and an internet connection, once, and takes
// a minute or two. Every later start finds the page and skips this.
const run = (command, args, cwd, useShell = false) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, stdio: ['ignore', 'ignore', 'pipe'], shell: useShell })
    let complaint = ''
    child.stderr.on('data', piece => {
      complaint = `${complaint}${piece}`.slice(-400)
    })
    child.on('error', reject)
    child.on('close', code =>
      code === 0 ? resolve() : reject(new Error(`${command} ${args.join(' ')} failed: ${complaint.trim()}`)),
    )
  })

const ensurePage = async () => {
  if (existsSync(path.join(pageRoot, 'app.js'))) {
    return
  }
  const source = path.join(here, 'src')
  emit({ event: 'building' })
  // npm is a .cmd file on Windows, which only a shell can start.
  await run('npm', ['install', '--no-audit', '--no-fund'], source, process.platform === 'win32')
  await run(process.execPath, ['build.mjs'], source)
}

try {
  await ensurePage()
} catch (error) {
  emit({
    event: 'error',
    message: `Sketchpad could not build its canvas page the first time (it needs Node with npm and an internet connection): ${error.message}`,
  })
  process.exit(1)
}

server.listen(0, '127.0.0.1', () => {
  port = server.address().port
  const url = `http://127.0.0.1:${port}/${token}/`
  emit({ event: 'ready', url, directory })
  if (shouldOpen) {
    openBrowser(url)
  }
})

// Never outlive the session: the mod ends this process when it unloads, and
// these cover a session that went away without doing so.
process.stdout.on('error', () => process.exit(0))
if (process.platform !== 'win32') {
  const parent = process.ppid
  setInterval(() => {
    if (process.ppid !== parent) {
      process.exit(0)
    }
  }, 3000).unref()
}
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => process.exit(0))
}
