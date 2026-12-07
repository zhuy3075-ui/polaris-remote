package com.polaris.tv;

import android.app.Activity;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.Rect;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.media.MediaCodec;
import android.media.MediaFormat;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.util.Base64;
import android.util.Log;
import android.view.Display;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.Surface;
import android.view.SurfaceHolder;
import android.view.SurfaceView;
import android.view.View;
import android.view.WindowManager;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.net.DatagramPacket;
import java.net.DatagramSocket;
import java.net.InetAddress;
import java.net.InterfaceAddress;
import java.net.NetworkInterface;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.Enumeration;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicReference;

public class MainActivity extends Activity implements SurfaceHolder.Callback {
    private static final String TAG = "PolarisTV";
    private static final String PREFS_NAME = "polaris_tv_prefs";
    private static final String KEY_LAST_SERVER = "last_server";

    private static final int MODE_NONE = 0;
    private static final int MODE_JPEG = 1;
    private static final int MODE_CODEC = 2;

    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final ExecutorService ioExecutor = Executors.newSingleThreadExecutor();
    private final ExecutorService decodeExecutor = Executors.newSingleThreadExecutor();
    private final AtomicReference<byte[]> pendingJpeg = new AtomicReference<>(null);
    private volatile boolean jpegDecodeScheduled = false;

    private final Object surfaceLock = new Object();
    private final Paint blitPaint = new Paint(Paint.FILTER_BITMAP_FLAG);

    private FrameLayout surfaceContainer;
    private SurfaceView activeSurfaceView;
    private volatile int surfaceMode = MODE_NONE;
    private volatile boolean surfaceReady = false;
    private volatile int fixedSurfaceW = 0;
    private volatile int fixedSurfaceH = 0;
    private volatile boolean surfaceSwitchPending = false;

    private LinearLayout waitingOverlay;
    private TextView waitTitle;
    private TextView waitSub;
    private TextView hudBar;

    private volatile boolean destroyed = false;
    private volatile boolean hasRenderedFrame = false;
    private volatile boolean hudPinned = false;
    private volatile int scalePresetIndex = 0; // 0=4K HiDPI(balanced), 1=2K HiDPI(compact), 2=Large Couch(large)

    private int physWidth = 3840;
    private int physHeight = 2160;
    private volatile int renderWidth = 0;
    private volatile int renderHeight = 0;

    private volatile String activeServerWs = "";
    private volatile String activeToken = "";
    private volatile String activeCodecLabel = "待命";
    private volatile WsClient wsClient;

    private MediaCodec mediaCodec;
    private String configuredMime = "";
    private byte[] lastCsd0 = null;
    private byte[] lastCsd1 = null;
    private boolean seenKeyframe = false;
    private long videoPtsUs = 0L;
    private long lastKeyframeReqMs = 0L;

    private long fpsWindowStartMs = 0L;
    private int fpsCounter = 0;
    private int currentFps = 0;

