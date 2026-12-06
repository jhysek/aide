import { forwardRef, useEffect, type ButtonHTMLAttributes, type InputHTMLAttributes, type ReactNode, type TextareaHTMLAttributes } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { CircleHelp, X } from 'lucide-react'
import { cn } from '@/lib/cn'
import type { Provider, RunState } from '@shared/types'

type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'gradient'
type ButtonSize = 'sm' | 'md' | 'icon'

export const Button = forwardRef<
  HTMLButtonElement,
  ButtonHTMLAttributes<HTMLButtonElement> & { variant?: ButtonVariant; size?: ButtonSize }
>(function Button({ className, variant = 'secondary', size = 'md', ...props }, ref) {
  return (
    <button
      ref={ref}
      className={cn(
        'inline-flex shrink-0 items-center justify-center gap-1.5 rounded-lg font-medium whitespace-nowrap transition-all duration-150 select-none',
        'focus-visible:ring-2 focus-visible:ring-accent/60 focus-visible:outline-none disabled:pointer-events-none disabled:opacity-40',
        'active:scale-[0.98]',
        size === 'sm' && 'h-7 px-2.5 text-xs',
        size === 'md' && 'h-8 px-3 text-[13px]',
        size === 'icon' && 'h-7 w-7',
        variant === 'primary' && 'bg-fg text-canvas hover:bg-white',
        variant === 'secondary' && 'border border-line bg-white/[0.04] text-fg hover:border-line-strong hover:bg-white/[0.08]',
        variant === 'ghost' && 'text-muted hover:bg-white/[0.06] hover:text-fg',
        variant === 'danger' && 'border border-failed/30 bg-failed/10 text-failed hover:bg-failed/20',
        variant === 'gradient' && 'btn-gradient text-white',
        className
      )}
      {...props}
    />
  )
})

export const Input = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement>>(function Input(
  { className, ...props },
  ref
) {
  return (
    <input
      ref={ref}
      className={cn(
        'h-9 w-full rounded-lg border border-line bg-black/30 px-3 text-[13px] text-fg placeholder:text-faint',
        'transition-colors outline-none focus:border-accent/60 focus:bg-black/40',
        className
      )}
      {...props}
    />
  )
})

export const Textarea = forwardRef<HTMLTextAreaElement, TextareaHTMLAttributes<HTMLTextAreaElement>>(function Textarea(
  { className, ...props },
  ref
) {
  return (
    <textarea
      ref={ref}
      className={cn(
        'w-full resize-none rounded-lg border border-line bg-black/30 px-3 py-2 text-[13px] leading-relaxed text-fg placeholder:text-faint',
        'transition-colors outline-none focus:border-accent/60 focus:bg-black/40',
        className
      )}
      {...props}
    />
  )
})

export function Select({
  value,
  onChange,
  children,
  className,
  disabled,
  'aria-label': ariaLabel
}: {
  value: string
  onChange: (v: string) => void
  children: ReactNode
  className?: string
  disabled?: boolean
  'aria-label'?: string
}) {
  return (
    <select
      disabled={disabled}
      aria-label={ariaLabel}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      className={cn(
        'h-8 rounded-lg border border-line bg-black/30 px-2 text-[13px] text-fg outline-none focus:border-accent/60 disabled:opacity-40',
        className
      )}
    >
      {children}
    </select>
  )
}

export function Kbd({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <kbd
      className={cn(
        'inline-flex h-[18px] min-w-[18px] items-center justify-center rounded border border-line bg-white/[0.04] px-1 font-mono text-[10px] text-muted',
        className
      )}
    >
      {children}
    </kbd>
  )
}

