const fs = require('node:fs')
const net = require('node:net')
const os = require('node:os')
const path = require('node:path')
const { spawn } = require('node:child_process')
const WebSocket = require('ws')
const { WinSecondScreenManager } = require('./winSecondScreenEngine.cjs')

class HostAgent {
  constructor({
    appRoot,
    onTerminalOutput,
    onTerminalExit,
    onChromeFrame,
    onChromeState,
    onChromeStopped,
    onPluginSessionFrame,
    onPluginSessionTerminal,
    onPluginSessionState,
    onPluginSessionStopped,
    onPluginLog,
    onLanPairCompleted,
    onPortData,
    onPortClosed,
    onMediaPacket,
  }) {
    this.appRoot = appRoot
    this.onTerminalOutput = onTerminalOutput
    this.onTerminalExit = onTerminalExit || (() => {})
    this.onChromeFrame = onChromeFrame || (() => {})
    this.onChromeState = onChromeState || (() => {})
    this.onChromeStopped = onChromeStopped || (() => {})
    this.onPluginSessionFrame = onPluginSessionFrame || (() => {})
    this.onPluginSessionTerminal = onPluginSessionTerminal || (() => {})
    this.onPluginSessionState = onPluginSessionState || (() => {})
    this.onPluginSessionStopped = onPluginSessionStopped || (() => {})
    this.onPluginLog = onPluginLog || (() => {})
    this.onLanPairCompleted = onLanPairCompleted || (() => {})
    this.onPortData = onPortData
    this.onPortClosed = onPortClosed
    this.onMediaPacket = onMediaPacket || (() => {})
    this.nativeAddon = null
    this.nativeAddonTried = false
    this.helperProc = null
    this.helperQueue = []
    this.helperBuffer = ''
    this.localServers = new Map()
    this.remoteSockets = new Map()
    this.mediaStreams = new Map()
    this.mediaStreamGen = new Map()
    this.stoppingMediaPromises = new Map()
    this.secondScreenSockets = new Map()
    this.lastUntrustedNotifyTs = 0
    this.recordingStreams = new Map()
    this.subsystemsPromise = null
    this.coreSubsystemsPromise = null
    this.platformProvider = null
    this.winSecondScreen = process.platform === 'win32' ? new WinSecondScreenManager(this.appRoot) : null
  }

  async ensureCoreSubsystems() {
    if (!this.coreSubsystemsPromise) {
      this.coreSubsystemsPromise = (async () => {
        const [cfg, pol, providerMod, daemonMod, svcMod, protoMod] = await Promise.all([
          import('../shared/configStore.mjs'),
          import('../shared/streamerPolicy.mjs'),
          import('../runtime/native/platformProvider.mjs'),
          import('../runtime/daemon.mjs'),
          import('../runtime/service.mjs'),
          import('../shared/protocol.mjs'),
        ])
        this.platformProvider = providerMod.createPlatformProvider({ appRoot: this.appRoot })
        return {
          configStore: cfg,
          streamerPolicy: pol,
          platformProvider: this.platformProvider,
          daemonMod,
          svcMod,
          protocol: protoMod,
        }
      })()
    }
    return this.coreSubsystemsPromise
  }

  async ensureSubsystems() {
    if (!this.subsystemsPromise) {
      this.subsystemsPromise = (async () => {
        const [
          core,
          ft,
          tmuxMod,
          chromeMod,
          proxyMod,
          metricsMod,
          wolMod,
          proberMod,
          lanDiscMod,
          portScannerMod,
          peerTrustMod,
          directConnectMod,
          tailscaleMod,
          pluginMgrMod,
          localLanMod,
        ] = await Promise.all([
          this.ensureCoreSubsystems(),
          import('../runtime/subsystems/fileTransferEngine.mjs'),
          import('../runtime/subsystems/tmuxController.mjs'),
          import('../runtime/subsystems/chromeController.mjs'),
          import('../runtime/subsystems/proxyManager.mjs'),
          import('../runtime/subsystems/systemMetrics.mjs'),
          import('../runtime/subsystems/wolSender.mjs'),
          import('../runtime/subsystems/nodeProber.mjs'),
          import('../runtime/subsystems/lanDiscovery.mjs'),
          import('../runtime/subsystems/portScanner.mjs'),
          import('../shared/peerTrust.mjs'),
          import('../shared/directConnect.mjs'),
          import('../runtime/subsystems/tailscaleService.mjs'),
          import('../runtime/subsystems/pluginManager.mjs'),
          import('../runtime/subsystems/localLanHost.mjs'),
        ])
        return {
          ...core,
          fileEngine: new ft.FileTransferEngine(),
          tmux: new tmuxMod.TmuxController({
            onOutput: this.onTerminalOutput,
            onExit: this.onTerminalExit,
          }),
          chrome: new chromeMod.ChromeController({
            onFrame: this.onChromeFrame,
            onState: this.onChromeState,
            onStopped: this.onChromeStopped,
          }),
          pluginManager: new pluginMgrMod.PluginManager({
            appRoot: this.appRoot,
            onSessionFrame: this.onPluginSessionFrame,
            onSessionTerminal: this.onPluginSessionTerminal,
            onSessionState: this.onPluginSessionState,
            onSessionStopped: this.onPluginSessionStopped,
            onPluginLog: this.onPluginLog,
          }),
          proxyManager: proxyMod,
          systemMetrics: metricsMod,
          wolSender: wolMod,
          nodeProber: proberMod,
          lanDiscovery: lanDiscMod,
          portScanner: portScannerMod,
          peerTrust: peerTrustMod,
          directConnect: directConnectMod,
          tailscaleService: tailscaleMod,
          localLanMod,
          localLanHost: null,
        }
      })()
    }
    return this.subsystemsPromise
  }

  getAddonPath() {
    return path.join(this.appRoot, 'native', 'bin', 'easyremote_input.node')
  }

  loadNativeAddon() {
    if (this.nativeAddonTried) return this.nativeAddon
    this.nativeAddonTried = true
    if (process.platform !== 'darwin') return null
    const addonPath = this.getAddonPath()
    if (!fs.existsSync(addonPath)) return null
    try {
      this.nativeAddon = require(addonPath)
      return this.nativeAddon
    } catch (err) {
      console.error('[EasyRemote NativeAddon] load failed:', err?.message || err)
      this.nativeAddon = null
      return null
    }
  }

  getHelperPath() {
    return path.join(this.appRoot, 'native', 'bin', 'easyremote-input-helper')
  }

  ensureHelper() {
    if (this.helperProc && !this.helperProc.killed) return this.helperProc
    if (this.platformProvider) {
      const spec = this.platformProvider.getHelperLaunchSpec(this.appRoot)
      if (!spec?.exists) return null
      this.helperProc = spawn(spec.bin, spec.args || [], { stdio: ['pipe', 'pipe', 'pipe'] })
    } else if (process.platform === 'darwin') {
      const bin = this.getHelperPath()
      if (!fs.existsSync(bin)) return null
      this.helperProc = spawn(bin, [], { stdio: ['pipe', 'pipe', 'pipe'] })
    } else if (process.platform === 'win32') {
      const psScript = path.join(this.appRoot, 'native', 'windows', 'EasyRemoteWinHelper.ps1')
      if (!fs.existsSync(psScript)) return null
      this.helperProc = spawn(
        'powershell.exe',
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', psScript, '-Serve'],
        { stdio: ['pipe', 'pipe', 'pipe'] }
      )
    } else {
      const pyScript = path.join(this.appRoot, 'native', 'linux', 'easyremote_linux_runtime.py')
      const shScript = path.join(this.appRoot, 'native', 'linux', 'easyremote_linux_helper.sh')
      if (fs.existsSync(pyScript)) {
        this.helperProc = spawn('python3', ['-u', pyScript], { stdio: ['pipe', 'pipe', 'pipe'] })
      } else if (fs.existsSync(shScript)) {
        this.helperProc = spawn('bash', [shScript], { stdio: ['pipe', 'pipe', 'pipe'] })
      } else {
        return null
      }
    }
    this.helperProc.stdout.on('data', (chunk) => {
      this.helperBuffer += chunk.toString('utf8')
      let idx
      while ((idx = this.helperBuffer.indexOf('\n')) >= 0) {
        const line = this.helperBuffer.slice(0, idx).trim()
        this.helperBuffer = this.helperBuffer.slice(idx + 1)
        const pending = this.helperQueue.shift()
        if (pending) {
          try {
            pending.resolve(JSON.parse(line))
          } catch {
            pending.resolve({ ok: false, raw: line })
          }
        }
      }
    })
    this.helperProc.on('exit', () => {
      this.helperProc = null
      while (this.helperQueue.length > 0) {
        this.helperQueue.shift().resolve({ ok: false, error: 'helper_exited' })
      }
    })
    return this.helperProc
  }

