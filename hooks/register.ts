// Sketchpad: draw in Excalidraw, send the drawing to Claude.
//
// The Sketch button above the prompt, `/sketch`, or Claude calling the
// `sketch` tool opens an Excalidraw canvas: in the desktop app's Browser pane
// beside the chat when there is one, in the system browser otherwise. "Send
// to Claude" there saves the drawing as a PNG in the project and submits a
// prompt naming that file, which Claude reads as an image.
//
// A mod draws with text elements only, so it cannot host Excalidraw itself:
// a small helper (canvas/server.mjs, started here, ended with the session)
// serves the canvas page to this machine and reports each drawing on stdout.
import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

const COMMAND = 'sketch'
const TOOL = 'mcp__sketchpad__sketch'
const MARK = '@@sketchpad '
const RUNTIMES = ['node', 'bun'] as const
const READY_WITHIN_MS = 8000
const MAX_BRIEF = 500

const NO_RUNTIME =
  'Sketchpad needs Node.js 18 or newer (or Bun) on your PATH to serve its canvas, and found neither.'
const NOT_READY =
  'Sketchpad is still starting its canvas. Run /sketch again in a moment.'
const IN_THE_CLOUD =
  'Sketchpad opens its canvas in a browser on the machine Claude Code runs on. ' +
  'This session runs in the cloud, so there is no browser to open: use it in a session on your own computer.'

// The desktop app's Browser pane, reached through the MCP server the app
// gives each Code tab session. Absent elsewhere (a terminal, the IDE).
const PANE = 'Claude_Browser'

type Canvas = { url: string; directory: string }

// Where the canvas was put in front of the person.
type Place = 'pane' | 'browser'

type Sketch = {
  png: string
  scene: string | undefined
  note: string
  width: number
  height: number
  labels: string[]
}

type Opened = { canvas: Canvas; problem?: undefined } | { problem: string; canvas?: undefined }

type Shown = { canvas: Canvas; place: Place; problem?: undefined } | { problem: string; canvas?: undefined }

// The helper's life is this module's: a hot reload or the session's end
// stops it, and these start over with it.
let canvas: Canvas | undefined
let opening: Promise<Opened> | undefined

// The same fact where the band can read it: a write redraws the band.
const isOpen = atom({ plugin: 'sketchpad', key: 'isOpen' } as const, false)

// Written from the helper's background loop, which may outlive the module by
// a moment (a reload, the session's end): a write refused then is no fault.
const mark = ($: EngineInterface, value: boolean): void => {
  void update($, isOpen, () => value).catch(() => {})
}

const text = (value: unknown): string => (typeof value === 'string' ? value : '')

const number = (value: unknown): number => (typeof value === 'number' ? value : 0)

const nameOf = (path: string): string =>
  path.split(/[\\/]/).filter(part => part !== '').pop() ?? path

const parse = (line: string): Record<string, unknown> | undefined => {
  if (!line.startsWith(MARK)) {
    return undefined
  }
  try {
    const event: unknown = JSON.parse(line.slice(MARK.length))

    return typeof event === 'object' && event !== null
      ? (event as Record<string, unknown>)
      : undefined
  } catch {
    return undefined
  }
}

const sketchOf = (event: Record<string, unknown>): Sketch => ({
  png: text(event['png']),
  scene: text(event['scene']) === '' ? undefined : text(event['scene']),
  note: text(event['note']),
  width: number(event['width']),
  height: number(event['height']),
  labels: Array.isArray(event['labels']) ? event['labels'].map(text).filter(Boolean) : [],
})

// The prompt a drawing arrives as. It names the file instead of carrying the
// pixels: a mod's prompt is text, and Read shows Claude a PNG as an image.
export const promptFor = (sketch: Sketch): string => {
  const lines = [
    `I drew a sketch for you. Read the image at ${sketch.png} ` +
      `(${sketch.width}×${sketch.height} px) and work from what you see in it.`,
  ]
  if (sketch.labels.length > 0) {
    const labels = sketch.labels.map(label => `"${label}"`).join(', ')
    lines.push(`The text I wrote in it: ${labels}.`)
  }
  if (sketch.scene !== undefined) {
    lines.push(
      `Its Excalidraw source, only if you need exact positions or sizes: ${sketch.scene}`,
    )
  }
  lines.push(
    sketch.note === ''
      ? 'Tell me what you make of it before you build anything.'
      : `My note: ${sketch.note}`,
  )

  return lines.join('\n\n')
}

const tell = async (
  $: EngineInterface,
  running: Canvas,
  message: Record<string, string>,
): Promise<boolean> => {
  try {
    const { ok } = await $.http.fetch(`${running.url}control`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(message),
    })

    return ok
  } catch {
    return false
  }
}

