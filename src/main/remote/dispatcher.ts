import type { RemoteResponse } from './protocol'
import { authorizeOperation, operationContext } from '../services/operationContext'
import { ServiceError } from '../services/errors'
import { deviceScope, requireDevice } from './devices'
import { executeCommand } from './commands'
import { operations } from './operations'
import { remoteError } from './errors'
import * as v from './validation'

const envelope = v.object({ deviceId: v.id, requestId: v.optional(v.id), commandId: v.optional(v.id), op: v.string(80, true), params: (value: unknown) => value })

/** The caller must bind deviceId to its authenticated connection, never trust a
 * peer-supplied identity. Pairing, credentials and network transport live outside.
 */
export async function dispatch(request: unknown): Promise<RemoteResponse> {
  try {
    authorizeOperation()
    const req = envelope(request)
    // Authenticate before revealing operation availability; control need not imply read.
    requireDevice(req.deviceId)
    if (!Object.hasOwn(operations, req.op)) v.invalid('Unknown or unavailable operation.')
    const op = operations[req.op]
    const device = requireDevice(req.deviceId, op.permission)
    const params = op.validate(req.params)
    if (op.kind === 'mutation' && !req.commandId) v.invalid('A mutation requires commandId.')
    op.authorize(params, { device })
    const run = () => {
      authorizeOperation()
      // A queued command may outlive revocation or project removal.
      const current = requireDevice(req.deviceId, op.permission)
      op.authorize(params, { device: current })
      return op.run(params, { device: current })
    }
    const authorize = () => op.authorize(params, { device: requireDevice(req.deviceId, op.permission) })
    const response = await operationContext.run({ authorize }, async () => op.kind === 'mutation'
      ? await executeCommand(req.deviceId, req.commandId!, req.op, params, run)
      : { ok: true as const, result: await run() ?? null })
    // Operations can finish after access was revoked. Keep any
    // durable receipt, but do not deliver its data outside the current scope.
    authorize()
    if (deviceScope(device) !== deviceScope(requireDevice(req.deviceId, op.permission))) {
      throw new ServiceError('forbidden', 'Device permissions changed. Refresh the state.')
    }
    return response
  } catch (error) {
    return { ok: false, error: remoteError(error) }
  }
}