  sendHelperCommand(rawCmd) {
    if (process.platform === 'win32' && this.winSecondScreen && rawCmd && typeof rawCmd === 'object') {
      const t = rawCmd.type
      if (t === 'create_virtual_display') {
        return this.winSecondScreen.createVirtualDisplay(rawCmd)
      }
      if (t === 'switch_virtual_display_mode' || t === 'update_virtual_display_settings') {
        return this.winSecondScreen.switchVirtualDisplayMode(rawCmd)
      }
      if (t === 'remove_virtual_display') {
        return this.winSecondScreen.removeVirtualDisplay(rawCmd.displayId)
      }
      if (t === 'list_virtual_displays') {
        return this.winSecondScreen.listVirtualDisplays()
      }
    }
    const cmd = this.platformProvider?.normalizeInputCommand
      ? this.platformProvider.normalizeInputCommand(rawCmd)
      : rawCmd
    if (cmd?.type === 'noop') {
      return Promise.resolve({ ok: true, trusted: true, noop: true, reason: cmd.reason })
    }
    const addon = this.loadNativeAddon()
    if (addon && typeof addon.executeCommand === 'function') {
      try {
        return Promise.resolve(JSON.parse(addon.executeCommand(JSON.stringify(cmd))))
      } catch (err) {
        return Promise.resolve({ ok: false, inProcess: true, error: String(err) })
      }
    }

    return new Promise((resolve) => {
      const proc = this.ensureHelper()
      if (!proc) {
        resolve({ ok: false, trusted: false, error: 'helper_unavailable' })
        return
      }
      this.helperQueue.push({ resolve })
      try {
        proc.stdin.write(JSON.stringify(cmd) + '\n')
      } catch (err) {
        this.helperQueue.pop()
        resolve({ ok: false, error: String(err) })
      }
    })
  }

  async lockScreen() {
    const subs = await this.ensureSubsystems()
    return subs.platformProvider.lockScreen()
  }

  async setSystemMute(muted) {
    const subs = await this.ensureSubsystems()
    return subs.platformProvider.setSystemMute(Boolean(muted), (c) => this.sendHelperCommand(c))
  }

  async getSystemInfo(electronDisplays = []) {
    const subs = await this.ensureSubsystems()
    const metrics = await subs.systemMetrics.collectSystemMetrics()
    const primaryLan = metrics.lanIps[0]
    const primaryIp = primaryLan?.ip || '127.0.0.1'
    const ifaceName = primaryLan?.iface || '本机网卡'

    const pingRes = await this.sendHelperCommand({ type: 'ping' })
    const tmuxEnv = await subs.tmux.checkEnv()
    const policy = subs.streamerPolicy.evaluateStreamerPolicy({
      role: 'controlled',
      platform: metrics.platform,
    })

    const monitors =
      electronDisplays.length > 0
        ? electronDisplays.map((d, idx) => ({
            id: `disp-${d.id}`,
            name: idx === 0 ? '主显示器' : `显示器 ${idx + 1}`,
            resolution: `${d.size.width}×${d.size.height}`,
            refreshRate: Math.round(d.displayFrequency || 60),
            isPrimary: idx === 0,
          }))
        : (pingRes.displays || []).map((d, idx) => ({
            id: `disp-${d.id}`,
            name: d.primary ? '主显示器' : `显示器 ${idx + 1}`,
            resolution: `${d.width}×${d.height}`,
            refreshRate: 60,
            isPrimary: Boolean(d.primary),
          }))

    return {
      hostname: os.hostname(),
      os: metrics.platform,
      osVersion: `${os.type()} ${os.release()} (${os.arch()})`,
      cpu: metrics.cpuModel,
      memory: `${metrics.memoryTotalGb} GB`,
      networkCard: ifaceName,
      ip: primaryIp,
      macAddress: metrics.macAddress || '',
      accessibilityTrusted: Boolean(pingRes.trusted),
      helperAvailable: Boolean(pingRes.ok),
      monitors,
      hasTmux: tmuxEnv.hasTmux,
      platformCapabilities: subs.platformProvider.capabilities(),
      streamerPolicy: policy,
      abilityMap: subs.protocol.buildLocalAbilityMap({
        isElectron: true,
        platform: metrics.platform,
        allowH265: policy.allowH265,
        hasVirtualDisplay: process.platform === 'darwin' || Boolean(this.winSecondScreen?.isVddAvailable()),
        hasTmux: tmuxEnv.hasTmux,
      }),
      deviceIdentity: (() => {
        const id = subs.peerTrust.loadOrCreateDeviceIdentity({
          encryptSecret: subs.configStore.encryptSecret,
          decryptSecret: subs.configStore.decryptSecret,
        })
        return { publicKeyHex: id.publicKeyHex, fingerprint: id.fingerprint }
      })(),
      directEndpoints: subs.directConnect.collectDirectConnectEndpoints({ port: 9446, interfaces: os.networkInterfaces() }),
    }
  }

  async getPeerIdentity() {
    const subs = await this.ensureSubsystems()
    const id = subs.peerTrust.loadOrCreateDeviceIdentity({
      encryptSecret: subs.configStore.encryptSecret,
      decryptSecret: subs.configStore.decryptSecret,
    })
    const directEndpoints = subs.directConnect.collectDirectConnectEndpoints({
      port: 9446,
      interfaces: os.networkInterfaces(),
    })
    let tailscaleSummary = null
    try {
      const ts = await subs.tailscaleService.getTailscaleStatus({
        polarisPort: 9446,
        probePolaris: false,
        timeoutMs: 800,
      })
      tailscaleSummary = {
        installed: Boolean(ts.installed),
        running: Boolean(ts.running),
        tailnetName: ts.tailnetName || '',
        ipv4: ts.self?.ipv4 || '',
        dnsName: ts.self?.dnsName || '',
      }
      if (ts.running && ts.self) {
        if (ts.self.wsUrl && !directEndpoints.some((ep) => ep.wsUrl === ts.self.wsUrl)) {
          directEndpoints.unshift({
            kind: 'mesh',
            label: 'Tailscale 直连',
            host: ts.self.ipv4 || ts.self.dnsName,
            port: 9446,
            wsUrl: ts.self.wsUrl,
            iface: 'tailscale',
            meshProvider: 'tailscale',
            ...(ts.self.dnsName ? { dnsName: ts.self.dnsName } : {}),
          })
        } else if (ts.self.dnsName) {
          for (const ep of directEndpoints) {
            if (ep.host === ts.self.ipv4 && !ep.dnsName) {
              ep.dnsName = ts.self.dnsName
              ep.meshProvider = 'tailscale'
            }
          }
        }
      }
    } catch {
      // non-fatal tailscale status check
    }
    return {
      ok: true,
      publicKeyHex: id.publicKeyHex,
      fingerprint: id.fingerprint,
      directEndpoints,
      workspace: subs.peerTrust.getWorkspaceState(),
      ...(tailscaleSummary ? { tailscale: tailscaleSummary } : {}),
    }
  }

  async listTrustedPeers() {
    const subs = await this.ensureSubsystems()
    return { ok: true, peers: subs.peerTrust.listTrustedPeers() }
  }

  async trustPeer(peer = {}) {
    const subs = await this.ensureSubsystems()
    const record = subs.peerTrust.trustPeer(peer || {})
    return { ok: true, peer: record, peers: subs.peerTrust.listTrustedPeers() }
  }

  async revokeTrustedPeer(publicKeyHex) {
    const subs = await this.ensureSubsystems()
    const res = subs.peerTrust.revokeTrustedPeer(publicKeyHex)
    return { ...res, peers: subs.peerTrust.listTrustedPeers() }
  }

  async signPeerChallenge({ sessionId, fromClientId, targetClientId, timestampMs } = {}) {
    const subs = await this.ensureSubsystems()
    const id = subs.peerTrust.loadOrCreateDeviceIdentity({
      encryptSecret: subs.configStore.encryptSecret,
      decryptSecret: subs.configStore.decryptSecret,
    })
    const sig = subs.peerTrust.signPeerChallenge({
      privateKeyPem: id.privateKeyPem,
      sessionId,
      fromClientId,
      targetClientId,
      timestampMs: timestampMs || Date.now(),
    })
    const ws = subs.peerTrust.getWorkspaceState()
    return {
      ok: true,
      publicKeyHex: id.publicKeyHex,
      fingerprint: id.fingerprint,
      signatureHex: sig.signatureHex,
      timestampMs: sig.timestampMs,
      deviceCert: ws.configured ? ws.deviceCert : null,
      crl: ws.configured ? ws.crl : null,
    }
  }

  async verifyPeerChallenge(payload = {}) {
    const subs = await this.ensureSubsystems()
    return subs.peerTrust.verifyIncomingPeerAuth({
      peerAuth: payload.peerAuth || payload,
      sessionId: payload.sessionId || '',
      fromClientId: payload.fromClientId || '',
      targetClientId: payload.targetClientId || '',
    })
  }

  async createWorkspaceCa(opts = {}) {
    const subs = await this.ensureSubsystems()
    const workspace = subs.peerTrust.createWorkspaceCa({
      workspaceName: opts?.workspaceName || '我的 Polaris 设备组',
      deviceName: opts?.deviceName || os.hostname(),
      deviceOs: opts?.deviceOs || process.platform,
      encryptSecret: subs.configStore.encryptSecret,
      decryptSecret: subs.configStore.decryptSecret,
    })
    return { ok: true, workspace }
  }

