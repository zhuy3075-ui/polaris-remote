import crypto from 'node:crypto'
import fs from 'node:fs'
import { API_PATHS, WS_TYPES } from '../../shared/protocol.mjs'
import { readAppVersion } from '../../shared/discoveryBeacon.mjs'

/** Messages only a joined receiver of that session may send. */
const RECEIVER_ONLY_TYPES = new Set([
  WS_TYPES.SECOND_SCREEN_RESIZE,
  WS_TYPES.SECOND_SCREEN_REQUEST_KEYFRAME,
  WS_TYPES.SECOND_SCREEN_RTC_ACTIVE,
  WS_TYPES.SECOND_SCREEN_INPUT,
])
/** Messages only the session's host (its registered peer or its authenticated host-stream socket) may send. */
const HOST_ONLY_TYPES = new Set([
  WS_TYPES.SECOND_SCREEN_FRAME,
  WS_TYPES.SECOND_SCREEN_RECONFIGURED,
  WS_TYPES.SECOND_SCREEN_ERROR,
  WS_TYPES.SECOND_SCREEN_TOAST,
])

const PAIR_TTL_MS = 120 * 1000
const PAIR_APPROVED_GRACE_MS = 10 * 60 * 1000
const PAIR_MAX_PENDING = 8

function safeEqualString(a, b) {
  const x = Buffer.from(String(a || ''), 'utf8')
  const y = Buffer.from(String(b || ''), 'utf8')
  return x.length > 0 && x.length === y.length && crypto.timingSafeEqual(x, y)
}

/**
 * Manages Wireless Second Screen PWA delivery, HTTP session lifecycle, paced binary frames, and RTC signaling.
 */
