import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ImageRequest, Project, Provider, Task } from '../src/shared/types'
import type { AgentProcess, AgentResult, AgentRunOptions } from '../src/main/agents/types'

vi.mock('../src/main/events', () => ({ emit: { taskChanged: vi.fn(), taskRemoved: vi.fn(), runChanged: vi.fn(), runEvent: vi.fn(), chatChanged: vi.fn() } }))
vi.mock('../src/main/agents/registry', () => ({ getAdapter: vi.fn() }))

import { initDb, getDb } from '../src/main/db'
import * as repo from '../src/main/repo'
import { getAdapter } from '../src/main/agents/registry'
import { initAttachments } from '../src/main/attachments'
import { cancelTask, isRunning, parsePlan, startTask, steerTask } from '../src/main/orchestration/pipeline'
import { dispatchSchema, generatedImagesBlock, imageGeneratorPrompt, ORCHESTRATOR_SCHEMA, parseDispatch, repoTaskDescription } from '../src/main/orchestration/prompts'
import { diffSummary } from '../src/main/git/worktrees'

const requests: ImageRequest[] = [
  { path: 'assets/hero.png', prompt: 'A blue planet, watercolor, square 1024x1024, opaque white background' },
  { path: 'assets/icon.png', prompt: 'A blue circle, flat style, square 256x256, transparent background' }
]
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aN1sAAAAASUVORK5CYII=', 'base64')
const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
const result = (over: Partial<AgentResult> = {}): AgentResult => ({ exitCode: 0, sessionId: 's', finalText: 'done', structured: null, isError: false, cancelled: false, ...over })
const processResult = (r: AgentResult): AgentProcess => ({ result: Promise.resolve(r), cancel: vi.fn() })
const save = (cwd: string, images = requests) => {
  for (const image of images) {
    mkdirSync(dirname(join(cwd, image.path)), { recursive: true })
    writeFileSync(join(cwd, image.path), png)
  }
}

describe('image plan contract', () => {
  const parse = (images?: unknown) => {
    const res = { structured: { instructions: 'do it', images }, finalText: '' }
    return [parsePlan(res).images, parseDispatch({ structured: { assignments: [{ repo: 'web', instructions: 'do it', images }] }, finalText: '' }, ['web']).assignments[0].images]
  }

  it('accepts image requests in both plan formats and text JSON', () => {
    for (const images of parse(requests)) expect(images).toEqual(requests)
    expect(parsePlan({ structured: null, finalText: JSON.stringify({ instructions: 'do it', images: requests }) }).images).toEqual(requests)
    expect(parseDispatch({ structured: null, finalText: JSON.stringify({ assignments: [{ repo: 'web', instructions: 'do it', images: requests }] }) }, ['web']).assignments[0].images).toEqual(requests)
  })

  it.each([undefined, null, 'invalid', {}, 1])('defaults missing or invalid images to [] (%s)', (images) => {
    for (const parsed of parse(images)) expect(parsed).toEqual([])
  })

  it('drops unsafe paths and invalid descriptions, normalizes and caps requests at eight', () => {
    const invalid = [null, {}, { path: 'a.png', prompt: 12 }, { path: 'a.png', prompt: ' ' }, ...[
      '/tmp/x.png', '../x.png', 'a/../x.png', '.git/x.png', 'a/.GIT/x.webp',
      'C:\\x.jpg', 'C:x.jpg', '\\\\host\\x.png', 'a\\..\\x.png', 'x.svg', 'x.gif', 'a\0.png'
    ].map((path) => ({ path, prompt: 'description' }))]
    for (const images of parse([...invalid, ...requests, ...Array.from({ length: 10 }, (_, i) => ({ path: `extra${i}.webp`, prompt: 'bitmap' }))])) {
      expect(images).toHaveLength(8)
      expect(images.slice(0, 2)).toEqual(requests)
      expect(images[7].path).toBe('extra5.webp')
    }
    for (const images of parse([{ path: './assets//photo.JPEG', prompt: ' photo ' }, { path: 'assets/photo.JPEG', prompt: 'duplicate' }])) {
      expect(images).toEqual([{ path: 'assets/photo.JPEG', prompt: 'photo' }])
    }
  })

  it('requires strict image objects in both Codex schemas', () => {
    const schemas = [ORCHESTRATOR_SCHEMA, (dispatchSchema() as any).properties.assignments.items]
    for (const schema of schemas) {
      expect(schema.required).toContain('images')
      expect(schema.properties.images.items.required).toEqual(['path', 'prompt'])
      expect(schema.properties.images.items.additionalProperties).toBe(false)
    }
  })

  it('includes every image and saving instructions in the generator prompt and retry description', () => {
    const task = { title: 'Build a page', description: 'A landing page' } as Task
    const prompt = imageGeneratorPrompt(task, requests)
    for (const image of requests) {
      expect(prompt).toContain(image.path)
      expect(prompt).toContain(image.prompt)
    }
    expect(prompt).toContain('copy the generated file')
    expect(prompt).toContain('Do not edit any other files')
    expect(prompt).toContain('do not fake bitmaps')
    const desc = repoTaskDescription(task, { repo: 'web', newRepo: false, title: 'Page', tier: 'light', workerIndex: 0, review: true, executor: 'worker', summary: '', instructions: 'Build it', images: requests }, [])
    for (const image of requests) expect(desc).toContain(`${image.path}: ${image.prompt}`)
    expect(generatedImagesBlock(requests, [requests[0].path])).toContain('Missing requested images')
  })
})