  async issueWorkspaceCert(opts = {}) {
    const subs = await this.ensureSubsystems()
    return subs.peerTrust.issueDeviceCertificate(opts || {}, {
      decryptSecret: subs.configStore.decryptSecret,
    })
  }

  async importWorkspaceCert(bundle) {
    const subs = await this.ensureSubsystems()
    const workspace = subs.peerTrust.importDeviceCertificate(bundle, {
      encryptSecret: subs.configStore.encryptSecret,
      decryptSecret: subs.configStore.decryptSecret,
    })
    return { ok: true, workspace }
  }

  async revokeWorkspaceDevice(publicKeyHex) {
    const subs = await this.ensureSubsystems()
    return subs.peerTrust.revokeWorkspaceDevice(publicKeyHex, {
      decryptSecret: subs.configStore.decryptSecret,
    })
  }

  async getTailscaleStatus(opts = {}) {
    const subs = await this.ensureSubsystems()
    return subs.tailscaleService.getTailscaleStatus(opts || {})
  }

  async peerRecordEndpoints(record = {}) {
    const subs = await this.ensureSubsystems()
    const saved = subs.peerTrust.recordPeerEndpoints(record || {})
    return { ok: Boolean(saved), record: saved, records: subs.peerTrust.listKnownPeerEndpoints() }
  }

  async peerListEndpoints(opts = {}) {
    const subs = await this.ensureSubsystems()
    return { ok: true, records: subs.peerTrust.listKnownPeerEndpoints(opts || {}) }
  }

  async probeDirectEndpoints(endpoints = [], opts = {}) {
    const subs = await this.ensureSubsystems()
    return subs.tailscaleService.probeDirectEndpoints(endpoints, opts || {})
  }

  async collectMetrics() {
    const subs = await this.ensureSubsystems()
    const base = await subs.systemMetrics.collectSystemMetrics()
    const audio = await this.sendHelperCommand({ type: 'get_audio_state' })
    const vdisp = await this.sendHelperCommand({ type: 'list_virtual_displays' })
    return {
      ...base,
      audioMuted: Boolean(audio.muted),
      virtualDisplays: vdisp.displays || [],
    }
  }

  async listDirectory(dirPath = '') {
    const subs = await this.ensureSubsystems()
    return subs.fileEngine.listDirectory(dirPath)
  }

  async listRecursive(dirPath) {
    const subs = await this.ensureSubsystems()
    return subs.fileEngine.listRecursive(dirPath)
  }

  async removePath(targetPath) {
    const subs = await this.ensureSubsystems()
    return subs.fileEngine.removePath(targetPath)
  }

  async renamePath(targetPath, newName) {
    const subs = await this.ensureSubsystems()
    return subs.fileEngine.renamePath(targetPath, newName)
  }

  async makeDirectory(parentDir, name) {
    const subs = await this.ensureSubsystems()
    return subs.fileEngine.makeDirectory(parentDir, name)
  }

  async readFileBase64(filePath, offset, length) {
    const subs = await this.ensureSubsystems()
    return subs.fileEngine.readFileBase64(filePath, offset, length)
  }

  async writeFileBase64(targetDir, fileName, base64) {
    const subs = await this.ensureSubsystems()
    return subs.fileEngine.writeFileBase64(targetDir, fileName, base64)
  }

  async initTransfer(params) {
    const subs = await this.ensureSubsystems()
    return subs.fileEngine.initTransfer(params)
  }

  async writeTransferChunk(params) {
    const subs = await this.ensureSubsystems()
    return subs.fileEngine.writeChunk(params)
  }

  async completeTransfer(params) {
    const subs = await this.ensureSubsystems()
    return subs.fileEngine.completeTransfer(params)
  }

  async checkTermEnv() {
    const subs = await this.ensureSubsystems()
    return subs.tmux.checkEnv()
  }

  async listTermSessions() {
    const subs = await this.ensureSubsystems()
    return subs.tmux.listSessions()
  }

  async openTerminal(termId, cwd, name, opts) {
    const subs = await this.ensureSubsystems()
    return subs.tmux.openSession(termId, cwd, name, opts)
  }

  async attachTerminal(termId, opts) {
    const subs = await this.ensureSubsystems()
    return subs.tmux.attachSession(termId, opts)
  }

  async resizeTerminal(termId, cols, rows) {
    const subs = await this.ensureSubsystems()
    return subs.tmux.resizeSession(termId, cols, rows)
  }

  async renameTerminal(termId, name) {
    const subs = await this.ensureSubsystems()
    return subs.tmux.renameSession(termId, name)
  }

  async writeTerminal(termId, data) {
    const subs = await this.ensureSubsystems()
    return subs.tmux.writeSession(termId, data)
  }

  async detachTerminal(termId) {
    const subs = await this.ensureSubsystems()
    return subs.tmux.detachSession(termId)
  }

  async killTerminal(termId) {
    const subs = await this.ensureSubsystems()
    return subs.tmux.killSession(termId)
  }

  async closeTerminal(termId, opts) {
    const subs = await this.ensureSubsystems()
    return subs.tmux.closeSession(termId, opts)
  }

  async chromeCheckEnv() {
    const subs = await this.ensureSubsystems()
    return subs.chrome.checkEnv()
  }

  async chromeStart(opts) {
    const subs = await this.ensureSubsystems()
    return subs.chrome.start(opts)
  }

  async chromeStop() {
    const subs = await this.ensureSubsystems()
    return subs.chrome.stop()
  }

  async chromeListTabs() {
    const subs = await this.ensureSubsystems()
    return { ok: true, tabs: await subs.chrome.listTabs() }
  }

  async chromeOpenTab(url) {
    const subs = await this.ensureSubsystems()
    return subs.chrome.openTab(url)
  }

  async chromeCloseTab(targetId) {
    const subs = await this.ensureSubsystems()
    return subs.chrome.closeTab(targetId)
  }

  async chromeAttachTab(targetId, opts) {
    const subs = await this.ensureSubsystems()
    return subs.chrome.attachTab(targetId, opts)
  }

  async chromeDetachTab() {
    const subs = await this.ensureSubsystems()
    return subs.chrome.detachTab()
  }

  async chromeNavigate(targetId, url) {
    const subs = await this.ensureSubsystems()
    return subs.chrome.navigate(targetId, url)
  }

  async chromeNavAction(targetId, action) {
    const subs = await this.ensureSubsystems()
    return subs.chrome.navAction(targetId, action)
  }

  async chromeResize(targetId, width, height) {
    const subs = await this.ensureSubsystems()
    return subs.chrome.resizeViewport(targetId, width, height)
  }

  async chromeInput(targetId, ev) {
    const subs = await this.ensureSubsystems()
    return subs.chrome.injectInput(targetId, ev)
  }

  async chromeAckFrame(targetId, ack) {
    const subs = await this.ensureSubsystems()
    return subs.chrome.ackFrame(targetId, ack)
  }

  async pluginList() {
    const subs = await this.ensureSubsystems()
    return subs.pluginManager.listPlugins()
  }

  async pluginCatalog(opts = {}) {
    const subs = await this.ensureSubsystems()
    return subs.pluginManager.getMarketplaceCatalog(opts)
  }

  async pluginSetEnabled(pluginId, enabled, approvedPermissions) {
    const subs = await this.ensureSubsystems()
    return subs.pluginManager.setPluginEnabled(pluginId, enabled, approvedPermissions)
  }

  async pluginSaveConfig(pluginId, configPatch) {
    const subs = await this.ensureSubsystems()
    return subs.pluginManager.savePluginConfig(pluginId, configPatch)
  }

  async pluginHealth(pluginId) {
    const subs = await this.ensureSubsystems()
    return subs.pluginManager.checkPluginHealth(pluginId)
  }

  async pluginDiscover(pluginId) {
    const subs = await this.ensureSubsystems()
    return subs.pluginManager.discoverTargets(pluginId)
  }

  async pluginLaunch(pluginId, params = {}) {
    const subs = await this.ensureSubsystems()
    return subs.pluginManager.launchTarget(pluginId, params)
  }

  async pluginInstall(opts = {}) {
    const subs = await this.ensureSubsystems()
    return subs.pluginManager.installPlugin(opts)
  }

  async pluginUninstall(pluginId) {
    const subs = await this.ensureSubsystems()
    return subs.pluginManager.uninstallPlugin(pluginId)
  }

  async pluginScaffold(spec = {}) {
    const subs = await this.ensureSubsystems()
    return subs.pluginManager.scaffoldPlugin(spec)
  }

  async pluginReload(pluginId) {
    const subs = await this.ensureSubsystems()
    return subs.pluginManager.reloadPlugin(pluginId)
  }

  async pluginLogs(pluginId) {
    const subs = await this.ensureSubsystems()
    return subs.pluginManager.getPluginLogs(pluginId)
  }

