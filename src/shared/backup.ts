// Export / import of servers and configuration: options and results shared by main and renderer.

export interface ExportOptions {
  tunnels: boolean
  macros: boolean
  bookmarks: boolean
  settings: boolean
  knownHosts: boolean
  /** Include saved passwords, encrypted with this password. */
  password?: string
}

export interface BackupSummary {
  exportedAt: string
  folders: number
  sessions: number
  /** Sessions already saved here (same name, host, port and user): not duplicated. */
  existing: number
  tunnels: number
  macros: number
  bookmarks: number
  settings: boolean
  knownHosts: number
  secrets: boolean
}

export interface ImportOptions {
  /** Replace layout, transfer and editor settings with the file's. */
  settings: boolean
  /** Password of the file, to import the saved passwords too. */
  password?: string
}

export interface ImportReport {
  sessionsAdded: number
  sessionsSkipped: number
  secrets: number
  tunnels: number
  macros: number
  bookmarks: number
  knownHosts: number
  settings: boolean
}
