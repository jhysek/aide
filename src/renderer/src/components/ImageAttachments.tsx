import { useCallback, useEffect, useRef, useState, type ClipboardEvent, type DragEvent } from 'react'
import { Paperclip, X } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui'
import { cn } from '@/lib/cn'
import { IMAGE_MIME_TYPES, MAX_IMAGES_PER_PROMPT, MAX_IMAGE_BYTES, type ImageUpload } from '@shared/types'

export interface PendingImage {
  id: string
  file: File
  /** Object URL for the thumbnail. */
  url: string
}

const isImage = (f: File) => (IMAGE_MIME_TYPES as readonly string[]).includes(f.type)

/** Filters files to acceptable images, toasting about the rejected ones. */
export function filterImages(files: File[], existing = 0): File[] {
  const ok: File[] = []
  for (const f of files) {
    if (!isImage(f)) toast.error(`${f.name || 'File'} is not a supported image (PNG, JPEG, GIF or WebP).`)
    else if (f.size > MAX_IMAGE_BYTES) toast.error(`${f.name || 'Image'} is larger than ${MAX_IMAGE_BYTES / 1024 / 1024} MB.`)
    else if (existing + ok.length >= MAX_IMAGES_PER_PROMPT) {
      toast.error(`At most ${MAX_IMAGES_PER_PROMPT} images at a time.`)
      break
    } else ok.push(f)
  }
  return ok
}

export async function filesToUploads(files: File[]): Promise<ImageUpload[]> {
  return Promise.all(
    files.map(async (f) => ({ name: f.name || 'image', mimeType: f.type, data: new Uint8Array(await f.arrayBuffer()) }))
  )
}

/** Paste / drop handlers that hand image files to `onFiles`; plain text paste is left alone. */
export function useImageDropHandlers(onFiles: (files: File[]) => void) {
  const onPaste = (e: ClipboardEvent) => {
    const files = Array.from(e.clipboardData?.files ?? []).filter(isImage)
    if (!files.length) return
    e.preventDefault()
    onFiles(files)
  }
  const hasFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes('Files')
  const onDragOver = (e: DragEvent) => {
    if (hasFiles(e)) e.preventDefault()
  }
  const onDrop = (e: DragEvent) => {
    const files = Array.from(e.dataTransfer?.files ?? []).filter(isImage)
    if (!hasFiles(e)) return
    e.preventDefault()
    if (files.length) onFiles(files)
    else toast.error('Only PNG, JPEG, GIF or WebP images can be attached.')
  }
  return { onPaste, onDragOver, onDrop }
}

export function usePendingImages() {
  const [items, setItems] = useState<PendingImage[]>([])
  const itemsRef = useRef(items)
  itemsRef.current = items

  const add = useCallback((files: File[]) => {
    const ok = filterImages(files, itemsRef.current.length)
    if (!ok.length) return
    setItems((cur) => [
      ...cur,
      ...ok.map((file) => ({ id: Math.random().toString(36).slice(2), file, url: URL.createObjectURL(file) }))
    ])
  }, [])
  const remove = useCallback((id: string) => {
    setItems((cur) => {
      cur.filter((i) => i.id === id).forEach((i) => URL.revokeObjectURL(i.url))
      return cur.filter((i) => i.id !== id)
    })
  }, [])
  const clear = useCallback(() => {
    itemsRef.current.forEach((i) => URL.revokeObjectURL(i.url))
    setItems([])
  }, [])
  useEffect(() => () => itemsRef.current.forEach((i) => URL.revokeObjectURL(i.url)), [])
  const toUploads = useCallback(() => filesToUploads(itemsRef.current.map((i) => i.file)), [])

  return { items, add, remove, clear, toUploads }
}

export function ThumbStrip({
  items,
  onRemove,
  onOpen,
  className
}: {
  items: { id: string; url: string; name?: string }[]
  onRemove?: (id: string) => void
  onOpen?: (id: string) => void
  className?: string
}) {
  if (!items.length) return null
  return (
    <div className={cn('flex flex-wrap gap-2', className)}>
      {items.map((it) => (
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
              title="Remove image"
              onClick={() => onRemove(it.id)}
              className="absolute top-0.5 right-0.5 flex h-4 w-4 items-center justify-center rounded-full bg-black/70 text-white opacity-0 transition-opacity group-hover:opacity-100"
            >
              <X size={10} />
            </button>
          )}
        </div>
      ))}
    </div>
  )
}

export function AttachButton({ onFiles, disabled, title = 'Attach images' }: { onFiles: (files: File[]) => void; disabled?: boolean; title?: string }) {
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
        accept={IMAGE_MIME_TYPES.join(',')}
        onChange={(e) => {
          const files = Array.from(e.target.files ?? [])
          e.target.value = ''
          if (files.length) onFiles(files)
        }}
      />
    </>
  )
}
