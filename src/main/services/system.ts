import { listModels } from '../agents/registry'
import { getSubscriptionUsage } from '../usage'

export const models = () => listModels()
export const usage = (opts?: { force?: boolean }) =>
  getSubscriptionUsage(opts?.force ? { force: true, minAge: 30_000 } : undefined)
