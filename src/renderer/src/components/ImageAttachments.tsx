import { useCallback, useEffect, useRef, useState, type ClipboardEvent, type DragEvent } from 'react'
import { Download, FileText, Paperclip, X } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui'
import { cn } from '@/lib/cn'
import {
  ATTACHMENT_ACCEPT,
  attachmentExtension,
  isImageAttachment,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS_PER_PROMPT,
  normalizeAttachmentMimeType,
  type AttachmentUpload
} from '@shared/types'

export interface PendingAttachment {
  id: string
  file: File
  name: string
  mimeType: string
  isImage: boolean
  /** Object URL for image thumbnails; empty for documents. */
  url: string
}

export type PendingImage = PendingAttachment

const isImageFile = (f: File) => isImageAttachment({ name: f.name, mimeType: f.type })
const isSupportedFile = (f: File) => normalizeAttachmentMimeType(f.name, f.type) !== null

/** Filters files to acceptable attachments (images, Markdown, TXT, PDF), toasting about rejected ones. */
export function filterAttachments(files: File[], existing = 0): File[] {
  const ok: File[] = []
  for (const f of files) {
    if (!isSupportedFile(f)) toast.error(`${f.name || 'File'} is not a supported attachment (PNG, JPEG, GIF, WebP, Markdown, TXT or PDF).`)
    else if (f.size === 0) toast.error(`${f.name || 'File'} is empty.`)
    else if (f.size > MAX_ATTACHMENT_BYTES) toast.error(`${f.name || 'File'} is larger than ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB.`)
    else if (existing + ok.length >= MAX_ATTACHMENTS_PER_PROMPT) {
      toast.error(`At most ${MAX_ATTACHMENTS_PER_PROMPT} attachments at a time.`)
      break
    } else ok.push(f)
  }
  return ok
}

export const filterImages = filterAttachments

export async function filesToUploads(files: File[]): Promise<AttachmentUpload[]> {
  return Promise.all(
    files.map(async (f) => ({
      name: f.name || 'attachment',
      mimeType: normalizeAttachmentMimeType(f.name, f.type) ?? f.type,
      data: new Uint8Array(await f.arrayBuffer())
    }))
  )
}

/** Triggers a browser download from a `data:` URL using the given safe filename and revokes any object URL. */
export function downloadDataUrl(dataUrl: string, filename: string, mimeType?: string): void {
  const a = document.createElement('a')
  a.download = filename
  const idx = dataUrl.indexOf(';base64,')
  let revokeUrl: string | null = null
  if (idx !== -1) {
    const bin = atob(dataUrl.slice(idx + 8))
    const bytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
    const type = mimeType || dataUrl.slice(5, idx) || 'application/octet-stream'
    revokeUrl = URL.createObjectURL(new Blob([bytes], { type }))
    a.href = revokeUrl
  } else {
    a.href = dataUrl
  }
  document.body.appendChild(a)
  a.click()
  a.remove()
  if (revokeUrl) setTimeout(() => URL.revokeObjectURL(revokeUrl), 1000)
}

/** Paste / drop handlers: paste intercepts clipboard images (leaving text paste alone); drop forwards all files for validation. */
export function useAttachmentDropHandlers(onFiles: (files: File[]) => void) {
  const onPaste = (e: ClipboardEvent) => {
    const files = Array.from(e.clipboardData?.files ?? []).filter(isImageFile)
    if (!files.length) return
    e.preventDefault()
    onFiles(files)
  }
  const hasFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes('Files')
  const onDragOver = (e: DragEvent) => {
    if (hasFiles(e)) e.preventDefault()
  }
  const onDrop = (e: DragEvent) => {
    if (!hasFiles(e)) return
    e.preventDefault()
    const files = Array.from(e.dataTransfer?.files ?? [])
    if (files.length) onFiles(files)
    else toast.error('Only PNG, JPEG, GIF, WebP, Markdown, TXT or PDF files can be attached.')
  }
  return { onPaste, onDragOver, onDrop }
}

export const useImageDropHandlers = useAttachmentDropHandlers

export function usePendingAttachments() {
  const [items, setItems] = useState<PendingAttachment[]>([])
  const itemsRef = useRef(items)
  itemsRef.current = items

  const add = useCallback((files: File[]) => {
    const ok = filterAttachments(files, itemsRef.current.length)
    if (!ok.length) return
    setItems((cur) => [
      ...cur,
      ...ok.map((file) => {
        const isImage = isImageFile(file)
        return {
          id: Math.random().toString(36).slice(2),
          file,
          name: file.name || 'attachment',
          mimeType: normalizeAttachmentMimeType(file.name, file.type) ?? file.type,
          isImage,
          url: isImage ? URL.createObjectURL(file) : ''
        }
      })
    ])
  }, [])
  const remove = useCallback((id: string) => {
    setItems((cur) => {
      cur.filter((i) => i.id === id && i.url).forEach((i) => URL.revokeObjectURL(i.url))
      return cur.filter((i) => i.id !== id)
    })
  }, [])
  const clear = useCallback(() => {
    itemsRef.current.forEach((i) => { if (i.url) URL.revokeObjectURL(i.url) })
    setItems([])
  }, [])
  useEffect(() => () => itemsRef.current.forEach((i) => { if (i.url) URL.revokeObjectURL(i.url) }), [])
  const toUploads = useCallback(() => filesToUploads(itemsRef.current.map((i) => i.file)), [])

  return { items, add, remove, clear, toUploads }
}

