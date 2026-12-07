import React, { useMemo, useState } from 'react'
import { Check, Copy, Moon, RefreshCw, ShieldAlert, Smartphone, Sun } from 'lucide-react'
import { useApp } from '../../context/AppContext'
import { SlidingSegmented } from '../common/SlidingControls'
import { generateQrMatrix } from '../../utils/qrCode'

interface ResolutionPreset {
  id: string
  label: string
  width: number
  height: number
  desc: string
  hiDPI?: boolean
  preferCodec?: 'h264' | 'jpeg'
}

const PRESET_PROFILES: ResolutionPreset[] = [
  { id: 'auto', label: '自适应分辨率', width: 1920, height: 1080, hiDPI: true, desc: '同系统外接屏 · 自动 HiDPI 适配' },
  {
    id: '4k-hidpi',
    label: '4K 默认 (HiDPI)',
    width: 1920,
    height: 1080,
    hiDPI: true,
    preferCodec: 'h264',
    desc: '逻辑 1080P · 物理 3840×2160',
  },
  {
    id: '4k-2k-hidpi',
    label: '4K 更多空间 (2K HiDPI)',
    width: 2560,
    height: 1440,
    hiDPI: true,
    preferCodec: 'h264',
    desc: '逻辑 1440P · 4K 超采样锐利字体',
  },
  {
    id: '4k-large-hidpi',
    label: '4K 较大文字 (720P HiDPI)',
    width: 1280,
    height: 720,
    hiDPI: true,
    preferCodec: 'h264',
    desc: '逻辑 720P · 客厅大图标大字号',
  },
  {
    id: '4k-native',
    label: '4K 原生 2160P',
    width: 3840,
    height: 2160,
    hiDPI: false,
    preferCodec: 'h264',
    desc: '3840×2160 · 1:1 无缩放',
  },
  {
    id: 'fhd',
    label: '1080P FHD',
    width: 1920,
    height: 1080,
    hiDPI: false,
    desc: '1920×1080 · 通用低负载',
  },
]

