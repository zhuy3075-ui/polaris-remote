import { MonitorInfo, PeerCapabilities } from './remote'

export interface UpdateDownloadProgress {
  phase: 'idle' | 'downloading' | 'verifying_hash' | 'verifying_signature' | 'ready' | 'installing' | 'failed'
  version: string | null
  percent: number
  receivedBytes: number
  totalBytes: number
  speedBps: number
  etaSec: number | null
  dmgPath: string | null
  error: string | null
}

export interface UpdateViewModel {
  currentVersion: string
  status: 'idle' | 'latest' | 'available' | 'required' | 'unreachable' | 'rejected'
  statusText: string
  source?: 'server' | 'github-signed' | 'github-release'
  verifiedSignature?: boolean
  releaseUrl?: string | null
  latestVersion: string | null
  minSupportedVersion: string | null
  releaseNotes: string
  downloadUrl: string | null
  dmgSha256: string | null
  publishedAt: number | null
  lastCheckedAt: string | null
  download: UpdateDownloadProgress
}

export interface NativeDisplayMode {
  width: number
  height: number
  refreshRate: number
  hidpi?: boolean
}

export interface DirectConnectEndpoint {
  kind: 'mesh' | 'lan' | 'ipv6'
  label: string
  host: string
  port: number
  wsUrl: string
  iface: string
}

export interface DeviceIdentitySummary {
  publicKeyHex: string
  fingerprint: string
}

export interface WorkspaceCaSummary {
  configured: boolean
  isAdmin: boolean
  workspaceId: string
  workspaceName: string
  rootPublicKeyHex: string
  rootFingerprint: string
  deviceCert: Record<string, any> | null
  crl: Record<string, any> | null
}

export interface TrustedPeerRecord {
  publicKeyHex: string
  fingerprint: string
  name: string
  os: string
  codeId: string
  directUrl: string
  trustedAt: number
  lastSeenAt: number
}

export interface PeerAuthProof {
  publicKeyHex: string
  fingerprint?: string
  signatureHex: string
  timestampMs: number
  deviceCert?: Record<string, any> | null
  crl?: Record<string, any> | null
}

export interface NativeSystemInfo {
  hostname: string
  os: 'macos' | 'windows' | 'linux'
  osVersion: string
  cpu: string
  memory: string
  networkCard: string
  ip: string
  macAddress?: string
  accessibilityTrusted: boolean
  screenRecordingStatus?: string
  defaultSignalingUrl?: string
  helperAvailable: boolean
  monitors: MonitorInfo[]
  hasTmux?: boolean
  streamerPolicy?: Record<string, any>
  abilityMap?: Record<string, any>
  capabilities?: Partial<PeerCapabilities>
  deviceIdentity?: DeviceIdentitySummary
  directEndpoints?: DirectConnectEndpoint[]
}

export interface NativeFsEntry {
  id: string
  name: string
  isDir: boolean
  sizeBytes: number
  modifiedAt: string
}

export type PrivacyPermissionStatus =
  | 'granted'
  | 'denied'
  | 'not-determined'
  | 'restricted'
  | 'unknown'

export interface PrivacyPermissionsReport {
  ok: boolean
  platform: string
  appPath: string
  permissions: {
    screenRecording: PrivacyPermissionStatus
    accessibility: PrivacyPermissionStatus
    inputMonitoring: PrivacyPermissionStatus
    fullDiskAccess: PrivacyPermissionStatus
  }
}

export interface ScannedPortService {
  port: number
  host: string
  pid: number
  processName: string
  protocol: 'http' | 'tcp'
  tag: string
  title?: string
  statusCode?: number
  suggestedName: string
}

export interface PeerEndpointItem {
  kind: 'mesh' | 'lan' | 'ipv6'
  label: string
  host: string
  port: number
  wsUrl: string
  dnsName?: string
  meshProvider?: 'tailscale' | 'generic'
  updatedAt?: number
}

export interface KnownPeerEndpointRecord {
  publicKeyHex: string
  fingerprint: string
  workspaceId: string
  name: string
  os: string
  clientId: string
  source: string
  updatedAt: number
  endpoints: PeerEndpointItem[]
}

export interface TailscalePeerNode {
  id: string
  hostName: string
  dnsName: string
  tailscaleIps: string[]
  ipv4: string
  ipv6: string
  os: string
  online: boolean
  active: boolean
  curAddr: string
  relay: string
  lastSeen: string
  wsUrl: string
  polarisHealthUrl: string
  polarisReachable?: boolean
  polarisRttMs?: number
  polarisName?: string
  polarisFingerprint?: string
  polarisWorkspaceId?: string
  polarisClientId?: string
}

