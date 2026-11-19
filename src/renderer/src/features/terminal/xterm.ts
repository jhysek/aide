import { Terminal } from '@xterm/xterm'
import { WebglAddon } from '@xterm/addon-webgl'

export const TERMINAL_BG = '#18181f'
const BG = TERMINAL_BG

/** xterm configured like the terminal panel (fonts, colors, scrollback). */
export function createXterm(): Terminal {
  return new Terminal({
    fontFamily: '"JetBrains Mono Variable", ui-monospace, monospace',
    fontSize: 12.5,
    lineHeight: 1.25,
    cursorBlink: true,
    cursorStyle: 'bar',
    allowProposedApi: true,
    scrollback: 10000,
    macOptionIsMeta: true,
    theme: {
      background: BG,
      foreground: '#e6e6ee',
      cursor: '#b9b0ff',
      cursorAccent: BG,
      selectionBackground: 'rgba(139,123,255,0.35)',
      black: '#1b1b24',
      brightBlack: '#5c5c68',
      red: '#f2555a',
      brightRed: '#ff7b7f',
      green: '#3ddc97',
      brightGreen: '#6ff0b5',
      yellow: '#f5b544',
      brightYellow: '#ffd27a',
      blue: '#7aa2ff',
      brightBlue: '#a5c0ff',
      magenta: '#b48cff',
      brightMagenta: '#d0b5ff',
      cyan: '#3cc8f0',
      brightCyan: '#7fdcf7',
      white: '#d6d6e0',
      brightWhite: '#ffffff'
    }
  })
}

/** Opens `term` in `el` with the WebGL renderer when available. */
export function openXterm(term: Terminal, el: HTMLElement): void {
  term.open(el)
  try {
    const webgl = new WebglAddon()
    webgl.onContextLoss(() => webgl.dispose())
    term.loadAddon(webgl)
  } catch {
    // canvas renderer fallback
  }
}