export function ProviderDot({ provider, className }: { provider: Provider; className?: string }) {
  const dotCls =
    provider === 'claude' ? 'bg-claude'
      : provider === 'gemini' ? 'bg-gemini'
        : provider === 'cursor' ? 'bg-cursor'
          : provider === 'openrouter' ? 'bg-violet-400'
            : 'bg-codex'
  const glow =
    provider === 'claude' ? 'rgb(236 139 94 / .7)'
      : provider === 'gemini' ? 'rgb(76 141 246 / .7)'
        : provider === 'cursor' ? 'rgb(245 78 0 / .7)'
          : provider === 'openrouter' ? 'rgb(167 139 250 / .7)'
            : 'rgb(61 220 151 / .7)'
  return (
    <span
      className={cn('inline-block h-2 w-2 shrink-0 rounded-full', dotCls, className)}
      style={{ boxShadow: `0 0 8px ${glow}` }}
    />
  )
}

export function AgentChip({ provider, label, className }: { provider: Provider; label: string; className?: string }) {
  const chipCls =
    provider === 'claude' ? 'border-claude/25 bg-claude/10 text-claude'
      : provider === 'gemini' ? 'border-gemini/25 bg-gemini/10 text-gemini'
        : provider === 'cursor' ? 'border-cursor/25 bg-cursor/10 text-cursor'
          : provider === 'openrouter' ? 'border-violet-400/25 bg-violet-400/10 text-violet-400'
            : 'border-codex/25 bg-codex/10 text-codex'
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1.5 rounded-md border px-1.5 py-0.5 text-[11px] font-medium',
        chipCls,
        className
      )}
    >
      <ProviderDot provider={provider} className="h-1.5 w-1.5" />
      {label}
    </span>
  )
}

const RUN_STATE_STYLE: Record<RunState, { label: string; cls: string; dot: string }> = {
  idle: { label: 'Idle', cls: 'text-muted border-line bg-white/[0.03]', dot: 'bg-faint' },
  running: { label: 'Running', cls: 'text-running border-running/30 bg-running/10', dot: 'bg-running animate-pulse-dot' },
  waiting: { label: 'Ready for review', cls: 'text-success border-success/30 bg-success/10', dot: 'bg-success' },
  needs_input: { label: 'Needs input', cls: 'text-waiting border-waiting/40 bg-waiting/15', dot: '' },
  failed: { label: 'Failed', cls: 'text-failed border-failed/30 bg-failed/10', dot: 'bg-failed' }
}

export function RunStateBadge({ state, className }: { state: RunState; className?: string }) {
  const s = RUN_STATE_STYLE[state]
  return (
    <span className={cn('inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium whitespace-nowrap', s.cls, className)}>
      {state === 'needs_input' ? <CircleHelp size={11} /> : <span className={cn('h-1.5 w-1.5 rounded-full', s.dot)} />}
      {s.label}
    </span>
  )
}

export function Dialog({
  open,
  onClose,
  children,
  className,
  title,
  description
}: {
  open: boolean
  onClose: () => void
  children: ReactNode
  className?: string
  title?: ReactNode
  description?: ReactNode
}) {
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose()
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose])

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          className="fixed inset-0 z-50 flex items-start justify-center bg-black/45 pt-[12vh] backdrop-blur-sm"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.15 }}
          onMouseDown={(e) => e.target === e.currentTarget && onClose()}
        >
          <motion.div
            className={cn('glass popup relative w-[520px] max-w-[calc(100vw-32px)] rounded-2xl p-5 shadow-2xl shadow-black/60', className)}
            initial={{ opacity: 0, y: 12, scale: 0.97 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 8, scale: 0.98 }}
            transition={{ type: 'spring', stiffness: 420, damping: 32 }}
          >
            <button onClick={onClose} className="absolute top-4 right-4 rounded-md p-1 text-faint hover:bg-white/5 hover:text-fg">
              <X size={15} />
            </button>
            {title && <h2 className="pr-8 text-[15px] font-semibold tracking-tight">{title}</h2>}
            {description && <p className="mt-1 text-[13px] text-muted">{description}</p>}
            <div className={cn(title || description ? 'mt-4' : '')}>{children}</div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  )
}

export function Label({ children, hint }: { children: ReactNode; hint?: ReactNode }) {
  return (
    <div className="mb-1.5 flex items-baseline justify-between">
      <span className="text-[11px] font-medium tracking-wide text-muted uppercase">{children}</span>
      {hint && <span className="text-[11px] text-faint">{hint}</span>}
    </div>
  )
}