export const SecondScreenView: React.FC = () => {
  const {
    secondScreen,
    accessibilityTrusted,
    setSecondScreen,
    startWirelessSecondScreen,
    stopWirelessSecondScreen,
    setSecondScreenScaleMode,
    decideSecondScreenPair,
    pushToast,
  } = useApp()

  const isWindowsHost = typeof navigator !== 'undefined' && /Windows/i.test(navigator.userAgent || '')
  const [presetId, setPresetId] = useState(isWindowsHost ? 'fhd' : 'auto')
  const [hiDPI, setHiDPI] = useState(!isWindowsHost)
  const [codec, setCodec] = useState<'jpeg' | 'h264'>('h264')
  const [coveLight, setCoveLight] = useState<'warm' | 'cool'>('warm')
  const [copied, setCopied] = useState(false)

  const selectedPreset = PRESET_PROFILES.find((p) => p.id === presetId) ?? PRESET_PROFILES[0]
  const qrMatrix = useMemo(
    () => (secondScreen.lanUrl ? generateQrMatrix(secondScreen.lanUrl) : null),
    [secondScreen.lanUrl]
  )

  const isAutoMode = presetId === 'auto'
  const presetW =
    secondScreen.direction === 'landscape'
      ? Math.max(selectedPreset.width, selectedPreset.height)
      : Math.min(selectedPreset.width, selectedPreset.height)
  const presetH =
    secondScreen.direction === 'landscape'
      ? Math.min(selectedPreset.width, selectedPreset.height)
      : Math.max(selectedPreset.width, selectedPreset.height)
  const activeW = secondScreen.active && secondScreen.width ? secondScreen.width : presetW
  const activeH = secondScreen.active && secondScreen.height ? secondScreen.height : presetH
  const rawPixW =
    secondScreen.active && secondScreen.pixelWidth
      ? secondScreen.pixelWidth
      : hiDPI
        ? activeW * 2
        : activeW
  const rawPixH =
    secondScreen.active && secondScreen.pixelHeight
      ? secondScreen.pixelHeight
      : hiDPI
        ? activeH * 2
        : activeH
  const streamScale = Math.max(rawPixW, rawPixH) > 3840 ? 3840 / Math.max(rawPixW, rawPixH) : 1
  const outputPixW = Math.max(2, Math.round(rawPixW * streamScale) & ~1)
  const outputPixH = Math.max(2, Math.round(rawPixH * streamScale) & ~1)

  const handleSelectPreset = (p: ResolutionPreset) => {
    setPresetId(p.id)
    if (typeof p.hiDPI === 'boolean') {
      setHiDPI(p.hiDPI)
    }
    if (p.preferCodec) {
      setCodec(p.preferCodec)
    }
  }

  const handleToggleScreen = () => {
    if (secondScreen.connecting) return
    if (secondScreen.active) {
      void stopWirelessSecondScreen()
    } else {
      void startWirelessSecondScreen({
        width: presetW,
        height: presetH,
        fps: secondScreen.frameRate,
        hiDPI,
        codec,
        resolutionMode: isAutoMode ? 'auto' : 'manual',
      })
    }
  }

  const extDisplayBlock = (
    <div className="flex flex-col items-center gap-2">
      <div
        className={`er-bezel-ext ${secondScreen.active ? 'selected-glow' : 'off'} ${
          secondScreen.direction === 'portrait' ? 'portrait' : 'landscape'
        }`}
      >
        <div className="er-bezel-inner px-2 text-center">
          <span
            className={`truncate text-[11px] font-semibold ${
              secondScreen.active ? 'text-[var(--er-accent)]' : 'text-[var(--er-text-3)]'
            }`}
          >
            {selectedPreset.label}
          </span>
          <span className="font-metric text-[10px] text-[var(--er-text-3)]">
            {activeW}×{activeH}
          </span>
        </div>
      </div>
      <div className="er-display-tag">
        <span className={`er-dot ${secondScreen.active ? 'online' : 'offline'}`} />
        <span>副屏 #{secondScreen.virtualDisplayId || 2}</span>
      </div>
    </div>
  )

  return (
    <div className="h-full overflow-y-auto bg-[var(--er-bg)] px-7 py-6 xl:px-10 xl:py-8">
      <div className="er-page-shell flex min-h-full flex-col">
        <div className="my-auto flex w-full flex-col py-1">
      {/* Header */}
      <div className="mb-4 xl:mb-5 flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="er-t-page text-[var(--er-text)]">无线副屏</h1>
          <p className="mt-1 text-[13px] xl:text-[14px] text-[var(--er-text-2)]">
            {isWindowsHost
              ? 'Windows 原生虚拟拓展屏 · DXGI 零延迟 H.264 推流，支持电视 / 平板低延迟无线扩展'
              : 'CGVirtualDisplay 原生虚拟显示器 · 支持在 macOS「系统设置 → 显示器」中直接调缩放并实时同步'}
          </p>
        </div>

        <div className="flex items-center gap-3">
          <div className="mr-1 text-right">
            <div className="er-t-kpi-md text-[var(--er-text)]">
              {outputPixW}×{outputPixH}
            </div>
            <div className="mt-0.5 text-[11px] font-medium text-[var(--er-text-3)]">
              {outputPixW !== activeW ? `逻辑 ${activeW}×${activeH} · 2x HiDPI` : '1:1 原生'} · {secondScreen.frameRate}Hz · {codec === 'h264' ? 'H.264' : 'JPEG'}
            </div>
          </div>

          <button
            type="button"
            onClick={() => {
              const next = coveLight === 'warm' ? 'cool' : 'warm'
              setCoveLight(next)
              pushToast('info', next === 'warm' ? '已切换暖金漫反射氛围灯' : '已切换冷月蓝精密光效')
            }}
            title={coveLight === 'warm' ? '暖金氛围灯（点击切换冷月蓝）' : '冷月蓝氛围灯（点击切换暖金）'}
            className="er-circle-btn"
          >
            {coveLight === 'warm' ? (
              <Sun className="h-4 w-4 text-[#D97706]" />
            ) : (
              <Moon className="h-4 w-4 text-[var(--er-accent)]" />
            )}
          </button>

          <button
            type="button"
            onClick={handleToggleScreen}
            disabled={secondScreen.connecting}
            className={`er-switch ${secondScreen.active ? 'on' : ''}`}
            aria-label="开关无线副屏"
            title={secondScreen.active ? '关闭无线副屏' : '立即开启无线副屏'}
          />
        </div>
      </div>

      {/* Accessibility Warning */}
      {accessibilityTrusted === false && (
        <div className="mb-3.5 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[var(--er-warn)]/30 bg-[var(--er-warn-tint)] px-4 py-2.5 text-[12px] text-[var(--er-warn)]">
          <div className="flex items-center gap-2">
            <ShieldAlert className="h-4 w-4 shrink-0" />
            <span>本机尚未开启「辅助功能」权限，触控点击/拖拽会被 macOS 拦截（仅显示画面）</span>
          </div>
          {window.easyRemoteNative?.openAccessibilitySettings && (
            <button
              onClick={() => window.easyRemoteNative?.openAccessibilitySettings()}
              className="rounded-full bg-[var(--er-warn)] px-3 py-1 text-[11px] font-semibold text-white hover:opacity-90"
            >
              去开启辅助功能
            </button>
          )}
        </div>
      )}

      {/* Error Warning */}
      {secondScreen.lastError && (
        <div className="mb-3.5 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[var(--er-danger)]/30 bg-[var(--er-danger-tint)] px-4 py-2.5 text-[12px] text-[var(--er-danger)]">
          <div className="flex items-center gap-2">
            <ShieldAlert className="h-4 w-4 shrink-0" />
            <span>{secondScreen.lastError}</span>
          </div>
          {window.easyRemoteNative?.openScreenRecordingSettings && (
            <button
              onClick={() => window.easyRemoteNative?.openScreenRecordingSettings()}
              className="rounded-full bg-[var(--er-danger)] px-3 py-1 text-[11px] font-semibold text-white hover:opacity-90"
            >
              去开启屏幕录制
            </button>
          )}
        </div>
      )}

      {/* Ciel Spatial Cove Lighting Topology Stage */}
      <div className={`er-cabin-stage mb-4 shrink-0 ${coveLight === 'warm' ? 'cove-warm' : 'cove-cool'}`}>
        <div className="er-dot-floor opacity-55" />
        <div className="relative z-10 mb-3 flex flex-wrap items-center justify-end gap-2">
          <span className="font-metric text-[11px] text-[var(--er-text-3)]">
            {secondScreen.active
              ? `${secondScreen.position === 'left' ? '← 左侧扩展' : '右侧扩展 →'} · ${
                  secondScreen.direction === 'landscape' ? '横屏' : '竖屏'
                } · ${secondScreen.framesSent || 0} 帧`
              : '点击右上开关分配虚拟硬件显示器'}
          </span>
        </div>

        <div className="relative z-10 flex min-h-[158px] xl:min-h-[192px] 2xl:min-h-[224px] items-center justify-center gap-6 xl:gap-8">
          {secondScreen.position === 'left' && extDisplayBlock}

          <div className="flex flex-col items-center gap-2">
            <div className="er-bezel-mac">
              <div className="er-bezel-inner">
                <span className="font-display text-[12.5px] font-semibold text-[var(--er-text)]">本机主屏</span>
                <span className="text-[10.5px] text-[var(--er-text-3)]">主工作区</span>
              </div>
            </div>
            <span className="text-[10.5px] font-medium text-[var(--er-text-3)]">桌面主显示器</span>
          </div>

          {secondScreen.position !== 'left' && extDisplayBlock}
        </div>
      </div>

      {/* Bottom 2-Column Split: QR Pairing Card + Luminous Display Geometry Deck */}
      <div className="grid grid-cols-1 gap-4 xl:gap-6 lg:grid-cols-12">
        {/* Left: Porcelain QR Card */}
        <div className="er-card flex flex-col justify-center p-5 lg:col-span-5">
          {(secondScreen.pairRequests || []).length > 0 && (
            <div className="mb-4 space-y-2" aria-label="副屏接入请求">
              {(secondScreen.pairRequests || []).map((req) => (
                <div
                  key={req.pairId}
                  className="flex items-center gap-3 rounded-xl border border-[var(--er-border)] bg-[var(--er-subtle)] px-3 py-2.5"
                >
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[12px] font-semibold text-[var(--er-text)]">
                      {req.deviceLabel || '未知设备'} 请求接入无线副屏
                    </div>
                    <div className="text-[11px] text-[var(--er-text-2)]">
                      {req.pairCode ? (
                        <>
                          请核对设备上显示的配对码{' '}
                          <code className="font-metric text-[12px] font-semibold text-[var(--er-text)]">{req.pairCode}</code>
                        </>
                      ) : (
                        '该设备未显示配对码（旧版接收端），请核对 IP'
                      )}
                      {req.receiverIp ? ` · ${req.receiverIp}` : ''}
                    </div>
                  </div>
                  <button
                    type="button"
                    className="shrink-0 rounded-full border border-[var(--er-border)] px-3 py-1 text-[11px] font-semibold text-[var(--er-text-2)] hover:bg-[var(--er-subtle)]"
                    onClick={() => decideSecondScreenPair(req.pairId, false)}
                  >
                    拒绝
                  </button>
                  <button
                    type="button"
                    className="shrink-0 rounded-full bg-[var(--er-accent)] px-3 py-1 text-[11px] font-semibold text-white hover:opacity-90"
                    onClick={() => decideSecondScreenPair(req.pairId, true)}
                  >
                    允许
                  </button>
                </div>
              ))}
            </div>
          )}
          {secondScreen.active && secondScreen.lanUrl && qrMatrix ? (
            <div className="flex items-center gap-4">
              {/* Strictly pure #FFFFFF quiet zone around QR matrix */}
              <div className="shrink-0 rounded-xl border border-[var(--er-border)] bg-white p-2.5 shadow-sm">
                <svg
                  width={116}
                  height={116}
                  viewBox={`0 0 ${qrMatrix.length} ${qrMatrix.length}`}
                  shapeRendering="crispEdges"
                  aria-label="无线副屏配对二维码"
                >
                  <rect width="100%" height="100%" fill="#FFFFFF" />
                  {qrMatrix.map((row, rIdx) =>
                    row.map((dark, cIdx) =>
                      dark ? (
                        <rect key={`${rIdx}-${cIdx}`} x={cIdx} y={rIdx} width={1} height={1} fill="#0F172A" />
                      ) : null
                    )
                  )}
                </svg>
              </div>
              <div className="min-w-0 flex-1 space-y-2.5">
                <div className="flex items-center gap-1.5 text-[12px] font-semibold text-[var(--er-text)]">
                  <span className={`er-dot ${secondScreen.clientConnected ? 'online' : 'relay'}`} />
                  <span>
                    {secondScreen.clientConnected
                      ? `${secondScreen.receiverDevice?.label || '移动设备'} 已配对`
                      : '等待扫码接入'}
                  </span>
                </div>
                <p className="text-[11px] leading-relaxed text-[var(--er-text-2)]">
                  手机/iPad 相机扫码打开，支持 Apple Pencil、点击拖拽与双指滚动。
                </p>
                <div className="er-secret-row rounded-full py-1 pl-3 pr-1">
                  <code className="font-metric truncate text-[10.5px] text-[var(--er-text-2)]">
                    {secondScreen.lanUrl}
                  </code>
                  <button
                    type="button"
                    onClick={() => {
                      navigator.clipboard?.writeText(secondScreen.lanUrl || '')
                      setCopied(true)
                      window.setTimeout(() => setCopied(false), 1600)
                      pushToast('success', '已复制无线副屏接入地址')
                    }}
                    title="复制接入链接"
                    className="er-circle-btn sm"
                  >
                    {copied ? <Check className="h-3 w-3 text-[var(--er-online)]" /> : <Copy className="h-3 w-3" />}
                  </button>
                </div>
              </div>
            </div>
          ) : (
            <div className="flex flex-col items-center justify-center py-4 text-center">
              <div className="mb-2.5 flex h-11 w-11 items-center justify-center rounded-full bg-[var(--er-subtle)] text-[var(--er-accent)]">
                <Smartphone className="h-5 w-5" />
              </div>
              <div className="er-t-card text-[var(--er-text)]">
                开启无线副屏生成配对二维码
              </div>
              <p className="mt-1.5 max-w-xs text-[12px] leading-relaxed text-[var(--er-text-3)]">
                {isWindowsHost
                  ? '将在 Windows 创建独立虚拟拓展屏，支持电视端 Polaris TV 直连或网页扫码接入。'
                  : '将在 macOS 注册 CGVirtualDisplay 虚拟屏，并生成零安装网页访问链接。'}
              </p>
              <button
                type="button"
                onClick={handleToggleScreen}
                disabled={secondScreen.connecting}
                className="font-display mt-3.5 rounded-full bg-[var(--er-cta-bg)] px-4.5 py-2 text-[12.5px] font-semibold text-[var(--er-cta-text)] transition hover:opacity-90 disabled:opacity-60"
              >
                {secondScreen.connecting ? '正在创建虚拟屏...' : '立即开启无线副屏'}
              </button>
            </div>
          )}
        </div>

        {/* Right: Luminous Sky-Blue Display Geometry & Params Deck */}
        <div className="er-sky-deck flex flex-col justify-between gap-3 lg:col-span-7">
          <div className="flex items-center justify-between gap-2">
            <div className="er-sky-kicker">副屏几何与画质</div>
            <div className="flex items-center gap-2.5">
              <span className="text-[11.5px] font-medium text-[var(--er-sky-muted)]">方向、方位与预设</span>
              {secondScreen.active && (
                <button
                  type="button"
                  onClick={async () => {
                    await stopWirelessSecondScreen()
                    await startWirelessSecondScreen({
                      width: presetW,
                      height: presetH,
                      fps: secondScreen.frameRate,
                      hiDPI,
                      codec,
                      resolutionMode: isAutoMode ? 'auto' : 'manual',
                    })
                  }}
                  className="inline-flex h-6 items-center gap-1 rounded-full bg-[var(--er-sky-pill)] px-2.5 text-[10.5px] font-semibold text-[var(--er-sky-pill-text)] shadow-xs transition hover:scale-[1.03]"
                >
                  <RefreshCw className="h-2.5 w-2.5" /> 应用新参数
                </button>
              )}
            </div>
          </div>

          {/* Balanced Orientation & Position Segmented Controls */}
          <div className="grid grid-cols-2 gap-2">
            <SlidingSegmented
              variant="sky"
              ariaLabel="副屏方向"
              value={secondScreen.direction === 'portrait' ? 'portrait' : 'landscape'}
              onChange={(dir) => setSecondScreen((p) => ({ ...p, direction: dir }))}
              options={[
                { value: 'landscape', label: '横屏' },
                { value: 'portrait', label: '竖屏' },
              ]}
            />
            <SlidingSegmented
              variant="sky"
              ariaLabel="副屏相对位置"
              value={secondScreen.position === 'left' ? 'left' : 'right'}
              onChange={(pos) => {
                setSecondScreen((p) => ({ ...p, position: pos }))
                if (isWindowsHost && secondScreen.active && secondScreen.virtualDisplayId && window.easyRemoteNative?.switchVirtualDisplayMode) {
                  void window.easyRemoteNative
                    .switchVirtualDisplayMode({
                      displayId: secondScreen.virtualDisplayId,
                      width: activeW,
                      height: activeH,
                      refreshRate: secondScreen.frameRate,
                      position: pos,
                    })
                    .then((res) => {
                      if (res?.ok) {
                        pushToast('success', `已将电视拓展屏切换至主屏${pos === 'left' ? '左侧' : '右侧'}`)
                      }
                    })
                    .catch(() => {})
                }
              }}
              options={[
                { value: 'left', label: '左侧' },
                { value: 'right', label: '右侧' },
              ]}
            />
          </div>

          {/* Preset Profiles Grid */}
          <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
            {PRESET_PROFILES.map((p) => {
              const active = presetId === p.id
              return (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => handleSelectPreset(p)}
                  className="rounded-xl px-2.5 py-2 text-left transition"
                  style={{
                    background: active ? 'var(--er-sky-pill)' : 'rgba(255,255,255,0.28)',
                    color: active ? 'var(--er-sky-pill-text)' : 'var(--er-sky-text)',
                    boxShadow: active ? '0 3px 10px rgba(15,23,42,0.10)' : 'none',
                  }}
                >
                  <div className="truncate text-[12px] font-semibold">{p.label}</div>
                  <div className="font-metric mt-0.5 text-[10.5px] opacity-70">{p.desc}</div>
                </button>
              )
            })}
          </div>

          {/* Compact Scale Mode, FPS, Codec & HiDPI Footer */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-dashed border-[var(--er-sky-divider)] pt-2.5 text-[11px]">
            <div className="flex items-center gap-1">
              {([
                { id: 'large', label: '较大文字' },
                { id: 'balanced', label: '默认' },
                { id: 'compact', label: '更多空间' },
              ] as const).map((m) => {
                const active = (secondScreen.scaleMode || 'balanced') === m.id
                return (
                  <button
                    key={m.id}
                    type="button"
                    onClick={() => void setSecondScreenScaleMode(m.id)}
                    className={`rounded-full px-2.5 py-1 font-medium transition ${
                      active
                        ? 'bg-[var(--er-sky-pill)] font-semibold text-[var(--er-sky-pill-text)]'
                        : 'bg-white/25 text-[var(--er-sky-text)] hover:bg-white/40'
                    }`}
                  >
                    {m.label}
                  </button>
                )
              })}
            </div>

            <div className="flex items-center gap-1.5">
              {([60, 120] as const).map((fps) => (
                <button
                  key={fps}
                  type="button"
                  onClick={() => setSecondScreen((p) => ({ ...p, frameRate: fps }))}
                  className={`font-metric rounded-full px-2 py-1 font-semibold transition ${
                    secondScreen.frameRate === fps
                      ? 'bg-[var(--er-sky-pill)] text-[var(--er-sky-pill-text)]'
                      : 'bg-white/25 text-[var(--er-sky-text)] hover:bg-white/40'
                  }`}
                >
                  {fps}Hz
                </button>
              ))}
              <button
                type="button"
                onClick={() => setCodec((c) => (c === 'jpeg' ? 'h264' : 'jpeg'))}
                className="font-metric rounded-full bg-white/30 px-2.5 py-1 font-medium text-[var(--er-sky-text)] hover:bg-white/45"
                title="切换图像编码流"
              >
                {codec === 'jpeg' ? 'JPEG' : 'H.264'}
              </button>
              <button
                type="button"
                onClick={() => setHiDPI((v) => !v)}
                className={`font-metric rounded-full px-2.5 py-1 font-medium transition ${
                  hiDPI
                    ? 'bg-[var(--er-sky-pill)] font-semibold text-[var(--er-sky-pill-text)]'
                    : 'bg-white/25 text-[var(--er-sky-text)]'
                }`}
              >
                HiDPI {hiDPI ? 'ON' : 'OFF'}
              </button>
            </div>
          </div>
        </div>
      </div>
        </div>
      </div>
    </div>
  )
}