export const usePendingImages = usePendingAttachments

function documentBadge(name?: string, mimeType?: string): string {
  const ext = attachmentExtension(name ?? '').slice(1).toUpperCase()
  if (ext === 'MARKDOWN') return 'MD'
  if (ext) return ext
  if (mimeType === 'application/pdf') return 'PDF'
  if (mimeType === 'text/markdown') return 'MD'
  return 'TXT'
}

export interface AttachmentItem {
  id: string
  url: string
  name?: string
  mimeType?: string
  isImage?: boolean
}

export function ThumbStrip({
  items,
  onRemove,
  onOpen,
  onDownload,
  downloadingId,
  className
}: {
  items: AttachmentItem[]
  onRemove?: (id: string) => void
  onOpen?: (id: string) => void
  onDownload?: (id: string) => void
  downloadingId?: string | null
  className?: string
}) {
  if (!items.length) return null
  return (
    <div className={cn('flex flex-wrap gap-2', className)}>
      {items.map((it) => {
        const image = it.isImage ?? (it.mimeType ? isImageAttachment({ name: it.name, mimeType: it.mimeType }) : Boolean(it.url))
        if (image) {
          return (
            <div key={it.id} className="group relative h-14 w-14 shrink-0 overflow-hidden rounded-lg border border-line bg-white/[0.04]">
              {it.url ? (
                <img
                  src={it.url}
                  alt={it.name ?? 'attachment'}
                  draggable={false}
                  onClick={onOpen ? () => onOpen(it.id) : undefined}
                  className={cn('h-full w-full object-cover', onOpen && 'cursor-zoom-in')}
                />
              ) : null}
              {onRemove && (
                <button
                  type="button"
                  title="Remove attachment"
                  onClick={() => onRemove(it.id)}
                  className="absolute top-0.5 right-0.5 flex h-4 w-4 items-center justify-center rounded-full bg-black/70 text-white opacity-0 transition-opacity group-hover:opacity-100"
                >
                  <X size={10} />
                </button>
              )}
            </div>
          )
        }
        const badge = documentBadge(it.name, it.mimeType)
        const label = it.name || 'Document'
        const isDownloading = downloadingId === it.id
        return (
          <div
            key={it.id}
            className="group relative flex h-14 max-w-[220px] shrink-0 items-center gap-2 rounded-lg border border-line bg-white/[0.04] px-2.5 pr-6"
          >
            {onDownload ? (
              <button
                type="button"
                disabled={isDownloading}
                onClick={() => onDownload(it.id)}
                title={isDownloading ? `Downloading ${label}…` : `Download ${label}`}
                className="flex min-w-0 items-center gap-2 text-left text-fg/90 hover:text-fg disabled:opacity-60"
              >
                <FileText size={16} className="shrink-0 text-muted" />
                <div className="min-w-0">
                  <div className="truncate text-[12px] font-medium">{label}</div>
                  <div className="flex items-center gap-1 text-[10px] text-faint">
                    <span>{badge}</span>
                    <Download size={10} />
                  </div>
                </div>
              </button>
            ) : (
              <div className="flex min-w-0 items-center gap-2" title={label}>
                <FileText size={16} className="shrink-0 text-muted" />
                <div className="min-w-0">
                  <div className="truncate text-[12px] font-medium text-fg/90">{label}</div>
                  <div className="text-[10px] text-faint">{badge}</div>
                </div>
              </div>
            )}
            {onRemove && (
              <button
                type="button"
                title="Remove attachment"
                onClick={() => onRemove(it.id)}
                className="absolute top-0.5 right-0.5 flex h-4 w-4 items-center justify-center rounded-full bg-black/70 text-white opacity-0 transition-opacity group-hover:opacity-100"
              >
                <X size={10} />
              </button>
            )}
          </div>
        )
      })}
    </div>
  )
}

export function AttachButton({ onFiles, disabled, title = 'Attach images or documents' }: { onFiles: (files: File[]) => void; disabled?: boolean; title?: string }) {
  const ref = useRef<HTMLInputElement>(null)
  return (
    <>
      <Button type="button" variant="ghost" size="icon" title={title} disabled={disabled} onClick={() => ref.current?.click()}>
        <Paperclip size={14} />
      </Button>
      <input
        ref={ref}
        type="file"
        multiple
        hidden
        accept={ATTACHMENT_ACCEPT}
        onChange={(e) => {
          const files = Array.from(e.target.files ?? [])
          e.target.value = ''
          if (files.length) onFiles(files)
        }}
      />
    </>
  )
}
