import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { cn } from '@/lib/cn'

const isHttp = (href?: string) => !!href && /^https?:\/\//i.test(href)

const components: Components = {
  a: ({ href, children }) => (
    <a
      href={isHttp(href) ? href : undefined}
      target="_blank"
      rel="noopener noreferrer"
      onClick={(e) => {
        // Links must not trigger click handlers of containers (e.g. click-to-edit).
        e.stopPropagation()
        if (!isHttp(href)) e.preventDefault()
      }}
    >
      {children}
    </a>
  )
}

/** Safe markdown renderer: no raw HTML, only http(s) links. */
export function Markdown({ children, className }: { children: string; className?: string }) {
  return (
    <div className={cn('document-markdown', className)}>
      <ReactMarkdown remarkPlugins={[remarkGfm]} skipHtml components={components}>{children}</ReactMarkdown>
    </div>
  )
}
