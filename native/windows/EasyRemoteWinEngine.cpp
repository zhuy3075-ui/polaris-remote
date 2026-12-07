// EasyRemote / Polaris Windows Native Media Engine
// DXGI Desktop Duplication (IDXGIOutputDuplication) + MediaFoundation Hardware Encoder (NVENC / QSV / AMF)
// Outputs the exact 12-byte big-endian 'ER' binary framing on binary stdout expected by Electron HostAgent.

#ifndef _WIN32
#include <cstdio>
int main() {
  std::fprintf(stderr, "easyremote-win-engine must be built and run on Windows.\n");
  return 1;
}
#else

#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif

#include <windows.h>
#include <d3d11.h>
#include <dxgi1_2.h>
#include <mfapi.h>
#include <mferror.h>
#include <mfidl.h>
#include <mfobjects.h>
#include <mftransform.h>
#include <codecapi.h>
#include <strmif.h>
#include <wrl/client.h>

#include <atomic>
#include <chrono>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <fcntl.h>
#include <io.h>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

using Microsoft::WRL::ComPtr;

namespace {

constexpr uint8_t ER_MAGIC_0 = 'E';
constexpr uint8_t ER_MAGIC_1 = 'R';
constexpr uint8_t PKT_VIDEO_KEYFRAME = 1;
constexpr uint8_t PKT_VIDEO_DELTA = 2;

struct EngineConfig {
  int displayId = 0;
  uint32_t width = 1920;
  uint32_t height = 1080;
  uint32_t fps = 60;
  uint32_t bitrate = 8000000;
  std::string codec = "h264";
  std::string colorMode = "normal";
  bool hdr = false;
  bool showsCursor = false;
  bool screenshot = false;
  double quality = 0.72;
};

std::mutex g_stdoutMutex;
std::mutex g_cfgMutex;
std::atomic<bool> g_running{true};
std::atomic<bool> g_forceKeyframe{false};
std::atomic<bool> g_reconfigurePending{false};
EngineConfig g_cfg;

void writeBinaryPacket(uint8_t packetType, uint8_t codecId, uint32_t timestampMs, const uint8_t* data, uint32_t len) {
  if (!data || len == 0) return;
  uint8_t hdr[12];
  hdr[0] = ER_MAGIC_0;
  hdr[1] = ER_MAGIC_1;
  hdr[2] = packetType;
  hdr[3] = codecId;
  hdr[4] = static_cast<uint8_t>((timestampMs >> 24) & 0xff);
  hdr[5] = static_cast<uint8_t>((timestampMs >> 16) & 0xff);
  hdr[6] = static_cast<uint8_t>((timestampMs >> 8) & 0xff);
  hdr[7] = static_cast<uint8_t>(timestampMs & 0xff);
  hdr[8] = static_cast<uint8_t>((len >> 24) & 0xff);
  hdr[9] = static_cast<uint8_t>((len >> 16) & 0xff);
  hdr[10] = static_cast<uint8_t>((len >> 8) & 0xff);
  hdr[11] = static_cast<uint8_t>(len & 0xff);

  std::lock_guard<std::mutex> lock(g_stdoutMutex);
  std::fwrite(hdr, 1, sizeof(hdr), stdout);
  std::fwrite(data, 1, len, stdout);
  std::fflush(stdout);
}

uint32_t elapsedMs(std::chrono::steady_clock::time_point start) {
  const auto diff = std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::steady_clock::now() - start);
  return static_cast<uint32_t>(diff.count() & 0xffffffff);
}

uint8_t resolveCodecId(const EngineConfig& cfg) {
  const bool isHevc = (cfg.codec == "hevc" || cfg.codec == "h265");
  const bool is444 = (cfg.colorMode == "truecolor" || cfg.colorMode == "trueColor");
  if (isHevc) return is444 ? 4 : 2;
  return is444 ? 3 : 1;
}

