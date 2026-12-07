import { useCallback, useEffect, useRef } from 'react'
import type React from 'react'
import { DEFAULT_LOCAL_HTTP_URL, DEFAULT_LOCAL_SIGNALING_URL, getDefaultStunIceServers } from '../../shared/endpoints.mjs'
import {
  SECOND_SCREEN_STATES,
  createSecondScreenStateMachine,
  type SecondScreenFsmState,
} from '../../shared/stateMachines.mjs'
import { createSecondScreenSession, deleteSecondScreenSession } from '../services/apiClient'
import { SignalingClient } from '../services/signalingClient'
import { AppSettings, SecondScreenScaleMode, SecondScreenState, ToastItem } from '../types/remote'

export function computeVirtualDisplaySpec(
  screen: {
    cssWidth?: number
    cssHeight?: number
    physWidth?: number
    physHeight?: number
    dpr?: number
    scaleMode?: SecondScreenScaleMode
  },
  hiDPI: boolean,
  scaleModeOverride?: SecondScreenScaleMode
): { width: number; height: number; orientation: 'landscape' | 'portrait'; scaleMode: SecondScreenScaleMode } {
  const cssW = Math.max(320, Number(screen.cssWidth || 0) || 1280)
  const cssH = Math.max(320, Number(screen.cssHeight || 0) || 720)
  const dpr = Math.max(1, Number(screen.dpr || 1))
  const physW = Math.max(320, Number(screen.physWidth || 0) || Math.round(cssW * dpr))
  const physH = Math.max(320, Number(screen.physHeight || 0) || Math.round(cssH * dpr))
  const isLandscape = physW >= physH
  const orientation: 'landscape' | 'portrait' = isLandscape ? 'landscape' : 'portrait'
  const cssShort = Math.min(cssW, cssH)
  const isPhone = cssShort < 520
  const mode: SecondScreenScaleMode = scaleModeOverride || screen.scaleMode || (isPhone ? 'large' : 'balanced')
  const longPhys = Math.max(physW, physH)
  const shortPhys = Math.max(1, Math.min(physW, physH))
  const aspect = longPhys / shortPhys
  const isStandard16x9 = !isPhone && Math.abs(aspect - 16 / 9) < 0.09

  if (isStandard16x9) {
    let stdLong: number
    let stdShort: number
    if (hiDPI) {
      if (longPhys >= 3600) {
        // 4K 面板 (3840×2160) 对齐 macOS 原生显示器缩放阶梯：
        // 较大文字: 1280×720@2x (2560×1440) | 默认: 1920×1080@2x (3840×2160 点对点) | 更多空间: 2560×1440@2x (5120×2880 超采样至 4K)
        if (mode === 'large') {
          stdLong = 1280
          stdShort = 720
        } else if (mode === 'compact') {
          stdLong = 2560
          stdShort = 1440
        } else {
          stdLong = 1920
          stdShort = 1080
        }
      } else if (longPhys >= 2400) {
        if (mode === 'large') {
          stdLong = 1280
          stdShort = 720
        } else if (mode === 'compact') {
          stdLong = 2560
          stdShort = 1440
        } else {
          stdLong = 1920
          stdShort = 1080
        }
      } else {
        stdLong = mode === 'large' ? 1280 : 1920
        stdShort = mode === 'large' ? 720 : 1080
      }
    } else {
      if (longPhys >= 3600) {
        // 4K 面板非 HiDPI: 大字 1080P，标准 2K 1440P，超广原生 1:1 4K 3840×2160
        if (mode === 'large') {
          stdLong = 1920
          stdShort = 1080
        } else if (mode === 'balanced') {
          stdLong = 2560
          stdShort = 1440
        } else {
          stdLong = 3840
          stdShort = 2160
        }
      } else if (longPhys >= 2400) {
        if (mode === 'large') {
          stdLong = 1920
          stdShort = 1080
        } else {
          stdLong = 2560
          stdShort = 1440
        }
      } else {
        if (mode === 'large') {
          stdLong = 1280
          stdShort = 720
        } else {
          stdLong = 1920
          stdShort = 1080
        }
      }
    }
    return {
      width: isLandscape ? stdLong : stdShort,
      height: isLandscape ? stdShort : stdLong,
      orientation,
      scaleMode: mode,
    }
  }

  let shortLogical: number
  if (hiDPI) {
    if (isPhone) {
      shortLogical = mode === 'large' ? 540 : mode === 'balanced' ? 720 : 960
    } else {
      const baseCss = cssShort
      const mult = mode === 'large' ? 0.85 : mode === 'compact' ? 1.15 : 1.0
      shortLogical = Math.max(540, Math.round(baseCss * mult))
    }
    let longLogical = Math.round(shortLogical * aspect)
    const maxLogicalLong = Math.min(1920, Math.max(1280, Math.round(longPhys / 2)))
    if (longLogical > maxLogicalLong) {
      longLogical = maxLogicalLong
      shortLogical = Math.max(540, Math.round(longLogical / aspect))
    }
    const rawW = isLandscape ? longLogical : shortLogical
    const rawH = isLandscape ? shortLogical : longLogical
    return {
      width: Math.min(1920, Math.max(540, rawW & ~1)),
      height: Math.min(1920, Math.max(540, rawH & ~1)),
      orientation,
      scaleMode: mode,
    }
  } else {
    const baseShort = isPhone
      ? (mode === 'large' ? 600 : mode === 'balanced' ? 760 : 960)
      : Math.max(720, Math.round(cssShort * (mode === 'large' ? 0.85 : mode === 'compact' ? 1.25 : 1.0)))
    let longPx = Math.round(baseShort * aspect)
    let shortPx = baseShort
    const maxLong = Math.min(3840, Math.max(1920, longPhys))
    if (longPx > maxLong) {
      longPx = maxLong
      shortPx = Math.max(480, Math.round(longPx / aspect))
    }
    const rawW = isLandscape ? longPx : shortPx
    const rawH = isLandscape ? shortPx : longPx
    return {
      width: Math.min(3840, Math.max(480, rawW & ~1)),
      height: Math.min(3840, Math.max(480, rawH & ~1)),
      orientation,
      scaleMode: mode,
    }
  }
}

export function computeTargetOrientationModes(
  screen: {
    cssWidth?: number
    cssHeight?: number
    physWidth?: number
    physHeight?: number
    screenWidth?: number
    screenHeight?: number
    dpr?: number
  },
  orientation: 'landscape' | 'portrait',
  hiDPI: boolean
): Array<{ width: number; height: number }> {
  const rawW = Number(screen.cssWidth || 0)
  const rawH = Number(screen.cssHeight || 0)
  const rawPW = Number(screen.physWidth || 0)
  const rawPH = Number(screen.physHeight || 0)
  const longCss = Math.max(rawW, rawH)
  const shortCss = Math.min(rawW, rawH)
  const longPhys = Math.max(rawPW, rawPH)
  const shortPhys = Math.min(rawPW, rawPH)
  const orientedScreen = {
    cssWidth: orientation === 'landscape' ? longCss : shortCss,
    cssHeight: orientation === 'landscape' ? shortCss : longCss,
    physWidth: orientation === 'landscape' ? longPhys : shortPhys,
    physHeight: orientation === 'landscape' ? shortPhys : longPhys,
    dpr: screen.dpr,
    orientation,
  }
  const seen = new Set<string>()
  const out: Array<{ width: number; height: number }> = []
  for (const m of ['large', 'balanced', 'compact'] as const) {
    const sp = computeVirtualDisplaySpec(orientedScreen, hiDPI, m)
    const key = `${sp.width}x${sp.height}`
    if (!seen.has(key)) {
      seen.add(key)
      out.push({ width: sp.width, height: sp.height })
    }
  }
  return out
}

