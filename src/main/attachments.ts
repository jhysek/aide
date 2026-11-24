import { randomBytes } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, isAbsolute, join, relative, resolve } from 'node:path'
import {
  attachmentExtension,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS_PER_PROMPT,
  normalizeAttachmentMimeType,
  type AttachmentUpload,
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
  'image/webp': 'webp',
  'text/markdown': 'md',
  'text/plain': 'txt',
  'application/pdf': 'pdf'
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

/** Throws a clear error when an upload is not an acceptable attachment. */
export function validateAttachments(uploads: AttachmentUpload[]): void {
  if (uploads.length > MAX_ATTACHMENTS_PER_PROMPT) {
    throw new Error(`You can attach at most ${MAX_ATTACHMENTS_PER_PROMPT} attachments at a time.`)
  }
  for (const u of uploads) {
    const label = safeName(u.name, 'attachment')
    if (!normalizeAttachmentMimeType(u.name, u.mimeType)) {
      throw new Error(`${label}: unsupported attachment type "${u.mimeType || 'unknown'}". Use PNG, JPEG, GIF, WebP, Markdown, TXT or PDF.`)
    }
    const size = u.data ? toBuffer(u.data).byteLength : 0
    if (size === 0) throw new Error(`${label}: the file is empty.`)
    if (size > MAX_ATTACHMENT_BYTES) {
      throw new Error(`${label}: the file is larger than ${Math.round(MAX_ATTACHMENT_BYTES / 1024 / 1024)} MB.`)
    }
  }
}

export const validateImages = validateAttachments

export function saveAttachments(taskId: string, uploads: AttachmentUpload[], kind: 'task' | 'followup' | 'chat'): TaskAttachment[] {
  validateAttachments(uploads)
  if (!/^[A-Za-z0-9_-]+$/.test(taskId)) throw new Error('Invalid task id.')
  const dir = join(getRoot(), taskId)
  mkdirSync(dir, { recursive: true })
  return uploads.map((u) => {
    const id = randomId()
    const buf = toBuffer(u.data)
    const mimeType = normalizeAttachmentMimeType(u.name, u.mimeType)!
    const ext = mimeType === 'text/markdown' && attachmentExtension(u.name) === '.markdown' ? 'markdown' : EXT[mimeType]
    const path = join(dir, `${kind}-${id}.${ext}`)
    writeFileSync(path, buf)
    return {
      id,
      name: safeName(u.name, `attachment.${ext}`),
      path,
      mimeType,
      size: buf.byteLength,
      createdAt: Date.now()
    }
  })
}

export const saveImages = saveAttachments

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

/** Copies attachments to another task's folder, so deleting either task keeps the other's files. */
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