const react = (
  $: EngineInterface,
  line: string,
  settle: (opened: Opened) => void,
): void => {
  const event = parse(line)
  if (event === undefined) {
    return
  }
  if (event['event'] === 'ready') {
    canvas = { url: text(event['url']), directory: text(event['directory']) }
    mark($, true)
    settle({ canvas })

    return
  }
  if (event['event'] === 'building') {
    $.ui.toast('Sketchpad is setting itself up for the first time. This takes a minute or two.')

    return
  }
  if (event['event'] === 'error') {
    $.ui.log(text(event['message']))

    return
  }
  if (event['event'] === 'sketch') {
    const sketch = sketchOf(event)
    $.ui.toast(`Sketch received: ${nameOf(sketch.png)}`)
    // Not awaited: with a turn running, the prompt waits for it to end, and
    // the next drawing must still be read meanwhile.
    void $.prompt
      .submit({ text: promptFor(sketch), asUser: true })
      .catch(() => $.ui.log(`The sketch is saved at ${sketch.png}, but could not be sent as a prompt.`))

    return
  }
  if (event['event'] === 'open-failed' && canvas !== undefined) {
    $.ui.log(`Sketchpad could not open a browser here. Open ${canvas.url} yourself.`)
  }
}

// Runs the helper for as long as it lives, trying each runtime until one
// starts. Leaving the loop is what ends the helper.
const serve = async ($: EngineInterface, settle: (opened: Opened) => void): Promise<void> => {
  let problem = NO_RUNTIME
  try {
    const cwd = await $.session.cwd()
    const helper = [
      `${$.plugin.root}/canvas/server.mjs`,
      '--dir',
      `${cwd}/.claude/sketches`,
      '--project',
      nameOf(cwd),
      // The mod chooses where the page opens: the pane, or the helper's own
      // browser opener when asked through `control`.
      '--no-open',
    ]
    for (const runtime of RUNTIMES) {
      let hasStarted = false
      let complaint = ''
      let pending = ''
      try {
        const child = $.process.spawn({ argv: [runtime, ...helper] })
        let step = await child.next()
        hasStarted = true
        while (step.done !== true) {
          const piece = step.value
          if (piece.stream === 'stderr') {
            complaint = `${complaint}${piece.text}`.slice(-400)
          } else {
            const lines = `${pending}${piece.text}`.split('\n')
            pending = lines.pop() ?? ''
            for (const line of lines) {
              react($, line, settle)
            }
          }
          step = await child.next()
        }
      } catch (error) {
        complaint = error instanceof Error ? error.message : complaint
      }
      if (hasStarted) {
        problem =
          complaint.trim() === ''
            ? 'Sketchpad is closed. Run /sketch to open it again.'
            : `The Sketchpad helper stopped: ${complaint.trim()}`
        break
      }
    }
  } finally {
    canvas = undefined
    opening = undefined
    mark($, false)
    settle({ problem })
  }
}

const start = ($: EngineInterface): Promise<Opened> =>
  new Promise(resolve => {
    let isSettled = false
    void serve($, opened => {
      if (!isSettled) {
        isSettled = true
        resolve(opened)
      }
    })
  })

const textOf = (result: { content: readonly unknown[] }): string =>
  result.content
    .map(block =>
      typeof block === 'object' && block !== null && 'text' in block ? text(block.text) : '',
    )
    .join('\n')

