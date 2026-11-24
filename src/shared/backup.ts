/** A finished backup archive. */
export interface BackupResult {
  path: string
  sizeBytes: number
  createdAt: number
}

/** What a staged (validated, not yet applied) backup contains. */
export interface RestoreSummary {
  /** Identifies the staging folder; pass to applyRestore or cancelRestore. */
  stagingId: string
  createdAt: number
  appVersion: string
  platform: string
  /** True when the backup was made on this computer by this OS user. */
  sameMachine: boolean
  counts: { projects: number; tasks: number; chatMessages: number }
  /** Size of the archive file. */
  sizeBytes: number
  warnings: string[]
}

export interface BackupApi {
  /** Opens a save dialog and writes a backup; null when cancelled. */
  create(): Promise<BackupResult | null>
  /** Opens a file picker, then validates and stages the backup; null when cancelled. */
  pickRestore(): Promise<RestoreSummary | null>
  /** Schedules the staged backup to replace the current data, then restarts aIDE. */
  applyRestore(stagingId: string): Promise<void>
  /** Discards a staged backup that was not applied. */
  cancelRestore(stagingId: string): Promise<void>
  /** The aIDE data folder (Electron userData). */
  dataPath(): Promise<string>
}
