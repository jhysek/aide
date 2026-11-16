import { randomBytes } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, isAbsolute, join, relative, resolve } from 'node:path'
import {
  IMAGE_MIME_TYPES,
  MAX_IMAGES_PER_PROMPT,
  MAX_IMAGE_BYTES,
  type ImageUpload,
  type TaskAttachment
} from '@shared/types'

let root: string | null = null

export function initAttachments(rootDir: string): void {
  root = resolve(rootDir)
  mkdirSync(root, { recursive: true })
}

function getRoot(): string {
  if (!root) throw new Error('Attachments not initialized')
  return root
}

const EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp'
}

function randomId(): string {
  return randomBytes(6).toString('hex')
}

function toBuffer(data: Uint8Array | ArrayBuffer): Buffer {
  return data instanceof ArrayBuffer ? Buffer.from(data) : Buffer.from(data.buffer, data.byteOffset, data.byteLength)
}

function safeName(name: string, fallback: string): string {
  const clean = String(name ?? '').replace(/[\\/\0]/g, '_').replace(/^\.+/, '').trim().slice(0, 120)
  return clean || fallback
}

/** Throws a clear error when an upload is not an acceptable image. */
export function validateImages(uploads: ImageUpload[]): void {
  if (uploads.length > MAX_IMAGES_PER_PROMPT) {
    throw new Error(`You can attach at most ${MAX_IMAGES_PER_PROMPT} images at a time.`)
  }
  for (const u of uploads) {
    const label = safeName(u.name, 'image')
    if (!(IMAGE_MIME_TYPES as readonly string[]).includes(u.mimeType)) {
      throw new Error(`${label}: unsupported image type "${u.mimeType}". Use PNG, JPEG, GIF or WebP.`)
    }
    const size = u.data ? toBuffer(u.data).byteLength : 0
    if (size === 0) throw new Error(`${label}: the image is empty.`)
    if (size > MAX_IMAGE_BYTES) {
      throw new Error(`${label}: the image is larger than ${Math.round(MAX_IMAGE_BYTES / 1024 / 1024)} MB.`)
    }
  }
}

export function saveImages(taskId: string, uploads: ImageUpload[], kind: 'task' | 'followup'): TaskAttachment[] {
  validateImages(uploads)
  if (!/^[A-Za-z0-9_-]+$/.test(taskId)) throw new Error('Invalid task id.')
  const dir = join(getRoot(), taskId)
  mkdirSync(dir, { recursive: true })
  return uploads.map((u) => {
    const id = randomId()
    const buf = toBuffer(u.data)
    const path = join(dir, `${kind}-${id}.${EXT[u.mimeType]}`)
    writeFileSync(path, buf)
    return {
      id,
      name: safeName(u.name, `image.${EXT[u.mimeType]}`),
      path,
      mimeType: u.mimeType,
      size: buf.byteLength,
      createdAt: Date.now()
    }
  })
}

function insideRoot(path: string): boolean {
  const rel = relative(getRoot(), resolve(path))
  return !!rel && !rel.startsWith('..') && !isAbsolute(rel)
}

export function removeAttachmentFile(path: string): void {
  if (!insideRoot(path)) return
  rmSync(path, { force: true })
}

export function removeTaskAttachments(taskId: string): void {
  if (!/^[A-Za-z0-9_-]+$/.test(taskId)) return
  rmSync(join(getRoot(), taskId), { recursive: true, force: true })
}

/** Copies attachments to another task's folder, so deleting either task keeps the other's images. */
export function copyAttachments(toTaskId: string, attachments: TaskAttachment[]): TaskAttachment[] {
  if (!/^[A-Za-z0-9_-]+$/.test(toTaskId)) throw new Error('Invalid task id.')
  const dir = join(getRoot(), toTaskId)
  const copied: TaskAttachment[] = []
  for (const att of attachments) {
    if (!insideRoot(att.path) || !existsSync(att.path)) continue
    mkdirSync(dir, { recursive: true })
    const path = join(dir, basename(att.path))
    copyFileSync(att.path, path)
    copied.push({ ...att, path })
  }
  return copied
}

export function readAsDataUrl(att: TaskAttachment): string {
  if (!insideRoot(att.path)) throw new Error('Attachment is outside the attachments folder.')
  return `data:${att.mimeType};base64,${readFileSync(att.path).toString('base64')}`
}