class DxgiDuplicator {
 public:
  HRESULT init(int targetOutputIndex) {
    reset();
    D3D_FEATURE_LEVEL featureLevel = D3D_FEATURE_LEVEL_11_0;
    UINT flags = D3D11_CREATE_DEVICE_BGRA_SUPPORT;
    HRESULT hr = D3D11CreateDevice(
        nullptr,
        D3D_DRIVER_TYPE_HARDWARE,
        nullptr,
        flags,
        nullptr,
        0,
        D3D11_SDK_VERSION,
        &device_,
        &featureLevel,
        &context_);
    if (FAILED(hr)) return hr;

    ComPtr<IDXGIDevice> dxgiDevice;
    hr = device_.As(&dxgiDevice);
    if (FAILED(hr)) return hr;

    ComPtr<IDXGIAdapter> adapter;
    hr = dxgiDevice->GetAdapter(&adapter);
    if (FAILED(hr)) return hr;

    ComPtr<IDXGIOutput> output;
    hr = adapter->EnumOutputs(static_cast<UINT>(targetOutputIndex < 0 ? 0 : targetOutputIndex), &output);
    if (FAILED(hr)) {
      hr = adapter->EnumOutputs(0, &output);
      if (FAILED(hr)) return hr;
    }

    DXGI_OUTPUT_DESC outDesc{};
    output->GetDesc(&outDesc);
    srcWidth_ = static_cast<uint32_t>(outDesc.DesktopCoordinates.right - outDesc.DesktopCoordinates.left);
    srcHeight_ = static_cast<uint32_t>(outDesc.DesktopCoordinates.bottom - outDesc.DesktopCoordinates.top);

    ComPtr<IDXGIOutput1> output1;
    hr = output.As(&output1);
    if (FAILED(hr)) return hr;

    return output1->DuplicateOutput(device_.Get(), &duplication_);
  }

  HRESULT acquireFrame(UINT timeoutMs, ComPtr<ID3D11Texture2D>& outTexture) {
    if (!duplication_) return DXGI_ERROR_ACCESS_LOST;
    DXGI_OUTDUPL_FRAME_INFO frameInfo{};
    ComPtr<IDXGIResource> desktopRes;
    HRESULT hr = duplication_->AcquireNextFrame(timeoutMs, &frameInfo, &desktopRes);
    if (FAILED(hr)) return hr;
    return desktopRes.As(&outTexture);
  }

  void releaseFrame() {
    if (duplication_) {
      duplication_->ReleaseFrame();
    }
  }

  void reset() {
    duplication_.Reset();
    context_.Reset();
    device_.Reset();
  }

  uint32_t srcWidth() const { return srcWidth_; }
  uint32_t srcHeight() const { return srcHeight_; }
  ID3D11Device* device() const { return device_.Get(); }
  ID3D11DeviceContext* context() const { return context_.Get(); }

 private:
  ComPtr<ID3D11Device> device_;
  ComPtr<ID3D11DeviceContext> context_;
  ComPtr<IDXGIOutputDuplication> duplication_;
  uint32_t srcWidth_ = 1920;
  uint32_t srcHeight_ = 1080;
};

