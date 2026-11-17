import { forwardRef, useCallback, useEffect, useId, useImperativeHandle, useLayoutEffect, useRef, useState, type KeyboardEvent, type TextareaHTMLAttributes } from 'react'
import { createPortal } from 'react-dom'
import { Textarea } from '@/components/ui'
import { findMentionAt } from '@shared/fileSearch'

type Props = Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, 'value' | 'onChange'> & {
  value: string
  onValueChange: (value: string) => void
  projectId: string | null | undefined
}

const MIRROR_PROPS = ['boxSizing', 'width', 'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft', 'fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'letterSpacing', 'lineHeight', 'textTransform', 'wordSpacing', 'textIndent', 'tabSize'] as const

/** Viewport coordinates of the character at `index` (standard mirror-div technique). */
function caretCoords(ta: HTMLTextAreaElement, index: number): { left: number; top: number; height: number } {
  const style = getComputedStyle(ta)
  const div = document.createElement('div')
  for (const p of MIRROR_PROPS) div.style[p as any] = style[p as any]
  div.style.position = 'absolute'
  div.style.visibility = 'hidden'
  div.style.whiteSpace = 'pre-wrap'
  div.style.overflowWrap = 'break-word'
  div.textContent = ta.value.slice(0, index)
  const marker = document.createElement('span')
  marker.textContent = '​'
  div.appendChild(marker)
  document.body.appendChild(div)
  const lineHeight = parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.4
  const rect = ta.getBoundingClientRect()
  const left = rect.left + marker.offsetLeft - ta.scrollLeft
  const top = rect.top + marker.offsetTop - ta.scrollTop
  document.body.removeChild(div)
  return { left, top, height: lineHeight }
}

const insertText = (path: string) => (/\s/.test(path) ? `@"${path}" ` : `@${path} `)

function Highlighted({ path, query }: { path: string; query: string }) {
  const trimmed = path.endsWith('/') ? path.slice(0, -1) : path
  const cut = trimmed.lastIndexOf('/') + 1
  const dir = path.slice(0, cut)
  const name = path.slice(cut)
  const mark = (text: string, offset: number) => {
    const i = query ? path.toLowerCase().indexOf(query.toLowerCase()) : -1
    if (i < 0 || i + query.length <= offset || i >= offset + text.length) return text
    const a = Math.max(0, i - offset)
    const b = Math.min(text.length, i + query.length - offset)
    return <>{text.slice(0, a)}<span className="text-accent">{text.slice(a, b)}</span>{text.slice(b)}</>
  }
  return (
    <span className="truncate">
      <span className="text-faint">{mark(dir, 0)}</span>
      <span className="font-semibold text-fg">{mark(name, cut)}</span>
    </span>
  )
}

/** Textarea that autocompletes `@path` mentions with files from the whole project folder. */
export const FileMentionTextarea = forwardRef<HTMLTextAreaElement, Props>(function FileMentionTextarea(
  { value, onValueChange, projectId, onKeyDown, onBlur, onFocus, onSelect, onClick, ...rest },
  ref
) {
  const taRef = useRef<HTMLTextAreaElement>(null)
  useImperativeHandle(ref, () => taRef.current as HTMLTextAreaElement)
  const listId = useId()
  const [mention, setMention] = useState<{ start: number; query: string } | null>(null)
  const [results, setResults] = useState<string[]>([])
  const [active, setActive] = useState(0)
  const [pos, setPos] = useState<{ left: number; top: number; height: number } | null>(null)
  const [dismissed, setDismissed] = useState<number | null>(null)
  const reqId = useRef(0)
  const pendingCaret = useRef<number | null>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const [popupH, setPopupH] = useState(0)

  const open = !!mention && !!projectId && dismissed !== mention.start && (results.length > 0 || mention.query.length > 0)

  const detect = useCallback(() => {
    const ta = taRef.current
    if (!ta || document.activeElement !== ta || ta.selectionStart !== ta.selectionEnd) return setMention(null)
    const m = findMentionAt(ta.value, ta.selectionStart)
    setMention((prev) => (prev && m && prev.start === m.start && prev.query === m.query ? prev : m))
    if (m) setPos(caretCoords(ta, m.start))
  }, [])

  // Re-detect after value changes (typing, programmatic edits).
  useEffect(() => { detect() }, [value, detect])

  useLayoutEffect(() => {
    if (pendingCaret.current !== null && taRef.current) {
      taRef.current.setSelectionRange(pendingCaret.current, pendingCaret.current)
      pendingCaret.current = null
    }
  })

  useEffect(() => {
    if (!mention || !projectId) {
      reqId.current++
      setResults([])
      return
    }
    const id = ++reqId.current
    const t = setTimeout(() => {
      window.aide.projects.searchFiles(projectId, mention.query).then(
        (r) => { if (id === reqId.current) { setResults(r); setActive(0) } },
        () => { if (id === reqId.current) setResults([]) }
      )
    }, 80)
    return () => clearTimeout(t)
  }, [mention?.start, mention?.query, projectId])

  useEffect(() => { if (dismissed !== null && mention?.start !== dismissed) setDismissed(null) }, [mention, dismissed])

  useLayoutEffect(() => { setPopupH(listRef.current?.offsetHeight ?? 0) }, [open, results])

  useEffect(() => {
    listRef.current?.querySelector(`[data-idx="${active}"]`)?.scrollIntoView({ block: 'nearest' })
  }, [active, results])

  const pick = (path: string) => {
    const ta = taRef.current
    if (!ta || !mention) return
    const caret = ta.selectionStart
    const insert = insertText(path)
    const next = value.slice(0, mention.start) + insert + value.slice(caret)
    pendingCaret.current = mention.start + insert.length
    setMention(null)
    setResults([])
    onValueChange(next)
  }

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (open && !(e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing) {
      const stop = () => { e.preventDefault(); e.stopPropagation() }
      if (e.key === 'ArrowDown' && results.length) { stop(); setActive((a) => (a + 1) % results.length); return }
      if (e.key === 'ArrowUp' && results.length) { stop(); setActive((a) => (a - 1 + results.length) % results.length); return }
      if ((e.key === 'Enter' || e.key === 'Tab') && results.length) { stop(); pick(results[Math.min(active, results.length - 1)]); return }
      if (e.key === 'Escape') { stop(); setDismissed(mention!.start); return }
    }
    onKeyDown?.(e)
  }

  let style: React.CSSProperties = {}
  if (open && pos) {
    const width = 420
    const h = popupH || 200
    const left = Math.max(8, Math.min(pos.left, window.innerWidth - width - 8))
    const below = pos.top + pos.height + 4
    const top = below + h > window.innerHeight - 8 && pos.top - h - 4 > 8 ? pos.top - h - 4 : Math.max(8, Math.min(below, window.innerHeight - h - 8))
    style = { left, top, width }
  }

  return (
    <>
      <Textarea
        {...rest}
        ref={taRef}
        value={value}
        onChange={(e) => onValueChange(e.target.value)}
        onKeyDown={handleKeyDown}
        onBlur={(e) => { setMention(null); onBlur?.(e) }}
        onFocus={(e) => { detect(); onFocus?.(e) }}
        onSelect={(e) => { detect(); onSelect?.(e) }}
        onClick={(e) => { detect(); onClick?.(e) }}
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-activedescendant={open && results.length ? `${listId}-${active}` : undefined}
      />
      {open && pos && createPortal(
        <div
          ref={listRef}
          id={listId}
          role="listbox"
          style={style}
          className="fixed z-[100] max-h-[232px] overflow-y-auto rounded-lg border border-line-strong bg-[#16161a] p-1 font-mono text-[12px] shadow-xl"
        >
          {results.length === 0 ? (
            <div className="px-2 py-1.5 text-faint">No matching files</div>
          ) : results.map((path, i) => (
            <div
              key={path}
              id={`${listId}-${i}`}
              data-idx={i}
              role="option"
              aria-selected={i === active}
              onMouseDown={(e) => { e.preventDefault(); pick(path) }}
              onMouseEnter={() => setActive(i)}
              className={`flex cursor-pointer items-center rounded-md px-2 py-1 ${i === active ? 'bg-white/[0.08]' : ''}`}
            >
              <Highlighted path={path} query={mention!.query} />
            </div>
          ))}
        </div>,
        document.body
      )}
    </>
  )
})