  async pluginGetDir(pluginId) {
    const subs = await this.ensureSubsystems()
    if (pluginId) {
      const vm = subs.pluginManager.getPluginView(pluginId)
      if (vm?.pluginDir) return vm.pluginDir
    }
    return subs.pluginManager.userPluginsDir
  }

  async pluginSessionStart(pluginId, params = {}) {
    const subs = await this.ensureSubsystems()
    return subs.pluginManager.startSession(pluginId, params)
  }

  async pluginSessionInput(sessionId, event = {}) {
    const subs = await this.ensureSubsystems()
    return subs.pluginManager.sendSessionInput(sessionId, event)
  }

  async pluginSessionAction(sessionId, actionId, params = {}) {
    const subs = await this.ensureSubsystems()
    return subs.pluginManager.runSessionAction(sessionId, actionId, params)
  }

  async pluginSessionResize(sessionId, width, height) {
    const subs = await this.ensureSubsystems()
    return subs.pluginManager.resizeSession(sessionId, width, height)
  }

  async pluginSessionAck(sessionId, frameSeq) {
    const subs = await this.ensureSubsystems()
    return subs.pluginManager.ackSessionFrame(sessionId, frameSeq)
  }

  async pluginSessionStop(sessionId) {
    const subs = await this.ensureSubsystems()
    return subs.pluginManager.stopSession(sessionId)
  }

  async scanListeningPorts(opts = {}) {
    const subs = await this.ensureSubsystems()
    return subs.portScanner.scanListeningPorts(opts)
  }

  isSelfLoopPort(host, port, signalUrl) {
    const p = Number(port)
    if (!Number.isFinite(p) || p <= 0) return false
    const rawHost = String(host || '127.0.0.1').trim().toLowerCase()
    const isLoopHost =
      rawHost === '127.0.0.1' ||
      rawHost === 'localhost' ||
      rawHost === '::1' ||
      rawHost === '0.0.0.0'
    let signalHost = ''
    let signalPort = 9446
    if (signalUrl) {
      try {
        const u = new URL(String(signalUrl))
        signalHost = String(u.hostname || '').trim().toLowerCase()
        signalPort = u.port ? Number(u.port) : u.protocol === 'https:' || u.protocol === 'wss:' ? 443 : 80
      } catch {
        // ignore invalid signalUrl
      }
    }
    const isSameHost = isLoopHost || (signalHost && rawHost === signalHost)
    if (!isSameHost) return false
    return p === 9446 || p === 9447 || p === signalPort
  }

  wireBinaryTunnelPipe(sock, ws, onBytes) {
    sock.setNoDelay?.(true)
    ws._socket?.setNoDelay?.(true)
    let drainTimer = null
    let closed = false

    const clearDrainTimer = () => {
      if (drainTimer) {
        clearInterval(drainTimer)
        drainTimer = null
      }
    }

    const cleanup = () => {
      if (closed) return
      closed = true
      clearDrainTimer()
      if (!sock.destroyed) sock.destroy()
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        try {
          ws.close(1000, 'Tunnel closed')
        } catch {
          // ignore close error
        }
      }
    }

    sock.on('data', (buf) => {
      if (closed) return
      if (ws.readyState !== WebSocket.OPEN) {
        cleanup()
        return
      }
      ws.send(buf, { binary: true })
      if (onBytes) onBytes(buf.length)
      if (ws.bufferedAmount > 4 * 1024 * 1024 && !drainTimer) {
        sock.pause()
        drainTimer = setInterval(() => {
          if (closed || ws.readyState !== WebSocket.OPEN) {
            clearDrainTimer()
            return
          }
          if (ws.bufferedAmount < 1 * 1024 * 1024) {
            clearDrainTimer()
            if (!sock.destroyed) sock.resume()
          }
        }, 20)
      }
    })