let dir: string
let project: Project
let calls: { provider: Provider; opts: AgentRunOptions }[]
let planImages: ImageRequest[]
let imageAction: ((opts: AgentRunOptions, provider: Provider) => AgentProcess) | undefined
let workerAction: ((opts: AgentRunOptions) => void) | undefined

beforeEach(() => {
  vi.clearAllMocks()
  dir = mkdtempSync(join(tmpdir(), 'aide-image-'))
  initDb(join(dir, 'data'))
  initAttachments(join(dir, 'attachments'))
  const root = join(dir, 'repo')
  mkdirSync(root)
  sh(root, 'init', '-q', '-b', 'main')
  sh(root, 'config', 'user.email', 't@example.com')
  sh(root, 'config', 'user.name', 'T')
  writeFileSync(join(root, 'README.md'), '# r\n')
  sh(root, 'add', '-A')
  sh(root, 'commit', '-q', '-m', 'init')
  project = repo.createProject('p', root)
  calls = []
  planImages = requests
  imageAction = undefined
  workerAction = undefined
  vi.mocked(getAdapter).mockImplementation((provider) => ({
    provider,
    run(opts) {
      calls.push({ provider, opts })
      if (opts.imageGeneration) {
        if (imageAction) return imageAction(opts, provider)
        save(opts.cwd)
        return processResult(result())
      }
      const props = (opts.jsonSchema as any)?.properties ?? {}
      if (props.tier) return processResult(result({ structured: { tier: 'hard', workerIndex: 0, summary: 'Add page', instructions: 'Use the assets', images: planImages } }))
      if (props.verdict) return processResult(result({ structured: { verdict: 'approve', summary: 'fine', comments: [] } }))
      workerAction?.(opts)
      writeFileSync(join(opts.cwd, 'change.txt'), `worker ${calls.length}\n`)
      return processResult(result())
    }
  }))
})
afterEach(() => {
  getDb().$client.close()
  rmSync(dir, { recursive: true, force: true })
})

async function until(cond: () => boolean) {
  for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 25))
  expect(cond()).toBe(true)
}
async function settle(id: string) {
  await until(() => !isRunning(id))
  return repo.getTask(id)
}
const newTask = () => repo.createTask({ projectId: project.id, title: 'Page', description: 'Build it' })
const imageCalls = () => calls.filter((c) => c.opts.imageGeneration)
const workerCalls = () => calls.filter((c) => !c.opts.imageGeneration && !c.opts.jsonSchema)
const systemText = (id: string) => repo.listRuns(id).flatMap((r) => repo.listRunEvents(r.id)).map((e) => e.event.type === 'system' ? e.event.text : '').join('\n')

