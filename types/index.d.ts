// What Sketchpad keeps in the session's state: the band above the prompt
// reads it, so it redraws when the canvas opens or closes.
export type SketchpadIsOpen = boolean

declare module 'claude-code' {
  interface PluginState {
    sketchpad: { isOpen: SketchpadIsOpen }
  }
}