    ws.on('message', (data) => {
      if (closed || sock.destroyed) return
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data)
      if (onBytes) onBytes(buf.length)
      const ok = sock.write(buf)
      if (!ok) {
        ws._socket?.pause?.()
        sock.once('drain', () => {
          if (!closed) ws._socket?.resume?.()
        })
      }
    })

    sock.on('close', cleanup)
    sock.on('error', cleanup)
    ws.on('close', cleanup)
    ws.on('error', cleanup)
  }

  startLocalPortListener(ruleId, localPort, onConnect, onChunk, onSocketClosed, onStats) {
    this.stopLocalPortListener(ruleId)
    return new Promise((resolve, reject) => {
      const socketsMap = new Map()
      const srv = net.createServer((socket) => {
        socket.pause()
        socket.setNoDelay?.(true)
        const connId = `c_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
        const connEntry = { socket, mode: 'pending', ws: null }
        socketsMap.set(connId, connEntry)
        onConnect(connId)
        socket.on('close', () => {
          socketsMap.delete(connId)
          if (connEntry.ws && (connEntry.ws.readyState === WebSocket.OPEN || connEntry.ws.readyState === WebSocket.CONNECTING)) {
            try {
              connEntry.ws.close(1000, 'Local socket closed')
            } catch {}
          }
          onSocketClosed(connId)
        })
        socket.on('error', () => {
          socket.destroy()
        })
      })
      srv.on('error', (err) => reject(err))
      srv.listen(localPort, '127.0.0.1', () => {
        this.localServers.set(ruleId, {
          server: srv,
          sockets: socketsMap,
          onChunk,
          onStats: onStats || (() => {}),
        })
        resolve({ ok: true, localPort })
      })
    })
  }

  attachLocalPortBinaryTunnel(ruleId, connId, tunnelWsUrl) {
    const serverEntry = this.localServers.get(ruleId)
    const connEntry = serverEntry?.sockets.get(connId)
    if (!serverEntry || !connEntry || connEntry.socket.destroyed) {
      return Promise.resolve({ ok: false, error: 'local_socket_missing' })
    }
    return new Promise((resolve) => {
      const ws = new WebSocket(tunnelWsUrl, { perMessageDeflate: false })
      let settled = false
      let pendingBytes = 0
      let flushTimer = null

      const flushBytes = () => {
        if (pendingBytes > 0) {
          const delta = pendingBytes
          pendingBytes = 0
          serverEntry.onStats?.(delta)
        }
      }

      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        try {
          ws.close()
        } catch {}
        resolve({ ok: false, error: 'binary_tunnel_timeout' })
      }, 5000)

      ws.once('open', () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (connEntry.socket.destroyed) {
          ws.close()
          resolve({ ok: false, error: 'local_socket_closed' })
          return
        }
        connEntry.mode = 'binary'
        connEntry.ws = ws
        flushTimer = setInterval(flushBytes, 350)
        ws.once('close', () => {
          if (flushTimer) {
            clearInterval(flushTimer)
            flushTimer = null
          }
          flushBytes()
        })
        this.wireBinaryTunnelPipe(connEntry.socket, ws, (n) => {
          pendingBytes += n
          if (pendingBytes >= 65536) flushBytes()
        })
        connEntry.socket.resume()
        resolve({ ok: true, mode: 'binary' })
      })

      ws.once('error', (err) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve({ ok: false, error: err?.message || 'binary_tunnel_error' })
      })
    })
  }

  resumeLocalPortLegacy(ruleId, connId) {
    const serverEntry = this.localServers.get(ruleId)
    const connEntry = serverEntry?.sockets.get(connId)
    if (!serverEntry || !connEntry || connEntry.socket.destroyed) {
      return { ok: false, error: 'local_socket_missing' }
    }
    if (connEntry.mode === 'pending') {
      connEntry.mode = 'legacy'
      connEntry.socket.on('data', (buf) => {
        serverEntry.onStats?.(buf.length)
        serverEntry.onChunk(connId, buf.toString('base64'))
      })
      connEntry.socket.resume()
    }
    return { ok: true, mode: 'legacy' }
  }

  writeLocalPortSocket(ruleId, connId, base64) {
    const entry = this.localServers.get(ruleId)
    const connEntry = entry?.sockets.get(connId)
    const sock = connEntry?.socket || connEntry
    if (sock && !sock.destroyed) {
      const buf = Buffer.from(base64, 'base64')
      entry?.onStats?.(buf.length)
      sock.write(buf)
    }
  }

  closeLocalPortSocket(ruleId, connId) {
    const entry = this.localServers.get(ruleId)
    const connEntry = entry?.sockets.get(connId)
    const sock = connEntry?.socket || connEntry
    if (sock) sock.destroy()
  }

  stopLocalPortListener(ruleId) {
    const entry = this.localServers.get(ruleId)
    if (entry) {
      for (const connEntry of entry.sockets.values()) {
        const sock = connEntry?.socket || connEntry
        if (connEntry?.ws) {
          try {
            connEntry.ws.close(1000, 'Listener stopped')
          } catch {}
        }
        sock?.destroy?.()
      }
      entry.server.close()
      this.localServers.delete(ruleId)
    }
    return { ok: true }
  }

  openRemotePortConnection(connId, host, port, opts = {}) {
    if (this.isSelfLoopPort(host, port, opts?.signalUrl)) {
      return Promise.resolve({
        ok: false,
        code: 'PORT_SELF_LOOP',
        error: '禁止映射 EasyRemote 信令或发现自身端口（自环保护）',
      })
    }
    return new Promise((resolve) => {
      let tcpConnected = false
      const sock = net.createConnection({ host: host || '127.0.0.1', port: Number(port) }, () => {
        tcpConnected = true
        sock.pause()
        sock.setNoDelay?.(true)

        const attachLegacy = (fallbackReason) => {
          this.remoteSockets.set(connId, { sock, ws: null, mode: 'json' })
          sock.on('data', (buf) => this.onPortData(connId, buf.toString('base64')))
          sock.on('close', () => {
            this.remoteSockets.delete(connId)
            this.onPortClosed(connId)
          })
          sock.on('error', () => {
            sock.destroy()
          })
          sock.resume()
          resolve(
            fallbackReason
              ? { ok: true, mode: 'json', fallbackReason }
              : { ok: true, mode: 'json' }
          )
        }

        if (!opts?.tunnelWsUrl) {
          attachLegacy()
          return
        }

        const ws = new WebSocket(opts.tunnelWsUrl, { perMessageDeflate: false })
        let wsSettled = false
        const wsTimer = setTimeout(() => {
          if (wsSettled) return
          wsSettled = true
          try {
            ws.close()
          } catch {}
          attachLegacy('binary_ws_timeout')
        }, 5000)

        ws.once('open', () => {
          if (wsSettled) return
          wsSettled = true
          clearTimeout(wsTimer)
          if (sock.destroyed) {
            ws.close()
            resolve({ ok: false, code: 'PORT_CLOSED', error: '远端本地连接已关闭' })
            return
          }
          this.remoteSockets.set(connId, { sock, ws, mode: 'binary' })
          sock.on('close', () => {
            this.remoteSockets.delete(connId)
          })
          this.wireBinaryTunnelPipe(sock, ws)
          sock.resume()
          resolve({ ok: true, mode: 'binary' })
        })

        ws.once('error', (wsErr) => {
          if (wsSettled) return
          wsSettled = true
          clearTimeout(wsTimer)
          attachLegacy(wsErr?.message || 'binary_ws_error')
        })
      })

      sock.on('error', (err) => {
        if (!tcpConnected) {
          this.remoteSockets.delete(connId)
          if (err?.code === 'ECONNREFUSED') {
            resolve({
              ok: false,
              code: 'PORT_REFUSED',
              error: `远端端口 ${port} 未监听 (ECONNREFUSED)`,
            })
          } else {
            resolve({
              ok: false,
              code: err?.code || 'PORT_ERROR',
              error: err?.message || '远端端口连接失败',
            })
          }
        }
      })
    })
  }

  writeRemotePortConnection(connId, base64) {
    const entry = this.remoteSockets.get(connId)
    const sock = entry?.sock || entry
    if (sock && !sock.destroyed) {
      sock.write(Buffer.from(base64, 'base64'))
    }
  }

  closeRemotePortConnection(connId) {
    const entry = this.remoteSockets.get(connId)
    if (entry) {
      const sock = entry.sock || entry
      if (entry.ws) {
        try {
          entry.ws.close(1000, 'Remote close')
        } catch {}
      }
      sock?.destroy?.()
      this.remoteSockets.delete(connId)
    }
  }

  async probeBackboneNodes(nodes) {
    const subs = await this.ensureSubsystems()
    return subs.nodeProber.probeBackboneNodes(nodes)
  }

  async probeStunServers(pool) {
    const subs = await this.ensureSubsystems()
    return subs.nodeProber.probeStunServers(pool)
  }

  async discoverLanSignaling(opts = {}) {
    const subs = await this.ensureSubsystems()
    return subs.lanDiscovery.discoverLanSignalingServers(opts)
  }

  async ensureLocalLanHost() {
    const subs = await this.ensureSubsystems()
    if (!subs.localLanHost) {
      const cfg = subs.configStore.loadConfig()
      const id = subs.peerTrust.loadOrCreateDeviceIdentity({
        encryptSecret: subs.configStore.encryptSecret,
        decryptSecret: subs.configStore.decryptSecret,
      })
      const ws = subs.peerTrust.getWorkspaceState()
      subs.localLanHost = new subs.localLanMod.LocalLanHost({
        deviceName: cfg.deviceName || os.hostname(),
        osName: process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : 'linux',
        publicKeyHex: id.publicKeyHex,
        fingerprint: id.fingerprint,
        workspaceId: ws?.configured ? ws.workspaceId : '',
        accountId: cfg.account?.loggedIn ? String(cfg.account.accountId || '') : '',
        allowLanDiscovery: cfg.allowLanDiscovery !== false,
        peerTrust: subs.peerTrust,
        configStore: subs.configStore,
        onPairingCompleted: (info) => this.onLanPairCompleted(info),
      })
    }
    return subs.localLanHost
  }

  async startLocalLanHost(opts = {}) {
    try {
      const host = await this.ensureLocalLanHost()
      return await host.start(opts)
    } catch (err) {
      return { ok: false, running: false, error: err?.message || String(err) }
    }
  }

  async lanHostStatus() {
    try {
      const host = await this.ensureLocalLanHost()
      return host.getStatus()
    } catch (err) {
      return { ok: false, running: false, error: err?.message || String(err) }
    }
  }

  async lanSetDiscoverable(enabled) {
    const subs = await this.ensureSubsystems()
    const val = Boolean(enabled)
    subs.configStore.saveConfig({ allowLanDiscovery: val })
    const host = await this.ensureLocalLanHost()
    host.setMetadata({ allowLanDiscovery: val })
    return host.getStatus()
  }

  async lanUpdateMetadata(patch = {}) {
    const host = await this.ensureLocalLanHost()
    host.setMetadata(patch || {})
    return host.getStatus()
  }

  async lanCreatePairCode() {
    const host = await this.ensureLocalLanHost()
    if (!host.running) {
      await host.start().catch(() => {})
    }
    return host.createPairingCode()
  }

  /** Creates / deletes a wireless second-screen session on this device's own LAN hub (loopback, no HTTP CORS). */
  async lanSecondScreenSession(opts = {}) {
    const host = await this.ensureLocalLanHost()
    if (!host.running) {
      await host.start().catch(() => {})
    }
    if (!host.running || host.externalServerDetected) {
      return { ok: false, error: 'LAN_HUB_UNAVAILABLE' }
    }
    if (opts.action === 'delete') {
      return { ok: true, deleted: host.deleteSecondScreenSession(String(opts.token || '')) }
    }
    if (opts.action === 'create') {
      const session = host.createSecondScreenSession({
        hostClientId: String(opts.hostClientId || ''),
        virtualDisplayId: Number(opts.virtualDisplayId || 0),
        width: Number(opts.width || 1920),
        height: Number(opts.height || 1080),
        fps: Number(opts.fps || 60),
        orientation: opts.orientation === 'portrait' ? 'portrait' : 'landscape',
      })
      return { ok: true, port: host.port, session }
    }
    return { ok: false, error: 'invalid_action' }
  }

  async lanClaimPairCode(opts = {}) {
    const subs = await this.ensureSubsystems()
    const host = await this.ensureLocalLanHost()
    const parsed = subs.directConnect.parsePairingInput(opts.input || opts.code || '')
    let targetHost = String(opts.host || parsed.host || '').trim()
    let targetPort = Number(opts.port || parsed.port || 9446)
    const code = String(opts.code || parsed.code || '').trim().toUpperCase()
    if (!code) {
      return { ok: false, error: '请输入合法的 6 位或 PLRS-XXXX-XXXX 配对码' }
    }
    if (!targetHost) {
      // Auto-discover LAN hosts if user only typed bare code
      const disc = await subs.lanDiscovery.discoverLanSignalingServers({ timeoutMs: 1200 }).catch(() => null)
      const candidates = (disc?.servers || []).filter((s) => !s.isLocalHost)
      for (const cand of candidates) {
        const res = await host.claimRemotePairingCode({
          host: cand.host,
          port: cand.port,
          code,
          deviceName: opts.deviceName,
        })
        if (res?.ok) {
          targetHost = cand.host
          targetPort = cand.port
          if (res.hostPublicKeyHex) {
            subs.peerTrust.trustPeer({
              publicKeyHex: res.hostPublicKeyHex,
              name: res.hostName || cand.deviceName || cand.hostname,
              os: res.hostOs || cand.os || 'macos',
              source: 'lan-pairing',
            })
          }
          if (res.inviteBundle) {
            try {
              subs.peerTrust.importDeviceCertificate(res.inviteBundle, {
                encryptSecret: subs.configStore.encryptSecret,
                decryptSecret: subs.configStore.decryptSecret,
              })
            } catch {
              // ignore cert import errors
            }
          }
          return {
            ...res,
            peers: subs.peerTrust.listTrustedPeers(),
            workspace: subs.peerTrust.getWorkspaceState(),
          }
        }
      }
      return { ok: false, error: '未能在局域网内匹配到该配对码，请粘贴完整配对链接 (polaris-pair://...)' }
    }

    const res = await host.claimRemotePairingCode({
      host: targetHost,
      port: targetPort,
      code,
      deviceName: opts.deviceName,
    })
    if (res?.ok) {
      if (res.hostPublicKeyHex) {
        subs.peerTrust.trustPeer({
          publicKeyHex: res.hostPublicKeyHex,
          name: res.hostName || targetHost,
          os: res.hostOs || 'macos',
          source: 'lan-pairing',
        })
      }
      if (res.inviteBundle) {
        try {
          subs.peerTrust.importDeviceCertificate(res.inviteBundle, {
            encryptSecret: subs.configStore.encryptSecret,
            decryptSecret: subs.configStore.decryptSecret,
          })
        } catch {
          // ignore cert import errors
        }
      }
      return {
        ...res,
        peers: subs.peerTrust.listTrustedPeers(),
        workspace: subs.peerTrust.getWorkspaceState(),
      }
    }
    return res
  }

  async networkDiagnose({ signalingUrl = '', customRelays = [] } = {}) {
    const subs = await this.ensureSubsystems()
    const [lanRes, tsRes, stunRes, sigProbe] = await Promise.all([
      subs.lanDiscovery.discoverLanSignalingServers({ timeoutMs: 1200 }).catch(() => ({ ok: false, servers: [] })),
      subs.tailscaleService.getTailscaleStatus({ polarisPort: 9446, probePolaris: true, timeoutMs: 1200 }).catch(() => ({
        installed: false,
        running: false,
        peers: [],
      })),
      subs.nodeProber.probeStunServers(undefined, 1400).catch(() => ({ ok: false, servers: [] })),
      (async () => {
        const cleanUrl = String(signalingUrl || '').trim()
        if (!cleanUrl) return { ok: false, rttMs: 0, error: 'not_configured' }
        return subs.nodeProber.probeSingleNode({ id: 'active', name: 'Active Signaling', kind: 'cloud', url: cleanUrl }).catch(() => ({
          ok: false,
          rttMs: 0,
          error: 'probe_failed',
        }))
      })(),
    ])
    const remoteLanPeers = (lanRes?.servers || []).filter((s) => !s.isLocalHost)
    const tsOnlinePeers = (tsRes?.peers || []).filter((p) => p.online)
    const stunOk = (stunRes?.servers || []).filter((s) => s.ok)
    const customTurnCount = Array.isArray(customRelays) ? customRelays.filter((r) => r && r.enabled !== false).length : 0

    return {
      ok: true,
      ts: Date.now(),
      hops: {
        lan: {
          ok: remoteLanPeers.length > 0,
          count: remoteLanPeers.length,
          bestRttMs: remoteLanPeers[0]?.rttMs || null,
          summary:
            remoteLanPeers.length > 0
              ? `发现 ${remoteLanPeers.length} 台同局域网 Polaris 设备（最快 ${remoteLanPeers[0]?.rttMs ?? 1} ms）`
              : '同网段暂未发现其它在线 Polaris 设备',
        },
        tailscale: {
          installed: Boolean(tsRes?.installed),
          running: Boolean(tsRes?.running),
          onlinePeers: tsOnlinePeers.length,
          polarisPeers: tsOnlinePeers.filter((p) => p.polarisReachable).length,
          summary: tsRes?.running
            ? `Tailnet 已连接（${tsOnlinePeers.length} 台在线 / ${tsOnlinePeers.filter((p) => p.polarisReachable).length} 台 Polaris 可达）`
            : tsRes?.installed
              ? 'Tailscale 已安装但未连接'
              : '未安装 Tailscale（不影响局域网/云端连接）',
        },
        stun: {
          ok: stunOk.length > 0,
          okCount: stunOk.length,
          bestRttMs: stunOk[0]?.rttMs || null,
          summary:
            stunOk.length > 0
              ? `${stunOk.length} 路 P2P STUN 探测畅通（最优 ${stunOk[0]?.name} ${stunOk[0]?.rttMs} ms）`
              : 'UDP STUN 探测全部超时，公网环境可能存在严格 NAT',
        },
        signaling: {
          ok: Boolean(sigProbe?.ok),
          rttMs: sigProbe?.rttMs || null,
          customTurnCount,
          summary: sigProbe?.ok
            ? `信令通道握手正常 (${sigProbe.rttMs} ms)${customTurnCount ? ` · 已挂接 ${customTurnCount} 路 TURN 兜底` : ''}`
            : `信令通道不可达 (${sigProbe?.error || '未连接'})`,
        },
      },
    }
  }

  getMediaEnginePath() {
    if (process.platform === 'win32') {
      return path.join(this.appRoot, 'native', 'bin', 'easyremote-win-engine.exe')
    }
    return path.join(this.appRoot, 'native', 'bin', 'easyremote-media-engine')
  }

  captureScreenshotNative({ displayId = 0, maxEdge = 720, quality = 68 } = {}) {
    if (process.platform !== 'darwin' && process.platform !== 'win32') {
      return Promise.resolve({ ok: false, error: 'unsupported_platform' })
    }
    const bin = this.getMediaEnginePath()
    if (!fs.existsSync(bin)) {
      return Promise.resolve({ ok: false, error: 'media_engine_binary_missing' })
    }
    return new Promise((resolve) => {
      const args = [
        '--screenshot',
        '--display-id', String(displayId || 0),
        '--width', String(Math.max(240, Math.min(1920, Number(maxEdge) || 720))),
        '--quality', String(Math.max(0.35, Math.min(0.92, (Number(quality) || 68) / 100))),
      ]
      const proc = spawn(bin, args, { stdio: ['ignore', 'pipe', 'ignore'] })
      const chunks = []
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        try { proc.kill() } catch {}
        resolve({ ok: false, error: 'native_screenshot_timeout' })
      }, 3500)
      proc.stdout.on('data', (c) => chunks.push(c))
      proc.on('error', (err) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve({ ok: false, error: err?.message || String(err) })
      })
      proc.on('exit', (code) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (code !== 0) {
          resolve({ ok: false, error: `native_screenshot_exit_${code}` })
          return
        }
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8').trim())
          resolve(parsed && typeof parsed === 'object' ? parsed : { ok: false, error: 'invalid_json' })
        } catch {
          resolve({ ok: false, error: 'invalid_native_screenshot_json' })
        }
      })
    })
  }

  async startNativeMediaStream({
    streamId = `media_${Date.now()}`,
    displayId = 0,
    width = 1920,
    height = 1080,
    fps = 60,
    bitrate = 8000000,
    codec = 'h264',
    colorMode = 'normal',
    hdr = false,
    captureAudio = true,
    audioOnly = false,
    showsCursor = false,
    quality = 0.72,
    directWsUrl = '',
    directToken = '',
    directMediaWsUrl = '',
  } = {}) {
    if (process.platform !== 'darwin' && process.platform !== 'win32') {
      return { ok: false, error: 'native_media_engine_unsupported_platform' }
    }
    const useWinFfmpegEngine = process.platform === 'win32' && Boolean(this.winSecondScreen)
    const bin = this.getMediaEnginePath()
    if (!useWinFfmpegEngine && !fs.existsSync(bin)) {
      return { ok: false, error: 'media_engine_binary_missing' }
    }

    const gen = (this.mediaStreamGen.get(streamId) || 0) + 1
    this.mediaStreamGen.set(streamId, gen)

    const siblingStops = [this.stopNativeMediaStream(streamId, { bumpGen: false })]
    if (streamId === 'main-remote') {
      siblingStops.push(this.stopNativeMediaStream('main-audio'))
    } else if (streamId === 'main-audio') {
      siblingStops.push(this.stopNativeMediaStream('main-remote'))
    }
    await Promise.allSettled(siblingStops)

    if (this.mediaStreamGen.get(streamId) !== gen) {
      return { ok: false, error: 'superseded_before_spawn' }
    }

    const args = [
      '--display-id', String(displayId || 0),
      '--width', String(width),
      '--height', String(height),
      '--fps', String(fps),
      '--bitrate', String(bitrate),
      '--codec', String(codec),
      '--color-mode', String(colorMode === 'trueColor' || colorMode === 'truecolor' ? 'truecolor' : 'normal'),
      '--hdr', hdr ? '1' : '0',
      '--audio', captureAudio ? '1' : '0',
      '--audio-only', audioOnly ? '1' : '0',
      '--shows-cursor', showsCursor ? '1' : '0',
      '--quality', String(quality),
    ]

    const proc = useWinFfmpegEngine
      ? this.winSecondScreen.spawnCaptureHandle({
          displayId,
          width,
          height,
          fps,
          bitrate,
          codec,
          showsCursor,
          quality,
        })
      : spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'] })
    const magic = Buffer.from([0x45, 0x52])
    let pending = Buffer.alloc(0)
    let scratch = Buffer.alloc(0)
    const entry = {
      proc,
      streamId,
      displayId,
      codec,
      stoppedByUser: false,
      emittedError: false,
      stderrTail: '',
      directWs: null,
      directToken: String(directToken || ''),
      directMediaWs: null,
      needKeyframeAfterDrop: false,
      keyframeRequestedAfterDrop: false,
      framesSent: 0,
    }
    this.mediaStreams.set(streamId, entry)

    const requestKeyframeAfterDrain = () => {
      if (entry.needKeyframeAfterDrop && !entry.keyframeRequestedAfterDrop &&
          entry.directMediaWs?.bufferedAmount < 32 * 1024 &&
          this.mediaStreams.get(streamId) === entry) {
        entry.keyframeRequestedAfterDrop = true
        this.requestNativeKeyframe(streamId)
      }
    }

    if (directMediaWsUrl) {
      try {
        const mws = new WebSocket(directMediaWsUrl, { perMessageDeflate: false })
        mws.binaryType = 'nodebuffer'
        entry.directMediaWs = mws
        mws.on('open', () => {
          mws._socket?.setNoDelay?.(true)
          mws._socket?.on('drain', requestKeyframeAfterDrain)
          this.requestNativeKeyframe(streamId)
        })
        mws.on('error', (err) => {
          console.warn(`[MediaEngine ${streamId} directMediaWs error]`, err?.message || err)
        })
        mws.on('close', () => {
          if (entry.directMediaWs === mws) {
            entry.directMediaWs = null
            if (this.mediaStreams.get(streamId) === entry) this.requestNativeKeyframe(streamId)
          }
        })
      } catch (err) {
        console.warn(`[MediaEngine ${streamId} directMediaWs init failed]`, err?.message || err)
      }
    }

    if (directWsUrl) {
      try {
        const dws = new WebSocket(directWsUrl)
        dws.binaryType = 'nodebuffer'
        entry.directWs = dws
        this.secondScreenSockets.set(streamId, entry)
        dws.on('open', () => {
          dws._socket?.setNoDelay?.(true)
          this.requestNativeKeyframe(streamId)
        })
        dws.on('message', (raw) => {
          try {
            const msg = JSON.parse(raw.toString())
            if (msg.type === 'second_screen:input' && msg.payload) {
              const targetDid = Number(msg.virtualDisplayId || entry.displayId || 0)
              Promise.resolve(
                this.sendHelperCommand({
                  ...msg.payload,
                  displayId: targetDid,
                })
              )
                .then((res) => {
                  if (res && res.trusted === false) {
                    const now = Date.now()
                    if (now - this.lastUntrustedNotifyTs > 8000) {
                      this.lastUntrustedNotifyTs = now
                      if (dws.readyState === WebSocket.OPEN && entry.directToken) {
                        dws.send(
                          JSON.stringify({
                            type: 'second_screen:toast',
                            token: entry.directToken,
                            level: 'warn',
                            message:
                              'Mac 未开启「辅助功能」权限，触控已被系统拦截；请在系统设置 → 隐私与安全性 → 辅助功能中开启 Electron',
                          })
                        )
                      }
                      this.onMediaPacket({
                        streamId,
                        packetType: 5,
                        codecId: 0,
                        timestampMs: now,
                        status: { ok: true, event: 'accessibility_untrusted' },
                      })
                    }
                  }
                })
                .catch(() => {})
            } else if (msg.type === 'second_screen:request_keyframe') {
              this.requestNativeKeyframe(streamId)
            }
          } catch {
            // ignore non-json direct control messages
          }
        })
        dws.on('error', (err) => {
          console.warn(`[MediaEngine ${streamId} directWs error]`, err?.message || err)
        })
        dws.on('close', () => {
          if (this.secondScreenSockets.get(streamId) === entry) {
            this.secondScreenSockets.delete(streamId)
          }
        })
      } catch (err) {
        console.warn(`[MediaEngine ${streamId} directWs init failed]`, err?.message || err)
      }
    }

    proc.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8')
      if (!text) return
      entry.stderrTail = (entry.stderrTail + text).slice(-512)
      console.warn(`[MediaEngine ${streamId} stderr]`, text.trim())
    })

    proc.stdout.on('data', (chunk) => {
      if (this.mediaStreams.get(streamId) !== entry) return
      let buf = chunk
      if (pending.length) {
        const size = pending.length + chunk.length
        if (size > scratch.length) scratch = Buffer.allocUnsafe(Math.max(size, 2 * scratch.length))
        if (pending.buffer !== scratch.buffer || pending.byteOffset !== scratch.byteOffset) {
          pending.copy(scratch)
        }
        chunk.copy(scratch, pending.length)
        buf = scratch.subarray(0, size)
      }
      while (buf.length >= 12) {
        if (buf[0] !== 0x45 || buf[1] !== 0x52) {
          const nextMagic = buf.indexOf(magic, 1)
          if (nextMagic === -1) {
            buf = buf.subarray(buf.length - Number(buf[buf.length - 1] === magic[0]))
            break
          }
          buf = buf.subarray(nextMagic)
          if (buf.length < 12) break
        }
        const packetType = buf[2]
        const codecId = buf[3]
        const timestampMs = buf.readUInt32BE(4)
        const payloadLen = buf.readUInt32BE(8)
        if (buf.length < 12 + payloadLen) break
        const payload = buf.subarray(12, 12 + payloadLen)
        buf = buf.subarray(12 + payloadLen)

        if (packetType === 5) {
          try {
            const status = JSON.parse(payload.toString('utf8'))
            if (status && status.ok === false) {
              entry.emittedError = true
              console.warn(`[MediaEngine ${streamId} status error]`, status.error || status)
            }
            this.onMediaPacket({ streamId, packetType, codecId, timestampMs, status })
          } catch {
            // ignore malformed status json
          }
        } else if (entry.directMediaWs && entry.directMediaWs.readyState === WebSocket.OPEN) {
          // Direct /api/v1/tunnel-ws binary media tunnel: zero Base64, keyframe-preserving backpressure
          const bufAmt = entry.directMediaWs.bufferedAmount
          requestKeyframeAfterDrain()
          if (packetType === 2 && (bufAmt > 128 * 1024 || entry.needKeyframeAfterDrop)) {
            entry.needKeyframeAfterDrop = true
          } else {
            if (packetType === 1) {
              entry.needKeyframeAfterDrop = false
              entry.keyframeRequestedAfterDrop = false
            }
            const hdr = Buffer.allocUnsafe(6)
            hdr[0] = packetType
            hdr[1] = codecId
            hdr.writeUInt32BE(timestampMs >>> 0, 2)
            entry.directMediaWs.send(Buffer.concat([hdr, payload]), { binary: true }, requestKeyframeAfterDrain)
            entry.framesSent += 1
          }
        } else if (entry.directWs && entry.directWs.readyState === WebSocket.OPEN) {
          // Direct binary WS path bypasses Base64 & Electron Renderer IPC; preserve H.264/HEVC GOP integrity
          const bufAmt = entry.directWs.bufferedAmount
          const requestDirectKeyframeAfterDrain = () => {
            if (
              entry.directNeedKeyframeAfterDrop &&
              !entry.directKeyframeRequestedAfterDrop &&
              entry.directWs?.readyState === WebSocket.OPEN &&
              entry.directWs.bufferedAmount < 256 * 1024 &&
              this.mediaStreams.get(streamId) === entry
            ) {
              entry.directKeyframeRequestedAfterDrop = true
              this.requestNativeKeyframe(streamId)
            }
          }
          requestDirectKeyframeAfterDrain()
          const isVideo = packetType === 1 || packetType === 2
          let shouldSend = false
          if (isVideo) {
            if (packetType === 2 && (bufAmt > 2 * 1024 * 1024 || entry.directNeedKeyframeAfterDrop)) {
              entry.directNeedKeyframeAfterDrop = true
              requestDirectKeyframeAfterDrain()
            } else if (packetType === 1 && bufAmt > 4 * 1024 * 1024) {
              entry.directNeedKeyframeAfterDrop = true
              requestDirectKeyframeAfterDrain()
            } else {
              if (packetType === 1) {
                entry.directNeedKeyframeAfterDrop = false
                entry.directKeyframeRequestedAfterDrop = false
              }
              shouldSend = true
            }
          } else {
            shouldSend = bufAmt <= 512 * 1024
          }
          if (shouldSend) {
            const hdr = Buffer.allocUnsafe(6)
            hdr[0] = packetType
            hdr[1] = codecId
            hdr.writeUInt32BE(timestampMs >>> 0, 2)
            entry.directWs.send(Buffer.concat([hdr, payload]), { binary: true }, requestDirectKeyframeAfterDrain)
            entry.framesSent += 1
          }
          if (entry.framesSent === 1 || entry.framesSent % 20 === 0) {
            this.onMediaPacket({
              streamId,
              packetType: 6,
              codecId,
              timestampMs,
              framesSent: entry.framesSent,
            })
          }
        } else {
          this.onMediaPacket({
            streamId,
            packetType,
            codecId,
            timestampMs,
            ...(streamId.startsWith('ss_')
              ? { base64: payload.toString('base64') }
              : { bytes: Uint8Array.from(payload) }),
          })
        }
      }
      pending = buf
    })

    proc.on('exit', (code, signal) => {
      if (entry.directWs) {
        try { entry.directWs.close() } catch {}
        entry.directWs = null
      }
      if (entry.directMediaWs) {
        try { entry.directMediaWs.close() } catch {}
        entry.directMediaWs = null
      }
      if (this.secondScreenSockets.get(streamId) === entry) this.secondScreenSockets.delete(streamId)
      if (this.mediaStreams.get(streamId) === entry) this.mediaStreams.delete(streamId)
      if (!entry.stoppedByUser && !entry.emittedError) {
        this.onMediaPacket({
          streamId,
          packetType: 5,
          codecId: 0,
          timestampMs: 0,
          status: {
            ok: false,
            event: 'process_exit',
            code,
            signal,
            error: entry.stderrTail.trim() || `media_engine_exited_${code ?? signal ?? 'unknown'}`,
          },
        })
      }
    })

    return { ok: true, streamId, displayId, codec, fps, width, height }
  }

  requestNativeKeyframe(streamId) {
    const entry = this.mediaStreams.get(streamId)
    if (entry?.proc && !entry.proc.killed) {
      entry.proc.stdin.write(JSON.stringify({ cmd: 'keyframe' }) + '\n')
      return { ok: true }
    }
    return { ok: false }
  }

  reconfigureNativeMediaStream(streamId, { bitrate, fps, width, height, displayId, showsCursor } = {}) {
    const entry = this.mediaStreams.get(streamId)
    if (entry?.proc && !entry.proc.killed) {
      if (displayId) entry.displayId = displayId
      const payload = { cmd: 'reconfigure', bitrate, fps, width, height }
      if (typeof showsCursor === 'boolean') payload.showsCursor = showsCursor
      entry.proc.stdin.write(JSON.stringify(payload) + '\n')
      return { ok: true }
    }
    return { ok: false, error: 'stream_not_active' }
  }

  launchApp(appName) {
    const clean = String(appName || '').trim()
    if (!clean) return Promise.resolve({ ok: false, error: 'empty_app_name' })
    return new Promise((resolve) => {
      let proc
      if (process.platform === 'darwin') {
        proc = spawn('open', ['-a', clean], { detached: true, stdio: 'ignore' })
      } else if (process.platform === 'win32') {
        proc = spawn('cmd.exe', ['/c', 'start', '', clean], { detached: true, stdio: 'ignore' })
      } else {
        proc = spawn('xdg-open', [clean], { detached: true, stdio: 'ignore' })
      }
      proc.on('error', (err) => resolve({ ok: false, error: err?.message || String(err) }))
      proc.unref()
      setTimeout(() => resolve({ ok: true, appName: clean }), 150)
    })
  }

  powerAction(action) {
    const act = action === 'shutdown' ? 'shutdown' : 'restart'
    return new Promise((resolve) => {
      let cmd, args
      if (process.platform === 'darwin') {
        cmd = 'osascript'
        args = ['-e', `tell application "System Events" to ${act === 'shutdown' ? 'shut down' : 'restart'}`]
      } else if (process.platform === 'win32') {
        cmd = 'shutdown'
        args = [act === 'shutdown' ? '/s' : '/r', '/t', '2']
      } else {
        cmd = 'systemctl'
        args = [act === 'shutdown' ? 'poweroff' : 'reboot']
      }
      const proc = spawn(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'] })
      let stderr = ''
      proc.stderr?.on('data', (d) => { stderr += d.toString() })
      proc.on('exit', (code) => {
        if (code === 0) resolve({ ok: true, action: act })
        else resolve({ ok: false, action: act, error: stderr.trim() || `exit_${code}` })
      })
      proc.on('error', (err) => resolve({ ok: false, error: err?.message || String(err) }))
    })
  }

  async stopNativeMediaStream(streamId, { waitMs = 450, bumpGen = true } = {}) {
    if (!streamId) return { ok: true }
    if (bumpGen) {
      this.mediaStreamGen.set(streamId, (this.mediaStreamGen.get(streamId) || 0) + 1)
    }

    const pendingStop = this.stoppingMediaPromises.get(streamId)
    const entry = this.mediaStreams.get(streamId)
    if (!entry) {
      if (pendingStop) {
        await pendingStop.catch(() => {})
      }
      return { ok: true }
    }

    entry.stoppedByUser = true
    if (entry.directWs) {
      try { entry.directWs.close() } catch {}
      entry.directWs = null
    }
    if (entry.directMediaWs) {
      try { entry.directMediaWs.close() } catch {}
      entry.directMediaWs = null
    }
    this.secondScreenSockets.delete(streamId)
    this.mediaStreams.delete(streamId)

    try {
      entry.proc.stdin.write(JSON.stringify({ cmd: 'stop' }) + '\n')
    } catch {
      // ignore broken pipe
    }

    const stopPromise = new Promise((resolve) => {
      let settled = false
      let termTimer = null
      let killTimer = null
      let capTimer = null

      const finish = () => {
        if (settled) return
        settled = true
        if (termTimer) clearTimeout(termTimer)
        if (killTimer) clearTimeout(killTimer)
        if (capTimer) clearTimeout(capTimer)
        resolve()
      }

      if (entry.proc.exitCode !== null || entry.proc.signalCode !== null) {
        finish()
        return
      }

      entry.proc.once('exit', finish)
      entry.proc.once('close', finish)

      termTimer = setTimeout(() => {
        try {
          if (entry.proc.exitCode === null && !entry.proc.killed) {
            entry.proc.kill('SIGTERM')
          }
        } catch {}
      }, 150)

      killTimer = setTimeout(() => {
        try {
          if (entry.proc.exitCode === null) {
            entry.proc.kill('SIGKILL')
          }
        } catch {}
      }, 350)

      capTimer = setTimeout(finish, Math.max(200, Number(waitMs) || 450))
    }).finally(() => {
      if (this.stoppingMediaPromises.get(streamId) === stopPromise) {
        this.stoppingMediaPromises.delete(streamId)
      }
    })

    this.stoppingMediaPromises.set(streamId, stopPromise)
    await stopPromise
    return { ok: true }
  }

  async recordingStart({ fileName, baseDir } = {}) {
    const rawBase = String(baseDir || '').trim() || '~/Downloads/EasyRemote'
    const expandedBase =
      rawBase === '~'
        ? os.homedir()
        : rawBase.startsWith('~/')
          ? path.join(os.homedir(), rawBase.slice(2))
          : path.isAbsolute(rawBase)
            ? path.normalize(rawBase)
            : path.join(os.homedir(), rawBase)
    const recDir = path.join(expandedBase, 'Recordings')
    await fs.promises.mkdir(recDir, { recursive: true })
    const rawName = path.basename(String(fileName || `EasyRemote_Rec_${Date.now()}.webm`))
    const safeName = rawName.endsWith('.webm') ? rawName : `${rawName}.webm`
    const destPath = path.join(recDir, safeName)
    const recordingId = `rec_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
    const stream = fs.createWriteStream(destPath)
    this.recordingStreams.set(recordingId, {
      recordingId,
      path: destPath,
      stream,
      bytesWritten: 0,
    })
    return { ok: true, recordingId, path: destPath }
  }

  async recordingAppend({ recordingId, base64 }) {
    const entry = this.recordingStreams.get(recordingId)
    if (!entry) return { ok: false, error: 'recording_not_found' }
    const buf = Buffer.from(String(base64 || ''), 'base64')
    if (buf.length === 0) return { ok: true, bytesWritten: entry.bytesWritten }
    entry.bytesWritten += buf.length
    const canContinue = entry.stream.write(buf)
    if (!canContinue) {
      await new Promise((resolve) => entry.stream.once('drain', resolve))
    }
    return { ok: true, bytesWritten: entry.bytesWritten }
  }

  async recordingFinish({ recordingId }) {
    const entry = this.recordingStreams.get(recordingId)
    if (!entry) return { ok: false, error: 'recording_not_found' }
    this.recordingStreams.delete(recordingId)
    await new Promise((resolve) => entry.stream.end(resolve))
    return { ok: true, path: entry.path, sizeBytes: entry.bytesWritten }
  }

  async dispose() {
    const stopIds = new Set([
      ...this.mediaStreams.keys(),
      ...this.stoppingMediaPromises.keys(),
    ])
    await Promise.allSettled(Array.from(stopIds).map((id) => this.stopNativeMediaStream(id)))
    for (const entry of this.recordingStreams.values()) {
      try {
        entry.stream.end()
      } catch {
        // ignore close errors
      }
    }
    this.recordingStreams.clear()
    if (this.subsystemsPromise) {
      const subs = await this.subsystemsPromise.catch(() => null)
      subs?.tmux?.dispose()
      subs?.chrome?.dispose()
      subs?.pluginManager?.dispose()
      subs?.localLanHost?.dispose()
    }
    for (const id of this.localServers.keys()) this.stopLocalPortListener(id)
    for (const sock of this.remoteSockets.values()) sock.destroy()
    this.remoteSockets.clear()
    if (this.helperProc) this.helperProc.kill()
    await this.winSecondScreen?.dispose()
  }
}

module.exports = { HostAgent }
