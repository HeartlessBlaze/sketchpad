import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

const COMPOSER = {
  origin: { kind: 'composer' },
  presentation: { isFullscreen: true, columns: 120 },
} as const

const READY =
  '@@sketchpad {"event":"ready","url":"http://127.0.0.1:4100/t0ken/","directory":"/work/demo/.claude/sketches"}\n'
// One drawing, cut mid-line the way a pipe may deliver it.
const SKETCH = [
  '@@sketchpad {"event":"sketch","png":"/work/demo/.claude/sketches/sketch-1.png",' +
    '"scene":"/work/demo/.claude/sketches/sketch-1.excalidraw","note":"login card",',
  '"width":896,"height":716,"elements":5,"labels":["Logg inn","Velkommen tilbake"]}\n',
]

type World = {
  /** What the helper writes before it settles in. */
  pieces?: readonly string[]
  /** The session's environment. */
  variables?: Record<string, string>
  /** No runtime on the PATH: every start of the helper fails. */
  hasNoRuntime?: boolean
  /** The desktop app's Browser pane is there to open pages in. */
  hasPane?: boolean
}

const answer = (body: unknown, isError = false) => ({
  value: { content: [{ type: 'text' as const, text: JSON.stringify(body, null, 2) }], isError },
})

// The world beneath the mod: a session in /work/demo on this machine, a
// helper that says what `pieces` holds and then stays up until released.
const world = (
  on: On,
  { pieces = [], variables = {}, hasNoRuntime = false, hasPane = false }: World = {},
) => {
  const clock = mock.clock(on)
  const seen = {
    spawned: [] as string[][],
    prompts: [] as { text: string; asUser: boolean }[],
    posted: [] as { url: string; body: string }[],
    said: [] as string[],
    /** The pane's tabs, by origin; and each pane tool the mod called. */
    tabs: [] as { tabId: string; origin: string }[],
    paneCalls: [] as string[],
    release: (): void => {},
    // Lets what the helper has written be read: the mod reads it in the
    // background, not in the command's own dispatch.
    settle: (): Promise<void> => clock.settle(),
  }
  const held = new Promise<void>(resolve => {
    seen.release = resolve
  })
  mock.env(on, variables)
  on('session.cwd', () => ({ value: '/work/demo' }))
  on('ui.toast', ($, e) => {
    seen.said.push(e.text)

    return { value: undefined }
  })
  on('ui.log', ($, e) => {
    seen.said.push(e.text)

    return { value: undefined }
  })
  on('http.fetch', ($, e) => {
    seen.posted.push({ url: e.url, body: e.init?.body ?? '' })

    return { value: { status: 200, ok: true, headers: {}, text: '{"ok":true}' } }
  })
  on('prompt.submit', ($, e) => {
    seen.prompts.push({
      text: e.text,
      asUser: e.origin.kind === 'plugin' && e.origin.asUser === true,
    })

    return { text: e.text }
  })
  on('mcp.call', ($, e) => {
    if (!hasPane || e.server !== 'Claude_Browser') {
      return answer({ error: `No MCP server named ${e.server}` }, true)
    }
    seen.paneCalls.push(e.tool)
    if (e.tool === 'tabs_context') {
      return answer({ browserOpen: seen.tabs.length > 0, tabs: seen.tabs })
    }
    if (e.tool === 'tabs_select') {
      return answer({ selected: e.args['tabId'] })
    }
    if (e.tool === 'preview_start') {
      const tabId = `tab-${seen.tabs.length + 1}`
      seen.tabs.push({ tabId, origin: /^[a-z]+:\/\/[^/]+/.exec(String(e.args['url']))?.[0] ?? '' })

      return answer({ tabId, reused: false, type: 'browser', navOk: true })
    }

    return answer({ error: `unknown tool ${e.tool}` }, true)
  })
  on('process.spawn', async function* ($, e) {
    seen.spawned.push([...e.argv])
    if (hasNoRuntime) {
      throw new Error(`spawn ${e.argv[0]} ENOENT`)
    }
    for (const text of pieces) {
      yield { stream: 'stdout' as const, text }
    }
    await held

    return { value: { code: 0, signal: null } }
  })

  return seen
}

test('/sketch opens the canvas and a sent drawing becomes a prompt naming the PNG', async ($, on) => {
  const seen = world(on, { pieces: [READY, ...SKETCH] })

  const ran = await $.command.run({ command: 'sketch', args: '', ...COMPOSER })

  expect(ran.text).toContain('http://127.0.0.1:4100/t0ken/')
  expect(ran.text).toContain('open in your browser')
  expect(seen.spawned).toHaveLength(1)
  expect(seen.spawned[0]?.[0]).toBe('node')
  expect(seen.spawned[0]?.[1]).toContain('/canvas/server.mjs')
  expect(seen.spawned[0]?.slice(2)).toEqual([
    '--dir',
    '/work/demo/.claude/sketches',
    '--project',
    'demo',
    '--no-open',
  ])
  // With no Browser pane, the helper is asked to open the system browser.
  expect(seen.posted.at(-1)).toEqual({
    url: 'http://127.0.0.1:4100/t0ken/control',
    body: '{"action":"open"}',
  })
  await seen.settle()
  expect(seen.prompts).toHaveLength(1)
  expect(seen.prompts[0]?.asUser).toBe(true)
  expect(seen.prompts[0]?.text).toContain('/work/demo/.claude/sketches/sketch-1.png')
  expect(seen.prompts[0]?.text).toContain('896×716')
  expect(seen.prompts[0]?.text).toContain('"Logg inn", "Velkommen tilbake"')
  expect(seen.prompts[0]?.text).toContain('My note: login card')

  // A second /sketch brings the same canvas back instead of starting another.
  await $.command.run({ command: 'sketch', args: '', ...COMPOSER })
  expect(seen.spawned).toHaveLength(1)
  expect(seen.posted.at(-1)).toEqual({
    url: 'http://127.0.0.1:4100/t0ken/control',
    body: '{"action":"open"}',
  })

  // /sketch stop asks the helper to quit; its exit clears the status line.
  const stopped = await $.command.run({ command: 'sketch', args: 'stop', ...COMPOSER })
  expect(stopped.text).toContain('Sketchpad closed')
  expect(seen.posted.at(-1)?.body).toBe('{"action":"quit"}')
  seen.release()
})

