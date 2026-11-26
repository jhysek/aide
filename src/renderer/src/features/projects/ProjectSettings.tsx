import type { McpServerView } from '@shared/mcp'
import { SHOW_MCP_SETTINGS } from '@/lib/features'
import { useEffect, useState, type ReactNode } from 'react'
import { useStore as useZustandStore } from 'zustand'
import { AnimatePresence, motion } from 'motion/react'
import { toast } from 'sonner'
import { Bot, Eye, FileText, EyeOff, GitBranch, ImageIcon, Network, RefreshCw, Trash2, X } from 'lucide-react'
import { cn } from '@/lib/cn'
import { Button, Input, Label, Select } from '@/components/ui'
import { ModelPicker } from '@/components/ModelPicker'
import { EMPTY_CHAT, getChatStore, isChatTurnBusy } from '@/features/chat/state'
import { useActiveProject, useStore } from '@/store/useStore'
import { getDeployCommand } from '@shared/deployCommands'
import { getRepoDescription } from '@shared/repoDescriptions'
import {
  DEFAULT_SETTINGS,
  normalizeDocsDir,
  docsDir,
  MAX_REPO_SCAN_DEPTH,
  repoScanDepth,
  type ChatMode,
  type Project,
  type ProjectContextFiles
} from '@shared/types'