    private final Runnable hideHudTask = () -> {
        if (!hudPinned && hasRenderedFrame && hudBar != null) {
            hudBar.setVisibility(View.GONE);
        }
    };

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        applyImmersiveFullscreen();
        detectPhysicalDisplaySize();
        buildUi();
        attachSurfaceForMode(MODE_JPEG);
        handleServerIntent(getIntent());
        startDiscoveryAndConnect();
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleServerIntent(intent);
        reconnectSoon(50);
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) applyImmersiveFullscreen();
    }

    private void applyImmersiveFullscreen() {
        View decor = getWindow().getDecorView();
        decor.setSystemUiVisibility(
                View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                        | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
                        | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                        | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                        | View.SYSTEM_UI_FLAG_FULLSCREEN
                        | View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
        );
    }

    private void detectPhysicalDisplaySize() {
        try {
            Display display = getWindowManager().getDefaultDisplay();
            Display.Mode mode = display.getMode();
            if (mode != null && mode.getPhysicalWidth() > 0 && mode.getPhysicalHeight() > 0) {
                physWidth = mode.getPhysicalWidth();
                physHeight = mode.getPhysicalHeight();
            }
        } catch (Throwable t) {
            Log.w(TAG, "detectPhysicalDisplaySize failed", t);
        }
    }

    private void buildUi() {
        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(Color.parseColor("#050811"));

        surfaceContainer = new FrameLayout(this);
        surfaceContainer.setBackgroundColor(Color.parseColor("#050811"));
        root.addView(surfaceContainer, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
        ));

        waitingOverlay = new LinearLayout(this);
        waitingOverlay.setOrientation(LinearLayout.VERTICAL);
        waitingOverlay.setGravity(Gravity.CENTER);
        waitingOverlay.setBackgroundColor(Color.parseColor("#081020"));
        waitingOverlay.setPadding(64, 48, 64, 48);

        TextView badge = new TextView(this);
        badge.setText("POLARIS TV · 原生 4K 硬件图层直出");
        badge.setTextColor(Color.parseColor("#60A5FA"));
        badge.setTextSize(15f);
        badge.setTypeface(Typeface.DEFAULT_BOLD);
        badge.setGravity(Gravity.CENTER);
        waitingOverlay.addView(badge);

        waitTitle = new TextView(this);
        waitTitle.setText("正在扫描局域网内的 Polaris 电脑...");
        waitTitle.setTextColor(Color.WHITE);
        waitTitle.setTextSize(26f);
        waitTitle.setTypeface(Typeface.DEFAULT_BOLD);
        waitTitle.setGravity(Gravity.CENTER);
        waitTitle.setPadding(0, 22, 0, 12);
        waitingOverlay.addView(waitTitle);

        waitSub = new TextView(this);
        waitSub.setText("物理面板: " + physWidth + "×" + physHeight + " (" + Build.MODEL + ") · 遥控器 OK 信息 / ↓ 切换桌面大小 / → 重连");
        waitSub.setTextColor(Color.parseColor("#94A3B8"));
        waitSub.setTextSize(15f);
        waitSub.setGravity(Gravity.CENTER);
        waitingOverlay.addView(waitSub);

        root.addView(waitingOverlay, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
        ));

        hudBar = new TextView(this);
        hudBar.setTextColor(Color.WHITE);
        hudBar.setTextSize(13f);
        hudBar.setPadding(24, 12, 24, 12);
        GradientDrawable pill = new GradientDrawable();
        pill.setColor(Color.parseColor("#CC0F172A"));
        pill.setCornerRadius(999f);
        pill.setStroke(2, Color.parseColor("#443B82F6"));
        hudBar.setBackground(pill);
        FrameLayout.LayoutParams hudLp = new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.WRAP_CONTENT,
                FrameLayout.LayoutParams.WRAP_CONTENT
        );
        hudLp.gravity = Gravity.TOP | Gravity.END;
        hudLp.setMargins(24, 24, 24, 24);
        root.addView(hudBar, hudLp);
        updateHudText();

        setContentView(root);
    }

    private void attachSurfaceForMode(int targetMode) {
        synchronized (surfaceLock) {
            if (surfaceMode == targetMode && activeSurfaceView != null) {
                surfaceSwitchPending = false;
                return;
            }
            surfaceReady = false;
            fixedSurfaceW = 0;
            fixedSurfaceH = 0;
            releaseMediaCodec();
            surfaceContainer.removeAllViews();

            SurfaceView sv = new SurfaceView(this);
            sv.getHolder().addCallback(this);
            surfaceContainer.addView(sv, new FrameLayout.LayoutParams(
                    FrameLayout.LayoutParams.MATCH_PARENT,
                    FrameLayout.LayoutParams.MATCH_PARENT
            ));
            activeSurfaceView = sv;
            surfaceMode = targetMode;
            surfaceSwitchPending = false;
        }
    }

    private void requestSurfaceModeSwitch(int targetMode) {
        synchronized (surfaceLock) {
            if (surfaceMode == targetMode || surfaceSwitchPending || destroyed) return;
            surfaceSwitchPending = true;
        }
        mainHandler.post(() -> {
            if (!destroyed) attachSurfaceForMode(targetMode);
        });
    }

    private void handleServerIntent(Intent intent) {
        if (intent == null) return;
        String srv = intent.getStringExtra("server");
        if (srv != null && !srv.trim().isEmpty()) {
            String normalized = normalizeWsBase(srv.trim());
            activeServerWs = normalized;
            getSharedPreferences(PREFS_NAME, MODE_PRIVATE)
                    .edit()
                    .putString(KEY_LAST_SERVER, normalized)
                    .apply();
        }
    }

    private String normalizeWsBase(String raw) {
        String s = raw.trim();
        if (s.startsWith("http://")) s = "ws://" + s.substring(7);
        else if (s.startsWith("https://")) s = "wss://" + s.substring(8);
        else if (!s.startsWith("ws://") && !s.startsWith("wss://")) s = "ws://" + s;
        while (s.endsWith("/")) s = s.substring(0, s.length() - 1);
        return s;
    }

    private void startDiscoveryAndConnect() {
        ioExecutor.execute(() -> {
            if (destroyed) return;
            String target = activeServerWs;
            if (target == null || target.isEmpty()) {
                setWaitingStatus("正在局域网搜寻 Polaris 宿主机...", "UDP 9447 自动发现中");
                target = discoverServerViaUdp();
            }
            if ((target == null || target.isEmpty())) {
                SharedPreferences sp = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
                target = sp.getString(KEY_LAST_SERVER, "");
            }
            if (target == null || target.isEmpty()) {
                setWaitingStatus("暂未发现 Polaris 宿主机", "请在电脑上开启 Polaris，2 秒后自动重试...");
                reconnectSoon(2000);
                return;
            }
            activeServerWs = target;
            connectWebSocket(target);
        });
    }

    private String discoverServerViaUdp() {
        DatagramSocket sock = null;
        try {
            sock = new DatagramSocket();
            sock.setBroadcast(true);
            sock.setSoTimeout(1500);
            byte[] payload = ("{\"type\":\"easyremote:discover\",\"ts\":" + System.currentTimeMillis() + "}")
                    .getBytes(StandardCharsets.UTF_8);

            try {
                sock.send(new DatagramPacket(payload, payload.length, InetAddress.getByName("255.255.255.255"), 9447));
            } catch (Exception ignored) {
            }
            Enumeration<NetworkInterface> ifaces = NetworkInterface.getNetworkInterfaces();
            while (ifaces != null && ifaces.hasMoreElements()) {
                NetworkInterface ni = ifaces.nextElement();
                if (!ni.isUp() || ni.isLoopback()) continue;
                for (InterfaceAddress ia : ni.getInterfaceAddresses()) {
                    InetAddress bcast = ia.getBroadcast();
                    if (bcast != null) {
                        try {
                            sock.send(new DatagramPacket(payload, payload.length, bcast, 9447));
                        } catch (Exception ignored) {
                        }
                    }
                }
            }

            byte[] rxBuf = new byte[4096];
            DatagramPacket pkt = new DatagramPacket(rxBuf, rxBuf.length);
            sock.receive(pkt);
            String jsonStr = new String(pkt.getData(), 0, pkt.getLength(), StandardCharsets.UTF_8);
            JSONObject obj = new JSONObject(jsonStr);
            if ("easyremote:beacon".equals(obj.optString("type"))) {
                int port = obj.optInt("port", 9446);
                JSONArray ips = obj.optJSONArray("lanIps");
                String hostIp = (ips != null && ips.length() > 0)
                        ? ips.optString(0, pkt.getAddress().getHostAddress())
                        : pkt.getAddress().getHostAddress();
                return "ws://" + hostIp + ":" + port;
            }
        } catch (Exception e) {
            Log.d(TAG, "UDP discovery miss: " + e.getMessage());
        } finally {
            if (sock != null) {
                try { sock.close(); } catch (Exception ignored) {}
            }
        }
        return "";
    }

    private void connectWebSocket(String wsBase) {
        if (destroyed) return;
        WsClient old = wsClient;
        if (old != null) old.close();

        setWaitingStatus("正在连接 " + wsBase + "...", "等待副屏会话响应");
        String url = wsBase + "/second-screen-ws";
        WsClient client = new WsClient(url, new WsClient.Listener() {
            @Override
            public void onOpen() {
                sendJoinOrResize("second_screen:join");
            }

            @Override
            public void onTextMessage(String text) {
                handleTextMessage(text);
            }

            @Override
            public void onBinaryMessage(byte[] data) {
                handleBinaryFrame(data);
            }

            @Override
            public void onClosed(String reason) {
                onDisconnected("连接已断开 (" + reason + ")");
            }

            @Override
            public void onError(Exception err) {
                onDisconnected("连接失败: " + (err.getMessage() != null ? err.getMessage() : "network"));
            }
        });
        wsClient = client;
        client.connectAsync();
    }

    private void sendJoinOrResize(String msgType) {
        WsClient c = wsClient;
        if (c == null) return;
        try {
            String scaleMode = scalePresetIndex == 0 ? "balanced" : scalePresetIndex == 1 ? "compact" : "large";
            int cssW = scalePresetIndex == 2 ? 1280 : (scalePresetIndex == 1 ? 2560 : 1920);
            int cssH = scalePresetIndex == 2 ? 720 : (scalePresetIndex == 1 ? 1440 : 1080);

            JSONObject screen = new JSONObject();
            screen.put("cssWidth", cssW);
            screen.put("cssHeight", cssH);
            screen.put("physWidth", physWidth);
            screen.put("physHeight", physHeight);
            screen.put("screenWidth", cssW);
            screen.put("screenHeight", cssH);
            screen.put("dpr", physWidth >= 3000 ? 2 : 1);
            screen.put("orientation", "landscape");
            screen.put("scaleMode", scaleMode);
            screen.put("deviceLabel", Build.MODEL + " (Polaris TV 4K)");

            JSONObject msg = new JSONObject();
            msg.put("type", msgType);
            msg.put("token", activeToken);
            msg.put("screen", screen);
            c.sendText(msg.toString());
        } catch (Exception e) {
            Log.e(TAG, "sendJoinOrResize error", e);
        }
    }

    private void handleTextMessage(String text) {
        try {
            JSONObject msg = new JSONObject(text);
            String type = msg.optString("type");
            if ("second_screen:joined".equals(type)) {
                if (msg.optBoolean("ok")) {
                    JSONObject sess = msg.optJSONObject("session");
                    if (sess != null) {
                        activeToken = sess.optString("token", "");
                    }
                    setWaitingStatus("已接入 Polaris 4K 副屏", "正在拉取真 4K 图层首帧...");
                    requestKeyframe();
                    mainHandler.post(this::updateHudText);
                } else {
                    activeToken = "";
                    String pairCode = msg.optString("pairCode", "");
                    boolean approved = msg.optBoolean("approved", false);
                    if (!pairCode.isEmpty() && !approved) {
                        setWaitingStatus("等待电脑端确认接入 · 配对码 " + pairCode, "请在电脑 Polaris「无线副屏」中点击允许此电视接入");
                    } else {
                        setWaitingStatus("等待电脑端开启「无线副屏」...", "开启后电视将自动上屏");
                    }
                    mainHandler.postDelayed(() -> {
                        if (!destroyed && wsClient != null) sendJoinOrResize("second_screen:join");
                    }, 2000);
                }
            } else if ("second_screen:reconfigured".equals(type)) {
                if (surfaceMode == MODE_CODEC) {
                    synchronized (this) {
                        releaseMediaCodec();
                    }
                    requestKeyframe(true);
                }
                mainHandler.post(this::updateHudText);
            } else if ("second_screen:closed".equals(type)) {
                activeToken = "";
                hasRenderedFrame = false;
                releaseMediaCodec();
                setWaitingStatus("电脑已关闭无线副屏", "再次开启副屏后将自动重连...");
                mainHandler.postDelayed(() -> {
                    if (!destroyed && wsClient != null) sendJoinOrResize("second_screen:join");
                }, 2000);
            } else if ("second_screen:error".equals(type)) {
                setWaitingStatus("宿主机采集异常", msg.optString("message", "请检查电脑端屏幕采集状态"));
            } else if ("second_screen:frame".equals(type)) {
                String b64 = msg.optString("base64", "");
                String dataUrl = msg.optString("dataUrl", "");
                if (b64.isEmpty() && dataUrl.contains(",")) {
                    b64 = dataUrl.substring(dataUrl.indexOf(',') + 1);
                }
                if (!b64.isEmpty()) {
                    byte[] raw = Base64.decode(b64, Base64.DEFAULT);
                    enqueueJpegDecode(raw, 0, raw.length);
                }
            }
        } catch (Exception e) {
            Log.w(TAG, "handleTextMessage error", e);
        }
    }

    private void handleBinaryFrame(byte[] data) {
        if (data == null || data.length <= 6) return;
        int packetType = data[0] & 0xFF;
        int codecId = data[1] & 0xFF;

        if (packetType == 3 || codecId == 3) {
            activeCodecLabel = "JPEG 真 4K 图层";
            enqueueJpegDecode(data, 6, data.length - 6);
            return;
        }

        if (packetType == 1 || packetType == 2) {
            String mime = (codecId == 2) ? MediaFormat.MIMETYPE_VIDEO_HEVC : MediaFormat.MIMETYPE_VIDEO_AVC;
            activeCodecLabel = (codecId == 2) ? "H.265 硬解" : "H.264 硬解";
            decodeHardwareVideoFrame(mime, packetType == 1, data, 6, data.length - 6);
        }
    }

    private void enqueueJpegDecode(byte[] buf, int off, int len) {
        if (surfaceMode != MODE_JPEG) {
            requestSurfaceModeSwitch(MODE_JPEG);
            return;
        }
        byte[] copy = new byte[len];
        System.arraycopy(buf, off, copy, 0, len);
        pendingJpeg.set(copy);
        if (jpegDecodeScheduled) return;
        jpegDecodeScheduled = true;
        decodeExecutor.execute(() -> {
            while (!destroyed) {
                byte[] next = pendingJpeg.getAndSet(null);
                if (next == null) {
                    jpegDecodeScheduled = false;
                    if (pendingJpeg.get() == null) break;
                    jpegDecodeScheduled = true;
                    continue;
                }
                BitmapFactory.Options opts = new BitmapFactory.Options();
                opts.inScaled = false;
                opts.inPreferredConfig = Bitmap.Config.ARGB_8888;
                Bitmap bmp = BitmapFactory.decodeByteArray(next, 0, next.length, opts);
                if (bmp != null) {
                    try {
                        drawBitmapDirectTo4kSurface(bmp);
                    } finally {
                        bmp.recycle();
                    }
                }
                sendBinaryAck();
            }
        });
    }

    private void drawBitmapDirectTo4kSurface(Bitmap bmp) {
        final int bw = bmp.getWidth();
        final int bh = bmp.getHeight();
        synchronized (surfaceLock) {
            if (destroyed || surfaceMode != MODE_JPEG || !surfaceReady || activeSurfaceView == null) {
                return;
            }
            SurfaceHolder holder = activeSurfaceView.getHolder();
            if (fixedSurfaceW != bw || fixedSurfaceH != bh) {
                fixedSurfaceW = bw;
                fixedSurfaceH = bh;
                mainHandler.post(() -> {
                    synchronized (surfaceLock) {
                        if (!destroyed && surfaceMode == MODE_JPEG && activeSurfaceView != null) {
                            activeSurfaceView.getHolder().setFixedSize(bw, bh);
                        }
                    }
                });
            }
            Surface surface = holder.getSurface();
            if (surface == null || !surface.isValid()) return;

            Canvas canvas = null;
            try {
                canvas = surface.lockHardwareCanvas();
            } catch (Throwable t) {
                try {
                    canvas = holder.lockCanvas();
                } catch (Throwable ignored) {
                }
            }
            if (canvas == null) return;
            try {
                int cw = canvas.getWidth();
                int ch = canvas.getHeight();
                if (cw > 0 && ch > 0) {
                    if (renderWidth != cw || renderHeight != ch) {
                        renderWidth = cw;
                        renderHeight = ch;
                        Log.i(TAG, "SurfaceView JPEG canvas size=" + cw + "x" + ch + " bitmap=" + bw + "x" + bh);
                    }
                    canvas.drawBitmap(bmp, null, new Rect(0, 0, cw, ch), blitPaint);
                }
            } finally {
                try {
                    surface.unlockCanvasAndPost(canvas);
                } catch (Throwable ignored) {
                }
            }
        }
        mainHandler.post(this::markFrameRendered);
    }

    private static final class ParsedAnnexB {
        byte[] csd0;
        byte[] csd1;
        byte[] slices;
    }

    private static int findStartCode(byte[] buf, int from, int end, int[] scLenOut) {
        for (int i = from; i <= end - 3; i++) {
            if (buf[i] == 0 && buf[i + 1] == 0) {
                if (buf[i + 2] == 1) {
                    scLenOut[0] = 3;
                    return i;
                }
                if (i <= end - 4 && buf[i + 2] == 0 && buf[i + 3] == 1) {
                    scLenOut[0] = 4;
                    return i;
                }
            }
        }
        return -1;
    }

    private static ParsedAnnexB parseAnnexB(byte[] buf, int off, int len, boolean isHevc) {
        ParsedAnnexB out = new ParsedAnnexB();
        ByteArrayOutputStream csd0Buf = new ByteArrayOutputStream();
        ByteArrayOutputStream csd1Buf = new ByteArrayOutputStream();
        ByteArrayOutputStream sliceBuf = new ByteArrayOutputStream();
        int end = off + len;
        int[] scLen = new int[1];
        int pos = findStartCode(buf, off, end, scLen);
        while (pos >= 0 && pos < end) {
            int nalStart = pos + scLen[0];
            int[] nextScLen = new int[1];
            int nextPos = findStartCode(buf, nalStart, end, nextScLen);
            int nalEnd = (nextPos >= 0) ? nextPos : end;
            int nalLen = nalEnd - nalStart;
            if (nalLen > 0) {
                int hdr = buf[nalStart] & 0xFF;
                if (isHevc) {
                    int nalType = (hdr >> 1) & 0x3F;
                    if (nalType == 32 || nalType == 33 || nalType == 34) {
                        csd0Buf.write(0); csd0Buf.write(0); csd0Buf.write(0); csd0Buf.write(1);
                        csd0Buf.write(buf, nalStart, nalLen);
                    } else {
                        sliceBuf.write(0); sliceBuf.write(0); sliceBuf.write(0); sliceBuf.write(1);
                        sliceBuf.write(buf, nalStart, nalLen);
                    }
                } else {
                    int nalType = hdr & 0x1F;
                    if (nalType == 7) {
                        csd0Buf.write(0); csd0Buf.write(0); csd0Buf.write(0); csd0Buf.write(1);
                        csd0Buf.write(buf, nalStart, nalLen);
                    } else if (nalType == 8) {
                        csd1Buf.write(0); csd1Buf.write(0); csd1Buf.write(0); csd1Buf.write(1);
                        csd1Buf.write(buf, nalStart, nalLen);
                    } else {
                        sliceBuf.write(0); sliceBuf.write(0); sliceBuf.write(0); sliceBuf.write(1);
                        sliceBuf.write(buf, nalStart, nalLen);
                    }
                }
            }
            pos = nextPos;
            scLen[0] = nextScLen[0];
        }
        if (csd0Buf.size() > 0) out.csd0 = csd0Buf.toByteArray();
        if (csd1Buf.size() > 0) out.csd1 = csd1Buf.toByteArray();
        out.slices = sliceBuf.size() > 0 ? sliceBuf.toByteArray() : null;
        return out;
    }

    private void drainCodecOutputs(long firstTimeoutUs) {
        if (mediaCodec == null) return;
        MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
        long timeoutUs = firstTimeoutUs;
        while (true) {
            int outIdx = mediaCodec.dequeueOutputBuffer(info, timeoutUs);
            timeoutUs = 0L;
            if (outIdx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                MediaFormat outFmt = mediaCodec.getOutputFormat();
                int ow = outFmt.getInteger(MediaFormat.KEY_WIDTH);
                int oh = outFmt.getInteger(MediaFormat.KEY_HEIGHT);
                if (outFmt.containsKey("crop-right") && outFmt.containsKey("crop-left")) {
                    ow = outFmt.getInteger("crop-right") - outFmt.getInteger("crop-left") + 1;
                }
                if (outFmt.containsKey("crop-bottom") && outFmt.containsKey("crop-top")) {
                    oh = outFmt.getInteger("crop-bottom") - outFmt.getInteger("crop-top") + 1;
                }
                renderWidth = ow;
                renderHeight = oh;
                Log.i(TAG, "MediaCodec output format=" + ow + "x" + oh);
                mainHandler.post(this::updateHudText);
            } else if (outIdx >= 0) {
                mediaCodec.releaseOutputBuffer(outIdx, true);
                mainHandler.post(this::markFrameRendered);
            } else {
                break;
            }
        }
    }

    private synchronized void decodeHardwareVideoFrame(String mime, boolean isKey, byte[] buf, int off, int len) {
        if (surfaceMode != MODE_CODEC) {
            requestSurfaceModeSwitch(MODE_CODEC);
            return;
        }
        Surface surface;
        synchronized (surfaceLock) {
            if (!surfaceReady || activeSurfaceView == null) return;
            surface = activeSurfaceView.getHolder().getSurface();
            if (surface == null || !surface.isValid()) return;
        }

        try {
            boolean isHevc = MediaFormat.MIMETYPE_VIDEO_HEVC.equals(mime);
            ParsedAnnexB parsed = isKey ? parseAnnexB(buf, off, len, isHevc) : null;
            boolean csdChanged = false;
            if (parsed != null && parsed.csd0 != null) {
                if (!Arrays.equals(parsed.csd0, lastCsd0) || !Arrays.equals(parsed.csd1, lastCsd1)) {
                    csdChanged = true;
                }
            }

            if (mediaCodec == null || !mime.equals(configuredMime) || csdChanged) {
                if (!isKey) {
                    requestKeyframe(false);
                    return;
                }
                releaseMediaCodec();
                int initW = Math.max(1920, physWidth);
                int initH = Math.max(1080, physHeight);
                MediaFormat fmt = MediaFormat.createVideoFormat(mime, initW, initH);
                fmt.setInteger(MediaFormat.KEY_MAX_WIDTH, initW);
                fmt.setInteger(MediaFormat.KEY_MAX_HEIGHT, initH);
                fmt.setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, 2 * 1024 * 1024);
                if (parsed != null && parsed.csd0 != null) {
                    fmt.setByteBuffer("csd-0", ByteBuffer.wrap(parsed.csd0));
                    lastCsd0 = parsed.csd0;
                }
                if (parsed != null && parsed.csd1 != null) {
                    fmt.setByteBuffer("csd-1", ByteBuffer.wrap(parsed.csd1));
                    lastCsd1 = parsed.csd1;
                }
                if (Build.VERSION.SDK_INT >= 23) {
                    try { fmt.setInteger(MediaFormat.KEY_OPERATING_RATE, 120); } catch (Throwable ignored) {}
                }
                if (Build.VERSION.SDK_INT >= 30) {
                    fmt.setInteger(MediaFormat.KEY_LOW_LATENCY, 1);
                }
                MediaCodec dec = MediaCodec.createDecoderByType(mime);
                dec.configure(fmt, surface, null, 0);
                dec.start();
                mediaCodec = dec;
                configuredMime = mime;
                seenKeyframe = false;
                Log.i(TAG, "MediaCodec configured mime=" + mime
                        + " csd0=" + (lastCsd0 != null ? lastCsd0.length : 0)
                        + " csd1=" + (lastCsd1 != null ? lastCsd1.length : 0));
            }

            if (!seenKeyframe) {
                if (!isKey) {
                    requestKeyframe(false);
                    return;
                }
                seenKeyframe = true;
            }

            byte[] feedArr = (isKey && parsed != null && parsed.slices != null && lastCsd0 != null)
                    ? parsed.slices
                    : buf;
            int feedOff = (feedArr == buf) ? off : 0;
            int feedLen = (feedArr == buf) ? len : feedArr.length;

            // Drain any finished output buffers first so input slots stay free on MediaTek OMX decoders
            drainCodecOutputs(0L);

            int inIdx = mediaCodec.dequeueInputBuffer(20000);
            if (inIdx < 0) {
                drainCodecOutputs(4000L);
                inIdx = mediaCodec.dequeueInputBuffer(20000);
            }
            if (inIdx < 0) {
                // NEVER silently skip a P-frame and keep decoding later P-frames (causes macroblock garble!)
                Log.w(TAG, "MediaCodec input buffer busy; waiting for fresh keyframe");
                seenKeyframe = false;
                requestKeyframe(false);
                return;
            }

            ByteBuffer inBuf = mediaCodec.getInputBuffer(inIdx);
            if (inBuf == null || inBuf.capacity() < feedLen) {
                mediaCodec.queueInputBuffer(inIdx, 0, 0, videoPtsUs, 0);
                Log.w(TAG, "MediaCodec input buffer too small: cap=" + (inBuf != null ? inBuf.capacity() : 0) + " need=" + feedLen);
                seenKeyframe = false;
                requestKeyframe(false);
                return;
            }
            inBuf.clear();
            inBuf.put(feedArr, feedOff, feedLen);
            videoPtsUs += 16666L;
            mediaCodec.queueInputBuffer(
                    inIdx,
                    0,
                    feedLen,
                    videoPtsUs,
                    isKey ? MediaCodec.BUFFER_FLAG_KEY_FRAME : 0
            );

            long drainTimeoutUs = (isKey || !hasRenderedFrame) ? 16000L : 2000L;
            drainCodecOutputs(drainTimeoutUs);
        } catch (Throwable t) {
            Log.e(TAG, "MediaCodec decode error", t);
            releaseMediaCodec();
            requestKeyframe(true);
        }
    }

    private void sendBinaryAck() {
        WsClient c = wsClient;
        if (c != null) {
            c.sendBinary(new byte[]{(byte) 0xAC});
        }
    }

    private void requestKeyframe() {
        requestKeyframe(false);
    }

    private void requestKeyframe(boolean force) {
        WsClient c = wsClient;
        if (c == null || activeToken.isEmpty()) return;
        long now = System.currentTimeMillis();
        if (!force && now - lastKeyframeReqMs < 350L) return;
        lastKeyframeReqMs = now;
        try {
            JSONObject msg = new JSONObject();
            msg.put("type", "second_screen:request_keyframe");
            msg.put("token", activeToken);
            c.sendText(msg.toString());
        } catch (Exception ignored) {
        }
    }

    private void markFrameRendered() {
        if (!hasRenderedFrame) {
            hasRenderedFrame = true;
            waitingOverlay.setVisibility(View.GONE);
            updateHudText();
            mainHandler.removeCallbacks(hideHudTask);
            mainHandler.postDelayed(hideHudTask, 3500);
        }
        long now = System.currentTimeMillis();
        if (fpsWindowStartMs == 0L) fpsWindowStartMs = now;
        fpsCounter++;
        if (now - fpsWindowStartMs >= 1000L) {
            currentFps = fpsCounter;
            fpsCounter = 0;
            fpsWindowStartMs = now;
            updateHudText();
        }
    }

    private void updateHudText() {
        if (hudBar == null) return;
        String host = activeServerWs.replace("ws://", "").replace("wss://", "");
        if (host.isEmpty()) host = "发现中";
        int w = renderWidth > 0 ? renderWidth : physWidth;
        int h = renderHeight > 0 ? renderHeight : physHeight;
        hudBar.setText("Polaris TV · " + w + "×" + h + " · " + currentFps + " FPS · " + activeCodecLabel + " · " + host);
    }

    private void setWaitingStatus(String title, String sub) {
        mainHandler.post(() -> {
            if (destroyed) return;
            if (!hasRenderedFrame) {
                waitingOverlay.setVisibility(View.VISIBLE);
            }
            waitTitle.setText(title);
            waitSub.setText(sub);
            updateHudText();
        });
    }

    private void onDisconnected(String reason) {
        hasRenderedFrame = false;
        releaseMediaCodec();
        setWaitingStatus(reason, "2 秒后自动重连 Polaris 宿主机...");
        reconnectSoon(2000);
    }

    private void reconnectSoon(long delayMs) {
        if (destroyed) return;
        mainHandler.postDelayed(() -> {
            if (!destroyed) startDiscoveryAndConnect();
        }, delayMs);
    }

    private void releaseMediaCodec() {
        seenKeyframe = false;
        configuredMime = "";
        lastCsd0 = null;
        lastCsd1 = null;
        if (mediaCodec != null) {
            try { mediaCodec.stop(); } catch (Throwable ignored) {}
            try { mediaCodec.release(); } catch (Throwable ignored) {}
            mediaCodec = null;
        }
    }

    @Override
    public boolean onKeyDown(int keyCode, KeyEvent event) {
        if (keyCode == KeyEvent.KEYCODE_DPAD_CENTER
                || keyCode == KeyEvent.KEYCODE_ENTER
                || keyCode == KeyEvent.KEYCODE_MENU) {
            hudPinned = !hudPinned;
            hudBar.setVisibility(hudPinned ? View.VISIBLE : View.GONE);
            updateHudText();
            return true;
        }
        if (keyCode == KeyEvent.KEYCODE_DPAD_DOWN) {
            scalePresetIndex = (scalePresetIndex + 1) % 3;
            sendJoinOrResize("second_screen:resize");
            hudBar.setVisibility(View.VISIBLE);
            updateHudText();
            mainHandler.removeCallbacks(hideHudTask);
            mainHandler.postDelayed(hideHudTask, 3000);
            return true;
        }
        if (keyCode == KeyEvent.KEYCODE_DPAD_RIGHT) {
            activeServerWs = "";
            startDiscoveryAndConnect();
            return true;
        }
        return super.onKeyDown(keyCode, event);
    }

    @Override
    public void surfaceCreated(SurfaceHolder holder) {
        boolean needKeyframe = false;
        synchronized (surfaceLock) {
            surfaceReady = true;
            needKeyframe = (surfaceMode == MODE_CODEC);
        }
        if (needKeyframe) {
            requestKeyframe();
        }
    }

    @Override
    public void surfaceChanged(SurfaceHolder holder, int format, int width, int height) {
        synchronized (surfaceLock) {
            surfaceReady = true;
        }
    }

    @Override
    public void surfaceDestroyed(SurfaceHolder holder) {
        synchronized (surfaceLock) {
            surfaceReady = false;
            releaseMediaCodec();
        }
    }

    @Override
    protected void onDestroy() {
        destroyed = true;
        mainHandler.removeCallbacksAndMessages(null);
        if (wsClient != null) wsClient.close();
        synchronized (surfaceLock) {
            surfaceReady = false;
            releaseMediaCodec();
        }
        ioExecutor.shutdownNow();
        decodeExecutor.shutdownNow();
        super.onDestroy();
    }
}