export function computeScaleModesForOrientation(
  screen: {
    cssWidth?: number
    cssHeight?: number
    physWidth?: number
    physHeight?: number
    screenWidth?: number
    screenHeight?: number
    dpr?: number
  },
  hiDPI: boolean
): Array<{ width: number; height: number }> {
  const variants: Array<{
    cssWidth?: number
    cssHeight?: number
    physWidth?: number
    physHeight?: number
    dpr?: number
  }> = [
    screen,
    {
      cssWidth: screen.cssHeight,
      cssHeight: screen.cssWidth,
      physWidth: screen.physHeight,
      physHeight: screen.physWidth,
      dpr: screen.dpr,
    },
  ]
  if (Number(screen.screenWidth) > 0 && Number(screen.screenHeight) > 0) {
    const dpr = Number(screen.dpr || 2)
    variants.push(
      {
        cssWidth: screen.screenWidth,
        cssHeight: screen.screenHeight,
        physWidth: Math.round(Number(screen.screenWidth) * dpr),
        physHeight: Math.round(Number(screen.screenHeight) * dpr),
        dpr,
      },
      {
        cssWidth: screen.screenHeight,
        cssHeight: screen.screenWidth,
        physWidth: Math.round(Number(screen.screenHeight) * dpr),
        physHeight: Math.round(Number(screen.screenWidth) * dpr),
        dpr,
      }
    )
  }
  const seen = new Set<string>()
  const out: Array<{ width: number; height: number }> = []
  for (const v of variants) {
    for (const m of ['large', 'balanced', 'compact'] as const) {
      const sp = computeVirtualDisplaySpec(v, hiDPI, m)
      const key = `${sp.width}x${sp.height}`
      if (!seen.has(key)) {
        seen.add(key)
        out.push({ width: sp.width, height: sp.height })
      }
    }
  }
  return out
}

export interface SecondScreenControllerDeps {
  clientId: string
  signalingToken?: string
  accountToken?: string
  signalingRef: React.MutableRefObject<SignalingClient | null>
  /** This device's own LAN hub (hosts the second screen + approval pairing), or null when unavailable. */
  getLanSecondScreenTransport?: () => { port: number; client: SignalingClient } | null
  /** Set by this hook: resolves the client the active second-screen session is bound to. */
  secondScreenClientRef?: React.MutableRefObject<(() => SignalingClient | null) | null>
  settingsRef: React.MutableRefObject<AppSettings>
  preferredStunUrlsRef: React.MutableRefObject<string[]>
  secondScreenRef: React.MutableRefObject<SecondScreenState>
  setSecondScreen: React.Dispatch<React.SetStateAction<SecondScreenState>>
  secondScreenFallbackRef: React.MutableRefObject<{
    stream: MediaStream | null
    timer: number | null
    watchdogTimer: number | null
    video: HTMLVideoElement | null
    pumpNow?: () => void
  } | null>
  secondScreenWatchdogRef: React.MutableRefObject<number | null>
  secondScreenFramesRef: React.MutableRefObject<number>
  secondScreenReconfigBusyRef: React.MutableRefObject<boolean>
  secondScreenPendingScreenRef: React.MutableRefObject<Record<string, any> | null>
  secondScreenRtcPeersRef: React.MutableRefObject<
    Map<string, { pc: RTCPeerConnection; dc: RTCDataChannel | null; sender: RTCRtpSender | null }>
  >
  secondScreenRtcStreamRef: React.MutableRefObject<{ displayId: number; stream: MediaStream } | null>
  secondScreenRtcSignalRef: React.MutableRefObject<
    ((token: string, receiverId: string, signal: any) => Promise<void>) | null
  >
  stopSecondScreenRtcPeersRef: React.MutableRefObject<((targetReceiverId?: string) => void) | null>
  reconfigureSecondScreenRef: React.MutableRefObject<
    ((
      w: number,
      h: number,
      orientation: 'landscape' | 'portrait',
      scaleMode?: SecondScreenScaleMode,
      receiverScr?: Record<string, any>
    ) => Promise<void>) | null
  >
  startSecondScreenFallbackRef: React.MutableRefObject<
    ((token: string, virtualDisplayId: number, width: number, height: number, fps: number) => Promise<void>) | null
  >
  setAccessibilityTrusted: React.Dispatch<React.SetStateAction<boolean | null>>
  pushToast: (type: ToastItem['type'], message: string) => void
}

/**
 * Encapsulates Wireless Second Screen virtual display provisioning, WebRTC/native capture, and scaling.
 */
