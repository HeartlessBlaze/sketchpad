# Sketchpad

A Claude Code mod: sketch in an Excalidraw canvas and send the drawing to
Claude, which reads it as an image. Made for quick UI layouts, wireframes and
icon ideas.

## Use

- Click **Sketch** in the band above the prompt, or type `/sketch`: the canvas
  opens in your browser.
- Draw. Optionally type a note in the bar at the top ("make this the settings
  page", "which of these two icons reads better at 16 px?").
- Press **Send to Claude** (or Ctrl/Cmd + Enter). The drawing arrives in the
  session as your next message and Claude opens it.
- Keep the tab open and send again as often as you like. `/sketch` brings the
  tab back if you closed it, with the drawing still there, as does the band's
  **Open canvas** button. **Close** (or `/sketch stop`) closes the canvas; it
  also closes when the session ends.

Claude can open the canvas too: the mod gives it a `sketch` tool, so "let me
sketch it for you" or a question a drawing would answer faster can end with
the canvas opening by itself.

## Install

Built and tested on Claude Code 2.1.289. Needs Node.js 18+ (with npm) on your PATH.

Type this at the prompt of a Claude Code session:

```
/plugin install sketchpad --marketplace HeartlessBlaze/sketchpad
```

Answer `y` to add the marketplace, then pick a scope. The first time you open
the canvas, Sketchpad builds its drawing page by itself. This needs an
internet connection and takes a minute or two; later starts are instant.

### Installing from a folder instead

Unpack the folder somewhere permanent, for example `~/claude-mods/sketchpad`,
then either:

- for one session: `claude --plugin-dir ~/claude-mods/sketchpad`
- for every session, the desktop app's included: add the folder to the `env`
  block of `~/.claude/settings.json`

  ```json
  { "env": { "CLAUDE_CODE_PLUGIN_DIRS": "/Users/you/claude-mods/sketchpad" } }
  ```

Use the absolute path. The session must run on your own computer: in a cloud
or SSH session there is no local browser to open, and `/sketch` says so.

## What it does on your machine

- Starts a small helper (`canvas/server.mjs`) that serves the canvas page on
  `127.0.0.1` at a random port, behind a random token in the address. Only a
  browser on this machine holding that address can reach it.
- The page is self-contained: Excalidraw and its fonts ship in `canvas/app`,
  and the page is not allowed to contact any other host. Nothing you draw
  leaves your machine except as the image Claude reads.
- Each drawing you send is saved in the project as
  `.claude/sketches/sketch-<date>-<time>.png`, with its editable
  `.excalidraw` source beside it (open it at excalidraw.com or with the
  canvas's own Open). That folder gets a `.gitignore` so sketches stay out of
  commits; delete the `.gitignore` to keep them in the repository.

## Files

| Path | What it is |
| --- | --- |
| `hooks/register.ts` | The mod: the Sketch button, the `/sketch` command, the `sketch` tool, the helper's life |
| `types/index.d.ts` | The one value the mod keeps in the session's state |
| `hooks/sketchpad.test.ts` | Its tests: `claude plugin test <this folder>` |
| `canvas/server.mjs` | The helper: serves the page, saves drawings, no dependencies |
| `canvas/app/` | The built canvas page |
| `canvas/src/` | The page's source; `npm install && node build.mjs` there rebuilds `canvas/app` |

## Limits

- The canvas is a browser tab, not a pane inside Claude Code: a mod draws
  with text elements only and cannot host a drawing surface.
- The hand-drawn Chinese/Japanese/Korean font (13 MB) is left out; text in
  those scripts uses a system font.
- Mods are an early-access part of Claude Code, so a later release may need
  this one adjusted.
