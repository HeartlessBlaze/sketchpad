// The Sketchpad canvas page: Excalidraw, plus one bar that sends the drawing
// to the Claude Code session that opened it. Built into ../app by build.mjs.
import { useCallback, useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { Excalidraw, exportToBlob, serializeAsJSON } from '@excalidraw/excalidraw'
import '@excalidraw/excalidraw/index.css'
import './sketchpad.css'

// Claude reads images best at up to about 1568 px on the long edge. Small
// drawings (an icon) are doubled so thin strokes stay readable.
const LONG_EDGE = 1568
const PADDING = 24
const AUTOSAVE_MS = 800

const api = path => new URL(path, document.baseURI).href

const post = async (path, body) => {
  const response = await fetch(api(path), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  const answer = await response.json().catch(() => ({}))
  if (!response.ok) {
    throw new Error(answer.error ?? `The session answered ${response.status}.`)
  }

  return answer
}

const toBase64 = blob =>
  new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '')
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(blob)
  })

const fit = (width, height) => {
  const scale = Math.min(2, LONG_EDGE / Math.max(width, height))

  return {
    width: Math.round(width * scale),
    height: Math.round(height * scale),
    scale,
  }
}

function App({ initialScene }) {
  const excalidraw = useRef(null)
  const autosave = useRef(0)
  const isSending = useRef(false)
  const [note, setNote] = useState('')
  const [info, setInfo] = useState({ project: '', brief: '' })
  const [status, setStatus] = useState({ kind: 'idle', text: '' })

  const refresh = useCallback(() => {
    fetch(api('info'))
      .then(response => response.json())
      .then(setInfo)
      .catch(() =>
        setStatus({
          kind: 'error',
          text: 'The Claude Code session that opened this page has ended.',
        }),
      )
  }, [])

  useEffect(() => {
    refresh()
    window.addEventListener('focus', refresh)

    return () => window.removeEventListener('focus', refresh)
  }, [refresh])

  const scene = useCallback(() => {
    const canvas = excalidraw.current
    const elements = canvas.getSceneElements()

    return {
      elements,
      appState: canvas.getAppState(),
      files: canvas.getFiles(),
    }
  }, [])

  const onChange = useCallback(() => {
    window.clearTimeout(autosave.current)
    autosave.current = window.setTimeout(() => {
      if (excalidraw.current === null) {
        return
      }
      const { elements, appState, files } = scene()
      post('autosave', {
        scene: serializeAsJSON(elements, appState, files, 'local'),
      }).catch(() => {})
    }, AUTOSAVE_MS)
  }, [scene])

  const send = useCallback(async () => {
    if (excalidraw.current === null || isSending.current) {
      return
    }
    const { elements, appState, files } = scene()
    if (elements.length === 0) {
      setStatus({ kind: 'error', text: 'Nothing to send yet. Draw something first.' })

      return
    }
    isSending.current = true
    setStatus({ kind: 'sending', text: 'Sending…' })
    try {
      const blob = await exportToBlob({
        elements,
        files,
        mimeType: 'image/png',
        exportPadding: PADDING,
        getDimensions: fit,
        // Always a light image on white, whatever theme the canvas is in:
        // that is what reads most reliably.
        appState: {
          ...appState,
          exportBackground: true,
          exportWithDarkMode: false,
          exportEmbedScene: false,
          viewBackgroundColor: '#ffffff',
        },
      })
      const answer = await post('submit', {
        png: await toBase64(blob),
        scene: serializeAsJSON(elements, appState, files, 'local'),
        note: note.trim(),
      })
      setNote('')
      setStatus({ kind: 'sent', text: `Sent to Claude as ${answer.name}` })
    } catch (error) {
      setStatus({ kind: 'error', text: `Not sent. ${error.message}` })
    } finally {
      isSending.current = false
    }
  }, [note, scene])

  useEffect(() => {
    const onKey = event => {
      if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
        event.preventDefault()
        event.stopPropagation()
        void send()
      }
    }
    window.addEventListener('keydown', onKey, true)

    return () => window.removeEventListener('keydown', onKey, true)
  }, [send])

  return (
    <div className="sketchpad">
      <header className="sketchpad-bar">
        <div className="sketchpad-title">
          <strong>Sketchpad</strong>
          {info.project !== '' && <span>→ Claude Code in {info.project}</span>}
        </div>
        <input
          className="sketchpad-note"
          type="text"
          value={note}
          maxLength={2000}
          placeholder={
            info.brief !== ''
              ? `Claude asks: ${info.brief}`
              : 'Note for Claude (optional): what is this, what should it do with it?'
          }
          aria-label="Note for Claude"
          onChange={event => setNote(event.target.value)}
          onKeyDown={event => {
            if (event.key === 'Enter') {
              event.preventDefault()
              void send()
            }
          }}
        />
        <span
          className={`sketchpad-status sketchpad-status-${status.kind}`}
          role="status"
        >
          {status.text}
        </span>
        <button
          className="sketchpad-send"
          type="button"
          disabled={status.kind === 'sending'}
          title="Send the drawing to Claude (Ctrl/Cmd + Enter)"
          onClick={() => void send()}
        >
          Send to Claude
        </button>
      </header>
      <main className="sketchpad-canvas">
        <Excalidraw
          excalidrawAPI={instance => {
            excalidraw.current = instance
          }}
          initialData={initialScene}
          onChange={onChange}
          UIOptions={{ canvasActions: { saveToActiveFile: false } }}
        />
      </main>
    </div>
  )
}

const boot = async () => {
  // The session keeps the drawing while it runs, so closing the tab and
  // opening the canvas again continues where it stopped.
  const kept = await fetch(api('scene'))
    .then(response => (response.ok ? response.json() : null))
    .catch(() => null)
  const initialScene =
    kept === null
      ? { appState: { viewBackgroundColor: '#ffffff' } }
      : {
          elements: kept.elements ?? [],
          files: kept.files ?? {},
          appState: {
            viewBackgroundColor: kept.appState?.viewBackgroundColor ?? '#ffffff',
            gridSize: kept.appState?.gridSize ?? null,
          },
          scrollToContent: true,
        }

  createRoot(document.getElementById('root')).render(<App initialScene={initialScene} />)
}

void boot()