export function ProjectSettings() {
  const open = useStore((s) => s.settingsOpen)
  const project = useActiveProject()
  const set = useStore((s) => s.set)
  return (
    <AnimatePresence>
      {open && project && (
        <motion.div
          className="fixed inset-0 z-40 flex justify-end bg-black/50 backdrop-blur-sm"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          onMouseDown={(e) => e.target === e.currentTarget && set({ settingsOpen: false })}
        >
          <motion.div
            initial={{ x: 60, opacity: 0 }}
            animate={{ x: 0, opacity: 1 }}
            exit={{ x: 60, opacity: 0 }}
            transition={{ type: 'spring', stiffness: 380, damping: 38 }}
            className="glass popup m-3 flex w-[680px] max-w-[calc(100vw-24px)] flex-col overflow-hidden rounded-2xl"
          >
            <SettingsBody key={project.id} project={project} onClose={() => set({ settingsOpen: false })} />
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  )
}

function SettingsBody({ project, onClose }: { project: Project; onClose: () => void }) {
  const models = useStore((s) => s.models)
  const roleDefaults = useStore((s) => s.roleDefaults)
  const updateProject = useStore((s) => s.updateProject)
  const removeProject = useStore((s) => s.removeProject)
  const chatTurnBusy = useZustandStore(getChatStore().store, (s) => isChatTurnBusy(s.projects[project.id] ?? EMPTY_CHAT))
  const [turnStatusSynced, setTurnStatusSynced] = useState(false)
  const [draft, setDraft] = useState<Project>(() => structuredClone(project))
  const [mcpServers, setMcpServers] = useState<McpServerView[]>([])
  const [ctx, setCtx] = useState<ProjectContextFiles | null>(null)
  const [preview, setPreview] = useState<'claudeMd' | 'agentsMd' | null>(null)
  const rawDocsDir = draft.settings.docsDir?.trim() ?? ''
  const normalizedDocsDir = docsDir(draft.settings)
  const docsDirError = !!rawDocsDir && normalizeDocsDir(rawDocsDir) === null
  const chatModeChanged = (draft.settings.chatMode ?? 'consult') !== (project.settings.chatMode ?? 'consult')
  const chatModeBlocked = chatModeChanged && (chatTurnBusy || !turnStatusSynced)
  const dirty = JSON.stringify(draft) !== JSON.stringify(project)

  const loadCtx = () => window.aide.projects.context(project.id).then(setCtx)
  useEffect(() => {
    setTurnStatusSynced(false)
    return getChatStore().connectTurnStatus(project.id, () => setTurnStatusSynced(true))
  }, [project.id])
  useEffect(() => {
    void loadCtx()
    if (SHOW_MCP_SETTINGS) void window.aide.mcp.list().then(setMcpServers).catch(() => toast.error('Could not load MCP servers'))
  }, [project.id])
  const globalSettingsOpen = useStore((s) => s.globalSettingsOpen)
  useEffect(() => {
    // Refresh the server list after the global Settings dialog (opened on top of this one) closes.
    if (SHOW_MCP_SETTINGS && !globalSettingsOpen) void window.aide.mcp.list().then(setMcpServers).catch(() => {})
  }, [globalSettingsOpen])

  // Repository lists are managed separately; keep them in step with the settings draft.
  const repos = project.settings.repos
  const hiddenRepos = project.settings.hiddenRepos
  const scanDepth = project.settings.repoScanDepth
  useEffect(() => {
    setDraft((d) => ({ ...d, settings: { ...d.settings, repos, hiddenRepos, repoScanDepth: scanDepth } }))
  }, [repos, hiddenRepos, scanDepth])
  const [scanBusy, setScanBusy] = useState(false)
  const changeDepth = async (depth: number) => {
    setScanBusy(true)
    try {
      const updated = await window.aide.repos.setScanDepth(project.id, depth)
      useStore.setState((s) => ({ projects: s.projects.map((x) => (x.id === updated.id ? updated : x)) }))
    } catch (e) {
      toast.error('Could not change search depth', { description: String(e) })
    } finally {
      setScanBusy(false)
    }
  }
  const rescan = async () => {
    setScanBusy(true)
    try {
      await window.aide.repos.rescan(project.id)
      const current = (await window.aide.projects.list()).find((p) => p.id === project.id)
      if (current) {
        useStore.setState((s) => ({
          projects: s.projects.map((p) => p.id === project.id
            ? { ...p, settings: { ...p.settings, repos: current.settings.repos, hiddenRepos: current.settings.hiddenRepos } }
            : p)
        }))
        const n = (current.settings.repos ?? []).length
        toast.success(`Found ${n} ${n === 1 ? 'repository' : 'repositories'}`)
      }
    } catch (e) {
      toast.error('Could not rescan repositories', { description: String(e) })
    } finally {
      setScanBusy(false)
    }
  }
  const [tab, setTab] = useState<'general' | 'repos'>('general')
  useEffect(() => {
    if (tab !== 'repos') return
    let active = true
    void window.aide.projects.list().then((projects) => {
      const current = projects.find((p) => p.id === project.id)
      if (!active || !current) return
      useStore.setState((s) => ({
        projects: s.projects.map((p) => p.id === project.id
          ? { ...p, settings: { ...p.settings, repos: current.settings.repos } }
          : p)
      }))
    }).catch((e) => {
      if (active) toast.error('Could not load repositories', { description: String(e) })
    })
    return () => { active = false }
  }, [project.id, tab])
  const hiddenList = hiddenRepos ?? []
  const hiddenSet = new Set(hiddenList)
  const foundSet = new Set(project.settings.repos ?? [])
  const allRepos = [...new Set([...(project.settings.repos ?? []), ...hiddenList])].sort((a, b) => (a === '.' ? -1 : b === '.' ? 1 : a.localeCompare(b)))
  const setRepoHidden = async (path: string, hidden: boolean) => {
    try {
      const updated = await window.aide.repos.setHidden(project.id, path, hidden)
      useStore.setState((s) => ({ projects: s.projects.map((x) => (x.id === updated.id ? updated : x)) }))
    } catch (e) {
      toast.error(hidden ? 'Could not hide repository' : 'Could not show repository', { description: String(e) })
    }
  }

  const agents = draft.settings.agents
  const setAgents = (patch: Partial<typeof agents>) =>
    setDraft((d) => ({ ...d, settings: { ...d.settings, agents: { ...d.settings.agents, ...patch } } }))
  const setSetting = <K extends keyof Project['settings']>(k: K, v: Project['settings'][K]) =>
    setDraft((d) => ({ ...d, settings: { ...d.settings, [k]: v } }))

  const save = async () => {
    if (docsDirError) return
    const liveChatBusy = isChatTurnBusy(getChatStore().store.getState().projects[project.id] ?? EMPTY_CHAT)
    if (chatModeChanged && (liveChatBusy || !turnStatusSynced)) {
      toast.error('Cannot change chat mode while a chat turn is running or finalizing.')
      return
    }
    const commands = Object.fromEntries(Object.entries(draft.settings.deployCommands ?? {}).filter(([, command]) => typeof command === 'string' && command.trim()))
    const verification = Object.fromEntries(
      Object.entries(draft.settings.verifyCommands ?? {})
        .filter(([, command]) => typeof command === 'string' && command.trim())
        .map(([repoPath, command]) => [repoPath, command.trim()])
    )
    const descriptions = Object.fromEntries(
      Object.entries(draft.settings.repoDescriptions ?? {})
        .filter(([, text]) => typeof text === 'string' && text.trim())
        .map(([repoPath, text]) => [repoPath, text.trim()])
    )
    const saved = {
      ...draft,
      settings: {
        ...draft.settings,
        docsDir: rawDocsDir ? normalizedDocsDir : undefined,
        deployCommands: Object.keys(commands).length ? commands : undefined,
        verifyCommands: Object.keys(verification).length ? verification : undefined,
        repoDescriptions: Object.keys(descriptions).length ? descriptions : undefined
      }
    }
    await updateProject(saved)
    setDraft(saved)
    toast.success('Settings saved')
  }

  return (
    <>
      <header className="flex items-center gap-3 border-b border-line px-5 py-4">
        <div>
          <h2 className="text-[15px] font-semibold tracking-tight">Project settings</h2>
          <p className="font-mono text-[11px] text-faint">{project.path}</p>
        </div>
        <Button variant="ghost" size="icon" className="ml-auto" onClick={onClose}>
          <X size={15} />
        </Button>
      </header>

      <div className="flex shrink-0 gap-1 border-b border-line px-5">
        {(['general', 'repos'] as const).map((t) => (
          <button
            key={t}
            onClick={() => setTab(t)}
            className={cn(
              '-mb-px border-b-2 px-3 py-2 text-[12.5px] font-medium transition-colors',
              tab === t ? 'border-accent text-fg' : 'border-transparent text-muted hover:text-fg'
            )}
          >
            {t === 'general' ? 'General' : 'Repositories'}
            {t === 'repos' && hiddenList.length > 0 && <span className="ml-1.5 text-[10px] text-faint">{hiddenList.length} hidden</span>}
          </button>
        ))}
      </div>

      <div className="min-h-0 flex-1 space-y-7 overflow-y-auto px-5 py-5">
        {tab === 'general' && (
          <>
        <Section title="General">
          <Label>Name</Label>
          <Input value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
          <div className="mt-3">
            <Label hint="Plans are saved here, relative to the project folder">Documents folder</Label>
            <Input value={draft.settings.docsDir ?? ''} placeholder="docs" onChange={(e) => setSetting('docsDir', e.target.value)} aria-invalid={docsDirError} />
            {docsDirError && <p className="mt-1 text-[12px] text-failed">Use a relative folder without .. or .git paths.</p>}
          </div>
          {ctx && !ctx.isGitRepo && (ctx.repos ?? []).some((r) => r !== '.') && (
            <div className="mt-3 flex items-start gap-3 rounded-xl border border-line bg-raised/60 p-3 text-[12px]">
              <GitBranch size={15} className="mt-0.5 text-muted" />
              <span className="flex-1 text-muted">
                This folder contains {(ctx.repos ?? []).length} git {(ctx.repos ?? []).length === 1 ? 'repository' : 'repositories'}:{' '}
                <span className="font-mono text-fg">{(ctx.repos ?? []).join(', ')}</span>.{' '}
                {(ctx.repos ?? []).length > 1
                  ? 'For each task, the orchestrator decides which repositories need changes and creates one task per repository, each with its own worker and worktree.'
                  : 'Tasks run in a worktree of this repository.'}
              </span>
            </div>
          )}
          {ctx && !ctx.isGitRepo && (
            <div className="mt-3 flex items-center gap-3 rounded-xl border border-line bg-raised/60 p-3 text-[12px]">
              <GitBranch size={15} className="text-muted" />
              <span className="flex-1 text-muted">This folder is a workspace, not a repository. Tasks can edit workspace files directly (for example docs/ or notes), or create new repositories in subfolders.</span>
            </div>
          )}
        </Section>

        <Section title="Project chat" description="Choose whether chat stays read-only (Consult) or works autonomously inside this project (Agent).">
          <ChatSettingsControls
            projectPath={project.path}
            savedChatMode={project.settings.chatMode ?? 'consult'}
            chatMode={draft.settings.chatMode ?? 'consult'}
            agentWatch={draft.settings.agentWatch}
            modeDisabled={chatTurnBusy || !turnStatusSynced}
            onChatModeChange={(mode) => setSetting('chatMode', mode)}
            onAgentWatchChange={(enabled) => setSetting('agentWatch', enabled)}
          />
        </Section>

        <Section title="Project context" description="How agents learn about this project.">
          <label className="flex items-center gap-2 text-[12.5px] text-muted">
            <input
              type="checkbox"
              className="accent-[#8b7bff]"
              checked={draft.settings.projectTools !== false}
              onChange={(e) => setSetting('projectTools', e.target.checked)}
            />
            Built-in project tools (load project info on demand)
          </label>
          <p className="mt-1 text-[12px] text-faint">
            {draft.settings.projectTools !== false
              ? 'Agents get short prompts and read AGENTS.md / CLAUDE.md, repository descriptions, docs and task history with tools when they need them.'
              : 'AGENTS.md / CLAUDE.md and repository descriptions are included in every agent prompt.'}
          </p>
        </Section>

        <Section title="Codex integrations" description="Bundled apps for subscription Codex. Configured MCP servers remain available.">
          <label className="flex items-center gap-2 text-[12.5px] text-muted">
            <input
              type="checkbox"
              className="accent-[#8b7bff]"
              checked={draft.settings.codexApps !== false}
              onChange={(e) => setSetting('codexApps', e.target.checked)}
            />
            Enable bundled Codex apps
          </label>
        </Section>

        {SHOW_MCP_SETTINGS && <Section title="MCP servers" description="Choose the connections available to agents in this project. Manage servers in Settings.">
          <Button size="sm" variant="ghost" onClick={() => useStore.getState().set({ globalSettingsOpen: true, globalSettingsTab: 'mcp' })}>Open MCP server settings</Button>
          {mcpServers.length === 0 && <p className="text-[12px] text-muted">No MCP servers configured.</p>}
          <div className="space-y-2">
            {mcpServers.map((server) => <label className="flex items-center gap-2 text-[13px]" key={server.id}>
              <input type="checkbox" checked={draft.settings.mcpOverrides?.[server.id] ?? server.enabledByDefault} onChange={(e) => setSetting('mcpOverrides', { ...draft.settings.mcpOverrides, [server.id]: e.target.checked })} />
              <span>{server.name}</span><span className="text-xs text-faint">{server.transport}{!server.allowReadOnlyRoles ? ' · workers only' : ''}</span>
            </label>)}
          </div>
          {Object.keys(draft.settings.mcpOverrides ?? {}).length > 0 && <Button size="sm" variant="ghost" onClick={() => setSetting('mcpOverrides', undefined)}>Use global defaults</Button>}
        </Section>}

        <Section title="Agents" description="Who does what. Subscriptions are used through the Claude Code, Codex, Antigravity (`agy`) and Cursor Agent (`cursor-agent`) CLIs; OpenRouter models use your API key directly via the OpenRouter API and the shared weekly limit.">
          <div className="mb-2 flex flex-wrap gap-1.5">
            <Button size="sm" variant="ghost" onClick={() => useStore.getState().set({ globalSettingsOpen: true, globalSettingsTab: 'subscriptions' })}>Manage subscriptions</Button>
            <Button size="sm" variant="ghost" onClick={() => useStore.getState().set({ globalSettingsOpen: true, globalSettingsTab: 'workers' })}>
              <Bot size={13} /> Models &amp; tiers
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={
                agents.orchestrator.provider === roleDefaults.orchestrator.provider &&
                agents.orchestrator.model === roleDefaults.orchestrator.model &&
                agents.reviewer.provider === roleDefaults.reviewer.provider &&
                agents.reviewer.model === roleDefaults.reviewer.model
              }
              onClick={() => setAgents({
                orchestrator: structuredClone(roleDefaults.orchestrator),
                reviewer: structuredClone(roleDefaults.reviewer)
              })}
            >
              Use global defaults
            </Button>
          </div>
          <div className="space-y-2">
            <RoleRow icon={<Network size={14} />} title="Orchestrator" hint="Plans tasks and picks a worker">
              <ModelPicker models={models} value={agents.orchestrator} requires={{ structuredOutput: true }} onChange={(a) => setAgents({ orchestrator: a })} />
            </RoleRow>
            <RoleRow icon={<Eye size={14} />} title="Reviewer" hint="Reviews every worker round">
              <ModelPicker models={models} value={agents.reviewer} requires={{ structuredOutput: true }} onChange={(a) => setAgents({ reviewer: a })} />
            </RoleRow>
            <RoleRow icon={<ImageIcon size={14} />} title="Image generator" hint="Generates images the orchestrator requests">
              <ModelPicker models={models} value={agents.imageGenerator} requires={{ imageGeneration: true }} onChange={(a) => setAgents({ imageGenerator: a })} />
            </RoleRow>
          </div>
          <label className="mt-3 flex items-start gap-2 text-[12.5px] text-muted">
            <input
              type="checkbox"
              className="mt-0.5 accent-[#8b7bff]"
              checked={draft.settings.crossFamilyReview !== false}
              onChange={(e) => setSetting('crossFamilyReview', e.target.checked)}
            />
            <span>
              Prefer a different model family for review
              <span className="block text-[11.5px] text-faint">When the worker and reviewer share a provider, review uses a hard/standard worker from another provider (Claude/Codex/Gemini/Cursor).</span>
            </span>
          </label>
          <label className="mt-3 flex items-start gap-2 text-[12.5px] text-muted">
            <input
              type="checkbox"
              className="mt-0.5 accent-[#8b7bff]"
              checked={draft.settings.tierEscalation !== false}
              onChange={(e) => setSetting('tierEscalation', e.target.checked)}
            />
            <span>
              Escalate worker tier after failed fix rounds
              <span className="block text-[11.5px] text-faint">If the reviewer still requests changes after a fix round, the next fix goes to a worker one tier up with a handoff packet.</span>
            </span>
          </label>
          <label className="mt-3 flex items-start gap-2 text-[12.5px] text-muted">
            <input
              type="checkbox"
              className="mt-0.5 accent-[#8b7bff]"
              checked={draft.settings.verifyGates !== false}
              onChange={(e) => setSetting('verifyGates', e.target.checked)}
            />
            <span>
              Run verification checks before AI review
              <span className="block text-[11.5px] text-faint">aIDE runs checks in the worktree and asks the worker to fix failures before review.</span>
            </span>
          </label>
          <p className="mt-2.5 text-[11.5px] text-faint">
            Default roles, workers and per-tier fallback priorities are configured globally in Settings → Models &amp; tiers.
          </p>
        </Section>

        <Section title="Pipeline">
          <div className="grid grid-cols-2 gap-4">
            <div>
              <Label hint="after each review">Max fix rounds</Label>
              <Select value={String(draft.settings.maxReviewRounds)} onChange={(v) => setSetting('maxReviewRounds', Number(v))} className="w-full">
                {[0, 1, 2, 3, 5].map((n) => (
                  <option key={n} value={n}>
                    {n}
                  </option>
                ))}
              </Select>
            </div>
            <div>
              <Label>Apply to main as</Label>
              <Select value={draft.settings.applyStrategy} onChange={(v) => setSetting('applyStrategy', v as 'squash' | 'merge')} className="w-full">
                <option value="squash">Squash commit</option>
                <option value="merge">Merge commit</option>
              </Select>
            </div>
          </div>
          <label className="mt-3 flex items-center gap-2 text-[12.5px] text-muted">
            <input
              type="checkbox"
              className="accent-[#8b7bff]"
              checked={draft.settings.autoStart}
              onChange={(e) => setSetting('autoStart', e.target.checked)}
            />
            Start agents when a card is dropped into In Progress
          </label>
        </Section>

        <Section title="Context files" description={draft.settings.projectTools !== false ? 'Project instruction files at the project root. Agents read them on demand.' : 'Loaded from the project root and given to every agent.'}>
          <div className="grid grid-cols-2 gap-2">
            {(['claudeMd', 'agentsMd'] as const).map((k) => {
              const body = ctx?.[k]
              return (
                <button
                  key={k}
                  disabled={!body}
                  onClick={() => setPreview(preview === k ? null : k)}
                  className={cn(
                    'flex items-center gap-2 rounded-xl border border-line p-3 text-left transition-colors',
                    body ? 'hover:border-line-strong hover:bg-white/[0.03]' : 'opacity-60',
                    preview === k && 'border-accent/50 bg-accent/[0.05]'
                  )}
                >
                  <FileText size={15} className={body ? 'text-accent' : 'text-faint'} />
                  <span className="flex-1">
                    <span className="block text-[13px] font-medium">{k === 'claudeMd' ? 'CLAUDE.md' : 'AGENTS.md'}</span>
                    <span className="text-[11px] text-faint">{body ? `${body.split('\n').length} lines` : 'Not found'}</span>
                  </span>
                </button>
              )
            })}
          </div>
          {preview && ctx?.[preview] && (
            <pre className="selectable mt-2 max-h-72 overflow-auto rounded-xl border border-line bg-black/40 p-3 font-mono text-[11px] leading-relaxed whitespace-pre-wrap text-muted">
              {ctx[preview]}
            </pre>
          )}
        </Section>

        <Section title="Danger zone">
          <div className="flex gap-2">
            <Button
              variant="secondary"
              onClick={() => setDraft((d) => ({
                ...d,
                settings: {
                  ...structuredClone(DEFAULT_SETTINGS),
                  codexApps: d.settings.codexApps,
                  chatMode: d.settings.chatMode,
                  agentWatch: d.settings.agentWatch,
                  agents: {
                    ...structuredClone(DEFAULT_SETTINGS.agents),
                    orchestrator: structuredClone(roleDefaults.orchestrator),
                    reviewer: structuredClone(roleDefaults.reviewer)
                  },
                  repos: d.settings.repos,
                  hiddenRepos: d.settings.hiddenRepos,
                  repoScanDepth: d.settings.repoScanDepth,
                  deployCommands: d.settings.deployCommands,
                  repoDescriptions: d.settings.repoDescriptions
                }
              }))}
            >
              Reset agents to defaults
            </Button>
            <Button
              variant="danger"
              onClick={async () => {
                if (!confirm(`Remove “${project.name}” from aide? Files on disk are not touched.`)) return
                await removeProject(project.id)
              }}
            >
              <Trash2 size={13} /> Remove project
            </Button>
          </div>
        </Section>
          </>
        )}
        {tab === 'repos' && (
          <>
            <Section title="Repositories" description="Git repos found in the project folder, searched to the depth set below. Hidden repos are not shown in the Repos tab, polled, or counted in its badge. Descriptions are given to agents (the orchestrator uses them to decide which repos a task touches). Deploy commands run in their repository's directory; clear the input to remove a command.">
              <div className="mb-3 flex items-end gap-3">
                <div className="w-48">
                  <Label hint="folder levels below the project folder">Search depth</Label>
                  <Select value={String(repoScanDepth(project.settings))} onChange={(v) => void changeDepth(Number(v))} className="w-full" disabled={scanBusy}>
                    {Array.from({ length: MAX_REPO_SCAN_DEPTH }, (_, i) => i + 1).map((n) => (
                      <option key={n} value={n}>
                        {n}
                      </option>
                    ))}
                  </Select>
                </div>
                <Button size="sm" disabled={scanBusy} onClick={() => void rescan()}>
                  <RefreshCw size={12} className={scanBusy ? 'animate-spin' : undefined} /> Rescan
                </Button>
              </div>
              {allRepos.length === 0 ? (
                <p className="text-[12px] text-faint">No repositories found. Increase the search depth or use Rescan.</p>
              ) : (
                <div className="space-y-1.5">
                  {allRepos.map((r) => {
                    const hidden = hiddenSet.has(r)
                    const missing = !foundSet.has(r)
                    return (
                      <div key={r} className="rounded-xl border border-line bg-white/[0.02] p-3">
                        <div className="flex items-center gap-2">
                          <span className={cn('truncate font-mono text-[12px]', hidden && 'text-muted')}>{r === '.' ? '. (project root)' : r}</span>
                          {r === '.' && <span className="truncate font-mono text-[12px] text-faint">— {project.path}</span>}
                          {missing && <span className="rounded-md bg-failed/10 px-1.5 py-0.5 text-[10.5px] text-failed">not found</span>}
                          <span className="ml-auto" />
                          {hidden && <span className="text-[11px] text-faint">hidden</span>}
                          {missing ? (
                            <Button size="sm" onClick={() => void setRepoHidden(r, false)}>
                              <Trash2 size={12} /> Remove
                            </Button>
                          ) : (
                            <Button size="sm" onClick={() => void setRepoHidden(r, !hidden)}>
                              {hidden ? <Eye size={12} /> : <EyeOff size={12} />} {hidden ? 'Show' : 'Hide'}
                            </Button>
                          )}
                        </div>
                        <label className="mt-2 block text-[12px] text-muted">
                          Description
                          <textarea
                            className="mt-1 block w-full resize-y rounded-lg border border-line bg-black/30 px-3 py-2 text-[13px] text-fg placeholder:text-faint transition-colors outline-none focus:border-accent/60 focus:bg-black/40"
                            rows={3}
                            value={getRepoDescription(draft.settings.repoDescriptions, r)}
                            onChange={(e) => {
                              const text = e.target.value
                              setDraft((d) => ({ ...d, settings: { ...d.settings, repoDescriptions: { ...d.settings.repoDescriptions, [r]: text } } }))
                            }}
                            placeholder="What is in this repo and what agents should know about it (purpose, stack, conventions)…"
                          />
                        </label>
                        <label className="mt-2 block text-[12px] text-muted">
                          Deploy command
                          <Input
                            className="mt-1 font-mono"
                            value={getDeployCommand(draft.settings.deployCommands, r)}
                            onChange={(e) => {
                              const command = e.target.value
                              setDraft((d) => ({ ...d, settings: { ...d.settings, deployCommands: { ...d.settings.deployCommands, [r]: command } } }))
                            }}
                            placeholder="e.g. npm run deploy"
                          />
                        </label>
                        <label className="mt-2 block text-[12px] text-muted">
                          Verify commands
                          <textarea
                            className="mt-1 block w-full resize-y rounded-lg border border-line bg-black/30 px-3 py-2 font-mono text-[13px] text-fg placeholder:text-faint transition-colors outline-none focus:border-accent/60 focus:bg-black/40"
                            rows={3}
                            value={getDeployCommand(draft.settings.verifyCommands, r)}
                            onChange={(e) => {
                              const command = e.target.value
                              setDraft((d) => ({ ...d, settings: { ...d.settings, verifyCommands: { ...d.settings.verifyCommands, [r]: command } } }))
                            }}
                            placeholder={'Empty = auto-detect; one command per line\ne.g. npm run typecheck'}
                          />
                          <span className="mt-1 block text-[11.5px] text-faint">Replaces automatic checks for this repo. Blank lines and # comments are ignored.</span>
                        </label>
                      </div>
                    )
                  })}
                </div>
              )}
            </Section>
          </>
        )}
      </div>

      <footer className="flex items-center justify-end gap-2 border-t border-line px-5 py-3">
        {chatModeBlocked ? (
          <span className="mr-auto text-[12px] text-waiting">Finish the running chat turn before saving chat mode changes</span>
        ) : dirty ? (
          <span className="mr-auto text-[12px] text-waiting">Unsaved changes</span>
        ) : null}
        <Button variant="ghost" onClick={onClose}>
          Close
        </Button>
        <Button variant="gradient" disabled={!dirty || docsDirError || chatModeBlocked} onClick={() => void save()}>
          Save changes
        </Button>
      </footer>
    </>
  )
}

function Section({ title, description, children }: { title: string; description?: string; children: ReactNode }) {
  return (
    <section>
      <h3 className="text-[13px] font-semibold tracking-tight">{title}</h3>
      {description && <p className="mt-0.5 text-[12px] text-faint">{description}</p>}
      <div className="mt-3">{children}</div>
    </section>
  )
}

function RoleRow({ icon, title, hint, children }: { icon: ReactNode; title: string; hint: string; children: ReactNode }) {
  return (
    <div className="flex items-center gap-3 rounded-xl border border-line bg-white/[0.02] p-2 pl-3">
      <span className="text-muted">{icon}</span>
      <span className="w-32 shrink-0">
        <span className="block text-[13px] font-medium">{title}</span>
        <span className="block text-[11px] text-faint">{hint}</span>
      </span>
      {children}
    </div>
  )
}

export function effectiveAgentWatch(chatMode: ChatMode | undefined, agentWatch: boolean | undefined): boolean {
  return chatMode === 'agent' && agentWatch !== false
}

export function ChatSettingsControls({
  projectPath,
  savedChatMode,
  chatMode,
  agentWatch,
  modeDisabled = false,
  onChatModeChange,
  onAgentWatchChange
}: {
  projectPath: string
  savedChatMode: ChatMode
  chatMode: ChatMode
  agentWatch: boolean | undefined
  modeDisabled?: boolean
  onChatModeChange: (mode: ChatMode) => void
  onAgentWatchChange: (enabled: boolean) => void
}) {
  const watchChecked = effectiveAgentWatch(chatMode, agentWatch)
  return (
    <div className="space-y-3">
      <div>
        <Label hint={modeDisabled ? 'Finish the running chat turn first' : 'Consult is read-only; Agent is opt-in'}>Chat mode</Label>
        <Select
          aria-label="Chat mode"
          value={chatMode}
          disabled={modeDisabled}
          onChange={(v) => onChatModeChange(v as ChatMode)}
          className="w-full"
        >
          <option value="consult">Consult (read-only advice &amp; task creation)</option>
          <option value="agent">Agent (autonomous inside project checkpoints)</option>
        </Select>
      </div>

      {chatMode === 'agent' && (
        <div className="rounded-xl border border-waiting/30 bg-waiting/[0.06] p-3 text-[12px] leading-relaxed text-muted">
          <p className="font-medium text-fg">
            Scope: <span className="font-mono text-[11.5px]">{projectPath}</span>
          </p>
          <p className="mt-1">
            Agent can edit checkpoint-covered files, run allowed project commands, manage guarded tasks, and queue follow-ups. Irreversible steps (commit in main checkout, push, deploy, apply/copy to main, discard/remove, arbitrary commands, agent schedules) require desktop approval.
          </p>
          <p className="mt-1 text-waiting/90">
            Limits: command checks and sandboxing do not stop intentionally malicious project scripts (such as tests, installers, or Python/Node programs) from indirect writes or local DB mutations. Gemini and Cursor run Agent mode without any guard.
          </p>
        </div>
      )}

      {savedChatMode === 'agent' && chatMode === 'consult' && (
        <p className="text-[12px] text-muted">
          Switching to Consult stops new autonomous agent turns and pauses active agent follow-ups. Existing pending approvals are not approved or cancelled.
        </p>
      )}

      <label className={cn('flex items-start gap-2 text-[12.5px]', chatMode === 'agent' ? 'text-muted' : 'text-faint')}>
        <input
          type="checkbox"
          className="mt-0.5 accent-[#8b7bff]"
          disabled={chatMode !== 'agent'}
          checked={watchChecked}
          onChange={(e) => onAgentWatchChange(e.target.checked)}
        />
        <span>
          Watch for task failures automatically
          <span className="block text-[11.5px] text-faint">
            {chatMode === 'agent'
              ? 'Default on in Agent mode. Investigates failed tasks and proposes fixes while aIDE is open and awake. Normal review and needs-input flows are ignored.'
              : 'Available only in Agent mode (defaults to on when Agent mode is enabled). Investigates failed tasks only; normal task flows are ignored.'}
          </span>
        </span>
      </label>
    </div>
  )
}