test('the sketch tool opens the canvas with its brief and returns without waiting', async ($, on) => {
  const seen = world(on, { pieces: [READY] })

  const called = await $.tool.call({
    tool: 'mcp__sketchpad__sketch',
    tool_use_id: 'toolu_1',
    brief: 'the settings page layout',
  })

  expect(String(called.result)).toContain('http://127.0.0.1:4100/t0ken/')
  expect(String(called.result)).toContain('end your turn')
  expect(seen.prompts).toHaveLength(0)
  expect(seen.posted).toContainEqual({
    url: 'http://127.0.0.1:4100/t0ken/control',
    body: '{"brief":"the settings page layout"}',
  })
  seen.release()
})

test('in the desktop app the canvas opens in the Browser pane, and comes back to the same tab', async ($, on) => {
  const seen = world(on, { pieces: [READY], hasPane: true })

  const ran = await $.command.run({ command: 'sketch', args: '', ...COMPOSER })

  expect(ran.text).toContain('open in the Browser pane')
  expect(seen.tabs).toEqual([{ tabId: 'tab-1', origin: 'http://127.0.0.1:4100' }])
  // The pane shows it, so the helper never opens the system browser.
  expect(seen.posted.map(post => post.body)).not.toContain('{"action":"open"}')

  // Opening again selects the tab already there instead of adding one.
  const band = await $.ui.mount({ ...BAND, surface: 'desktop' })
  await band.press({ key: 'sketch' })
  await seen.settle()
  expect(seen.tabs).toHaveLength(1)
  expect(seen.paneCalls.at(-1)).toBe('tabs_select')
  expect(seen.said.at(-1)).toContain('open in the Browser pane')
  expect(seen.spawned).toHaveLength(1)
  await band.unmount()
  seen.release()
})

test('with no Node or Bun to run the helper, /sketch says so', async ($, on) => {
  const seen = world(on, { hasNoRuntime: true })

  const ran = await $.command.run({ command: 'sketch', args: '', ...COMPOSER })

  expect(seen.spawned.map(argv => argv[0])).toEqual(['node', 'bun'])
  expect(ran.text).toContain('needs Node.js 18')
})

test('in a cloud session /sketch explains that it needs a local one', async ($, on) => {
  const seen = world(on, { pieces: [READY], variables: { CLAUDE_CODE_REMOTE: 'true' } })

  const ran = await $.command.run({ command: 'sketch', args: '', ...COMPOSER })

  expect(ran.text).toContain('runs in the cloud')
  expect(seen.spawned).toHaveLength(0)
})

const BAND = {
  plugin: 'sketchpad',
  component: 'AbovePrompt',
  props: {
    hasSurvey: false,
    isWorking: false,
    maxRows: 6,
    bodyColumns: 100,
    scroll: { offset: 0, bodyRows: 6 },
    view: {},
  },
} as const

test('the Sketch button above the prompt opens the canvas, then offers to reopen or close it', async ($, on) => {
  const seen = world(on, { pieces: [READY] })

  for (const surface of ['terminal', 'desktop'] as const) {
    const band = await $.ui.mount({ ...BAND, surface })
    const isFirst = seen.spawned.length === 0
    expect((await band.find({ key: 'sketch' }))?.text).toBe(isFirst ? 'Sketch' : 'Open canvas')

    await band.press({ key: 'sketch' })
    await seen.settle()

    // One helper however many times, and on whichever surface, it is pressed.
    expect(seen.spawned).toHaveLength(1)
    expect((await band.find({ key: 'sketch' }))?.text).toBe('Open canvas')
    expect(await band.find({ key: 'stop' })).toBeDefined()
    await band.unmount()
  }
  expect(seen.posted.at(-1)?.body).toBe('{"action":"open"}')
  expect(seen.said.at(-1)).toContain('Sketchpad is open in your browser')
  seen.release()
})

test('in a cloud session the Sketch button says why it cannot open the canvas', async ($, on) => {
  const seen = world(on, { variables: { CLAUDE_CODE_REMOTE: 'true' } })

  const band = await $.ui.mount({ ...BAND, surface: 'desktop' })
  await band.press({ key: 'sketch' })

  expect(seen.spawned).toHaveLength(0)
  expect(seen.said.at(-1)).toContain('runs in the cloud')
  expect((await band.find({ key: 'sketch' }))?.text).toBe('Sketch')
})