export function useSecondScreenController(deps: SecondScreenControllerDeps) {
  const {
    clientId,
    signalingToken,
    accountToken,
    signalingRef,
    getLanSecondScreenTransport,
    secondScreenClientRef,
    settingsRef,
    preferredStunUrlsRef,
    secondScreenRef,
    setSecondScreen,
    secondScreenFallbackRef,
    secondScreenWatchdogRef,
    secondScreenFramesRef,
    secondScreenReconfigBusyRef,
    secondScreenPendingScreenRef,
    secondScreenRtcPeersRef,
    secondScreenRtcStreamRef,
    secondScreenRtcSignalRef,
    stopSecondScreenRtcPeersRef,
    reconfigureSecondScreenRef,
    startSecondScreenFallbackRef,
    setAccessibilityTrusted,
    pushToast,
  } = deps

  const secondScreenFsmRef = useRef(createSecondScreenStateMachine())
  /**
   * Transport the current session lives on. 'lan' = this device's own LocalLanHost (receivers connect to it directly,
   * sessions are created over IPC); 'signaling' = the main signaling server (HTTP API + main socket).
   */
  const ssTransportRef = useRef<{ mode: 'lan' | 'signaling'; port: number; hostKey: string; httpBase: string } | null>(null)
  const getLanTransportRef = useRef(getLanSecondScreenTransport)
  getLanTransportRef.current = getLanSecondScreenTransport
  const ssClient = (): SignalingClient | null => {
    const t = ssTransportRef.current
    if (t?.mode === 'lan') return getLanTransportRef.current?.()?.client || null
    return signalingRef.current
  }
  const ssSend = (payload: Record<string, any>) => {
    ssClient()?.send(payload)
  }
  if (secondScreenClientRef) secondScreenClientRef.current = ssClient

  /** Deletes a session on whichever transport created it. */
  const deleteSessionOnTransport = async (
    t: { mode: 'lan' | 'signaling'; httpBase: string } | null,
    token: string
  ) => {
    if (!token) return
    if (t?.mode === 'lan') {
      await window.easyRemoteNative?.lanSecondScreenSession?.({ action: 'delete', token }).catch(() => null)
      return
    }
    const base = t?.httpBase || signalingRef.current?.getHttpBaseUrl() || DEFAULT_LOCAL_HTTP_URL
    await deleteSecondScreenSession({ baseUrl: base, signalingToken, accountToken }, token).catch(() => null)
  }

  const transitionSecondScreen = useCallback(
    (next: SecondScreenFsmState, meta?: Record<string, unknown>) => {
      const fsm = secondScreenFsmRef.current
      if (fsm.getState() === next) return true
      return fsm.transition(next, meta).ok
    },
    []
  )

  const stopSecondScreenFallback = useCallback(() => {
    if (secondScreenWatchdogRef.current !== null) {
      window.clearTimeout(secondScreenWatchdogRef.current)
      secondScreenWatchdogRef.current = null
    }
    const fb = secondScreenFallbackRef.current
    if (!fb) return
    if (fb.timer !== null) window.clearInterval(fb.timer)
    if (fb.watchdogTimer !== null) window.clearTimeout(fb.watchdogTimer)
    fb.stream?.getTracks().forEach((t) => t.stop())
    if (fb.video) {
      fb.video.srcObject = null
      fb.video.remove()
    }
    secondScreenFallbackRef.current = null
  }, [secondScreenFallbackRef, secondScreenWatchdogRef])

  const startSecondScreenElectronFallback = useCallback(
    async (token: string, virtualDisplayId: number, width: number, height: number, fps: number) => {
      stopSecondScreenFallback()
      const bridge = window.easyRemoteNative
      if (!bridge?.getCaptureSourceId && !bridge?.captureDisplayFrame) {
        const msg = '当前运行在浏览器模式，不支持 macOS 虚拟副屏采集'
        setSecondScreen((p) => ({ ...p, lastError: msg }))
        ssSend({ type: 'second_screen:error', token, message: msg })
        pushToast('error', msg)
        return
      }

      const emitError = (msg: string) => {
        setSecondScreen((p) => (p.token === token ? { ...p, lastError: msg } : p))
        ssSend({ type: 'second_screen:error', token, message: msg })
        pushToast('error', msg)
      }

      const startThumbnailLoop = async (reason?: string) => {
        if (!bridge?.captureDisplayFrame) {
          emitError(`屏幕采集失败（请在系统设置-隐私与安全性-屏幕录制中授权 Electron）：${reason || '无可用截帧接口'}`)
          return
        }
        stopSecondScreenFallback()
        let firstBusy = false
        let consecutiveFail = 0
        const pumpThumb = async () => {
          if (firstBusy || !secondScreenRef.current.active || secondScreenRef.current.token !== token) return
          firstBusy = true
          try {
            const snap = await bridge.captureDisplayFrame?.({
              targetDisplayId: virtualDisplayId,
              maxEdge: 2200,
              quality: 80,
            })
            if (snap?.ok && snap.dataUrl) {
              consecutiveFail = 0
              secondScreenFramesRef.current += 1
              const cnt = secondScreenFramesRef.current
              if (cnt === 1 || cnt % 12 === 0) {
                setSecondScreen((p) =>
                  p.active && p.token === token
                    ? { ...p, framesSent: cnt, captureEngine: 'electron-fallback', lastError: undefined }
                    : p
                )
              }
              ssSend({
                type: 'second_screen:frame',
                token,
                packetType: 3,
                codecId: 3,
                timestampMs: Date.now(),
                dataUrl: snap.dataUrl,
              })
            } else {
              consecutiveFail += 1
              if (consecutiveFail === 2 || consecutiveFail === 8) {
                emitError(
                  snap?.error ||
                    reason ||
                    'macOS 未授予 Electron 屏幕录制权限，请在系统设置 -> 隐私与安全性 -> 屏幕录制中开启并重启应用'
                )
              }
            }
          } finally {
            firstBusy = false
          }
        }
        const timer = window.setInterval(() => {
          void pumpThumb()
        }, 85)
        secondScreenFallbackRef.current = {
          stream: null,
          timer,
          watchdogTimer: null,
          video: null,
          pumpNow: () => {
            void pumpThumb()
          },
        }
        setSecondScreen((p) =>
          p.token === token ? { ...p, captureEngine: 'electron-fallback', lastError: undefined } : p
        )
        transitionSecondScreen(SECOND_SCREEN_STATES.STREAMING_FALLBACK, { mode: 'thumbnail' })
        void pumpThumb()
      }

      try {
        if (!bridge?.getCaptureSourceId) {
          await startThumbnailLoop()
          return
        }
        const src = await bridge.getCaptureSourceId(virtualDisplayId)
        if (!src?.ok || !src.sourceId) {
          await startThumbnailLoop(src?.error)
          return
        }
        const capBaseW = secondScreenRef.current.pixelWidth || width
        const capBaseH = secondScreenRef.current.pixelHeight || height
        const maxEdge = Math.max(capBaseW, capBaseH)
        const scale = maxEdge > 2200 ? 2200 / maxEdge : 1
        const capW = Math.max(2, Math.round(capBaseW * scale))
        const capH = Math.max(2, Math.round(capBaseH * scale))
        const targetFps = Math.min(20, Math.max(10, fps || 20))

        const stream = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: {
            mandatory: {
              chromeMediaSource: 'desktop',
              chromeMediaSourceId: src.sourceId,
              maxWidth: capW,
              maxHeight: capH,
              maxFrameRate: targetFps,
            },
          } as any,
        })

        const video = document.createElement('video')
        video.muted = true
        video.playsInline = true
        video.style.cssText =
          'position:fixed;left:-9999px;top:-9999px;width:2px;height:2px;opacity:0;pointer-events:none;'
        document.body.appendChild(video)
        video.srcObject = stream
        await video.play().catch(() => {})

        const canvas = document.createElement('canvas')
        canvas.width = capW
        canvas.height = capH
        const ctx = canvas.getContext('2d')

        const pumpFrame = () => {
          if (!ctx || !secondScreenRef.current.active || secondScreenRef.current.token !== token) return
          const vw = video.videoWidth || capW
          const vh = video.videoHeight || capH
          if (vw <= 0 || vh <= 0 || video.readyState < 2) return
          if (canvas.width !== vw || canvas.height !== vh) {
            canvas.width = vw
            canvas.height = vh
          }
          ctx.drawImage(video, 0, 0, canvas.width, canvas.height)
          const dataUrl = canvas.toDataURL('image/jpeg', 0.72)
          secondScreenFramesRef.current += 1
          const cnt = secondScreenFramesRef.current
          if (cnt === 1 || cnt % 15 === 0) {
            setSecondScreen((p) =>
              p.active && p.token === token
                ? { ...p, framesSent: cnt, captureEngine: 'electron-fallback', lastError: undefined }
                : p
            )
          }
          ssSend({
            type: 'second_screen:frame',
            token,
            packetType: 3,
            codecId: 3,
            timestampMs: Date.now(),
            dataUrl,
          })
        }

        const framesBefore = secondScreenFramesRef.current
        const watchdogTimer = window.setTimeout(() => {
          if (
            secondScreenRef.current.active &&
            secondScreenRef.current.token === token &&
            secondScreenFramesRef.current === framesBefore
          ) {
            void startThumbnailLoop('getUserMedia 桌面流未产出画面，已切换截帧通道')
          }
        }, 1800)

        const timer = window.setInterval(pumpFrame, Math.round(1000 / targetFps))
        secondScreenFallbackRef.current = {
          stream,
          timer,
          watchdogTimer,
          video,
          pumpNow: pumpFrame,
        }
        setTimeout(pumpFrame, 120)
        setSecondScreen((p) => ({
          ...p,
          captureEngine: 'electron-fallback',
          lastError: undefined,
        }))
        transitionSecondScreen(SECOND_SCREEN_STATES.STREAMING_FALLBACK, { mode: 'desktopCapture' })
        pushToast('info', '已切换 Electron 屏幕采集通道为无线副屏推流')
      } catch (err: any) {
        await startThumbnailLoop(err?.message || 'getUserMedia 失败')
      }
    },
    [pushToast, secondScreenFallbackRef, secondScreenFramesRef, secondScreenRef, setSecondScreen, signalingRef, stopSecondScreenFallback]
  )

  useEffect(() => {
    startSecondScreenFallbackRef.current = startSecondScreenElectronFallback
  }, [startSecondScreenElectronFallback, startSecondScreenFallbackRef])

  const stopSecondScreenRtcPeers = useCallback(
    (targetReceiverId?: string) => {
      const map = secondScreenRtcPeersRef.current
      if (targetReceiverId) {
        const entry = map.get(targetReceiverId)
        if (entry) {
          try {
            entry.dc?.close()
          } catch {}
          try {
            entry.pc.close()
          } catch {}
          map.delete(targetReceiverId)
        }
      } else {
        for (const entry of map.values()) {
          try {
            entry.dc?.close()
          } catch {}
          try {
            entry.pc.close()
          } catch {}
        }
        map.clear()
      }
      if (map.size === 0 && secondScreenRtcStreamRef.current) {
        secondScreenRtcStreamRef.current.stream.getTracks().forEach((t) => {
          try {
            t.stop()
          } catch {}
        })
        secondScreenRtcStreamRef.current = null
      }
    },
    [secondScreenRtcPeersRef, secondScreenRtcStreamRef]
  )

  useEffect(() => {
    stopSecondScreenRtcPeersRef.current = stopSecondScreenRtcPeers
  }, [stopSecondScreenRtcPeers, stopSecondScreenRtcPeersRef])

  const acquireSecondScreenRtcStream = useCallback(
    async (displayId: number, pixW: number, pixH: number, fps: number): Promise<MediaStream | null> => {
      const existing = secondScreenRtcStreamRef.current
      if (
        existing &&
        existing.displayId === displayId &&
        existing.stream.getVideoTracks()[0]?.readyState === 'live'
      ) {
        return existing.stream
      }
      if (existing) {
        existing.stream.getTracks().forEach((t) => {
          try {
            t.stop()
          } catch {}
        })
        secondScreenRtcStreamRef.current = null
      }
      if (!window.easyRemoteNative?.getCaptureSourceId) return null
      const src = await window.easyRemoteNative.getCaptureSourceId(displayId).catch(() => null)
      if (!src?.ok || !src.sourceId) return null
      void pixW
      void pixH
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: {
            mandatory: {
              chromeMediaSource: 'desktop',
              chromeMediaSourceId: src.sourceId,
              maxWidth: 2560,
              maxHeight: 2560,
              maxFrameRate: Math.min(60, Math.max(30, fps || 60)),
            },
          } as any,
        })
        const vTrack = stream.getVideoTracks()[0]
        if (vTrack && 'contentHint' in vTrack) {
          vTrack.contentHint = 'motion'
        }
        secondScreenRtcStreamRef.current = { displayId, stream }
        return stream
      } catch {
        return null
      }
    },
    [secondScreenRtcStreamRef]
  )

  const handleSecondScreenRtcSignal = useCallback(
    async (token: string, receiverId: string, signal: any) => {
      const ss = secondScreenRef.current
      if (!ss.active || ss.token !== token || !signal) return
      const key = receiverId || 'default'

      if (signal.kind === 'request') {
        stopSecondScreenRtcPeers(key)
        const did = Number(ss.virtualDisplayId || 0)
        const stream = await acquireSecondScreenRtcStream(
          did,
          ss.pixelWidth || (ss.width || 1280) * 2,
          ss.pixelHeight || (ss.height || 720) * 2,
          ss.frameRate || 60
        )
        const videoTrack = stream?.getVideoTracks()[0]
        if (!stream || !videoTrack) return

        const sigHost = (() => {
          try {
            return new URL(settingsRef.current.signalingUrl || DEFAULT_LOCAL_SIGNALING_URL).hostname
          } catch {
            return '127.0.0.1'
          }
        })()
        const isLanSig =
          ssTransportRef.current?.mode === 'lan' ||
          sigHost === 'localhost' ||
          sigHost === '127.0.0.1' ||
          sigHost.startsWith('192.168.') ||
          sigHost.startsWith('10.') ||
          /^172\.(1[6-9]|2\d|3[01])\./.test(sigHost)
        const pc = new RTCPeerConnection({
          iceServers: isLanSig
            ? []
            : preferredStunUrlsRef.current.length > 0
              ? preferredStunUrlsRef.current.map((urls) => ({ urls }))
              : getDefaultStunIceServers(4),
        })
        const sender = pc.addTrack(videoTrack, stream)
        try {
          const caps = RTCRtpSender.getCapabilities?.('video')?.codecs || []
          const h264 = caps.filter((c) => c.mimeType.toLowerCase() === 'video/h264')
          if (h264.length > 0) {
            const rest = caps.filter((c) => c.mimeType.toLowerCase() !== 'video/h264')
            const transceiver = pc.getTransceivers().find((t) => t.sender === sender)
            transceiver?.setCodecPreferences?.([...h264, ...rest])
          }
        } catch {}

        try {
          const params = sender.getParameters()
          if (!params.encodings || params.encodings.length === 0) params.encodings = [{}]
          params.encodings[0].maxBitrate = 12_000_000
          params.encodings[0].maxFramerate = 60
          ;(params.encodings[0] as any).priority = 'high'
          ;(params as any).degradationPreference = 'maintain-framerate'
          await sender.setParameters(params)
        } catch {}

        const dc = pc.createDataChannel('input', { ordered: true })
        dc.onmessage = (ev) => {
          try {
            const payload = JSON.parse(String(ev.data || '{}'))
            if (payload && typeof payload === 'object' && window.easyRemoteNative) {
              void window.easyRemoteNative
                .injectInput({
                  ...payload,
                  displayId: secondScreenRef.current.virtualDisplayId || 0,
                })
                .then((res) => {
                  if (res && res.trusted === false) {
                    setAccessibilityTrusted(false)
                  }
                })
                .catch(() => {})
            }
          } catch {}
        }

        pc.onicecandidate = (ev) => {
          if (ev.candidate) {
            ssSend({
              type: 'second_screen:rtc',
              token,
              receiverId: key,
              signal: { kind: 'ice', candidate: ev.candidate },
            })
          }
        }
        pc.oniceconnectionstatechange = () => {
          if (pc.iceConnectionState === 'failed' || pc.iceConnectionState === 'closed') {
            stopSecondScreenRtcPeers(key)
          }
        }

        secondScreenRtcPeersRef.current.set(key, { pc, dc, sender })
        const offer = await pc.createOffer()
        await pc.setLocalDescription(offer)
        ssSend({
          type: 'second_screen:rtc',
          token,
          receiverId: key,
          signal: { kind: 'offer', sdp: pc.localDescription },
        })
        transitionSecondScreen(SECOND_SCREEN_STATES.STREAMING_RTC, { receiverId: key })
        return
      }

      const entry = secondScreenRtcPeersRef.current.get(key)
      if (!entry) return
      if (signal.kind === 'answer' && signal.sdp) {
        await entry.pc.setRemoteDescription(new RTCSessionDescription(signal.sdp)).catch(() => {})
      } else if (signal.kind === 'ice' && signal.candidate) {
        await entry.pc.addIceCandidate(new RTCIceCandidate(signal.candidate)).catch(() => {})
      }
    },
    [
      acquireSecondScreenRtcStream,
      preferredStunUrlsRef,
      secondScreenRef,
      secondScreenRtcPeersRef,
      setAccessibilityTrusted,
      settingsRef,
      signalingRef,
      stopSecondScreenRtcPeers,
    ]
  )

  useEffect(() => {
    secondScreenRtcSignalRef.current = handleSecondScreenRtcSignal
  }, [handleSecondScreenRtcSignal, secondScreenRtcSignalRef])

  const startSecondScreenCapturePipeline = useCallback(
    async (
      token: string,
      virtualDisplayId: number,
      w: number,
      h: number,
      fps: 60 | 120,
      codec: 'jpeg' | 'h264',
      pixelW?: number,
      pixelH?: number
    ) => {
      stopSecondScreenFallback()
      secondScreenFramesRef.current = 0
      setSecondScreen((p) => (p.token === token ? { ...p, framesSent: 0 } : p))

      const hiDPI = secondScreenRef.current.hiDPI !== false
      let capW = Math.max(w, pixelW || (hiDPI ? w * 2 : w))
      let capH = Math.max(h, pixelH || (hiDPI ? h * 2 : h))
      const capMax = Math.max(capW, capH)
      if (capMax > 3840) {
        const sc = 3840 / capMax
        capW = Math.max(2, Math.round(capW * sc) & ~1)
        capH = Math.max(2, Math.round(capH * sc) & ~1)
      }
      const targetBitrate =
        capMax >= 3200 ? 32_000_000 : capMax >= 2400 ? 20_000_000 : capMax >= 1800 ? 12_000_000 : 8_000_000

      const transport = ssTransportRef.current
      const keyQ = transport?.hostKey ? `&ssKey=${encodeURIComponent(transport.hostKey)}` : ''
      let directWsUrl: string
      if (transport?.mode === 'lan') {
        // Own LAN hub: loopback host stream authenticated by the per-session hostKey only.
        directWsUrl = `ws://127.0.0.1:${transport.port}/second-screen-host-ws?ssToken=${encodeURIComponent(token)}${keyQ}`
      } else {
        const httpBase = transport?.httpBase || signalingRef.current?.getHttpBaseUrl() || DEFAULT_LOCAL_HTTP_URL
        const wsBase = httpBase.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:')
        const tokAuth = signalingToken ? `&token=${encodeURIComponent(signalingToken)}` : ''
        const accAuth = accountToken ? `&accountToken=${encodeURIComponent(accountToken)}` : ''
        directWsUrl = `${wsBase}/second-screen-host-ws?ssToken=${encodeURIComponent(token)}${keyQ}${tokAuth}${accAuth}`
      }

      if (window.easyRemoteNative?.startNativeMediaStream) {
        const startRes = await window.easyRemoteNative.startNativeMediaStream({
          streamId: `ss_${token}`,
          displayId: virtualDisplayId,
          width: capW,
          height: capH,
          fps: codec === 'jpeg' ? Math.min(60, fps) : fps,
          bitrate: targetBitrate,
          codec,
          showsCursor: true,
          captureAudio: false,
          quality: 0.8,
          directWsUrl,
          directToken: token,
        })
        if (!startRes?.ok) {
          await startSecondScreenElectronFallback(token, virtualDisplayId, capW, capH, fps)
          return
        }
        transitionSecondScreen(SECOND_SCREEN_STATES.STREAMING_NATIVE, { virtualDisplayId, codec })
        secondScreenWatchdogRef.current = window.setTimeout(() => {
          if (
            secondScreenRef.current.active &&
            secondScreenRef.current.token === token &&
            secondScreenRef.current.virtualDisplayId === virtualDisplayId &&
            secondScreenFramesRef.current === 0
          ) {
            console.warn('[SecondScreen] native stream produced 0 frames within 4500ms, switching to fallback')
            window.easyRemoteNative?.stopNativeMediaStream?.(`ss_${token}`).catch(() => {})
            void startSecondScreenElectronFallback(token, virtualDisplayId, capW, capH, fps)
          }
        }, 4500)
      } else {
        await startSecondScreenElectronFallback(token, virtualDisplayId, capW, capH, fps)
      }
    },
    [
      secondScreenFramesRef,
      secondScreenRef,
      secondScreenWatchdogRef,
      setSecondScreen,
      signalingRef,
      signalingToken,
      accountToken,
      startSecondScreenElectronFallback,
      stopSecondScreenFallback,
    ]
  )

  const reconfigureWirelessSecondScreenDisplay = useCallback(
    async (
      targetW: number,
      targetH: number,
      orientation: 'landscape' | 'portrait',
      scaleMode?: SecondScreenScaleMode,
      receiverScr?: Record<string, any>
    ) => {
      const ss = secondScreenRef.current
      if (!ss.active || !ss.token) return
      if (secondScreenReconfigBusyRef.current) return
      if (!secondScreenFsmRef.current.canTransition(SECOND_SCREEN_STATES.RECONFIGURING)) return
      secondScreenReconfigBusyRef.current = true
      transitionSecondScreen(SECOND_SCREEN_STATES.RECONFIGURING, { width: targetW, height: targetH, orientation })
      try {
        const token = ss.token
        const fps = ss.frameRate || 60
        const codec = ss.codec || 'jpeg'
        const hiDPI = ss.hiDPI !== false
        const minSide = hiDPI ? 540 : 480
        const maxSide = hiDPI ? 3008 : 3840
        const w = Math.min(maxSide, Math.max(minSide, Math.round(targetW) & ~1))
        const h = Math.min(maxSide, Math.max(minSide, Math.round(targetH) & ~1))
        const scaleTitle =
          scaleMode === 'large' ? '较大文字' : scaleMode === 'balanced' ? '默认' : scaleMode === 'compact' ? '更多空间' : ''

        const scrForSwitch = receiverScr || ss.receiverDevice
        const targetOrientModes = scrForSwitch
          ? computeTargetOrientationModes(scrForSwitch, orientation, hiDPI)
          : undefined
        if (ss.virtualDisplayId && window.easyRemoteNative?.switchVirtualDisplayMode) {
          const sw = await window.easyRemoteNative.switchVirtualDisplayMode({
            displayId: ss.virtualDisplayId,
            width: w,
            height: h,
            hiDPI,
            refreshRate: fps,
            position: secondScreenRef.current.position,
            extraModes: targetOrientModes,
          })
          const swW = Number(sw?.logicalWidth || 0)
          const swH = Number(sw?.logicalHeight || 0)
          const swSameOrient = swW > 0 && swH > 0 && (swW >= swH) === (w >= h)
          if (sw?.ok && sw.ready && swSameOrient && Math.abs(swW - w) <= 140 && Math.abs(swH - h) <= 140) {
            const actualLogW = swW
            const actualLogH = swH
            const actualPixW = Number(sw.pixelWidth || (hiDPI ? actualLogW * 2 : actualLogW))
            const actualPixH = Number(sw.pixelHeight || (hiDPI ? actualLogH * 2 : actualLogH))
            const flippedOrient = orientation !== ss.direction

            const fastState: SecondScreenState = {
              ...secondScreenRef.current,
              direction: orientation,
              width: actualLogW,
              height: actualLogH,
              pixelWidth: actualPixW,
              pixelHeight: actualPixH,
              ...(scaleMode ? { scaleMode } : {}),
              lastError: undefined,
            }
            secondScreenRef.current = fastState
            setSecondScreen(fastState)

            let streamCapW = actualPixW
            let streamCapH = actualPixH
            const streamMax = Math.max(streamCapW, streamCapH)
            if (streamMax > 3840) {
              const sc = 3840 / streamMax
              streamCapW = Math.max(2, Math.round(streamCapW * sc) & ~1)
              streamCapH = Math.max(2, Math.round(streamCapH * sc) & ~1)
            }
            const streamBitrate =
              Math.max(streamCapW, streamCapH) >= 3200
                ? 32_000_000
                : Math.max(streamCapW, streamCapH) >= 2400
                  ? 20_000_000
                  : Math.max(streamCapW, streamCapH) >= 1800
                    ? 12_000_000
                    : 8_000_000

            await window.easyRemoteNative?.reconfigureNativeMediaStream?.(`ss_${token}`, {
              width: streamCapW,
              height: streamCapH,
              bitrate: streamBitrate,
              displayId: ss.virtualDisplayId,
            }).catch(() => {})

            ssSend({
              type: 'second_screen:reconfigured',
              token,
              virtualDisplayId: ss.virtualDisplayId,
              width: actualLogW,
              height: actualLogH,
              fps,
              orientation,
            })
            if (scaleTitle || flippedOrient) {
              ssSend({
                type: 'second_screen:toast',
                token,
                level: 'info',
                message: flippedOrient
                  ? `已旋转为${orientation === 'landscape' ? '横屏' : '竖屏'} (${actualLogW}×${actualLogH})`
                  : `已切换「${scaleTitle}」(${actualLogW}×${actualLogH})`,
              })
            }
            pushToast(
              'success',
              flippedOrient
                ? `副屏已原地旋转为${orientation === 'landscape' ? '横屏' : '竖屏'}：${actualLogW}×${actualLogH}`
                : `副屏比例已热切换：${actualLogW}×${actualLogH}`
            )
            return
          }
        }

        stopSecondScreenFallback()
        await window.easyRemoteNative?.stopNativeMediaStream?.(`ss_${token}`).catch(() => {})
        if (ss.virtualDisplayId && window.easyRemoteNative?.removeVirtualDisplay) {
          await window.easyRemoteNative.removeVirtualDisplay(ss.virtualDisplayId).catch(() => {})
        }

        const scrForModes = receiverScr || ss.receiverDevice
        const extraModes = scrForModes ? computeScaleModesForOrientation(scrForModes, hiDPI) : undefined

        let newDisplayId = 0
        let actualLogW = w
        let actualLogH = h
        let actualPixW = hiDPI ? w * 2 : w
        let actualPixH = hiDPI ? h * 2 : h
        if (window.easyRemoteNative?.createVirtualDisplay) {
          const vres = await window.easyRemoteNative.createVirtualDisplay({
            width: w,
            height: h,
            refreshRate: fps,
            hiDPI,
            position: secondScreenRef.current.position,
            name: 'EasyRemote 无线副屏',
            extraModes,
          })
          if (vres?.ok && vres.displayId) {
            newDisplayId = vres.displayId
            actualLogW = Number(vres.logicalWidth || w)
            actualLogH = Number(vres.logicalHeight || h)
            actualPixW = Number(vres.pixelWidth || (hiDPI ? actualLogW * 2 : actualLogW))
            actualPixH = Number(vres.pixelHeight || (hiDPI ? actualLogH * 2 : actualLogH))
          }
        }

        const updated: SecondScreenState = {
          ...secondScreenRef.current,
          direction: orientation,
          virtualDisplayId: newDisplayId,
          width: actualLogW,
          height: actualLogH,
          pixelWidth: actualPixW,
          pixelHeight: actualPixH,
          ...(scaleMode ? { scaleMode } : {}),
          framesSent: 0,
          captureEngine: 'native',
          lastError: undefined,
        }
        secondScreenRef.current = updated
        setSecondScreen(updated)

        ssSend({
          type: 'second_screen:reconfigured',
          token,
          virtualDisplayId: newDisplayId,
          width: actualLogW,
          height: actualLogH,
          fps,
          orientation,
        })

        await startSecondScreenCapturePipeline(token, newDisplayId, actualLogW, actualLogH, fps, codec, actualPixW, actualPixH)
        if (secondScreenRtcPeersRef.current.size > 0 && newDisplayId) {
          const nextStream = await acquireSecondScreenRtcStream(newDisplayId, actualPixW, actualPixH, fps)
          const nextTrack = nextStream?.getVideoTracks()[0]
          if (nextTrack) {
            for (const entry of secondScreenRtcPeersRef.current.values()) {
              await entry.sender?.replaceTrack(nextTrack).catch(() => {})
            }
          }
        }
        pushToast('success', `已自适应副屏：逻辑 ${actualLogW}×${actualLogH}（高清输出 ${actualPixW}×${actualPixH}）`)
      } finally {
        secondScreenReconfigBusyRef.current = false
        if (secondScreenFsmRef.current.getState() === SECOND_SCREEN_STATES.RECONFIGURING && secondScreenRef.current.active) {
          const restoredState: SecondScreenFsmState =
            secondScreenRtcPeersRef.current.size > 0
              ? SECOND_SCREEN_STATES.STREAMING_RTC
              : secondScreenRef.current.captureEngine === 'electron-fallback'
                ? SECOND_SCREEN_STATES.STREAMING_FALLBACK
                : SECOND_SCREEN_STATES.STREAMING_NATIVE
          transitionSecondScreen(restoredState, { reason: 'reconfigure_complete' })
        }
        const pending = secondScreenPendingScreenRef.current
        secondScreenPendingScreenRef.current = null
        if (pending && secondScreenRef.current.active && secondScreenRef.current.resolutionMode !== 'manual') {
          const nextSpec = computeVirtualDisplaySpec(
            pending,
            secondScreenRef.current.hiDPI !== false,
            (pending.scaleMode as SecondScreenScaleMode | undefined) || secondScreenRef.current.scaleMode
          )
          const curW = Number(secondScreenRef.current.width || 0)
          const curH = Number(secondScreenRef.current.height || 0)
          if (
            Math.abs(nextSpec.width - curW) > 16 ||
            Math.abs(nextSpec.height - curH) > 16 ||
            nextSpec.orientation !== secondScreenRef.current.direction ||
            nextSpec.scaleMode !== secondScreenRef.current.scaleMode
          ) {
            void reconfigureSecondScreenRef.current?.(
              nextSpec.width,
              nextSpec.height,
              nextSpec.orientation,
              nextSpec.scaleMode,
              pending
            )
          }
        }
      }
    },
    [
      acquireSecondScreenRtcStream,
      pushToast,
      reconfigureSecondScreenRef,
      secondScreenPendingScreenRef,
      secondScreenReconfigBusyRef,
      secondScreenRef,
      secondScreenRtcPeersRef,
      setSecondScreen,
      signalingRef,
      startSecondScreenCapturePipeline,
      stopSecondScreenFallback,
    ]
  )

  useEffect(() => {
    reconfigureSecondScreenRef.current = reconfigureWirelessSecondScreenDisplay
  }, [reconfigureSecondScreenRef, reconfigureWirelessSecondScreenDisplay])

  const startWirelessSecondScreen = useCallback(
    async (
      opts: {
        width?: number
        height?: number
        fps?: 60 | 120
        hiDPI?: boolean
        codec?: 'jpeg' | 'h264'
        resolutionMode?: 'auto' | 'manual'
        scaleMode?: SecondScreenScaleMode
      } = {}
    ) => {
      const fsmState = secondScreenFsmRef.current.getState()
      if (fsmState === SECOND_SCREEN_STATES.PROVISIONING || fsmState === SECOND_SCREEN_STATES.STOPPING) {
        return
      }
      if (fsmState !== SECOND_SCREEN_STATES.IDLE) {
        transitionSecondScreen(SECOND_SCREEN_STATES.STOPPING, { reason: 'restart' })
        if (!transitionSecondScreen(SECOND_SCREEN_STATES.IDLE, { reason: 'restart' })) {
          secondScreenFsmRef.current.reset(SECOND_SCREEN_STATES.IDLE)
        }
      }
      const prevSs = secondScreenRef.current
      if (prevSs.token) {
        await window.easyRemoteNative?.stopNativeMediaStream?.(`ss_${prevSs.token}`).catch(() => {})
        await deleteSessionOnTransport(ssTransportRef.current, prevSs.token)
        ssTransportRef.current = null
      }
      if (prevSs.virtualDisplayId && window.easyRemoteNative?.removeVirtualDisplay) {
        await window.easyRemoteNative.removeVirtualDisplay(prevSs.virtualDisplayId).catch(() => {})
      }
      transitionSecondScreen(SECOND_SCREEN_STATES.PROVISIONING, { codec: opts.codec || 'h264' })
      stopSecondScreenFallback()
      const resMode = opts.resolutionMode || secondScreenRef.current.resolutionMode || 'auto'
      const nextScaleMode = opts.scaleMode || secondScreenRef.current.scaleMode || 'balanced'
      const baseW = opts.width || 1920
      const baseH = opts.height || 1080
      const isLandscape = secondScreenRef.current.direction === 'landscape'
      const w = (isLandscape ? Math.max(baseW, baseH) : Math.min(baseW, baseH)) & ~1
      const h = (isLandscape ? Math.min(baseW, baseH) : Math.max(baseW, baseH)) & ~1
      const fps = opts.fps || secondScreenRef.current.frameRate || 60
      const codec = opts.codec || secondScreenRef.current.codec || 'h264'
      const hiDPI = opts.hiDPI !== undefined ? opts.hiDPI : secondScreenRef.current.hiDPI !== false

      setSecondScreen((p) => ({
        ...p,
        connecting: true,
        resolutionMode: resMode,
        scaleMode: nextScaleMode,
        hiDPI,
        codec,
        frameRate: fps,
        lastError: undefined,
      }))
      try {
        let virtualDisplayId = 0
        let actualLogW = w
        let actualLogH = h
        let actualPixW = hiDPI ? w * 2 : w
        let actualPixH = hiDPI ? h * 2 : h
        if (window.easyRemoteNative?.createVirtualDisplay) {
          const vres = await window.easyRemoteNative.createVirtualDisplay({
            width: w,
            height: h,
            refreshRate: fps,
            hiDPI,
            position: secondScreenRef.current.position,
            name: 'EasyRemote 无线副屏',
          })
          if (vres.ok && vres.displayId) {
            virtualDisplayId = vres.displayId
            actualLogW = Number(vres.logicalWidth || w)
            actualLogH = Number(vres.logicalHeight || h)
            actualPixW = Number(vres.pixelWidth || (hiDPI ? actualLogW * 2 : actualLogW))
            actualPixH = Number(vres.pixelHeight || (hiDPI ? actualLogH * 2 : actualLogH))
          }
        }

        const sessionBody = {
          hostClientId: clientId,
          virtualDisplayId,
          width: actualLogW,
          height: actualLogH,
          fps,
          orientation: secondScreenRef.current.direction,
        }
        let token = ''
        let lanUrl = ''
        // Prefer this device's own LAN hub: receivers on the LAN connect to it directly and can be approved here.
        const lanTransport = getLanTransportRef.current?.() || null
        if (lanTransport && window.easyRemoteNative?.lanSecondScreenSession) {
          const lanRes = await window.easyRemoteNative
            .lanSecondScreenSession({ action: 'create', ...sessionBody })
            .catch(() => null)
          if (lanRes?.ok && lanRes.session?.token) {
            token = lanRes.session.token
            lanUrl = lanRes.session.lanUrl
            ssTransportRef.current = {
              mode: 'lan',
              port: Number(lanRes.port || lanTransport.port),
              hostKey: String(lanRes.session.hostKey || ''),
              httpBase: `http://127.0.0.1:${Number(lanRes.port || lanTransport.port)}`,
            }
          }
        }
        if (!token) {
          const httpBase = signalingRef.current?.getHttpBaseUrl() || DEFAULT_LOCAL_HTTP_URL
          const resp = await createSecondScreenSession({ baseUrl: httpBase, signalingToken, accountToken }, sessionBody)
          const session = resp.data?.session
          if (!session?.token) {
            // Never invent a predictable fallback token: without a hub session there is nothing receivers can join.
            throw new Error(resp.data?.message || '信令服务器未能创建副屏会话')
          }
          token = String(session.token)
          lanUrl = String(session.lanUrl || `${httpBase}/second-screen?token=${token}`)
          ssTransportRef.current = { mode: 'signaling', port: 0, hostKey: String(session.hostKey || ''), httpBase }
        }

        const nextState: SecondScreenState = {
          ...secondScreenRef.current,
          active: true,
          connecting: false,
          token,
          lanUrl,
          virtualDisplayId,
          width: actualLogW,
          height: actualLogH,
          pixelWidth: actualPixW,
          pixelHeight: actualPixH,
          hiDPI,
          codec,
          frameRate: fps,
          resolutionMode: resMode,
          scaleMode: nextScaleMode,
          framesSent: 0,
          captureEngine: 'native',
          lastError: undefined,
          clientConnected: false,
          receiverDevice: undefined,
        }
        secondScreenRef.current = nextState
        setSecondScreen(nextState)

        await startSecondScreenCapturePipeline(token, virtualDisplayId, actualLogW, actualLogH, fps, codec, actualPixW, actualPixH)
        pushToast('success', `无线副屏已启动 (Display ID: ${virtualDisplayId || '主屏'})，扫码即可扩展`)
      } catch (err: any) {
        if (!transitionSecondScreen(SECOND_SCREEN_STATES.IDLE, { reason: 'start_failed' })) {
          secondScreenFsmRef.current.reset(SECOND_SCREEN_STATES.IDLE)
        }
        setSecondScreen((p) => ({
          ...p,
          connecting: false,
          active: false,
          lastError: err?.message || '启动无线副屏失败',
        }))
        pushToast('error', `启动无线副屏失败：${err?.message || '未知错误'}`)
      }
    },
    [
      clientId,
      pushToast,
      secondScreenRef,
      setSecondScreen,
      signalingRef,
      signalingToken,
      accountToken,
      startSecondScreenCapturePipeline,
      stopSecondScreenFallback,
    ]
  )

  const setSecondScreenScaleMode = useCallback(
    async (mode: SecondScreenScaleMode) => {
      setSecondScreen((p) => ({ ...p, scaleMode: mode }))
      const ss = secondScreenRef.current
      if (ss.active && ss.resolutionMode !== 'manual') {
        const refScreen = ss.receiverDevice || {
          cssWidth: 1920,
          cssHeight: 1080,
          physWidth: 3840,
          physHeight: 2160,
          dpr: 2,
          orientation: ss.direction,
        }
        const spec = computeVirtualDisplaySpec(refScreen, ss.hiDPI !== false, mode)
        await reconfigureWirelessSecondScreenDisplay(spec.width, spec.height, spec.orientation, mode, refScreen)
      }
    },
    [reconfigureWirelessSecondScreenDisplay, secondScreenRef, setSecondScreen]
  )

  // Live sync when the user adjusts virtual display resolution / HiDPI scaling directly in macOS System Settings -> Displays
  useEffect(() => {
    const off = window.easyRemoteNative?.onVirtualDisplayMetricsChanged?.((payload) => {
      const ss = secondScreenRef.current
      if (!ss.active || !ss.token || !ss.virtualDisplayId || ss.virtualDisplayId !== payload.displayId) return
      if (secondScreenReconfigBusyRef.current) return

      const logW = Math.max(2, Math.round(payload.logicalWidth) & ~1)
      const logH = Math.max(2, Math.round(payload.logicalHeight) & ~1)
      const pixW = Math.max(logW, Math.round(payload.pixelWidth) & ~1)
      const pixH = Math.max(logH, Math.round(payload.pixelHeight) & ~1)
      const isHiDPI = payload.scaleFactor > 1.05 || pixW > logW
      const nextDir: 'landscape' | 'portrait' = logW >= logH ? 'landscape' : 'portrait'

      if (
        ss.width === logW &&
        ss.height === logH &&
        ss.pixelWidth === pixW &&
        ss.pixelHeight === pixH &&
        Boolean(ss.hiDPI) === isHiDPI
      ) {
        return
      }

      let capW = pixW
      let capH = pixH
      const maxEdge = Math.max(capW, capH)
      if (maxEdge > 3840) {
        const sc = 3840 / maxEdge
        capW = Math.max(2, Math.round(capW * sc) & ~1)
        capH = Math.max(2, Math.round(capH * sc) & ~1)
      }
      const targetBitrate =
        Math.max(capW, capH) >= 3200
          ? 32_000_000
          : Math.max(capW, capH) >= 2400
            ? 20_000_000
            : Math.max(capW, capH) >= 1800
              ? 12_000_000
              : 8_000_000

      const nextState: SecondScreenState = {
        ...ss,
        width: logW,
        height: logH,
        pixelWidth: pixW,
        pixelHeight: pixH,
        hiDPI: isHiDPI,
        direction: nextDir,
      }
      secondScreenRef.current = nextState
      setSecondScreen(nextState)

      void window.easyRemoteNative
        ?.reconfigureNativeMediaStream?.(`ss_${ss.token}`, {
          width: capW,
          height: capH,
          bitrate: targetBitrate,
          displayId: payload.displayId,
        })
        .catch(() => {})

      ssSend({
        type: 'second_screen:reconfigured',
        token: ss.token,
        virtualDisplayId: payload.displayId,
        width: logW,
        height: logH,
        fps: ss.frameRate || 60,
        orientation: nextDir,
      })
      pushToast(
        'info',
        `已同步系统显示器设置：${logW}×${logH}${isHiDPI ? ' HiDPI' : ''}（推流 ${capW}×${capH}）`
      )
    })
    return () => {
      off?.()
    }
  }, [pushToast, secondScreenReconfigBusyRef, secondScreenRef, setSecondScreen, signalingRef])

  const stopWirelessSecondScreen = useCallback(async () => {
    if (secondScreenFsmRef.current.getState() !== SECOND_SCREEN_STATES.IDLE) {
      transitionSecondScreen(SECOND_SCREEN_STATES.STOPPING, { reason: 'stop' })
    }
    stopSecondScreenRtcPeers()
    stopSecondScreenFallback()
    secondScreenPendingScreenRef.current = null
    secondScreenFramesRef.current = 0
    const ss = secondScreenRef.current
    if (ss.token) {
      await window.easyRemoteNative?.stopNativeMediaStream?.(`ss_${ss.token}`).catch(() => {})
      await deleteSessionOnTransport(ssTransportRef.current, ss.token)
      ssTransportRef.current = null
    }
    if (ss.virtualDisplayId && window.easyRemoteNative?.removeVirtualDisplay) {
      await window.easyRemoteNative.removeVirtualDisplay(ss.virtualDisplayId).catch(() => {})
    }
    setSecondScreen((p) => ({
      ...p,
      active: false,
      connecting: false,
      connectedTargetId: null,
      clientConnected: false,
      receiverDevice: undefined,
      framesSent: 0,
      token: undefined,
      lanUrl: undefined,
      virtualDisplayId: undefined,
      captureEngine: undefined,
      lastError: undefined,
    }))
    if (!transitionSecondScreen(SECOND_SCREEN_STATES.IDLE, { reason: 'stopped' })) {
      secondScreenFsmRef.current.reset(SECOND_SCREEN_STATES.IDLE)
    }
    pushToast('info', '已关闭无线副屏并释放 macOS 虚拟显示器')
  }, [
    pushToast,
    secondScreenFramesRef,
    secondScreenPendingScreenRef,
    secondScreenRef,
    setSecondScreen,
    signalingRef,
    signalingToken,
    accountToken,
    stopSecondScreenFallback,
    stopSecondScreenRtcPeers,
  ])

  const flipSecondScreenOrientation = useCallback(async () => {
    const nextDir = secondScreenRef.current.direction === 'landscape' ? 'portrait' : 'landscape'
    const wasActive = secondScreenRef.current.active
    const oldW = secondScreenRef.current.width || 1280
    const oldH = secondScreenRef.current.height || 720
    setSecondScreen((p) => ({ ...p, direction: nextDir }))
    if (wasActive) {
      await reconfigureWirelessSecondScreenDisplay(oldH, oldW, nextDir)
    }
  }, [reconfigureWirelessSecondScreenDisplay, secondScreenRef, setSecondScreen])

  const connectSecondScreen = useCallback(
    (targetId: string) => {
      setSecondScreen((prev) => ({ ...prev, connectedTargetId: targetId }))
      startWirelessSecondScreen()
    },
    [setSecondScreen, startWirelessSecondScreen]
  )

  const disconnectSecondScreen = useCallback(() => {
    stopWirelessSecondScreen()
  }, [stopWirelessSecondScreen])

  const getSecondScreenFsmState = useCallback(() => {
    return secondScreenFsmRef.current.getState()
  }, [])

  /** Approve / reject a token-less receiver waiting on this device's own LAN hub. */
  const decideSecondScreenPair = useCallback(
    (pairId: string, approve: boolean) => {
      const lanClient = getLanTransportRef.current?.()?.client
      setSecondScreen((prev) => ({
        ...prev,
        pairRequests: (prev.pairRequests || []).filter((r) => r.pairId !== pairId),
      }))
      if (!lanClient) {
        pushToast('error', '本机局域网服务不可用，无法处理副屏接入请求')
        return
      }
      const ss = secondScreenRef.current
      lanClient.send({
        type: 'second_screen:pair_decision',
        pairId,
        approve,
        ...(ss.active && ss.token && ssTransportRef.current?.mode === 'lan' ? { token: ss.token } : {}),
      })
      pushToast(approve ? 'success' : 'info', approve ? '已允许该设备接入无线副屏' : '已拒绝该设备的副屏接入请求')
    },
    [pushToast, secondScreenRef, setSecondScreen]
  )

  return {
    decideSecondScreenPair,
    getSecondScreenFsmState,
    stopSecondScreenFallback,
    startSecondScreenElectronFallback,
    stopSecondScreenRtcPeers,
    acquireSecondScreenRtcStream,
    handleSecondScreenRtcSignal,
    startSecondScreenCapturePipeline,
    reconfigureWirelessSecondScreenDisplay,
    startWirelessSecondScreen,
    setSecondScreenScaleMode,
    stopWirelessSecondScreen,
    flipSecondScreenOrientation,
    connectSecondScreen,
    disconnectSecondScreen,
  }
}
