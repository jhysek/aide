/** Keep targeted follow-ups on the warm worker; send larger changes back through planning. */
export function followUpRoute(feedback: string, imageCount: number): 'resume' | 'orchestrate' {
  const text = feedback.trim()
  if (text.length > 1200 || imageCount > 2 || /^\/plan/i.test(text) ||
      /\b(?:start over|from scratch|different approach|another approach|instead of|rewrite|redesign|re-?architect|architecture|re-?plan|split (?:this|it) into|new repo|other repo|another repo|migrate)\b/i.test(text)) {
    return 'orchestrate'
  }
  return 'resume'
}