describe('image generation pipeline', () => {
  it('generates and commits binary images before the worker, then reviews the full diff', async () => {
    workerAction = (opts) => {
      for (const image of requests) expect(readFileSync(join(opts.cwd, image.path))).toEqual(png)
      expect(sh(opts.cwd, 'log', '-1', '--format=%s')).toBe('aide: generate images for Page')
      expect(opts.prompt).toContain('<generated_images>')
      expect(opts.prompt).toContain('do not regenerate them')
    }
    const task = newTask()
    startTask(task.id)
    const done = await settle(task.id)
    expect(done.runState).toBe('waiting')
    expect(repo.listRuns(task.id).map((r) => r.role)).toEqual(['orchestrator', 'imageGenerator', 'worker', 'reviewer'])
    expect(imageCalls()[0].opts).toMatchObject({ readOnly: false, model: project.settings.agents.imageGenerator.model })
    expect(calls.at(-1)!.opts.prompt).toContain('Binary files')
    const diff = await diffSummary(project.path, done.worktreePath!)
    expect(diff.files.find((f) => f.path === requests[0].path)).toMatchObject({ insertions: 0, deletions: 0 })
    expect(systemText(task.id)).toContain('Generated images: assets/hero.png, assets/icon.png')
    expect(existsSync(join(project.path, requests[0].path))).toBe(false)
  })

  it('runs directly for split children and reuses every existing image on retry', async () => {
    const task = newTask()
    startTask(task.id, { workerIndex: 0, imageRequests: requests })
    await settle(task.id)
    expect(repo.listRuns(task.id).map((r) => r.role)).toEqual(['imageGenerator', 'worker', 'reviewer'])
    startTask(task.id, { workerIndex: 0, imageRequests: requests })
    await settle(task.id)
    expect(imageCalls()).toHaveLength(1)
    expect(workerCalls().at(-1)!.opts.prompt).toContain('<generated_images>')
  })

  it('generates only the missing subset on retry', async () => {
    const task = newTask()
    startTask(task.id)
    let done = await settle(task.id)
    rmSync(join(done.worktreePath!, requests[1].path))
    imageAction = (opts) => {
      expect(opts.prompt).toContain(requests[1].path)
      expect(opts.prompt).not.toContain(requests[0].path)
      save(opts.cwd, [requests[1]])
      return processResult(result())
    }
    startTask(task.id, { workerIndex: 0, imageRequests: requests })
    done = await settle(task.id)
    expect(done.runState).toBe('waiting')
    expect(imageCalls()).toHaveLength(2)
  }, 15_000)

  it('continues after image failure, preserving partial output and reporting missing assets', async () => {
    imageAction = (opts) => {
      save(opts.cwd, [requests[0]])
      return processResult(result({ isError: true, errorMessage: 'Image service unavailable' }))
    }
    const task = newTask()
    startTask(task.id)
    expect((await settle(task.id)).runState).toBe('waiting')
    expect(systemText(task.id)).toContain('Image generation failed:')
    expect(systemText(task.id)).toContain(`Missing images: ${requests[1].path}`)
    expect(workerCalls()[0].opts.prompt).toContain(`Missing requested images`)
    expect(workerCalls()[0].opts.prompt).toContain(requests[1].path)
  })

  it.each(['throw', 'reject'])('continues and marks the image run failed if the CLI fails to %s', async (mode) => {
    imageAction = () => {
      if (mode === 'throw') throw new Error('Could not start CLI')
      return { result: Promise.reject(new Error('CLI connection closed')), cancel: vi.fn() }
    }
    const task = newTask()
    startTask(task.id)
    expect((await settle(task.id)).runState).toBe('waiting')
    expect(repo.listRuns(task.id).find((r) => r.role === 'imageGenerator')!.status).toBe('failed')
    expect(systemText(task.id)).toContain('Image generation failed:')
    expect(workerCalls()).toHaveLength(1)
  })

  it('generates images a follow-up plan requests but never on conflict resolution', async () => {
    const task = newTask()
    startTask(task.id)
    const done = await settle(task.id)
    rmSync(join(done.worktreePath!, requests[0].path))
    startTask(task.id, { feedback: 'Redesign the page', imageRequests: requests, workerIndex: 0 })
    await settle(task.id)
    // The follow-up goes through the orchestrator, whose new plan asks for the images again.
    expect(imageCalls()).toHaveLength(2)
    startTask(task.id, { resolveConflicts: true, imageRequests: requests, workerIndex: 0 })
    await settle(task.id)
    expect(imageCalls()).toHaveLength(2)
  }, 15_000)

  it('skips the image agent for an empty request list', async () => {
    planImages = []
    const task = newTask()
    startTask(task.id)
    expect((await settle(task.id)).runState).toBe('waiting')
    expect(imageCalls()).toHaveLength(0)
  })

  it('logs Claude capability limits, including when usage fallback selects Claude', async () => {
    imageAction = (_opts, provider) => processResult(provider === 'codex'
      ? result({ isError: true, errorMessage: 'Usage limit reached' })
      : result({ finalText: 'No image generation tool available' }))
    const task = newTask()
    startTask(task.id)
    expect((await settle(task.id)).runState).toBe('waiting')
    expect(imageCalls().map((c) => c.provider)).toEqual(['codex', 'claude'])
    expect(imageCalls()[1].opts.prompt).toContain('do not fake bitmaps')
    expect(systemText(task.id)).toContain('no native bitmap generation')
    expect(systemText(task.id)).toContain('Missing images: assets/hero.png, assets/icon.png')
  })

  it('still runs a configured Claude image generator and reports its missing assets', async () => {
    repo.updateProject(project.id, { settings: { ...project.settings, agents: { ...project.settings.agents, imageGenerator: { provider: 'claude', model: 'claude-opus-5-5' } } } })
    imageAction = () => processResult(result({ finalText: 'No image generation tool available' }))
    const task = newTask()
    startTask(task.id)
    expect((await settle(task.id)).runState).toBe('waiting')
    expect(imageCalls()).toHaveLength(1)
    expect(imageCalls()[0].provider).toBe('claude')
    expect(systemText(task.id)).toContain('no native bitmap generation')
    expect(workerCalls()[0].opts.prompt).toContain('Missing requested images')
  })

  it('does not write through paths redirected outside the worktree', async () => {
    const task = newTask()
    // Prepare a worktree with an unsafe link before planning image generation on retry.
    startTask(task.id, { workerIndex: 0 })
    const done = await settle(task.id)
    const outside = join(dir, 'outside')
    mkdirSync(outside)
    symlinkSync(outside, join(done.worktreePath!, 'assets'))
    startTask(task.id, { workerIndex: 0, imageRequests: requests })
    await settle(task.id)
    expect(imageCalls()).toHaveLength(0)
    expect(existsSync(join(outside, 'hero.png'))).toBe(false)
    expect(workerCalls().at(-1)!.opts.prompt).toContain('Missing requested images')
  })

  it('cancels image generation without starting the worker', async () => {
    imageAction = () => {
      let finish!: (r: AgentResult) => void
      return { result: new Promise((resolve) => { finish = resolve }), cancel: () => finish(result({ cancelled: true })) }
    }
    const task = newTask()
    startTask(task.id)
    await until(() => imageCalls().length === 1)
    expect(repo.getTask(task.id).statusText).toContain('is generating images')
    cancelTask(task.id)
    expect(await settle(task.id)).toMatchObject({ runState: 'idle', statusText: 'Stopped' })
    expect(workerCalls()).toHaveLength(0)
    expect(repo.listRuns(task.id).at(-1)!.status).toBe('cancelled')
  })

  it('queues steering during image generation and delivers it to the worker', async () => {
    let release!: () => void
    const cancel = vi.fn()
    imageAction = (opts) => ({
      result: new Promise((resolve) => { release = () => { save(opts.cwd); resolve(result()) } }), cancel
    })
    const task = newTask()
    startTask(task.id)
    await until(() => imageCalls().length === 1)
    expect(steerTask(task.id, 'Also add a footer')).toBe(true)
    expect(cancel).not.toHaveBeenCalled()
    release()
    expect((await settle(task.id)).runState).toBe('waiting')
    expect(workerCalls()[0].opts.prompt).toContain('Also add a footer')
  })
})
