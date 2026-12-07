'use strict'

const { EventEmitter } = require('node:events')
const { PassThrough } = require('node:stream')
const { spawn, execFileSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

const ER_MAGIC_0 = 0x45 // 'E'
const ER_MAGIC_1 = 0x52 // 'R'
const PKT_KEYFRAME = 1
const PKT_DELTA = 2
const PKT_JPEG = 3
const CODEC_H264 = 1
const CODEC_JPEG = 3
const START_CODE = Buffer.from([0x00, 0x00, 0x00, 0x01])

function resolveFfmpegPath() {
  const candidates = [
    process.env.EASYREMOTE_FFMPEG_PATH,
    'ffmpeg',
    path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Links', 'ffmpeg.exe'),
  ].filter(Boolean)
  for (const cand of candidates) {
    if (cand === 'ffmpeg') {
      try {
        execFileSync('ffmpeg', ['-version'], { stdio: 'ignore', timeout: 3000 })
        return 'ffmpeg'
      } catch {
        continue
      }
    }
    if (fs.existsSync(cand)) return cand
  }
  return 'ffmpeg'
}

function packErFrame(packetType, codecId, timestampMs, payload) {
  const hdr = Buffer.allocUnsafe(12)
  hdr[0] = ER_MAGIC_0
  hdr[1] = ER_MAGIC_1
  hdr[2] = packetType & 0xff
  hdr[3] = codecId & 0xff
  hdr.writeUInt32BE(timestampMs >>> 0, 4)
  hdr.writeUInt32BE(payload.length >>> 0, 8)
  return Buffer.concat([hdr, payload])
}

/**
 * Zero-delay FLV H.264 demuxer: parses complete FLV video tags as soon as the final byte
 * of each frame leaves libx264 (0ms framing wait even with sliced-threads=1), converts
 * AVCC length-prefixed NALUs to Annex-B, and emits ER-framed packets.
 */
class FlvToAnnexBParser {
  constructor(onPacket) {
    this.onPacket = onPacket
    this.buf = Buffer.alloc(0)
    this.headerSkipped = false
    this.nalLenSize = 4
    this.spsPpsAnnexB = null
    this.lastKeyframe = null
    this.startedAt = Date.now()
  }

  push(chunk) {
    if (!chunk || chunk.length === 0) return
    this.buf = this.buf.length > 0 ? Buffer.concat([this.buf, chunk]) : chunk

    if (!this.headerSkipped) {
      // FLV header (9 bytes) + PreviousTagSize0 (4 bytes)
      if (this.buf.length < 13) return
      const dataOffset = this.buf.readUInt32BE(5)
      const skip = dataOffset + 4
      if (this.buf.length < skip) return
      this.buf = this.buf.subarray(skip)
      this.headerSkipped = true
    }

    while (this.buf.length >= 11) {
      const tagType = this.buf[0]
      const dataSize = (this.buf[1] << 16) | (this.buf[2] << 8) | this.buf[3]
      const totalTagSize = 11 + dataSize + 4
      if (this.buf.length < totalTagSize) break

      const tsLower = (this.buf[4] << 16) | (this.buf[5] << 8) | this.buf[6]
      const tsUpper = this.buf[7]
      const timestampMs = (((tsUpper << 24) | tsLower) >>> 0) || ((Date.now() - this.startedAt) >>> 0)
      const body = this.buf.subarray(11, 11 + dataSize)
      this.buf = this.buf.subarray(totalTagSize)

      if (tagType === 9 && body.length >= 5) {
        this._handleVideoTag(body, timestampMs)
      }
    }

    // Prevent retaining a huge underlying ArrayBuffer slice when drained
    if (this.buf.length === 0) {
      this.buf = Buffer.alloc(0)
    } else if (this.buf.buffer.byteLength > 4 * 1024 * 1024 && this.buf.length < 256 * 1024) {
      this.buf = Buffer.from(this.buf)
    }
  }

  _handleVideoTag(body, timestampMs) {
    const frameType = (body[0] >> 4) & 0x0f
    const codecId = body[0] & 0x0f
    if (codecId !== 7) return // AVC / H.264 only
    const avcPacketType = body[1]

    if (avcPacketType === 0) {
      // AVCDecoderConfigurationRecord
      const rec = body.subarray(5)
      if (rec.length < 7) return
      this.nalLenSize = (rec[4] & 0x03) + 1
      let pos = 5
      const numSps = rec[pos++] & 0x1f
      const parts = []
      for (let i = 0; i < numSps && pos + 2 <= rec.length; i++) {
        const len = rec.readUInt16BE(pos)
        pos += 2
        if (pos + len > rec.length) break
        parts.push(START_CODE, Buffer.from(rec.subarray(pos, pos + len)))
        pos += len
      }
      if (pos < rec.length) {
        const numPps = rec[pos++]
        for (let i = 0; i < numPps && pos + 2 <= rec.length; i++) {
          const len = rec.readUInt16BE(pos)
          pos += 2
          if (pos + len > rec.length) break
          parts.push(START_CODE, Buffer.from(rec.subarray(pos, pos + len)))
          pos += len
        }
      }
      if (parts.length > 0) {
        this.spsPpsAnnexB = Buffer.concat(parts)
      }
      return
    }

    if (avcPacketType !== 1) return

    // AVC NALU access unit
    let pos = 5
    const nals = []
    let hasSps = false
    let hasIdr = false
    while (pos + this.nalLenSize <= body.length) {
      let nalLen = 0
      if (this.nalLenSize === 4) {
        nalLen = body.readUInt32BE(pos)
      } else if (this.nalLenSize === 2) {
        nalLen = body.readUInt16BE(pos)
      } else if (this.nalLenSize === 1) {
        nalLen = body[pos]
      } else {
        nalLen = (body[pos] << 16) | (body[pos + 1] << 8) | body[pos + 2]
      }
      pos += this.nalLenSize
      if (nalLen <= 0 || pos + nalLen > body.length) break
      const nal = body.subarray(pos, pos + nalLen)
      pos += nalLen
      const nalType = nal[0] & 0x1f
      // Drop SEI (6) & AUD (9) to keep packets clean for Android hardware MediaCodec
      if (nalType === 6 || nalType === 9) continue
      if (nalType === 7) hasSps = true
      if (nalType === 5) hasIdr = true
      nals.push(START_CODE, nal)
    }

    if (nals.length === 0) return

    const isKey = frameType === 1 || hasIdr
    if (isKey && !hasSps && this.spsPpsAnnexB) {
      nals.unshift(this.spsPpsAnnexB)
    }

    const payload = Buffer.concat(nals)
    if (isKey) {
      this.lastKeyframe = payload
    }
    this.onPacket(isKey ? PKT_KEYFRAME : PKT_DELTA, CODEC_H264, timestampMs, payload)
  }
}

/**
 * Simple JPEG SOI/EOI framer for ffmpeg image2pipe MJPEG fallback mode.
 */
class MjpegFramer {
  constructor(onPacket) {
    this.onPacket = onPacket
    this.buf = Buffer.alloc(0)
    this.startedAt = Date.now()
  }

  push(chunk) {
    if (!chunk || chunk.length === 0) return
    this.buf = this.buf.length > 0 ? Buffer.concat([this.buf, chunk]) : chunk
    while (true) {
      const soi = this.buf.indexOf(Buffer.from([0xff, 0xd8]))
      if (soi < 0) {
        this.buf = Buffer.alloc(0)
        return
      }
      if (soi > 0) this.buf = this.buf.subarray(soi)
      const eoi = this.buf.indexOf(Buffer.from([0xff, 0xd9]), 2)
      if (eoi < 0) return
      const frame = Buffer.from(this.buf.subarray(0, eoi + 2))
      this.buf = this.buf.subarray(eoi + 2)
      this.onPacket(PKT_JPEG, CODEC_JPEG, (Date.now() - this.startedAt) >>> 0, frame)
    }
  }
}

class WinSecondScreenManager {
  constructor(appRoot) {
    this.appRoot = appRoot
    this.vddExePath = path.join(appRoot, 'native', 'bin', 'polaris-win-vdd.exe')
    this.ffmpegPath = resolveFfmpegPath()
    this.vddProc = null
    this.vddQueue = []
    this.vddStdoutBuf = ''
    this.activeVirtualDisplay = null
    this.activeStreams = new Set()
  }

  isVddAvailable() {
    return process.platform === 'win32' && fs.existsSync(this.vddExePath)
  }

  ensureVddHelper() {
    if (this.vddProc && !this.vddProc.killed) return this.vddProc
    if (!this.isVddAvailable()) return null

    const proc = spawn(this.vddExePath, [], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    this.vddProc = proc
    this.vddStdoutBuf = ''

    proc.stdout.on('data', (chunk) => {
      this.vddStdoutBuf += chunk.toString('utf8')
      let nl
      while ((nl = this.vddStdoutBuf.indexOf('\n')) !== -1) {
        const line = this.vddStdoutBuf.slice(0, nl).trim()
        this.vddStdoutBuf = this.vddStdoutBuf.slice(nl + 1)
        if (!line) continue
        const pending = this.vddQueue.shift()
        if (pending) {
          clearTimeout(pending.timer)
          try {
            pending.resolve(JSON.parse(line))
          } catch {
            pending.resolve({ ok: false, error: 'invalid_vdd_json', raw: line })
          }
        }
      }
    })

    proc.on('exit', () => {
      if (this.vddProc === proc) {
        this.vddProc = null
        this.activeVirtualDisplay = null
      }
      while (this.vddQueue.length > 0) {
        const pending = this.vddQueue.shift()
        clearTimeout(pending.timer)
        pending.resolve({ ok: false, error: 'vdd_helper_exited' })
      }
    })

    return proc
  }

  sendVddCommand(payload, timeoutMs = 10000) {
    return new Promise((resolve) => {
      const proc = this.ensureVddHelper()
      if (!proc) {
        resolve({ ok: false, error: 'win_vdd_helper_missing' })
        return
      }
      const timer = setTimeout(() => {
        const idx = this.vddQueue.findIndex((p) => p.resolve === resolve)
        if (idx >= 0) this.vddQueue.splice(idx, 1)
        resolve({ ok: false, error: 'vdd_command_timeout' })
      }, timeoutMs)
      this.vddQueue.push({ resolve, timer })
      try {
        proc.stdin.write(JSON.stringify(payload) + '\n')
      } catch (err) {
        clearTimeout(timer)
        this.vddQueue.pop()
        resolve({ ok: false, error: String(err) })
      }
    })
  }

  async createVirtualDisplay(opts = {}) {
    const width = Math.max(640, Number(opts.width) || 1920)
    const height = Math.max(480, Number(opts.height) || 1080)
    const fps = Math.max(30, Math.min(120, Number(opts.refreshRate || opts.fps) || 60))
    const position = opts.position === 'left' ? 'left' : 'right'
    const res = await this.sendVddCommand({ cmd: 'add', width, height, fps, position }, 12000)
    if (res?.ok && res.displayId) {
      this.activeVirtualDisplay = res
    }
    return res
  }

  async switchVirtualDisplayMode(opts = {}) {
    const width = Math.max(640, Number(opts.width) || 1920)
    const height = Math.max(480, Number(opts.height) || 1080)
    const fps = Math.max(30, Math.min(120, Number(opts.refreshRate || opts.fps) || 60))
    const position = opts.position === 'left' ? 'left' : 'right'
    const res = await this.sendVddCommand({ cmd: 'resize', width, height, fps, position }, 10000)
    if (res?.ok && res.displayId) {
      this.activeVirtualDisplay = res
      for (const h of this.activeStreams) {
        try { h._refreshBounds?.() } catch {}
      }
    }
    return res
  }

  async removeVirtualDisplay() {
    this.activeVirtualDisplay = null
    if (!this.vddProc) return { ok: true, removed: true }
    return this.sendVddCommand({ cmd: 'remove' }, 5000)
  }

  async listVirtualDisplays() {
    if (!this.isVddAvailable()) return { ok: true, displays: [] }
    const res = await this.sendVddCommand({ cmd: 'list' }, 5000)
    return res?.ok ? res : { ok: true, displays: [] }
  }

  async resolveCaptureTarget(displayId) {
    const did = Number(displayId || 0)
    const listRes = await this.listVirtualDisplays()
    const displays = Array.isArray(listRes?.displays) ? listRes.displays : []
    if (did > 0) {
      const exact = displays.find((d) => Number(d.displayId) === did)
      if (exact) {
        this.activeVirtualDisplay = { ...(this.activeVirtualDisplay || {}), ...exact }
        return exact
      }
      const virt = displays.find((d) => d.isVirtual) || displays.find((d) => !d.isPrimary)
      if (virt) {
        this.activeVirtualDisplay = { ...(this.activeVirtualDisplay || {}), ...virt }
        return virt
      }
      if (this.activeVirtualDisplay && Number(this.activeVirtualDisplay.displayId) === did) {
        return this.activeVirtualDisplay
      }
    }
    const primary = displays.find((d) => d.isPrimary) || displays[0]
    return primary || { outputIdx: 0, adapterIdx: 0, x: 0, y: 0, width: 1920, height: 1080 }
  }

  /**
   * Spawns an ultra-low-latency Windows capture + libx264 zerolatency handle.
   * On Parsec VDD virtual displays, uses gdigrab (-draw_mouse 1) so the OS cursor is always
   * composited cleanly (Parsec IddCx hardware cursor is invisible to DXGI ddagrab), and
   * automatically tracks display repositioning (Left/Right/Top/Bottom) in Windows Display Settings.
   */
  spawnCaptureHandle(opts = {}) {
    const handle = new EventEmitter()
    handle.stdout = new PassThrough()
    handle.stderr = new PassThrough()
    handle.killed = false
    handle.exitCode = null
    handle.signalCode = null

    let currentFfmpeg = null
    let stopped = false
    let currentCfg = {
      displayId: Number(opts.displayId || 0),
      width: Math.max(320, Number(opts.width) || 1920),
      height: Math.max(240, Number(opts.height) || 1080),
      fps: Math.max(15, Math.min(120, Number(opts.fps) || 60)),
      bitrate: Math.max(1_000_000, Math.min(35_000_000, Number(opts.bitrate) || 12_000_000)),
      codec: String(opts.codec || 'h264').toLowerCase(),
      showsCursor: opts.showsCursor !== false,
      quality: Number(opts.quality || 0.8),
    }

    let activeParser = null
    let emittedFrames = 0
    let usedFallback = false
    let restartTimer = null
    let boundsPollTimer = null
    let lastBoundsKey = ''

    const stopChild = () => {
      if (currentFfmpeg) {
        const p = currentFfmpeg
        currentFfmpeg = null
        try { p.kill('SIGTERM') } catch {}
        setTimeout(() => {
          try { if (!p.killed) p.kill('SIGKILL') } catch {}
        }, 300)
      }
    }

    const startPipeline = async (modeOverride = null) => {
      if (stopped) return
      stopChild()
      emittedFrames = 0

      const target = await this.resolveCaptureTarget(currentCfg.displayId)
      if (stopped) return

      const srcW = Math.max(320, Number(target.width) || 1920)
      const srcH = Math.max(240, Number(target.height) || 1080)
      const outW = Math.min(srcW, currentCfg.width) & ~1
      const outH = Math.min(srcH, currentCfg.height) & ~1
      const needScale = outW !== srcW || outH !== srcH
      const fps = currentCfg.fps
      const outputIdx = Number(target.outputIdx || 0)
      const offX = Number(target.x || 0)
      const offY = Number(target.y || 0)
      const drawMouse = currentCfg.showsCursor ? 1 : 0
      const isJpeg = currentCfg.codec === 'jpeg'
      const isVirtualTarget = Boolean(target.isVirtual || currentCfg.displayId >= 1000)
      lastBoundsKey = `${offX},${offY},${srcW}x${srcH}`

      // Use gdigrab for Parsec VDD virtual displays when cursor visibility is requested
      // (Parsec IddCx hardware cursor is omitted by DXGI ddagrab, while gdigrab composites GetCursorInfo reliably)
      const useGdi = modeOverride ? modeOverride === 'gdi' : (isVirtualTarget && currentCfg.showsCursor)

      const args = [
        '-hide_banner',
        '-loglevel', 'warning',
        '-fflags', 'nobuffer',
        '-flags', 'low_delay',
      ]

      if (!useGdi) {
        const scaleExpr = needScale ? `,scale=${outW}:${outH}:flags=fast_bilinear` : ''
        args.push(
          '-init_hw_device', 'd3d11va',
          '-filter_complex',
          `ddagrab=output_idx=${outputIdx}:framerate=${fps}:draw_mouse=${drawMouse}:dup_frames=1,hwdownload,format=bgra${scaleExpr}${isJpeg ? '' : ',format=yuv420p'}`
        )
      } else {
        const vfParts = []
        if (needScale) vfParts.push(`scale=${outW}:${outH}:flags=fast_bilinear`)
        if (!isJpeg) vfParts.push('format=yuv420p')
        args.push(
          '-probesize', '32',
          '-analyzeduration', '0',
          '-f', 'gdigrab',
          '-framerate', String(fps),
          '-draw_mouse', String(drawMouse),
          '-offset_x', String(offX),
          '-offset_y', String(offY),
          '-video_size', `${srcW}x${srcH}`,
          '-i', 'desktop'
        )
        if (vfParts.length > 0) {
          args.push('-vf', vfParts.join(','))
        }
      }

      if (isJpeg) {
        const qscale = Math.max(2, Math.min(12, Math.round((1 - currentCfg.quality) * 20) + 2))
        args.push(
          '-c:v', 'mjpeg',
          '-q:v', String(qscale),
          '-flush_packets', '1',
          '-f', 'image2pipe',
          'pipe:1'
        )
      } else {
        const br = currentCfg.bitrate
        const gop = Math.max(30, fps)
        const minGop = Math.max(15, Math.floor(fps / 2))
        args.push(
          '-c:v', 'libx264',
          '-preset', 'ultrafast',
          '-tune', 'zerolatency',
          '-profile:v', 'main',
          '-level', '4.1',
          '-pix_fmt', 'yuv420p',
          '-b:v', String(br),
          '-maxrate', String(Math.round(br * 1.3)),
          '-bufsize', String(Math.max(500_000, Math.round(br / 4))),
          '-g', String(gop),
          '-keyint_min', String(minGop),
          '-sc_threshold', '0',
          '-x264-params', 'bframes=0:sliced-threads=1:rc-lookahead=0:sync-lookahead=0:threads=6:repeat-headers=1',
          '-flush_packets', '1',
          '-f', 'flv',
          'pipe:1'
        )
      }

      const emitPacket = (packetType, codecId, timestampMs, payload) => {
        if (stopped) return
        emittedFrames += 1
        handle.stdout.write(packErFrame(packetType, codecId, timestampMs, payload))
      }

      activeParser = isJpeg ? new MjpegFramer(emitPacket) : new FlvToAnnexBParser(emitPacket)

      const ff = spawn(this.ffmpegPath, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
      currentFfmpeg = ff

      ff.stdout.on('data', (chunk) => {
        if (currentFfmpeg !== ff || stopped) return
        activeParser.push(chunk)
      })

      ff.stderr.on('data', (chunk) => {
        if (currentFfmpeg !== ff || stopped) return
        handle.stderr.write(chunk)
      })

      ff.on('error', (err) => {
        if (currentFfmpeg !== ff || stopped) return
        handle.stderr.write(Buffer.from(`[WinSecondScreen] ffmpeg spawn error: ${err?.message || err}\n`))
        handle.exitCode = 1
        handle.emit('exit', 1, null)
        handle.emit('close', 1, null)
      })

      ff.on('exit', (code, signal) => {
        if (currentFfmpeg !== ff) return
        currentFfmpeg = null
        if (stopped) return
        // If primary capture backend failed immediately before producing any frame, auto-fallback to alternate
        if (!usedFallback && emittedFrames === 0) {
          usedFallback = true
          const nextMode = useGdi ? 'dda' : 'gdi'
          handle.stderr.write(Buffer.from(`[WinSecondScreen] ${useGdi ? 'gdigrab' : 'ddagrab'} failed with 0 frames, falling back to ${nextMode}\n`))
          void startPipeline(nextMode)
          return
        }
        // Auto-recover from desktop switch (e.g. UAC / display arrangement change) if it was already streaming
        if (emittedFrames > 0) {
          restartTimer = setTimeout(() => {
            if (!stopped) void startPipeline(null)
          }, 350)
          return
        }
        handle.killed = true
        handle.exitCode = code ?? 1
        handle.signalCode = signal ?? null
        handle.emit('exit', code, signal)
        handle.emit('close', code, signal)
      })
    }

    const checkBoundsChanged = async () => {
      if (stopped || !lastBoundsKey) return
      try {
        const target = await this.resolveCaptureTarget(currentCfg.displayId)
        if (stopped) return
        const nextKey = `${Number(target.x || 0)},${Number(target.y || 0)},${Math.max(320, Number(target.width) || 1920)}x${Math.max(240, Number(target.height) || 1080)}`
        if (nextKey !== lastBoundsKey) {
          usedFallback = false
          void startPipeline(null)
        }
      } catch {
        // ignore transient poll errors
      }
    }

    handle._refreshBounds = () => {
      void checkBoundsChanged()
    }

    boundsPollTimer = setInterval(() => {
      void checkBoundsChanged()
    }, 1500)

    handle.stdin = {
      write: (raw) => {
        if (stopped) return false
        const lines = String(raw || '').split('\n').filter(Boolean)
        for (const line of lines) {
          try {
            const msg = JSON.parse(line)
            if (msg.cmd === 'stop') {
              handle.kill()
            } else if (msg.cmd === 'keyframe') {
              if (activeParser && activeParser.lastKeyframe) {
                const ts = (Date.now() - activeParser.startedAt) >>> 0
                handle.stdout.write(packErFrame(PKT_KEYFRAME, CODEC_H264, ts, activeParser.lastKeyframe))
              }
            } else if (msg.cmd === 'reconfigure') {
              if (Number(msg.width) > 0) currentCfg.width = Number(msg.width)
              if (Number(msg.height) > 0) currentCfg.height = Number(msg.height)
              if (Number(msg.fps) > 0) currentCfg.fps = Number(msg.fps)
              if (Number(msg.bitrate) > 0) currentCfg.bitrate = Number(msg.bitrate)
              if (typeof msg.showsCursor === 'boolean') currentCfg.showsCursor = msg.showsCursor
              usedFallback = false
              void startPipeline(null)
            }
          } catch {
            // ignore malformed stdin control lines
          }
        }
        return true
      },
    }

    handle.kill = () => {
      if (stopped) return
      stopped = true
      handle.killed = true
      handle.exitCode = 0
      handle.signalCode = 'SIGTERM'
      if (restartTimer) {
        clearTimeout(restartTimer)
        restartTimer = null
      }
      if (boundsPollTimer) {
        clearInterval(boundsPollTimer)
        boundsPollTimer = null
      }
      stopChild()
      this.activeStreams.delete(handle)
      handle.stdout.end()
      handle.stderr.end()
      handle.emit('exit', 0, 'SIGTERM')
      handle.emit('close', 0, 'SIGTERM')
    }

    this.activeStreams.add(handle)
    void startPipeline(null)
    return handle
  }

  async dispose() {
    for (const h of Array.from(this.activeStreams)) {
      try { h.kill() } catch {}
    }
    this.activeStreams.clear()
    await this.removeVirtualDisplay().catch(() => {})
    if (this.vddProc && !this.vddProc.killed) {
      try { this.vddProc.stdin.end() } catch {}
      setTimeout(() => {
        try { if (this.vddProc && !this.vddProc.killed) this.vddProc.kill() } catch {}
      }, 400)
    }
  }
}

module.exports = {
  WinSecondScreenManager,
  FlvToAnnexBParser,
  packErFrame,
}