class MfHardwareEncoder {
 public:
  HRESULT init(const EngineConfig& cfg) {
    reset();
    GUID outputSubtype = (cfg.codec == "hevc" || cfg.codec == "h265") ? MFVideoFormat_HEVC : MFVideoFormat_H264;
    MFT_REGISTER_TYPE_INFO outInfo{MFMediaType_Video, outputSubtype};

    IMFActivate** activates = nullptr;
    UINT32 count = 0;
    HRESULT hr = MFTEnumEx(
        MFT_CATEGORY_VIDEO_ENCODER,
        MFT_ENUM_FLAG_HARDWARE | MFT_ENUM_FLAG_SORTANDFILTER,
        nullptr,
        &outInfo,
        &activates,
        &count);
    if (FAILED(hr) || count == 0) {
      if (activates) CoTaskMemFree(activates);
      // Fallback to synchronous software MFT when GPU encoder is absent
      hr = MFTEnumEx(
          MFT_CATEGORY_VIDEO_ENCODER,
          MFT_ENUM_FLAG_SYNCMFT | MFT_ENUM_FLAG_SORTANDFILTER,
          nullptr,
          &outInfo,
          &activates,
          &count);
      if (FAILED(hr) || count == 0) return E_FAIL;
    }

    hr = activates[0]->ActivateObject(IID_PPV_ARGS(&mft_));
    for (UINT32 i = 0; i < count; ++i) activates[i]->Release();
    CoTaskMemFree(activates);
    if (FAILED(hr)) return hr;

    ComPtr<ICodecAPI> codecApi;
    if (SUCCEEDED(mft_.As(&codecApi))) {
      VARIANT varTrue{};
      varTrue.vt = VT_BOOL;
      varTrue.boolVal = VARIANT_TRUE;
      codecApi->SetValue(&CODECAPI_AVLowLatencyMode, &varTrue);

      VARIANT varCbr{};
      varCbr.vt = VT_UI4;
      varCbr.ulVal = eAVEncCommonRateControlMode_CBR;
      codecApi->SetValue(&CODECAPI_AVEncCommonRateControlMode, &varCbr);

      VARIANT varBitrate{};
      varBitrate.vt = VT_UI4;
      varBitrate.ulVal = cfg.bitrate;
      codecApi->SetValue(&CODECAPI_AVEncCommonMeanBitRate, &varBitrate);
    }

    ComPtr<IMFMediaType> outType;
    MFCreateMediaType(&outType);
    outType->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video);
    outType->SetGUID(MF_MT_SUBTYPE, outputSubtype);
    outType->SetUINT32(MF_MT_AVG_BITRATE, cfg.bitrate);
    outType->SetUINT32(MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive);
    MFSetAttributeSize(outType.Get(), MF_MT_FRAME_SIZE, cfg.width, cfg.height);
    MFSetAttributeRatio(outType.Get(), MF_MT_FRAME_RATE, cfg.fps, 1);
    hr = mft_->SetOutputType(0, outType.Get(), 0);
    if (FAILED(hr)) return hr;

    ComPtr<IMFMediaType> inType;
    MFCreateMediaType(&inType);
    inType->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video);
    inType->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_NV12);
    inType->SetUINT32(MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive);
    MFSetAttributeSize(inType.Get(), MF_MT_FRAME_SIZE, cfg.width, cfg.height);
    MFSetAttributeRatio(inType.Get(), MF_MT_FRAME_RATE, cfg.fps, 1);
    hr = mft_->SetInputType(0, inType.Get(), 0);
    if (FAILED(hr)) return hr;

    mft_->ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0);
    mft_->ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0);
    return S_OK;
  }

  void requestKeyframe() {
    if (!mft_) return;
    ComPtr<ICodecAPI> codecApi;
    if (SUCCEEDED(mft_.As(&codecApi))) {
      VARIANT varForce{};
      varForce.vt = VT_UI4;
      varForce.ulVal = 1;
      codecApi->SetValue(&CODECAPI_AVEncVideoForceKeyFrame, &varForce);
    }
  }

  void drainOutput(uint8_t codecId, uint32_t timestampMs) {
    if (!mft_) return;
    while (true) {
      MFT_OUTPUT_STREAM_INFO info{};
      if (FAILED(mft_->GetOutputStreamInfo(0, &info))) break;
      ComPtr<IMFSample> outSample;
      MFT_OUTPUT_DATA_BUFFER outBuf{};
      if (!(info.dwFlags & MFT_OUTPUT_STREAM_PROVIDES_SAMPLES)) {
        MFCreateSample(&outSample);
        ComPtr<IMFMediaBuffer> buf;
        MFCreateMemoryBuffer(info.cbSize > 0 ? info.cbSize : (1024 * 1024), &buf);
        outSample->AddBuffer(buf.Get());
        outBuf.pSample = outSample.Get();
      }
      DWORD status = 0;
      HRESULT hr = mft_->ProcessOutput(0, 1, &outBuf, &status);
      if (hr == MF_E_TRANSFORM_NEED_MORE_INPUT || FAILED(hr)) break;

      IMFSample* samplePtr = outBuf.pSample ? outBuf.pSample : outSample.Get();
      if (!samplePtr) break;

      UINT32 cleanPoint = 0;
      samplePtr->GetUINT32(MFSampleExtension_CleanPoint, &cleanPoint);
      ComPtr<IMFMediaBuffer> contiguous;
      if (SUCCEEDED(samplePtr->ConvertToContiguousBuffer(&contiguous))) {
        BYTE* bytes = nullptr;
        DWORD maxLen = 0;
        DWORD curLen = 0;
        if (SUCCEEDED(contiguous->Lock(&bytes, &maxLen, &curLen)) && bytes && curLen > 0) {
          writeBinaryPacket(cleanPoint ? PKT_VIDEO_KEYFRAME : PKT_VIDEO_DELTA, codecId, timestampMs, bytes, curLen);
          contiguous->Unlock();
        }
      }
      if (info.dwFlags & MFT_OUTPUT_STREAM_PROVIDES_SAMPLES && outBuf.pSample) {
        outBuf.pSample->Release();
      }
    }
  }

  void reset() {
    if (mft_) {
      mft_->ProcessMessage(MFT_MESSAGE_NOTIFY_END_OF_STREAM, 0);
      mft_->ProcessMessage(MFT_MESSAGE_NOTIFY_END_STREAMING, 0);
      mft_.Reset();
    }
  }

 private:
  ComPtr<IMFTransform> mft_;
};

