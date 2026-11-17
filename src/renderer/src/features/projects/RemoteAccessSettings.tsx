import { useEffect, useRef, useState } from 'react'
import { Smartphone, X } from 'lucide-react'
import type { PairingOffer, PairingResult, RemoteAccessSettings as Settings, RemoteAccessStatus, RemotePhone } from '@shared/remoteAccess'
import { Button, Input, Label, Select } from '@/components/ui'

const api = () => window.aide.remoteAccess
const date = (value: number | null) => value ? new Date(value).toLocaleString() : 'Never'
const errors = {
  secure_storage_unavailable: 'System secure storage is unavailable. Unlock your keychain and retry.',
  identity_revoked: 'This desktop identity was revoked. Reset the identity and pair your phones again.',
  replaced: 'Another Aide instance is using this identity. Close it before retrying.',
  invalid_url: 'Use wss://host[:port]/v1/ws without credentials, query or fragment. Local development may use ws://localhost:port/v1/ws.',
  unknown: 'Could not connect securely. Please retry.'
}
export function RemoteAccessSettings({ onClose }: { onClose: () => void }) {
  const [settings, setSettings] = useState<Settings | null>(null)
  const [draft, setDraft] = useState<Settings | null>(null)
  const [status, setStatus] = useState<RemoteAccessStatus | null>(null)
  const [devices, setDevices] = useState<RemotePhone[]>([])
  const [offer, setOffer] = useState<PairingOffer | null>(null)
  const [result, setResult] = useState<PairingResult | null>(null)
  const [pairOpen, setPairOpen] = useState(false)
  const [remove, setRemove] = useState<RemotePhone | null>(null)
  const [reset, setReset] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [now, setNow] = useState(Date.now())
  const currentOffer = useRef<PairingOffer | null>(null)
  const mounted = useRef(true)

  useEffect(() => {
    mounted.current = true
    const off = [api().onStatus(setStatus), api().onDevices(setDevices), api().onPairing((value) => {
      if (value.handle !== currentOffer.current?.handle) return
      setResult(value); setOffer(null); currentOffer.current = null
    })]
    void Promise.all([api().getSettings(), api().getStatus(), api().listDevices()]).then(([s, state, phones]) => {
      if (mounted.current) { setSettings(s); setDraft(s); setStatus(state); setDevices(phones) }
    }).catch(() => setError('Could not load remote access settings.'))
    const clock = setInterval(() => setNow(Date.now()), 1000)
    return () => {
      mounted.current = false
      off.forEach((fn) => fn()); clearInterval(clock)
      if (currentOffer.current) void api().cancelPairing(currentOffer.current.handle).catch(() => {})
    }
  }, [])
  useEffect(() => {
    const key = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose() }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [onClose])

  const action = async (fn: () => Promise<unknown>) => {
    setBusy(true); setError('')
    try { await fn() } catch { setError('Remote access action failed. Please retry.') } finally { if (mounted.current) setBusy(false) }
  }
  const save = async (value: Settings) => {
    setBusy(true); setError('')
    try { const s = await api().setSettings(value); setSettings(s); setDraft(s) }
    catch (e) { setError(String(e).includes('invalid_url') ? errors.invalid_url : 'Could not save remote access settings.') }
    finally { setBusy(false) }
  }
  const pair = () => action(async () => {
    if (currentOffer.current) await api().cancelPairing(currentOffer.current.handle)
    currentOffer.current = null; setOffer(null); setResult(null); setPairOpen(true)
    const next = await api().startPairing()
    if (!mounted.current) { await api().cancelPairing(next.handle); return }
    currentOffer.current = next; setOffer(next)
  })
  const cancel = () => action(async () => {
    if (currentOffer.current) await api().cancelPairing(currentOffer.current.handle)
    currentOffer.current = null; setOffer(null); setPairOpen(false)
  })
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-5 backdrop-blur-sm" role="dialog" aria-modal="true" aria-label="Remote access" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose() }}>
      <div className="glass flex max-h-[90vh] w-[640px] flex-col overflow-hidden rounded-2xl bg-surface/95">
        <div className="flex items-center justify-between border-b border-line p-5">
          <h2 className="flex items-center gap-2 text-lg font-semibold"><Smartphone size={19} /> Remote access</h2>
          <Button variant="ghost" size="icon" aria-label="Close remote access" onClick={onClose}><X size={16} /></Button>
        </div>
        <div className="space-y-5 overflow-y-auto p-5 text-[13px]">
          <p className="text-muted">Connect your phone to Aide. This desktop is available while Aide is running and your Mac is awake. Agents continue working if your phone disconnects.</p>
          {draft && settings && <>
            <label className="flex items-center justify-between gap-3 font-medium">
              Enable remote access
              <input type="checkbox" className="h-4 w-4 accent-accent" checked={settings.enabled} disabled={busy} onChange={(e) => void save({ ...settings, enabled: e.target.checked })} />
            </label>
            <div className="space-y-1">
              <label className="flex items-center justify-between gap-3 font-medium">
                Allow terminal access from paired phones
                <input type="checkbox" className="h-4 w-4 accent-accent" checked={settings.terminal} disabled={busy} onChange={(e) => void save({ ...settings, terminal: e.target.checked })} />
              </label>
              <p className="text-xs text-muted">Gives a full shell as your user in the project folder.</p>
            </div>
            <div className="space-y-2">
              <Label>Relay service</Label>
              <Select aria-label="Relay service" value={draft.relay} disabled={busy} onChange={(relay) => setDraft({ ...draft, relay: relay as Settings['relay'] })}>
                <option value="default">Aide relay (default)</option>
                <option value="custom">Custom (self-hosted)</option>
              </Select>
              {draft.relay === 'custom' && <Input aria-label="Custom relay URL" placeholder="wss://relay.example.com/v1/ws" value={draft.customUrl ?? ''} onChange={(e) => setDraft({ ...draft, customUrl: e.target.value })} />}
              {JSON.stringify(draft) !== JSON.stringify(settings) && <Button disabled={busy} onClick={() => void save(draft)}>Save relay</Button>}
            </div>
          </>}
          {status && <div className="space-y-2 rounded-xl border border-line p-3">
            <div className="flex items-center justify-between gap-2">
              <span className="flex items-center gap-2 capitalize"><span className={`h-2 w-2 rounded-full ${status.state === 'connected' ? 'bg-running' : status.state === 'error' ? 'bg-failed' : 'bg-faint'}`} />{status.state === 'disabled' && settings?.enabled ? 'Offline' : status.state}</span>
              {settings?.enabled && status.state !== 'connected' && <Button size="sm" disabled={busy} onClick={() => void action(() => api().retry())}>Retry</Button>}
            </div>
            <p className="break-all font-mono text-[11px] text-faint">{status.relayUrl}</p>
            {status.errorCode && <p className="text-failed">{errors[status.errorCode]}</p>}
            {status.errorCode === 'identity_revoked' && <Button variant="danger" disabled={busy} onClick={() => setReset(true)}>Reset identity</Button>}
          </div>}
          {error && <p role="alert" className="text-failed">{error}</p>}
          <div className="flex items-center justify-between">
            <h3 className="font-semibold">Paired phones</h3>
            <Button variant="primary" disabled={busy || status?.state !== 'connected'} onClick={() => void pair()}>Pair phone</Button>
          </div>
          <p className="text-xs text-muted">Scan the QR code in the Aide mobile app. Your phone takes the relay address from the code.</p>
          {devices.length === 0 && <p className="text-muted">No paired phones yet.</p>}
          {devices.map((device) => <PhoneRow key={device.id} device={device} busy={busy} rename={(name) => void action(() => api().renameDevice(device.id, name))} remove={() => setRemove(device)} />)}
          {pairOpen && <div className="space-y-3 rounded-xl border border-line p-4 text-center" role="dialog" aria-label="Pair phone">
            <h3 className="font-semibold">Pair phone</h3>
            {offer ? <>
              {offer.expiresAt > now && <img className="mx-auto h-[280px] w-[280px] rounded-lg" src={offer.qrDataUrl} alt="Scan to pair this desktop" />}
              <p className="text-muted">{offer.expiresAt > now ? `Expires in ${Math.ceil((offer.expiresAt - now) / 1000)} seconds. Keep this code private.` : 'Code expired.'}</p>
              <Button disabled={busy} onClick={() => void cancel()}>Cancel</Button>
            </> : result ? <>
              <p role="status">{result.result === 'paired' ? `Paired ${result.device?.name ?? 'phone'} successfully.` : ({ expired: 'Code expired.', cancelled: 'Pairing cancelled.', failed: 'Pairing failed.', connection_lost: 'Connection lost. Generate a new code after reconnecting.' } as const)[result.result]}</p>
              {result.result !== 'paired' && <Button disabled={busy || status?.state !== 'connected'} onClick={() => void pair()}>Generate new code</Button>}
              <Button variant="ghost" onClick={() => setPairOpen(false)}>Close</Button>
            </> : <><p className="text-muted">{busy ? 'Generating secure code…' : 'Could not generate a code.'}</p><Button disabled={busy || status?.state !== 'connected'} onClick={() => void pair()}>Generate new code</Button><Button variant="ghost" onClick={() => setPairOpen(false)}>Close</Button></>}
          </div>}
          {remove && <div className="space-y-3 rounded-xl border border-failed/30 p-4" role="alertdialog" aria-label="Remove phone">
            <p>Remove {remove.name}? Its access ends immediately, including after restarting Aide.</p>
            <Button variant="danger" disabled={busy} onClick={() => void action(async () => { await api().removeDevice(remove.id); setRemove(null) })}>Remove phone</Button>{' '}
            <Button disabled={busy} onClick={() => setRemove(null)}>Cancel</Button>
          </div>}
          {reset && <div className="space-y-3 rounded-xl border border-failed/30 p-4" role="alertdialog" aria-label="Reset desktop identity">
            <p>Reset this desktop identity? All phones will need to be paired again.</p>
            <Button variant="danger" disabled={busy} onClick={() => void action(async () => { await api().resetIdentity(); setReset(false) })}>Reset identity</Button>{' '}
            <Button disabled={busy} onClick={() => setReset(false)}>Cancel</Button>
          </div>}
        </div>
      </div>
    </div>
  )
}
function PhoneRow({ device, busy, rename, remove }: { device: RemotePhone; busy: boolean; rename: (name: string) => void; remove: () => void }) {
  const [name, setName] = useState(device.name)
  useEffect(() => setName(device.name), [device.name])
  return <div className="space-y-2 rounded-xl border border-line p-3">
    <div className="flex items-center gap-2">
      <span aria-label={device.online ? 'Online' : 'Offline'} className={`h-2 w-2 shrink-0 rounded-full ${device.online ? 'bg-running' : 'bg-faint'}`} />
      <Input aria-label={`Phone name ${device.id.slice(0, 6)}`} value={name} maxLength={80} onChange={(e) => setName(e.target.value)} />
      {name !== device.name && <Button size="sm" disabled={busy || !name.trim()} onClick={() => rename(name)}>Save</Button>}
      <Button variant="danger" size="sm" disabled={busy} onClick={remove}>Remove</Button>
    </div>
    <p className="text-[11px] text-faint">{device.id.slice(0, 8)} · Paired {date(device.pairedAt)} · Last seen {date(device.lastSeenAt)}</p>
    {device.otherRelay && <p className="text-xs text-waiting">Paired on another relay</p>}
  </div>
}