export function createSecondScreenHub({
  secondScreenHtmlPath,
  authToken = '',
  port,
  getPort,
  getLanIps,
  peersByClientId,
  relayStats,
  sendJson,
  sendHttpJson,
  readBodyJson,
  // Host-approved pairing for token-less receivers (TV / PWA). Only the per-device LocalLanHost enables it; the
  // public/self-hosted server always requires the session token.
  allowPairing = false,
  getHostPeers = () => [],
  hubVersion = readAppVersion(),
}) {
  void authToken
  const secondScreenSessions = new Map()
  const pendingPairs = new Map() // pairId -> { pairId, pairCode, ws, state, receiverIp, screen, expiresAt, approvedUntil }
  const resolvePort = () => (typeof getPort === 'function' ? getPort() : port)

  function requestHostKeyframe(sess, forceImmediate = false) {
    if (!sess) return
    const now = Date.now()
    if (!forceImmediate && now - (sess.lastKeyframeReqTs || 0) < 400) return
    sess.lastKeyframeReqTs = now
    if (sess.hostStreamWs && sess.hostStreamWs.readyState === sess.hostStreamWs.OPEN) {
      sendJson(sess.hostStreamWs, { type: WS_TYPES.SECOND_SCREEN_REQUEST_KEYFRAME, token: sess.token })
    }
    const hostPeer = peersByClientId.get(sess.hostClientId)
    if (hostPeer) {
      sendJson(hostPeer.ws, {
        type: WS_TYPES.SECOND_SCREEN_REQUEST_KEYFRAME,
        token: sess.token,
      })
    }
  }

  function sendBinaryFramePaced(rWs, raw) {
    if (!rWs || rWs.readyState !== rWs.OPEN || rWs.__erRtcActive) return
    const now = Date.now()
    const canSend =
      (!rWs.__erInFlight || now - (rWs.__erLastSendTs || 0) > 160) &&
      rWs.bufferedAmount < 512 * 1024
    if (canSend) {
      rWs.__erInFlight = 1
      rWs.__erLastSendTs = now
      rWs.__erPendingBin = null
      rWs.send(raw, { binary: true })
      relayStats.framesForwarded += 1
      relayStats.bytesForwarded += raw.length
    } else {
      rWs.__erPendingBin = raw
    }
  }

  // H.264 / H.265 inter-frame video streams must NEVER silently drop a single P-frame and keep sending later P-frames.
  // If backpressure forces a drop, gate the receiver until the next IDR keyframe arrives and request one immediately.
  function sendVideoFrameSafe(sess, rWs, raw, packetType) {
    if (!rWs || rWs.readyState !== rWs.OPEN || rWs.__erRtcActive) return
    const bufAmt = rWs.bufferedAmount || 0
    if (packetType === 1) {
      if (bufAmt > 4 * 1024 * 1024) {
        rWs.__erVideoNeedKeyframe = true
        requestHostKeyframe(sess)
        return
      }
      rWs.__erVideoNeedKeyframe = false
      rWs.send(raw, { binary: true })
      relayStats.framesForwarded += 1
      relayStats.bytesForwarded += raw.length
      return
    }
    if (rWs.__erVideoNeedKeyframe || bufAmt > 2 * 1024 * 1024) {
      rWs.__erVideoNeedKeyframe = true
      requestHostKeyframe(sess)
      return
    }
    rWs.send(raw, { binary: true })
    relayStats.framesForwarded += 1
    relayStats.bytesForwarded += raw.length
  }

  async function handlePublicHttpRoutes(req, res, pathname, reqUrl) {
    if (pathname === API_PATHS.SECOND_SCREEN_HTML && req.method === 'GET') {
      try {
        const html = fs.readFileSync(secondScreenHtmlPath, 'utf8')
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(html)
      } catch {
        res.writeHead(500)
        res.end('Second screen receiver template missing')
      }
      return true
    }

    if (pathname === API_PATHS.SECOND_SCREEN_MANIFEST && req.method === 'GET') {
      void reqUrl
      // Never echo credentials into the installable manifest.
      const startUrl = API_PATHS.SECOND_SCREEN_HTML
      res.writeHead(200, { 'Content-Type': 'application/manifest+json; charset=utf-8' })
      res.end(
        JSON.stringify({
          name: 'EasyRemote 无线副屏',
          short_name: 'EasyRemote 副屏',
          start_url: startUrl,
          scope: '/',
          display: 'standalone',
          orientation: 'any',
          background_color: '#050811',
          theme_color: '#050811',
        })
      )
      return true
    }

    return false
  }

  /** Creates a session; the hub mints the receiver token and the host-stream key (caller input is ignored). */
  function createSession(body = {}) {
    // The server always mints the receiver token (128-bit) and a separate host-stream key; caller input is ignored.
    const token = `ss_${crypto.randomBytes(16).toString('hex')}`
    const hostKey = crypto.randomBytes(16).toString('hex')
    const lanIps = getLanIps()
    const entry = {
      token,
      hostKey,
      hostClientId: String(body.hostClientId || ''),
      virtualDisplayId: Number(body.virtualDisplayId || 0),
      width: Number(body.width || 1920),
      height: Number(body.height || 1080),
      fps: Number(body.fps || 60),
      orientation: body.orientation || 'landscape',
      receivers: new Set(),
      receiverMap: new Map(),
      receiverScreen: null,
      lastFrame: null,
      lastBinaryFrame: null,
      hostStreamWs: null,
      lastError: null,
      framesReceived: 0,
      createdAt: Date.now(),
    }
    secondScreenSessions.set(token, entry)
    console.log(`[SecondScreen] created token=${token.slice(0, 10)}… displayId=${entry.virtualDisplayId} ${entry.width}x${entry.height}@${entry.fps}`)
    const primaryLanIp = lanIps[0] || '127.0.0.1'
    // The receiver link carries only the session token, never the hub's auth token.
    const session = {
      token,
      hostKey,
      hostClientId: entry.hostClientId,
      virtualDisplayId: entry.virtualDisplayId,
      width: entry.width,
      height: entry.height,
      fps: entry.fps,
      lanUrl: `http://${primaryLanIp}:${resolvePort()}${API_PATHS.SECOND_SCREEN_HTML}?token=${token}`,
    }
    attachApprovedPendingReceivers(entry)
    return session
  }

  function deleteSession(token) {
    const sess = secondScreenSessions.get(String(token || ''))
    if (!sess) return false
    secondScreenSessions.delete(sess.token)
    for (const rWs of sess.receivers) {
      sendJson(rWs, { type: WS_TYPES.SECOND_SCREEN_CLOSED, token: sess.token })
      carryOverReceiver(rWs, sess)
    }
    return true
  }

  /**
   * A receiver that was attached to a session the host just stopped (e.g. a resolution restart) stays approved for the
   * same host for a grace period, so the host's next session picks it up without a new scan/approval.
   */
  function carryOverReceiver(rWs, sess) {
    if (!rWs || rWs.readyState !== rWs.OPEN || !sess.hostClientId) return
    const state = rWs.__erSsState
    if (!state) return
    state.attachedSecondScreenToken = null
    if (rWs.__erSsPairId) dropPendingPair(rWs.__erSsPairId, { notify: false })
    const entry = {
      pairId: `pair_${crypto.randomBytes(8).toString('hex')}`,
      pairCode: '',
      ws: rWs,
      state,
      receiverIp: rWs.__erSsIp || '',
      screen: sess.receiverScreen,
      expiresAt: Date.now() + PAIR_APPROVED_GRACE_MS,
      approvedUntil: Date.now() + PAIR_APPROVED_GRACE_MS,
      hostClientId: sess.hostClientId,
    }
    pendingPairs.set(entry.pairId, entry)
    rWs.__erSsPairId = entry.pairId
  }

  async function handleProtectedHttpRoutes(req, res, pathname, reqUrl) {
    if (pathname !== API_PATHS.SECOND_SCREEN_SESSION) return false
    if (req.method === 'POST') {
      const body = await readBodyJson(req)
      sendHttpJson(res, 200, { ok: true, session: createSession(body) })
      return true
    }
    if (req.method === 'DELETE') {
      deleteSession(reqUrl.searchParams.get('token') || '')
      sendHttpJson(res, 200, { ok: true })
      return true
    }
    return false
  }

  /** Host-stream sockets must present the per-session hostKey (receivers know the token but not the key). */
  function attachHostStream(ssTok, ssKey) {
    const sess = ssTok ? secondScreenSessions.get(ssTok) : null
    if (!sess || !safeEqualString(ssKey, sess.hostKey)) return null
    return sess
  }

  function notifyHosts(payload) {
    let sent = 0
    for (const peer of getHostPeers() || []) {
      if (peer?.ws && peer.ws.readyState === peer.ws.OPEN) {
        sendJson(peer.ws, payload)
        sent += 1
      }
    }
    return sent
  }

  function dropPendingPair(pairId, { notify = true } = {}) {
    const entry = pendingPairs.get(pairId)
    if (!entry) return
    pendingPairs.delete(pairId)
    if (entry.ws && entry.ws.__erSsPairId === pairId) entry.ws.__erSsPairId = null
    if (notify) notifyHosts({ type: WS_TYPES.SECOND_SCREEN_PAIR_REQUEST, pairId, cancelled: true })
  }

  function prunePendingPairs() {
    const now = Date.now()
    for (const entry of pendingPairs.values()) {
      const alive = entry.ws && entry.ws.readyState === entry.ws.OPEN
      const expired = entry.approvedUntil ? entry.approvedUntil <= now : entry.expiresAt <= now
      if (!alive || expired) dropPendingPair(entry.pairId)
    }
  }

  function newestSession(hostClientId = '') {
    return (
      Array.from(secondScreenSessions.values())
        .filter((x) => !hostClientId || x.hostClientId === hostClientId)
        .sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0))[0] ||
      null
    )
  }

  function attachApprovedPendingReceivers(sess) {
    prunePendingPairs()
    for (const entry of Array.from(pendingPairs.values())) {
      if (!entry.approvedUntil) continue
      if (entry.hostClientId && entry.hostClientId !== sess.hostClientId) continue
      dropPendingPair(entry.pairId, { notify: false })
      attachReceiver(entry.ws, entry.state, sess, entry.screen, entry.receiverIp)
    }
  }

  function attachReceiver(ws, state, sess, screen, remoteIp) {
    ws.__erSsState = state
    ws.__erSsIp = remoteIp
    state.attachedSecondScreenToken = sess.token
    sess.receivers.add(ws)
    if (state.wsReceiverId) sess.receiverMap?.set(state.wsReceiverId, ws)
    ws.__erInFlight = 0
    ws.__erPendingBin = null
    ws.__erRtcActive = false
    ws.__erVideoNeedKeyframe = true
    if (screen && typeof screen === 'object') {
      sess.receiverScreen = screen
    }
    sendJson(ws, {
      type: WS_TYPES.SECOND_SCREEN_JOINED,
      ok: true,
      receiverId: state.wsReceiverId,
      session: {
        token: sess.token,
        width: sess.width,
        height: sess.height,
        fps: sess.fps,
        orientation: sess.orientation,
      },
    })
    const scr = screen || sess.receiverScreen || {}
    console.log(
      `[SecondScreen] client joined token=${sess.token.slice(0, 10)}… device=${scr.deviceLabel || 'unknown'} css=${scr.cssWidth || 0}x${scr.cssHeight || 0} phys=${scr.physWidth || 0}x${scr.physHeight || 0} dpr=${scr.dpr || 1} hasCachedFrame=${Boolean(sess.lastBinaryFrame || sess.lastFrame)}`
    )
    if (sess.isVideoStream) {
      // Request a brand-new live IDR so the receiver joins on an exact live GOP instead of a stale cached frame
      requestHostKeyframe(sess, true)
    } else if (sess.lastBinaryFrame) {
      sendBinaryFramePaced(ws, sess.lastBinaryFrame)
    } else if (sess.lastFrame) {
      sendJson(ws, JSON.parse(sess.lastFrame))
    } else if (sess.lastError) {
      sendJson(ws, { type: WS_TYPES.SECOND_SCREEN_ERROR, token: sess.token, message: sess.lastError })
    }
    const hostPeer = peersByClientId.get(sess.hostClientId)
    if (hostPeer) {
      sendJson(hostPeer.ws, {
        type: WS_TYPES.SECOND_SCREEN_CLIENT_JOINED,
        token: sess.token,
        receiverId: state.wsReceiverId,
        receiverIp: remoteIp,
        screen: screen || null,
      })
    }
  }

  /** Token-less join on a pairing-enabled hub: queue it and ask the local host user to approve. */
  function queuePairRequest(ws, msg, state, remoteIp) {
    prunePendingPairs()
    const existing = ws.__erSsPairId ? pendingPairs.get(ws.__erSsPairId) : null
    let entry = existing
    if (!entry) {
      const sameIp = Array.from(pendingPairs.values()).find((e) => e.receiverIp === remoteIp && !e.approvedUntil)
      if (sameIp) dropPendingPair(sameIp.pairId)
      if (pendingPairs.size >= PAIR_MAX_PENDING) {
        sendJson(ws, { type: WS_TYPES.SECOND_SCREEN_JOINED, ok: false, waiting: false, error: 'PAIR_QUEUE_FULL', hubVersion })
        return
      }
      entry = {
        pairId: `pair_${crypto.randomBytes(8).toString('hex')}`,
        pairCode: String(crypto.randomInt(0, 1_000_000)).padStart(6, '0'),
        ws,
        state,
        receiverIp: remoteIp,
        screen: msg.screen && typeof msg.screen === 'object' ? msg.screen : null,
        expiresAt: Date.now() + PAIR_TTL_MS,
        approvedUntil: 0,
      }
      pendingPairs.set(entry.pairId, entry)
      ws.__erSsPairId = entry.pairId
    } else if (msg.screen && typeof msg.screen === 'object') {
      entry.screen = msg.screen
    }
    sendJson(ws, {
      type: WS_TYPES.SECOND_SCREEN_JOINED,
      ok: false,
      waiting: true,
      pairCode: entry.pairCode,
      approved: Boolean(entry.approvedUntil),
      hubVersion,
    })
    if (!existing || !entry.notifiedHosts) {
      const sent = notifyHosts({
        type: WS_TYPES.SECOND_SCREEN_PAIR_REQUEST,
        pairId: entry.pairId,
        pairCode: entry.pairCode,
        receiverIp: remoteIp,
        deviceLabel: String(entry.screen?.deviceLabel || '').slice(0, 64),
        expiresAt: entry.expiresAt,
      })
      if (sent > 0) entry.notifiedHosts = true
    }
  }

  function handleBinaryMessage(ws, raw, state) {
    if (state.attachedSecondScreenToken) {
      if (raw.length === 1 && raw[0] === 0xac) {
        ws.__erInFlight = 0
        if (ws.__erPendingBin && !ws.__erRtcActive) {
          const next = ws.__erPendingBin
          ws.__erPendingBin = null
          sendBinaryFramePaced(ws, next)
        }
      }
      return true
    }
    if (state.attachedHostSecondScreenToken) {
      const sess = secondScreenSessions.get(state.attachedHostSecondScreenToken)
      if (!sess) return true
      sess.lastError = null
      const packetType = raw && raw.length >= 1 ? raw[0] : 0
      const isVideoPacket = packetType === 1 || packetType === 2
      if (isVideoPacket) {
        sess.isVideoStream = true
        if (packetType === 1) {
          sess.lastBinaryFrame = raw
        }
      } else {
        sess.isVideoStream = false
        sess.lastBinaryFrame = raw
      }
      if (!sess.framesReceived) {
        console.log(
          `[SecondScreen] first binary frame token=${sess.token} type=${packetType} bytes=${raw.length} receivers=${sess.receivers.size}`
        )
      }
      sess.framesReceived = (sess.framesReceived || 0) + 1
      if (sess.receivers.size === 0) return true
      for (const rWs of sess.receivers) {
        if (isVideoPacket) {
          sendVideoFrameSafe(sess, rWs, raw, packetType)
        } else {
          sendBinaryFramePaced(rWs, raw)
        }
      }
      return true
    }
    return false
  }

  function handleWsMessage(ws, msg, state, remoteIp, ctx = {}) {
    if (!msg || typeof msg.type !== 'string' || !msg.type.startsWith('second_screen:')) return false

    if (msg.type === WS_TYPES.SECOND_SCREEN_JOIN) {
      let sess = msg.token ? secondScreenSessions.get(String(msg.token)) : null
      if (!sess) {
        const pending = ws.__erSsPairId ? pendingPairs.get(ws.__erSsPairId) : null
        if (pending?.approvedUntil && pending.approvedUntil > Date.now()) {
          // Already approved (or carried over from the host's previous session): attach to that host's newest
          // session, or keep waiting until it starts one. Never another host's session.
          const next = newestSession(pending.hostClientId || '')
          if (!next) {
            sendJson(ws, { type: WS_TYPES.SECOND_SCREEN_JOINED, ok: false, waiting: true, approved: true, pairCode: pending.pairCode, hubVersion })
            return true
          }
          dropPendingPair(pending.pairId, { notify: false })
          sess = next
        } else if (allowPairing) {
          queuePairRequest(ws, msg, state, remoteIp)
          return true
        }
      }
      if (!sess) {
        // No fallback to "the newest session": a receiver must present a valid token (scan the host's QR code).
        sendJson(ws, { type: WS_TYPES.SECOND_SCREEN_JOINED, ok: false, waiting: false, error: 'TOKEN_REQUIRED', hubVersion })
        sendJson(ws, { type: WS_TYPES.SECOND_SCREEN_ERROR, message: '接入凭证缺失或已失效，请在主机上重新扫码连接' })
        return true
      }
      attachReceiver(ws, state, sess, msg.screen, remoteIp)
      return true
    }

    if (msg.type === WS_TYPES.SECOND_SCREEN_PAIR_DECISION) {
      const isLocalHost = Boolean(ctx.isLoopback) && (getHostPeers() || []).some((p) => p?.ws === ws)
      if (!isLocalHost) return true
      prunePendingPairs()
      const entry = pendingPairs.get(String(msg.pairId || ''))
      if (!entry) return true
      if (!msg.approve) {
        dropPendingPair(entry.pairId)
        sendJson(entry.ws, { type: WS_TYPES.SECOND_SCREEN_ERROR, message: '主机拒绝了此设备的副屏接入请求' })
        try {
          entry.ws.close(4403, 'Pairing rejected')
        } catch {
          // ignore
        }
        return true
      }
      const target = msg.token ? secondScreenSessions.get(String(msg.token)) : newestSession()
      if (target) {
        dropPendingPair(entry.pairId)
        attachReceiver(entry.ws, entry.state, target, entry.screen, entry.receiverIp)
      } else {
        // Approved before the host started a session: attach as soon as one is created.
        entry.approvedUntil = Date.now() + PAIR_APPROVED_GRACE_MS
        sendJson(entry.ws, { type: WS_TYPES.SECOND_SCREEN_JOINED, ok: false, waiting: true, approved: true, pairCode: entry.pairCode, hubVersion })
        notifyHosts({ type: WS_TYPES.SECOND_SCREEN_PAIR_REQUEST, pairId: entry.pairId, cancelled: true })
      }
      return true
    }

    // Role gate: every other second-screen message must reference a live session and come from the right side.
    const gatedSess = msg.token ? secondScreenSessions.get(String(msg.token)) : null
    if (!gatedSess) return true
    const isReceiver = state.attachedSecondScreenToken === gatedSess.token
    const isHost =
      Boolean(ctx.clientId && ctx.clientId === gatedSess.hostClientId) ||
      state.attachedHostSecondScreenToken === gatedSess.token
    if (RECEIVER_ONLY_TYPES.has(msg.type) && !isReceiver) return true
    if (HOST_ONLY_TYPES.has(msg.type) && !isHost) return true
    if (msg.type === WS_TYPES.SECOND_SCREEN_RTC && !isReceiver && !isHost) return true

    if (msg.type === WS_TYPES.SECOND_SCREEN_RESIZE && msg.token) {
      const sess = secondScreenSessions.get(msg.token)
      if (!sess) return true
      if (msg.screen && typeof msg.screen === 'object') {
        sess.receiverScreen = msg.screen
      }
      const scr = msg.screen || {}
      console.log(
        `[SecondScreen] client resized token=${sess.token} css=${scr.cssWidth || 0}x${scr.cssHeight || 0} phys=${scr.physWidth || 0}x${scr.physHeight || 0} dpr=${scr.dpr || 1} orientation=${scr.orientation || ''} scaleMode=${scr.scaleMode || ''}`
      )
      const hostPeer = peersByClientId.get(sess.hostClientId)
      if (hostPeer) {
        sendJson(hostPeer.ws, {
          type: WS_TYPES.SECOND_SCREEN_RESIZE,
          token: sess.token,
          screen: msg.screen || null,
        })
      }
      return true
    }

    if (msg.type === WS_TYPES.SECOND_SCREEN_REQUEST_KEYFRAME && msg.token) {
      const sess = secondScreenSessions.get(msg.token)
      if (!sess) return true
      if (sess.isVideoStream) {
        ws.__erVideoNeedKeyframe = true
        requestHostKeyframe(sess, true)
        return true
      }
      if (sess.lastBinaryFrame) {
        sendBinaryFramePaced(ws, sess.lastBinaryFrame)
      } else if (sess.lastFrame) {
        sendJson(ws, JSON.parse(sess.lastFrame))
      } else if (sess.lastError) {
        sendJson(ws, { type: WS_TYPES.SECOND_SCREEN_ERROR, token: sess.token, message: sess.lastError })
      }
      requestHostKeyframe(sess, true)
      return true
    }

    if (msg.type === WS_TYPES.SECOND_SCREEN_RECONFIGURED && msg.token) {
      const sess = secondScreenSessions.get(msg.token)
      if (!sess) return true
      if (typeof msg.virtualDisplayId === 'number') sess.virtualDisplayId = msg.virtualDisplayId
      if (Number(msg.width) > 0) sess.width = Number(msg.width)
      if (Number(msg.height) > 0) sess.height = Number(msg.height)
      if (Number(msg.fps) > 0) sess.fps = Number(msg.fps)
      if (typeof msg.orientation === 'string') sess.orientation = msg.orientation
      sess.lastFrame = null
      sess.lastBinaryFrame = null
      sess.lastError = null
      console.log(
        `[SecondScreen] reconfigured token=${sess.token} displayId=${sess.virtualDisplayId} ${sess.width}x${sess.height}@${sess.fps} (${sess.orientation})`
      )
      for (const rWs of sess.receivers) {
        rWs.__erVideoNeedKeyframe = true
        sendJson(rWs, {
          type: WS_TYPES.SECOND_SCREEN_RECONFIGURED,
          token: sess.token,
          session: {
            token: sess.token,
            width: sess.width,
            height: sess.height,
            fps: sess.fps,
            orientation: sess.orientation,
          },
        })
      }
      requestHostKeyframe(sess, true)
      return true
    }

    if (msg.type === WS_TYPES.SECOND_SCREEN_TOAST && msg.token) {
      const sess = secondScreenSessions.get(msg.token)
      if (!sess) return true
      for (const rWs of sess.receivers) {
        sendJson(rWs, {
          type: WS_TYPES.SECOND_SCREEN_TOAST,
          token: sess.token,
          level: msg.level || 'info',
          message: String(msg.message || ''),
        })
      }
      return true
    }

    if (msg.type === WS_TYPES.SECOND_SCREEN_ERROR && msg.token) {
      const sess = secondScreenSessions.get(msg.token)
      if (!sess) return true
      sess.lastError = String(msg.message || '宿主机屏幕采集失败')
      console.log(`[SecondScreen] error token=${sess.token} msg=${sess.lastError}`)
      for (const rWs of sess.receivers) {
        sendJson(rWs, {
          type: WS_TYPES.SECOND_SCREEN_ERROR,
          token: sess.token,
          message: sess.lastError,
        })
      }
      return true
    }

    if (msg.type === WS_TYPES.SECOND_SCREEN_FRAME && msg.token) {
      const sess = secondScreenSessions.get(msg.token)
      if (!sess) return true
      sess.lastError = null
      const serialized = JSON.stringify(msg)
      if (!sess.framesReceived) {
        console.log(
          `[SecondScreen] first frame received token=${sess.token} bytes=${serialized.length} receivers=${sess.receivers.size}`
        )
      }
      sess.framesReceived = (sess.framesReceived || 0) + 1
      if (msg.packetType === 3 || msg.packetType === 1 || msg.dataUrl) {
        sess.lastFrame = serialized
      }
      if (sess.receivers.size === 0) return true
      for (const rWs of sess.receivers) {
        if (rWs.readyState === rWs.OPEN && rWs.bufferedAmount < 256 * 1024) {
          rWs.send(serialized)
        }
      }
      relayStats.framesForwarded += 1
      relayStats.bytesForwarded += serialized.length
      return true
    }

    if (msg.type === WS_TYPES.SECOND_SCREEN_RTC_ACTIVE && msg.token) {
      const sess = secondScreenSessions.get(msg.token)
      if (!sess) return true
      ws.__erRtcActive = Boolean(msg.active)
      if (!ws.__erRtcActive) {
        ws.__erInFlight = 0
        ws.__erPendingBin = null
        ws.__erVideoNeedKeyframe = true
        requestHostKeyframe(sess, true)
      }
      return true
    }

    if (msg.type === WS_TYPES.SECOND_SCREEN_RTC && msg.token && msg.signal) {
      const sess = secondScreenSessions.get(msg.token)
      if (!sess) return true
      if (state.attachedSecondScreenToken === sess.token) {
        const hostPeer = peersByClientId.get(sess.hostClientId)
        if (hostPeer) {
          sendJson(hostPeer.ws, {
            type: WS_TYPES.SECOND_SCREEN_RTC,
            token: sess.token,
            receiverId: state.wsReceiverId,
            signal: msg.signal,
          })
        }
      } else {
        const target =
          (msg.receiverId && sess.receiverMap?.get(msg.receiverId)) ||
          Array.from(sess.receivers)[0]
        if (target) {
          sendJson(target, {
            type: WS_TYPES.SECOND_SCREEN_RTC,
            token: sess.token,
            signal: msg.signal,
          })
        }
      }
      return true
    }

    if (msg.type === WS_TYPES.SECOND_SCREEN_INPUT && msg.token) {
      const sess = secondScreenSessions.get(msg.token)
      if (!sess) return true
      const forwarded = {
        type: WS_TYPES.SECOND_SCREEN_INPUT,
        token: sess.token,
        virtualDisplayId: sess.virtualDisplayId,
        payload: msg.payload,
      }
      if (sess.hostStreamWs && sess.hostStreamWs.readyState === sess.hostStreamWs.OPEN) {
        sendJson(sess.hostStreamWs, forwarded)
      } else {
        const hostPeer = peersByClientId.get(sess.hostClientId)
        if (hostPeer) sendJson(hostPeer.ws, forwarded)
      }
      return true
    }

    // Any other second_screen:* message is consumed here and never relayed further.
    return true
  }

  function cleanupSocket(ws, state, currentClientId) {
    if (ws.__erSsPairId) dropPendingPair(ws.__erSsPairId)
    if (state.attachedHostSecondScreenToken) {
      const sess = secondScreenSessions.get(state.attachedHostSecondScreenToken)
      if (sess && sess.hostStreamWs === ws) {
        sess.hostStreamWs = null
      }
    }
    if (state.attachedSecondScreenToken) {
      const sess = secondScreenSessions.get(state.attachedSecondScreenToken)
      if (sess) {
        sess.receivers.delete(ws)
        if (state.wsReceiverId) sess.receiverMap?.delete(state.wsReceiverId)
        const hostPeer = peersByClientId.get(sess.hostClientId)
        if (hostPeer) {
          sendJson(hostPeer.ws, {
            type: WS_TYPES.SECOND_SCREEN_CLIENT_LEFT,
            token: sess.token,
            receiverId: state.wsReceiverId,
            remainingReceivers: sess.receivers.size,
          })
        }
      }
    }
    if (currentClientId) {
      for (const [tok, sess] of secondScreenSessions.entries()) {
        if (sess.hostClientId === currentClientId) {
          for (const rWs of sess.receivers) {
            sendJson(rWs, { type: WS_TYPES.SECOND_SCREEN_CLOSED, token: tok })
          }
          secondScreenSessions.delete(tok)
        }
      }
    }
  }

  return {
    secondScreenSessions,
    createSession,
    deleteSession,
    attachHostStream,
    handlePublicHttpRoutes,
    handleProtectedHttpRoutes,
    handleBinaryMessage,
    handleWsMessage,
    cleanupSocket,
  }
}