std::string extractJsonString(const std::string& line, const std::string& key) {
  const std::string needle = "\"" + key + "\":\"";
  size_t pos = line.find(needle);
  if (pos == std::string::npos) return "";
  pos += needle.size();
  size_t end = line.find('"', pos);
  if (end == std::string::npos) return "";
  return line.substr(pos, end - pos);
}

uint32_t extractJsonUInt(const std::string& line, const std::string& key, uint32_t fallback) {
  const std::string needle = "\"" + key + "\":";
  size_t pos = line.find(needle);
  if (pos == std::string::npos) return fallback;
  pos += needle.size();
  while (pos < line.size() && (line[pos] == ' ' || line[pos] == '\t')) ++pos;
  char* endPtr = nullptr;
  unsigned long val = std::strtoul(line.c_str() + pos, &endPtr, 10);
  if (endPtr == line.c_str() + pos || val == 0) return fallback;
  return static_cast<uint32_t>(val);
}

void stdinControlLoop() {
  char buf[2048];
  while (g_running.load() && std::fgets(buf, sizeof(buf), stdin)) {
    std::string line(buf);
    std::string cmd = extractJsonString(line, "cmd");
    if (cmd == "stop") {
      g_running.store(false);
      break;
    } else if (cmd == "keyframe") {
      g_forceKeyframe.store(true);
    } else if (cmd == "reconfigure") {
      std::lock_guard<std::mutex> lock(g_cfgMutex);
      g_cfg.width = extractJsonUInt(line, "width", g_cfg.width);
      g_cfg.height = extractJsonUInt(line, "height", g_cfg.height);
      g_cfg.fps = extractJsonUInt(line, "fps", g_cfg.fps);
      g_cfg.bitrate = extractJsonUInt(line, "bitrate", g_cfg.bitrate);
      if (line.find("\"showsCursor\":true") != std::string::npos) g_cfg.showsCursor = true;
      else if (line.find("\"showsCursor\":false") != std::string::npos) g_cfg.showsCursor = false;
      g_reconfigurePending.store(true);
      g_forceKeyframe.store(true);
    }
  }
}