export interface TailscaleStatusResult {
  ok: boolean
  installed?: boolean
  backendState: string
  running: boolean
  tailnetName: string
  magicDnsSuffix: string
  self: TailscalePeerNode | null
  peers: TailscalePeerNode[]
  error?: string
}

export interface DirectEndpointProbeResult {
  wsUrl: string
  healthUrl: string
  kind: 'mesh' | 'lan' | 'ipv6'
  label: string
  host: string
  port: number
  meshProvider?: 'tailscale' | 'generic'
  dnsName?: string
  rankIndex: number
  reachable: boolean
  rttMs: number | null
  hostPeer?: {
    clientId?: string
    name?: string
    publicKeyHex?: string
    fingerprint?: string
    workspaceId?: string
  }
}

export interface EasyRemoteNativeBridge {
  isElectron: boolean
  platform: string
  getSystemInfo: () => Promise<NativeSystemInfo>
  getSystemMetrics: () => Promise<Record<string, any>>
  getDiagnostics: () => Promise<Record<string, any>>
  loadConfig: () => Promise<{ ok: boolean; config: Record<string, any> }>
  saveConfig: (patch: Record<string, any>) => Promise<{ ok: boolean; config: Record<string, any> }>
  syncRelayToken?: (opts?: { force?: boolean; sshHost?: string }) => Promise<{ ok: boolean; token?: string; source?: string; message?: string }>
  getDevicePrefs: (deviceKey?: string) => Promise<{ ok: boolean; preferences: any }>
  setDevicePrefs: (deviceKey: string, prefs: Record<string, any>) => Promise<{ ok: boolean; preferences: any }>
  getStreamerPolicy: (opts?: Record<string, any>) => Promise<Record<string, any>>
  detectSystemProxy: () => Promise<{ ok: boolean; systemProxy: Record<string, any> }>
  testProxy: (params: { host: string; port: string | number }) => Promise<{ ok: boolean; latencyMs: number; message: string }>
  applyProxy: (settings: Record<string, any>) => Promise<{ ok: boolean; applied: Record<string, any> }>
  sendWol: (macAddress: string, broadcastAddress?: string) => Promise<{ ok: boolean }>
  probeBackboneNodes: (nodes: Array<Record<string, any>>) => Promise<Array<Record<string, any>>>
  probeStunServers?: (pool?: Array<Record<string, any>>) => Promise<{
    ok: boolean
    servers: Array<{
      id: string
      name: string
      region: string
      url: string
      ok: boolean
      rttMs: number
      selected?: boolean
      resolvedIp?: string
      error?: string
    }>
    recommendedUrls: string[]
  }>
  discoverLanSignaling?: (opts?: { accountId?: string; timeoutMs?: number }) => Promise<{
    ok: boolean
    servers: Array<{
      url: string
      host: string
      port: number
      hostname: string
      rttMs: number
      clients: number
      sameAccountMatch: boolean
      onlineAccounts?: string[]
      requiresAuth?: boolean
      isLocalHost?: boolean
    }>
  }>
  startNativeMediaStream: (opts: Record<string, any>) => Promise<{ ok: boolean; streamId?: string; error?: string }>
  stopNativeMediaStream: (streamId: string) => Promise<{ ok: boolean }>
  requestNativeKeyframe: (streamId: string) => Promise<{ ok: boolean }>
  reconfigureNativeMediaStream?: (streamId: string, opts: { bitrate?: number; fps?: number; width?: number; height?: number; displayId?: number; showsCursor?: boolean }) => Promise<{ ok: boolean }>
  setCloseAction?: (action: 'hide' | 'quit') => Promise<{ ok: boolean }>
  setAutoStart?: (enabled: boolean) => Promise<{ ok: boolean }>
  openPath?: (dirPath: string) => Promise<{ ok: boolean; path?: string; error?: string }>
  launchApp?: (appName: string) => Promise<{ ok: boolean; error?: string }>
  powerAction?: (action: 'restart' | 'shutdown') => Promise<{ ok: boolean; error?: string }>
  onMediaPacket: (cb: (pkt: { streamId: string; packetType: number; codecId: number; timestampMs: number; base64?: string; bytes?: Uint8Array; framesSent?: number; status?: Record<string, any> }) => void) => () => void
  drawOverlay: (payload: { action: 'stroke' | 'clear' | 'close'; stroke?: { color: string; width: number; points: Array<{ nx: number; ny: number }> } }) => Promise<{ ok: boolean }>
  saveScreenshot: (payload: { fileName: string; base64: string; targetDir?: string }) => Promise<{ ok: boolean; path: string; sizeBytes: number }>
  setWindowFullscreen?: (fullscreen: boolean) => Promise<{ ok: boolean; fullscreen?: boolean }>
  setWindowAlwaysOnTop?: (enabled: boolean) => Promise<{ ok: boolean; alwaysOnTop?: boolean }>
  openDesktopWindow?: (params: {
    deviceId?: string
    clientId?: string
    name: string
    ip?: string
    os?: string
    isLocal?: boolean
    signalUrl?: string
  }) => Promise<{ ok: boolean; reused?: boolean }>
  openPipWindow?: (params: {
    deviceId?: string
    clientId?: string
    name: string
    ip?: string
    os?: string
    isLocal?: boolean
    signalUrl?: string
    aspectRatio?: number
  }) => Promise<{ ok: boolean; reused?: boolean }>
  setWindowOpacity?: (opacity: number) => Promise<{ ok: boolean; opacity?: number }>
  setWindowAspectRatio?: (ratio: number) => Promise<{ ok: boolean; ratio?: number }>
  setWindowContentProtection?: (enabled: boolean) => Promise<{ ok: boolean; enabled?: boolean }>
  setSystemHotkeyCapture?: (enabled: boolean) => Promise<{ ok: boolean; enabled?: boolean; method?: string }>
  setDeviceUnlockPassword?: (deviceKey: string, password: string) => Promise<{ ok: boolean; hasPassword: boolean }>
  hasDeviceUnlockPassword?: (deviceKey: string) => Promise<{ ok: boolean; hasPassword: boolean }>
  promptTouchIdUnlock?: (deviceKey: string, reason?: string) => Promise<{ ok: boolean; password?: string; cancelled?: boolean; error?: string }>
  onFullscreenChanged?: (cb: (payload: { fullscreen: boolean }) => void) => () => void
  getCaptureSourceId: (targetDisplayId?: number) => Promise<{ ok: boolean; sourceId?: string; name?: string; displayId?: number; width?: number; height?: number; scaleFactor?: number; pixelWidth?: number; pixelHeight?: number; matchedTarget?: boolean; screenRecordingStatus?: string; error?: string }>
  captureDisplayFrame?: (opts?: { targetDisplayId?: number; maxEdge?: number; quality?: number }) => Promise<{ ok: boolean; dataUrl?: string; width?: number; height?: number; matchedTarget?: boolean; screenRecordingStatus?: string; error?: string }>
  selectCaptureDisplay: (index: number) => Promise<{ ok: boolean; selectedMonitorIndex: number }>
  injectInput: (cmd: Record<string, unknown>) => Promise<{ ok: boolean; trusted?: boolean; [k: string]: any }>
  setPrivacyScreen: (opts: { mode: string; screensaverPreset?: string; customWallpaper?: string }) => Promise<{ ok: boolean; active: boolean }>
  setPrivacyUnlockShortcut?: (shortcut: string) => Promise<{ ok: boolean; shortcut: string }>
  onPrivacyDismissed: (cb: (payload: { reason: string }) => void) => () => void
  setSystemMute: (muted: boolean) => Promise<{ ok: boolean; muted?: boolean }>
  createVirtualDisplay: (opts: { width: number; height: number; refreshRate?: number; hiDPI?: boolean; name?: string; position?: 'left' | 'right' | 'top'; extraModes?: Array<{ width: number; height: number }> }) => Promise<{ ok: boolean; displayId?: number; logicalWidth?: number; logicalHeight?: number; pixelWidth?: number; pixelHeight?: number; actualHiDPI?: boolean; error?: string }>
  switchVirtualDisplayMode?: (opts: { displayId: number; width: number; height: number; hiDPI?: boolean; refreshRate?: number; position?: 'left' | 'right' | 'top'; extraModes?: Array<{ width: number; height: number }> }) => Promise<{ ok: boolean; ready?: boolean; displayId?: number; logicalWidth?: number; logicalHeight?: number; pixelWidth?: number; pixelHeight?: number; actualHiDPI?: boolean; error?: string }>
  removeVirtualDisplay: (displayId?: number) => Promise<{ ok: boolean; virtualCount?: number }>
  onVirtualDisplayMetricsChanged?: (
    cb: (payload: {
      displayId: number
      logicalWidth: number
      logicalHeight: number
      pixelWidth: number
      pixelHeight: number
      scaleFactor: number
    }) => void
  ) => () => void
  clipboardRead: () => Promise<{ ok: boolean; text: string }>
  clipboardWrite: (text: string) => Promise<{ ok: boolean }>
  clipboardWriteImage?: (base64: string) => Promise<{ ok: boolean }>
  clipboardWriteFile?: (payload: { fileName: string; base64: string; targetDir?: string }) => Promise<{ ok: boolean; path?: string }>
  setClipboardSync: (enabled: boolean) => Promise<{ ok: boolean; enabled: boolean }>
  onClipboardChanged: (
    cb: (payload: {
      kind?: 'text' | 'image' | 'file' | 'file_ref'
      text?: string
      pngBase64?: string
      filePath?: string
      fileName?: string
      fileBase64?: string
      sizeBytes?: number
      hash: string
      ts: number
    }) => void
  ) => () => void
  openAccessibilitySettings: () => Promise<{ ok: boolean }>
  openScreenRecordingSettings: () => Promise<{ ok: boolean }>
  openInputMonitoringSettings?: () => Promise<{ ok: boolean }>
  openFullDiskAccessSettings?: () => Promise<{ ok: boolean }>
  revealAppInFinder?: () => Promise<{ ok: boolean; path?: string }>
  checkPrivacyPermissions?: () => Promise<PrivacyPermissionsReport>
  requestAllPrivacyPermissions?: () => Promise<{
    ok: boolean
    openedPane?: string | null
    appPath?: string
    permissions?: PrivacyPermissionsReport['permissions']
  }>
  fsList: (dirPath: string) => Promise<{ path: string; home: string; items: NativeFsEntry[] }>
  fsListRecursive?: (dirPath: string) => Promise<{
    ok: boolean
    root: string
    rootName: string
    files: Array<{ relPath: string; relSubdir: string; name: string; fullPath: string; sizeBytes: number }>
    emptyDirs: string[]
    truncated?: boolean
  }>
  fsMkdir: (parentDir: string, name: string) => Promise<{ ok: boolean; path: string }>
  fsRemove?: (targetPath: string) => Promise<{ ok: boolean; path: string }>
  fsRename?: (targetPath: string, newName: string) => Promise<{ ok: boolean; oldPath: string; newPath: string; name: string }>
  fsRead: (filePath: string, offset?: number, length?: number) => Promise<{ ok: boolean; name: string; sizeBytes: number; offset?: number; eof?: boolean; base64: string }>
  fsWrite: (targetDir: string, fileName: string, base64: string) => Promise<{ ok: boolean; path: string; sizeBytes: number }>
  fsTransferInit: (params: Record<string, any>) => Promise<Record<string, any>>
  fsTransferChunk: (params: Record<string, any>) => Promise<Record<string, any>>
  fsTransferComplete: (params: Record<string, any>) => Promise<Record<string, any>>
  recordingStart?: (params?: { fileName?: string; baseDir?: string }) => Promise<{ ok: boolean; recordingId?: string; path?: string; error?: string }>
  recordingAppend?: (params: { recordingId: string; base64: string }) => Promise<{ ok: boolean; bytesWritten?: number }>
  recordingFinish?: (params: { recordingId: string }) => Promise<{ ok: boolean; path?: string; sizeBytes?: number; error?: string }>
  termCheckEnv: () => Promise<{
    ok: boolean
    hasTmux: boolean
    hasPty?: boolean
    hasRustPty?: boolean
    rustPtyVersion?: string
    ptyBackend?: string
    tmuxVersion?: string
    defaultShell: string
  }>
  termList: () => Promise<{
    ok: boolean
    hasTmux: boolean
    hasPty?: boolean
    hasRustPty?: boolean
    rustPtyVersion?: string
    ptyBackend?: string
    tmuxVersion?: string
    sessions: Array<{
      id: string
      name: string
      isTmux: boolean
      isPty?: boolean
      windows?: number
      attached?: boolean
      cols?: number
      rows?: number
      cwd?: string
      shell?: string
      createdAt?: number
      lastActivityAt?: number
    }>
  }>
  termOpen: (
    termId: string,
    cwd?: string,
    name?: string,
    opts?: { cols?: number; rows?: number; useTmux?: boolean | 'auto'; attachExisting?: boolean }
  ) => Promise<{
    ok: boolean
    termId?: string
    name?: string
    shell: string
    cwd?: string
    cols?: number
    rows?: number
    hasTmux?: boolean
    isTmux?: boolean
    isPty?: boolean
    scrollback?: string
  }>
  termAttach: (
    termId: string,
    opts?: { cols?: number; rows?: number; replay?: boolean }
  ) => Promise<{
    ok: boolean
    termId?: string
    name?: string
    shell?: string
    cwd?: string
    cols?: number
    rows?: number
    isTmux?: boolean
    isPty?: boolean
    scrollback?: string
    error?: string
  }>
  termResize: (termId: string, cols: number, rows: number) => Promise<{ ok: boolean; cols?: number; rows?: number }>
  termRename: (termId: string, name: string) => Promise<{ ok: boolean; termId?: string; name?: string; error?: string }>
  termInput: (termId: string, data: string) => Promise<{ ok: boolean; error?: string }>
  termDetach: (termId: string) => Promise<{ ok: boolean }>
  termKill: (termId: string) => Promise<{ ok: boolean }>
  termClose: (termId: string, opts?: { detachOnly?: boolean }) => Promise<{ ok: boolean }>
  onTermOutput: (cb: (payload: { termId: string; data: string }) => void) => () => void
  onTermExit: (cb: (payload: { termId: string; code: number }) => void) => () => void
  openTerminalWindow: (params: {
    deviceId?: string
    clientId?: string
    name: string
    ip?: string
    os?: string
    isLocal?: boolean
    signalUrl?: string
    sessionId?: string
  }) => Promise<{ ok: boolean; reused?: boolean }>
  chromeCheckEnv: () => Promise<{
    ok: boolean
    hasChrome: boolean
    chromePath?: string | null
    running: boolean
    port: number
    headless: boolean
    profileDir: string
    browserVersion?: string
    activeTargetId?: string | null
  }>
  chromeStart: (opts?: { headless?: boolean; port?: number; initialUrl?: string; restart?: boolean }) => Promise<{
    ok: boolean
    running?: boolean
    port?: number
    headless?: boolean
    browserVersion?: string
    tabs?: Array<{ id: string; title: string; url: string; faviconUrl?: string }>
    error?: string
  }>
  chromeStop: () => Promise<{ ok: boolean; running: boolean }>
  chromeListTabs: () => Promise<{ ok: boolean; tabs: Array<{ id: string; title: string; url: string; faviconUrl?: string }> }>
  chromeOpenTab: (url?: string) => Promise<{ ok: boolean; tab?: any; tabs?: any[]; error?: string }>
  chromeCloseTab: (targetId: string) => Promise<{ ok: boolean; tabs?: any[]; error?: string }>
  chromeAttachTab: (targetId: string, opts?: { width?: number; height?: number; quality?: number }) => Promise<{
    ok: boolean
    targetId?: string
    width?: number
    height?: number
    url?: string
    title?: string
    canGoBack?: boolean
    canGoForward?: boolean
    error?: string
  }>
  chromeDetachTab: () => Promise<{ ok: boolean }>
  chromeNavigate: (targetId: string, url: string) => Promise<{ ok: boolean; url?: string; error?: string }>
  chromeNavAction: (targetId: string, action: 'back' | 'forward' | 'reload' | 'stop' | 'screenshot') => Promise<{ ok: boolean; data?: string }>
  chromeResize: (targetId: string, width: number, height: number) => Promise<{ ok: boolean }>
  chromeInput: (targetId: string, ev: Record<string, any>) => Promise<{ ok: boolean }>
  chromeAckFrame?: (
    targetId: string,
    ack: { frameSeq: number; ts?: number }
  ) => Promise<{
    ok: boolean
    ackRttMs?: number
    lastRttMs?: number
    windowSize?: number
    inFlight?: number
    droppedFrames?: number
  }>
  onChromeFrame: (
    cb: (payload: {
      targetId: string
      data: string
      width: number
      height: number
      ts: number
      frameSeq?: number
      droppedFrames?: number
      windowSize?: number
      inFlight?: number
      ackRttMs?: number
    }) => void
  ) => () => void
  onChromeState: (cb: (payload: { targetId: string; url: string; title: string; canGoBack: boolean; canGoForward: boolean; loadError?: string | null }) => void) => () => void
  onChromeStopped: (cb: (payload: { reason?: string; code?: number }) => void) => () => void
  openChromeWindow: (params: {
    deviceId?: string
    clientId?: string
    name: string
    ip?: string
    os?: string
    isLocal?: boolean
    signalUrl?: string
  }) => Promise<{ ok: boolean; reused?: boolean }>
  portScan?: (opts?: { forceRefresh?: boolean }) => Promise<{
    ok: boolean
    platform?: string
    scannedAt?: number
    cached?: boolean
    services: ScannedPortService[]
    error?: string
  }>
  portStartLocal: (ruleId: string, localPort: number) => Promise<{ ok: boolean; localPort: number }>
  portAttachBinary?: (
    ruleId: string,
    connId: string,
    tunnelWsUrl: string
  ) => Promise<{ ok: boolean; mode?: 'binary'; error?: string }>
  portResumeLegacy?: (
    ruleId: string,
    connId: string
  ) => Promise<{ ok: boolean; mode?: 'legacy'; error?: string }>
  portStopLocal: (ruleId: string) => Promise<{ ok: boolean }>
  portWriteLocal: (ruleId: string, connId: string, base64: string) => Promise<{ ok: boolean }>
  portCloseLocal: (ruleId: string, connId: string) => Promise<{ ok: boolean }>
  onLocalPortConnect: (cb: (payload: { ruleId: string; connId: string }) => void) => () => void
  onLocalPortData: (cb: (payload: { ruleId: string; connId: string; base64: string }) => void) => () => void
  onLocalPortClosed: (cb: (payload: { ruleId: string; connId: string }) => void) => () => void
  onLocalPortStats?: (cb: (payload: { ruleId: string; bytes: number }) => void) => () => void
  remotePortOpen: (
    connId: string,
    host: string,
    port: number,
    opts?: { tunnelWsUrl?: string; signalUrl?: string }
  ) => Promise<{ ok: boolean; mode?: 'binary' | 'json'; code?: string; error?: string; fallbackReason?: string }>
  remotePortWrite: (connId: string, base64: string) => Promise<{ ok: boolean }>
  remotePortClose: (connId: string) => Promise<{ ok: boolean }>
  onRemotePortData: (cb: (payload: { connId: string; base64: string }) => void) => () => void
  onRemotePortClosed: (cb: (payload: { connId: string }) => void) => () => void
  setPreventSleep: (enabled: boolean) => Promise<{ ok: boolean; active: boolean }>
  lockScreen: () => Promise<{ ok: boolean }>
  getDaemonStatus?: () => Promise<{
    ok: boolean
    platform: string
    label: string
    plistPath: string
    installed: boolean
    running: boolean
    pid?: number | null
    lastExitCode?: number | null
  }>
  getLocalActionToken?: () => Promise<{ ok: boolean; token?: string; error?: string }>
  peerGetIdentity?: () => Promise<{
    ok: boolean
    publicKeyHex: string
    fingerprint: string
    directEndpoints?: DirectConnectEndpoint[]
    workspace?: WorkspaceCaSummary
    tailscale?: {
      installed: boolean
      running: boolean
      tailnetName: string
      ipv4: string
      dnsName: string
    }
  }>
  peerListTrusted?: () => Promise<{ ok: boolean; peers: TrustedPeerRecord[] }>
  peerTrust?: (peer: {
    publicKeyHex: string
    name?: string
    os?: string
    codeId?: string
    directUrl?: string
  }) => Promise<{ ok: boolean; peer?: TrustedPeerRecord; peers: TrustedPeerRecord[] }>
  peerRevoke?: (publicKeyHex: string) => Promise<{ ok: boolean; removed?: boolean; peers: TrustedPeerRecord[] }>
  peerSignChallenge?: (payload: {
    sessionId: string
    fromClientId: string
    targetClientId: string
    timestampMs?: number
  }) => Promise<{ ok: boolean } & PeerAuthProof>
  peerVerifyChallenge?: (payload: {
    peerAuth: PeerAuthProof
    sessionId: string
    fromClientId: string
    targetClientId: string
  }) => Promise<{
    ok: boolean
    trusted: boolean
    revoked?: boolean
    trustSource?: 'workspace-ca' | 'pairwise' | 'revoked' | 'none'
    workspaceId?: string
    fingerprint?: string
    reason?: string
  }>
  peerCreateWorkspace?: (opts?: {
    workspaceName?: string
    deviceName?: string
    deviceOs?: string
  }) => Promise<{ ok: boolean; workspace?: WorkspaceCaSummary; error?: string }>
  peerIssueCert?: (opts: {
    devicePublicKeyHex: string
    deviceName?: string
    deviceOs?: string
    expiresAt?: number | null
  }) => Promise<{ ok: boolean; inviteBundle?: string; cert?: Record<string, any>; error?: string }>
  peerImportCert?: (bundle: string | Record<string, any>) => Promise<{
    ok: boolean
    workspace?: WorkspaceCaSummary
    error?: string
  }>
  peerRevokeWorkspaceDevice?: (publicKeyHex: string) => Promise<{
    ok: boolean
    workspace?: WorkspaceCaSummary
    crl?: Record<string, any>
    error?: string
  }>
  tailscaleGetStatus?: (opts?: {
    polarisPort?: number
    probePolaris?: boolean
    timeoutMs?: number
    probeTimeoutMs?: number
  }) => Promise<TailscaleStatusResult>
  peerRecordEndpoints?: (record: {
    publicKeyHex: string
    fingerprint?: string
    workspaceId?: string
    name?: string
    os?: string
    clientId?: string
    source?: string
    endpoints: Array<Partial<PeerEndpointItem>>
  }) => Promise<{ ok: boolean; record?: KnownPeerEndpointRecord | null; records?: KnownPeerEndpointRecord[]; error?: string }>
  peerListEndpoints?: (opts?: {
    workspaceId?: string
    publicKeyHex?: string
  }) => Promise<{ ok: boolean; records: KnownPeerEndpointRecord[]; error?: string }>
  directProbeEndpoints?: (
    endpoints: Array<Partial<PeerEndpointItem> | string>,
    opts?: { timeoutMs?: number; preferLanFirst?: boolean }
  ) => Promise<{
    ok: boolean
    results: DirectEndpointProbeResult[]
    fastest: DirectEndpointProbeResult | null
    error?: string
  }>
  updateGetState?: () => Promise<{ ok: boolean; update?: UpdateViewModel; error?: string }>
  updateCheck?: (opts?: { endpoint?: string; trigger?: 'manual' | 'launch' | 'timer' }) => Promise<{ ok: boolean; result?: string; update?: UpdateViewModel; error?: string }>
  updateDownload?: (opts?: Record<string, any>) => Promise<{ ok: boolean; dmgPath?: string; update?: UpdateViewModel; error?: string }>
  updateInstall?: (opts?: Record<string, any>) => Promise<{ ok: boolean; mode?: 'relaunch' | 'finder'; dmgPath?: string; version?: string; message?: string; error?: string }>
  updateOpenDmg?: () => Promise<{ ok: boolean; dmgPath?: string; error?: string }>
  onUpdateStateChanged?: (cb: (update: UpdateViewModel) => void) => () => void
  onAppPowerState?: (
    cb: (state: {
      lowPower: boolean
      hidden: boolean
      minimized: boolean
      screenLocked: boolean
      systemSuspended: boolean
    }) => void
  ) => () => void
  updateTrayStatus?: (status: {
    online?: boolean
    localId?: string
    activeControlledCount?: number
    activeControllingCount?: number
  }) => Promise<{ ok: boolean }>
  pluginList?: () => Promise<{ ok: boolean; userPluginsDir?: string; builtinPluginsDir?: string; plugins: any[] }>
  pluginCatalog?: (opts?: { registryUrl?: string; offlineOnly?: boolean }) => Promise<{
    ok: boolean
    registryUrl?: string
    remoteFetched?: boolean
    plugins: any[]
  }>
  pluginSetEnabled?: (pluginId: string, enabled: boolean, approvedPermissions?: string[]) => Promise<{ ok: boolean; plugin?: any; error?: string }>
  pluginSaveConfig?: (pluginId: string, configPatch: Record<string, any>) => Promise<{ ok: boolean; config?: Record<string, any>; plugin?: any; error?: string }>
  pluginHealth?: (pluginId: string) => Promise<{ ok: boolean; status?: string; summary?: string; error?: string }>
  pluginDiscover?: (pluginId: string) => Promise<{ ok: boolean; targets: any[]; screenCapturePreflight?: boolean; error?: string }>
  pluginLaunch?: (pluginId: string, params?: Record<string, any>) => Promise<{ ok: boolean; target?: any; cdpReady?: boolean; message?: string; error?: string }>
  pluginInstall?: (opts: { sourceType: 'local' | 'github' | 'scaffold'; source?: string; scaffoldSpec?: Record<string, any> }) => Promise<{ ok: boolean; plugin?: any; error?: string }>
  pluginUninstall?: (pluginId: string) => Promise<{ ok: boolean; error?: string }>
  pluginScaffold?: (spec: Record<string, any>) => Promise<{ ok: boolean; pluginDir?: string; plugin?: any; error?: string }>
  pluginReload?: (pluginId: string) => Promise<{ ok: boolean; plugin?: any; error?: string }>
  pluginLogs?: (pluginId: string) => Promise<{ ok: boolean; pluginId: string; logs: Array<{ ts: number; level: string; message: string }> }>
  pluginOpenDir?: (pluginId?: string) => Promise<{ ok: boolean; path?: string }>
  pluginSessionStart?: (pluginId: string, params: Record<string, any>) => Promise<{ ok: boolean; sessionId?: string; streamMode?: 'frames' | 'webview' | 'terminal'; url?: string; transport?: string; width?: number; height?: number; error?: string }>
  pluginSessionInput?: (sessionId: string, event: Record<string, any>) => Promise<{ ok: boolean; error?: string }>
  pluginSessionAction?: (sessionId: string, actionId: string, params?: Record<string, any>) => Promise<{ ok: boolean; error?: string }>
  pluginSessionResize?: (sessionId: string, width: number, height: number) => Promise<{ ok: boolean }>
  pluginSessionAck?: (sessionId: string, frameSeq: number) => Promise<{ ok: boolean }>
  pluginSessionStop?: (sessionId: string) => Promise<{ ok: boolean }>
  onPluginSessionFrame?: (cb: (payload: { pluginId?: string; sessionId: string; targetId?: string; dataUrl: string; width: number; height: number; frameSeq?: number; ts?: number }) => void) => () => void
  onPluginSessionTerminal?: (cb: (payload: { pluginId?: string; sessionId: string; data: string }) => void) => () => void
  onPluginSessionState?: (cb: (payload: Record<string, any>) => void) => () => void
  onPluginSessionStopped?: (cb: (payload: { pluginId?: string; sessionId: string; reason?: string }) => void) => () => void
  onPluginLog?: (cb: (payload: { pluginId: string; ts: number; level: string; message: string }) => void) => () => void
  lanHostStatus?: () => Promise<{
    ok: boolean
    running: boolean
    secondScreenHub?: boolean
    externalServerDetected?: boolean
    port: number
    discoveryPort: number
    allowLanDiscovery: boolean
    lanIps: string[]
    deviceName: string
    fingerprint: string
    clients: number
    error?: string
  }>
  lanSecondScreenSession?: (opts: {
    action: 'create' | 'delete'
    token?: string
    hostClientId?: string
    virtualDisplayId?: number
    width?: number
    height?: number
    fps?: number
    orientation?: 'landscape' | 'portrait'
  }) => Promise<{
    ok: boolean
    port?: number
    deleted?: boolean
    session?: {
      token: string
      hostKey: string
      hostClientId: string
      virtualDisplayId: number
      width: number
      height: number
      fps: number
      lanUrl: string
    }
    error?: string
  }>
  lanSetDiscoverable?: (enabled: boolean) => Promise<{ ok: boolean; allowLanDiscovery: boolean }>
  lanCreatePairCode?: () => Promise<{
    ok: boolean
    code?: string
    expiresAt?: number
    hostIp?: string
    port?: number
    pairUri?: string
    error?: string
  }>
  lanClaimPairCode?: (opts: { input?: string; host?: string; port?: number; code?: string; deviceName?: string }) => Promise<{
    ok: boolean
    hostName?: string
    hostOs?: string
    hostPublicKeyHex?: string
    hostFingerprint?: string
    workspaceId?: string
    inviteBundle?: string
    peers?: TrustedPeerRecord[]
    workspace?: WorkspaceCaSummary
    error?: string
  }>
  lanUpdateMetadata?: (patch: {
    deviceName?: string
    accountId?: string
    workspaceId?: string
    allowLanDiscovery?: boolean
  }) => Promise<{ ok: boolean }>
  networkDiagnose?: (opts?: { signalingUrl?: string; customRelays?: any[] }) => Promise<{
    ok: boolean
    ts?: number
    hops?: Record<string, any>
  }>
  onLanPairCompleted?: (
    cb: (payload: { deviceName: string; publicKeyHex: string; fingerprint?: string; inviteBundle?: string }) => void
  ) => () => void
}

declare global {
  interface Window {
    easyRemoteNative?: EasyRemoteNativeBridge
  }
}