// The Browser pane's tools answer with a JSON object, sometimes followed by a
// line of prose.
const jsonOf = (result: { content: readonly unknown[] }): Record<string, unknown> => {
  const body = textOf(result)
  try {
    const value: unknown = JSON.parse(body.slice(0, body.lastIndexOf('}') + 1))

    return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

const originOf = (url: string): string => /^[a-z]+:\/\/[^/]+/i.exec(url)?.[0] ?? url

// Puts the canvas in the desktop app's Browser pane: brings its tab forward
// when one is open, opens one otherwise. False where there is no pane, or the
// pane would not load the page; the caller then uses the system browser.
const showInPane = async ($: EngineInterface, url: string): Promise<boolean> => {
  try {
    const listed = await $.mcp.call(PANE, 'tabs_context', {})
    if (listed.isError) {
      return false
    }
    const tabs = jsonOf(listed)['tabs']
    const ours = Array.isArray(tabs)
      ? tabs.find(
          (tab: unknown) =>
            typeof tab === 'object' && tab !== null && 'origin' in tab && tab.origin === originOf(url),
        )
      : undefined
    if (typeof ours === 'object' && ours !== null && 'tabId' in ours) {
      const selected = await $.mcp.call(PANE, 'tabs_select', { tabId: text(ours.tabId) })
      if (!selected.isError) {
        return true
      }
    }
    const started = await $.mcp.call(PANE, 'preview_start', { url })

    return !started.isError && jsonOf(started)['navOk'] === true
  } catch {
    return false
  }
}

const show = async ($: EngineInterface, running: Canvas): Promise<Place> => {
  if (await showInPane($, running.url)) {
    return 'pane'
  }
  await tell($, running, { action: 'open' })

  return 'browser'
}

// Opens the canvas, starting the helper the first time and bringing the
// page back after that; `brief` is shown on the page.
const open = async ($: EngineInterface, brief: string): Promise<Shown> => {
  const remote = await $.env.get('CLAUDE_CODE_REMOTE')
  if (remote !== undefined && remote !== '' && remote !== '0' && remote !== 'false') {
    return { problem: IN_THE_CLOUD }
  }
  let running = canvas
  if (running === undefined) {
    opening ??= start($)
    const slow = $.clock.sleep(READY_WITHIN_MS).then((): Opened => ({ problem: NOT_READY }))
    const opened = await Promise.race([opening, slow])
    if (opened.canvas === undefined) {
      return opened
    }
    running = opened.canvas
  }
  if (brief !== '') {
    await tell($, running, { brief })
  }

  return { canvas: running, place: await show($, running) }
}

const whereIs = (place: Place): string =>
  place === 'pane' ? 'in the Browser pane' : 'in your browser'

const close = async ($: EngineInterface): Promise<string> => {
  if (canvas === undefined) {
    return 'Sketchpad is not open.'
  }
  const hasQuit = await tell($, canvas, { action: 'quit' })

  return hasQuit
    ? 'Sketchpad closed. Your sketches stay in .claude/sketches.'
    : 'Sketchpad did not answer; it closes with this session.'
}

// What the Sketch button does: the same as `/sketch`, its answer shown as a
// toast when the canvas opened and as a transcript line when it could not.
const pressSketch = async ($: EngineInterface): Promise<void> => {
  const opened = await open($, '')
  if (opened.canvas === undefined) {
    $.ui.log(opened.problem)
  } else {
    $.ui.toast(`Sketchpad is open ${whereIs(opened.place)}. Draw, then press Send to Claude.`)
  }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    // A reload ends the helper but keeps the session's state: start closed.
    await update($, isOpen, () => false)
    await $.command.register({
      name: COMMAND,
      description: 'Open an Excalidraw canvas and send what you draw to Claude',
      argumentHint: '[stop]',
      immediate: true,
    })
    await $.tool.register({
      name: 'sketch',
      description:
        'Ask the person to draw a quick sketch (a UI layout, a wireframe, an icon idea, a diagram) ' +
        'in Sketchpad, an Excalidraw canvas that opens beside the chat or in their browser. The call opens the canvas ' +
        'and returns at once; it does not wait for the drawing. The drawing arrives later as the ' +
        "person's next message, naming a PNG file to open with Read. So after calling this, say " +
        'in one line that the canvas is open and end your turn. Use it when a picture would settle ' +
        'a layout or shape faster than words, or when the person offers to sketch something.',
      inputSchema: {
        type: 'object',
        properties: {
          brief: {
            type: 'string',
            description:
              'One short line shown on the canvas saying what to draw, e.g. "the settings page layout".',
          },
        },
      },
    })

    return next(e)
  })

  on('command.run', { command: COMMAND }, async ($, e) => {
    if (e.args.trim().toLowerCase() === 'stop') {
      return { text: await close($) }
    }
    const opened = await open($, '')

    return {
      text:
        opened.canvas === undefined
          ? opened.problem
          : `Sketchpad is open ${whereIs(opened.place)}: ${opened.canvas.url}\n` +
            'Draw, then press "Send to Claude" there. /sketch stop closes it.',
    }
  })

  // The band above the prompt: one button to open the canvas, and while it
  // is open, one to bring the tab back and one to close it.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) {
      return next(e)
    }
    const { Box, Button, Text } = $.ui.resolve(e)
    if (!(await read($, isOpen))) {
      return Box({
        gap: 1,
        children: [
          Button({
            key: 'sketch',
            label: 'Sketch',
            variant: 'primary',
            onPress: () => void pressSketch($),
          }),
          Text({ dimColor: true, children: 'draw something for Claude' }),
        ],
      })
    }

    return Box({
      gap: 1,
      children: [
        Button({ key: 'sketch', label: 'Open canvas', onPress: () => void pressSketch($) }),
        Button({
          key: 'stop',
          label: 'Close',
          onPress: () => void close($).then(answer => $.ui.toast(answer)),
        }),
        Text({ dimColor: true, children: 'Sketchpad is open' }),
      ],
    })
  })

  on('tool.call', { tool: TOOL }, async ($, e) => {
    const opened = await open($, text(e['brief']).trim().slice(0, MAX_BRIEF))
    if (opened.canvas === undefined) {
      return { deny: opened.problem }
    }

    return {
      result:
        `The Sketchpad canvas is open ${opened.place === 'pane' ? "in the app's Browser pane" : "in the person's browser"} (${opened.canvas.url}). ` +
        'Their drawing will arrive as their next message, naming a PNG to open with Read. ' +
        'Tell them the canvas is open and end your turn now; do not wait or poll.',
    }
  })
}