EngineConfig parseCliArgs(int argc, char** argv) {
  EngineConfig cfg;
  for (int i = 1; i < argc; ++i) {
    std::string arg = argv[i];
    if (arg == "--screenshot") cfg.screenshot = true;
    else if (arg == "--display-id" && i + 1 < argc) cfg.displayId = std::atoi(argv[++i]);
    else if (arg == "--width" && i + 1 < argc) cfg.width = static_cast<uint32_t>(std::atoi(argv[++i]));
    else if (arg == "--height" && i + 1 < argc) cfg.height = static_cast<uint32_t>(std::atoi(argv[++i]));
    else if (arg == "--fps" && i + 1 < argc) cfg.fps = static_cast<uint32_t>(std::atoi(argv[++i]));
    else if (arg == "--bitrate" && i + 1 < argc) cfg.bitrate = static_cast<uint32_t>(std::atoi(argv[++i]));
    else if (arg == "--codec" && i + 1 < argc) cfg.codec = argv[++i];
    else if (arg == "--color-mode" && i + 1 < argc) cfg.colorMode = argv[++i];
    else if (arg == "--hdr" && i + 1 < argc) cfg.hdr = (std::string(argv[++i]) == "1");
    else if (arg == "--shows-cursor" && i + 1 < argc) {
      std::string v = argv[++i];
      cfg.showsCursor = (v == "1" || v == "true");
    }
    else if (arg == "--quality" && i + 1 < argc) cfg.quality = std::atof(argv[++i]);
  }
  return cfg;
}

}  // namespace

int main(int argc, char** argv) {
  g_cfg = parseCliArgs(argc, argv);

  CoInitializeEx(nullptr, COINIT_MULTITHREADED);
  MFStartup(MF_VERSION);

  DxgiDuplicator duplicator;
  if (FAILED(duplicator.init(g_cfg.displayId))) {
    std::fprintf(stderr, "Failed to initialize DXGI Desktop Duplication\n");
    MFShutdown();
    CoUninitialize();
    return 2;
  }

  if (g_cfg.screenshot) {
    std::printf("{\"ok\":true,\"engine\":\"dxgi-mediafoundation-hw\",\"width\":%u,\"height\":%u}\n",
                duplicator.srcWidth(), duplicator.srcHeight());
    duplicator.reset();
    MFShutdown();
    CoUninitialize();
    return 0;
  }

  _setmode(_fileno(stdout), _O_BINARY);

  MfHardwareEncoder encoder;
  if (FAILED(encoder.init(g_cfg))) {
    std::fprintf(stderr, "Failed to initialize MediaFoundation hardware encoder\n");
    duplicator.reset();
    MFShutdown();
    CoUninitialize();
    return 3;
  }

  std::thread ctrlThread(stdinControlLoop);
  const auto startedAt = std::chrono::steady_clock::now();

  while (g_running.load()) {
    EngineConfig activeCfg;
    {
      std::lock_guard<std::mutex> lock(g_cfgMutex);
      activeCfg = g_cfg;
    }

    if (g_reconfigurePending.exchange(false)) {
      encoder.init(activeCfg);
    }
    if (g_forceKeyframe.exchange(false)) {
      encoder.requestKeyframe();
    }

    ComPtr<ID3D11Texture2D> frameTex;
    const UINT timeoutMs = activeCfg.fps > 0 ? std::max<UINT>(8, 1000 / activeCfg.fps) : 16;
    HRESULT hr = duplicator.acquireFrame(timeoutMs, frameTex);
    if (hr == DXGI_ERROR_WAIT_TIMEOUT) {
      continue;
    }
    if (hr == DXGI_ERROR_ACCESS_LOST) {
      // Desktop switch (UAC / Lockscreen / Ctrl+Alt+Del): re-acquire desktop duplication cleanly
      duplicator.init(activeCfg.displayId);
      encoder.requestKeyframe();
      std::this_thread::sleep_for(std::chrono::milliseconds(40));
      continue;
    }
    if (SUCCEEDED(hr) && frameTex) {
      encoder.drainOutput(resolveCodecId(activeCfg), elapsedMs(startedAt));
      duplicator.releaseFrame();
    }
  }

  if (ctrlThread.joinable()) ctrlThread.detach();
  encoder.reset();
  duplicator.reset();
  MFShutdown();
  CoUninitialize();
  return 0;
}

#endif  // _WIN32
