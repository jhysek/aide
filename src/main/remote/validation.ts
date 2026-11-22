import { validateAttachments } from '../attachments'
import { ServiceError } from '../services/errors'
import { MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS_PER_PROMPT, type AgentConfig, type AttachmentUpload } from '@shared/types'

export type Validator<T> = (value: unknown) => T
export function invalid(message = 'Invalid parameters.'): never { throw new ServiceError('invalid_request', message) }
export const string = (max: number, nonEmpty = false): Validator<string> => (value) => {
  if (typeof value !== 'string' || value.length > max || (nonEmpty && !value.trim()) || value.includes('\0')) invalid('Invalid string.')
  return value
}
export const id: Validator<string> = (value) => {
  const result = string(128, true)(value)
  if (!/^[A-Za-z0-9_-]+$/.test(result)) invalid('Invalid identifier.')
  return result
}
export const boolean: Validator<boolean> = (value) => typeof value === 'boolean' ? value : invalid('Expected boolean.')
export const integer: Validator<number> = (value) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : invalid('Expected a nonnegative integer.')
export const optional = <T>(validator: Validator<T>): Validator<T | undefined> => (value) => value === undefined ? undefined : validator(value)
export const enumeration = <T extends string>(values: readonly T[]): Validator<T> => (value) => typeof value === 'string' && values.includes(value as T) ? value as T : invalid('Invalid enum value.')
export const array = <T>(validator: Validator<T>, max: number): Validator<T[]> => (value) => {
  if (!Array.isArray(value) || value.length > max) invalid('Invalid array.')
  return Array.from(value, validator)
}
export function object<S extends Record<string, Validator<unknown>>>(shape: S): Validator<{ [K in keyof S]: ReturnType<S[K]> }> {
  return (value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value) || ![null, Object.prototype].includes(Object.getPrototypeOf(value))) invalid('Expected an object.')
    const record = value as Record<string, unknown>
    if (Reflect.ownKeys(record).some((key) => typeof key !== 'string' || !Object.hasOwn(shape, key))) invalid('Unknown parameter.')
    return Object.fromEntries(Object.entries(shape).map(([key, validator]) => [key, validator(Object.hasOwn(record, key) ? record[key] : undefined)])) as { [K in keyof S]: ReturnType<S[K]> }
  }
}
const upload = object({ name: string(240, true), mimeType: string(64, false), data: (value: unknown): Uint8Array => {
  if (!(value instanceof Uint8Array)) invalid('Attachment data must be decoded bytes.')
  if (value.byteLength > MAX_ATTACHMENT_BYTES) invalid('Attachment is too large.')
  // Own a copy: a transport must not change bytes after validation/hash calculation.
  return new Uint8Array(value)
} })
export const attachments: Validator<AttachmentUpload[]> = (value) => {
  const result = array(upload, MAX_ATTACHMENTS_PER_PROMPT)(value)
  try { validateAttachments(result) } catch (error) { invalid(error instanceof Error ? error.message : 'Invalid attachment.') }
  return result
}
export const images = attachments
export const nullable = <T>(validator: Validator<T>): Validator<T | null> => (value) => value === null ? null : validator(value)
export const record = <T>(validator: Validator<T>, key: Validator<string>, max: number): Validator<Record<string, T>> => (value) => {
  if (!value || typeof value !== 'object' || Array.isArray(value) || ![null, Object.prototype].includes(Object.getPrototypeOf(value))) invalid('Expected an object.')
  const entries = Object.entries(value as Record<string, unknown>)
  if (entries.length > max || Reflect.ownKeys(value as object).some((k) => typeof k !== 'string')) invalid('Invalid object.')
  return Object.fromEntries(entries.map(([k, item]) => [key(k), validator(item)]))
}
export const finiteNumber: Validator<number> = (value) => typeof value === 'number' && Number.isFinite(value) ? value : invalid('Expected a number.')
const providers = ['claude', 'codex', 'gemini', 'cursor', 'openrouter'] as const
const tiers = ['trivial', 'light', 'standard', 'hard'] as const
const agentShape = object({ provider: enumeration(providers), model: string(256, true), tier: optional(enumeration(tiers)), label: optional(string(256)) })
export const agentConfig: Validator<AgentConfig> = (value) => {
  const parsed = agentShape(value)
  return Object.fromEntries(Object.entries(parsed).filter(([, item]) => item !== undefined)) as unknown as AgentConfig
}
