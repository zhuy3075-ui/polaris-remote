// Polaris Windows Virtual Display Helper (Parsec VDD + DXGI Output Mapping)
// Compiles cleanly with Windows built-in .NET Framework csc.exe (zero external dependencies).
// Line-delimited JSON protocol over stdin/stdout:
//   {"cmd":"ping"}
//   {"cmd":"add","width":1920,"height":1080,"fps":60,"position":"right"}
//   {"cmd":"resize","width":1920,"height":1080,"fps":60,"position":"right"}
//   {"cmd":"list"}
//   {"cmd":"remove"}

using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;

namespace PolarisWinVdd {
    internal static class Program {
        static readonly Guid VDD_ADAPTER_GUID = new Guid("00b41627-04c4-429e-a26e-0265cf50c8fa");
        static readonly Guid IID_IDXGIFactory1 = new Guid("770aae78-f26f-4dba-a829-253c83d1b387");

        const uint DIGCF_PRESENT = 0x02;
        const uint DIGCF_DEVICEINTERFACE = 0x10;
        const uint GENERIC_READ = 0x80000000;
        const uint GENERIC_WRITE = 0x40000000;
        const uint FILE_SHARE_READ = 1;
        const uint FILE_SHARE_WRITE = 2;
        const uint OPEN_EXISTING = 3;
        const uint FILE_FLAG_OVERLAPPED = 0x40000000;
        const uint FILE_FLAG_NO_BUFFERING = 0x20000000;
        const uint FILE_FLAG_WRITE_THROUGH = 0x80000000;

        const uint IOCTL_ADD = 0x0022e004;
        const uint IOCTL_REMOVE = 0x0022a008;
        const uint IOCTL_UPDATE = 0x0022a00c;
        const uint IOCTL_VERSION = 0x0022e010;

        const int ENUM_CURRENT_SETTINGS = -1;
        const int DM_POSITION = 0x00000020;
        const int DM_PELSWIDTH = 0x00080000;
        const int DM_PELSHEIGHT = 0x00100000;
        const int DM_DISPLAYFREQUENCY = 0x00400000;
        const int CDS_UPDATEREGISTRY = 0x00000001;
        const int CDS_NORESET = 0x10000000;
        const int DISPLAY_DEVICE_ATTACHED_TO_DESKTOP = 0x00000001;
        const int DISPLAY_DEVICE_PRIMARY_DEVICE = 0x00000004;

        [StructLayout(LayoutKind.Sequential)]
        struct SP_DEVICE_INTERFACE_DATA {
            public int cbSize;
            public Guid InterfaceClassGuid;
            public int Flags;
            public IntPtr Reserved;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        struct DISPLAY_DEVICE {
            public int cb;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string DeviceName;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string DeviceString;
            public int StateFlags;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string DeviceID;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string DeviceKey;
        }

        [StructLayout(LayoutKind.Sequential)]
        struct POINTL {
            public int x;
            public int y;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        struct DEVMODE {
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string dmDeviceName;
            public short dmSpecVersion;
            public short dmDriverVersion;
            public short dmSize;
            public short dmDriverExtra;
            public int dmFields;
            public POINTL dmPosition;
            public int dmDisplayOrientation;
            public int dmDisplayFixedOutput;
            public short dmColor;
            public short dmDuplex;
            public short dmYResolution;
            public short dmTTOption;
            public short dmCollate;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string dmFormName;
            public short dmLogPixels;
            public int dmBitsPerPel;
            public int dmPelsWidth;
            public int dmPelsHeight;
            public int dmDisplayFlags;
            public int dmDisplayFrequency;
            public int dmICMMethod;
            public int dmICMIntent;
            public int dmMediaType;
            public int dmDitherType;
            public int dmReserved1;
            public int dmReserved2;
            public int dmPanningWidth;
            public int dmPanningHeight;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        struct DXGI_ADAPTER_DESC1 {
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string Description;
            public uint VendorId, DeviceId, SubSysId, Revision;
            public UIntPtr DedicatedVideoMemory, DedicatedSystemMemory, SharedSystemMemory;
            public long AdapterLuid;
            public uint Flags;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        struct DXGI_OUTPUT_DESC {
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string DeviceName;
            public int Left, Top, Right, Bottom;
            public int AttachedToDesktop;
            public int Rotation;
            public IntPtr Monitor;
        }

        class OutputInfo {
            public int AdapterIdx;
            public int OutputIdx;
            public string DeviceName;
            public string AdapterName;
            public int Left, Top, Right, Bottom;
            public int Width { get { return Right - Left; } }
            public int Height { get { return Bottom - Top; } }
            public int RefreshRate;
            public bool IsPrimary;
            public bool IsParsec;
        }

        [DllImport("setupapi.dll", SetLastError = true)]
        static extern IntPtr SetupDiGetClassDevs(ref Guid ClassGuid, IntPtr Enumerator, IntPtr hwndParent, uint Flags);

        [DllImport("setupapi.dll", SetLastError = true)]
        static extern bool SetupDiEnumDeviceInterfaces(IntPtr DeviceInfoSet, IntPtr DeviceInfoData, ref Guid InterfaceClassGuid, uint MemberIndex, ref SP_DEVICE_INTERFACE_DATA DeviceInterfaceData);

        [DllImport("setupapi.dll", SetLastError = true, CharSet = CharSet.Ansi)]
        static extern bool SetupDiGetDeviceInterfaceDetailA(IntPtr DeviceInfoSet, ref SP_DEVICE_INTERFACE_DATA DeviceInterfaceData, IntPtr DeviceInterfaceDetailData, uint DeviceInterfaceDetailDataSize, out uint RequiredSize, IntPtr DeviceInfoData);

        [DllImport("setupapi.dll", SetLastError = true)]
        static extern bool SetupDiDestroyDeviceInfoList(IntPtr DeviceInfoSet);

        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Ansi)]
        static extern IntPtr CreateFileA(string lpFileName, uint dwDesiredAccess, uint dwShareMode, IntPtr lpSecurityAttributes, uint dwCreationDisposition, uint dwFlagsAndAttributes, IntPtr hTemplateFile);

        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool CloseHandle(IntPtr hObject);

        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Ansi)]
        static extern IntPtr CreateEventA(IntPtr lpEventAttributes, bool bManualReset, bool bInitialState, string lpName);

        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool DeviceIoControl(IntPtr hDevice, uint dwIoControlCode, byte[] lpInBuffer, uint nInBufferSize, out uint lpOutBuffer, uint nOutBufferSize, IntPtr lpBytesReturned, ref NativeOverlapped lpOverlapped);

        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool GetOverlappedResultEx(IntPtr hFile, ref NativeOverlapped lpOverlapped, out uint lpNumberOfBytesTransferred, uint dwMilliseconds, bool bAlertable);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        static extern bool EnumDisplayDevicesW(string lpDevice, uint iDevNum, ref DISPLAY_DEVICE lpDisplayDevice, uint dwFlags);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        static extern bool EnumDisplaySettingsW(string lpszDeviceName, int iModeNum, ref DEVMODE lpDevMode);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        static extern int ChangeDisplaySettingsExW(string lpszDeviceName, ref DEVMODE lpDevMode, IntPtr hwnd, uint dwflags, IntPtr lParam);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        static extern int ChangeDisplaySettingsExW(string lpszDeviceName, IntPtr lpDevMode, IntPtr hwnd, uint dwflags, IntPtr lParam);

        [DllImport("user32.dll")]
        static extern bool SetProcessDPIAware();

        [DllImport("dxgi.dll")]
        static extern int CreateDXGIFactory1(ref Guid riid, out IntPtr ppFactory);

        [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int EnumAdapters1Del(IntPtr factory, uint idx, out IntPtr adapter);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int GetAdapterDesc1Del(IntPtr adapter, out DXGI_ADAPTER_DESC1 desc);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int EnumOutputsDel(IntPtr adapter, uint idx, out IntPtr output);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int GetOutputDescDel(IntPtr output, out DXGI_OUTPUT_DESC desc);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate uint ReleaseDel(IntPtr obj);

        static T GetVTable<T>(IntPtr obj, int slot) where T : class {
            IntPtr vtbl = Marshal.ReadIntPtr(obj);
            IntPtr fn = Marshal.ReadIntPtr(vtbl, slot * IntPtr.Size);
            return Marshal.GetDelegateForFunctionPointer(fn, typeof(T)) as T;
        }

        static readonly object _vddLock = new object();
        static IntPtr _vddHandle = new IntPtr(-1);
        static volatile bool _keepaliveRunning = false;
        static Thread _keepaliveThread = null;
        static int _activeVddIndex = -1;
        static string _activeDeviceName = "";

        static IntPtr OpenVdd() {
            Guid g = VDD_ADAPTER_GUID;
            IntPtr devInfo = SetupDiGetClassDevs(ref g, IntPtr.Zero, IntPtr.Zero, DIGCF_PRESENT | DIGCF_DEVICEINTERFACE);
            if (devInfo == new IntPtr(-1)) return new IntPtr(-1);
            try {
                SP_DEVICE_INTERFACE_DATA ifData = new SP_DEVICE_INTERFACE_DATA();
                ifData.cbSize = Marshal.SizeOf(typeof(SP_DEVICE_INTERFACE_DATA));
                for (uint i = 0; SetupDiEnumDeviceInterfaces(devInfo, IntPtr.Zero, ref g, i, ref ifData); i++) {
                    uint reqSize;
                    SetupDiGetDeviceInterfaceDetailA(devInfo, ref ifData, IntPtr.Zero, 0, out reqSize, IntPtr.Zero);
                    if (reqSize == 0) continue;
                    IntPtr detail = Marshal.AllocHGlobal((int)reqSize);
                    try {
                        Marshal.WriteInt32(detail, IntPtr.Size == 8 ? 8 : 6);
                        if (SetupDiGetDeviceInterfaceDetailA(devInfo, ref ifData, detail, reqSize, out reqSize, IntPtr.Zero)) {
                            string path = Marshal.PtrToStringAnsi(IntPtr.Add(detail, 4));
                            IntPtr h = CreateFileA(path, GENERIC_READ | GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, IntPtr.Zero, OPEN_EXISTING, FILE_FLAG_OVERLAPPED | FILE_FLAG_NO_BUFFERING | FILE_FLAG_WRITE_THROUGH, IntPtr.Zero);
                            if (h != IntPtr.Zero && h != new IntPtr(-1)) return h;
                        }
                    } finally {
                        Marshal.FreeHGlobal(detail);
                    }
                }
            } finally {
                SetupDiDestroyDeviceInfoList(devInfo);
            }
            return new IntPtr(-1);
        }

        static int VddIoctl(IntPtr h, uint code, byte[] data) {
            if (h == IntPtr.Zero || h == new IntPtr(-1)) return -1;
            byte[] inBuf = new byte[32];
            if (data != null) Array.Copy(data, inBuf, Math.Min(data.Length, 32));
            NativeOverlapped ov = new NativeOverlapped();
            ov.EventHandle = CreateEventA(IntPtr.Zero, true, false, null);
            uint outVal = 0;
            DeviceIoControl(h, code, inBuf, 32, out outVal, 4, IntPtr.Zero, ref ov);
            uint bytes = 0;
            bool ok = GetOverlappedResultEx(h, ref ov, out bytes, 5000, false);
            CloseHandle(ov.EventHandle);
            return ok ? (int)outVal : -1;
        }

        static void EnsureHandleOpen() {
            lock (_vddLock) {
                if (_vddHandle == IntPtr.Zero || _vddHandle == new IntPtr(-1)) {
                    _vddHandle = OpenVdd();
                }
            }
        }

        static void StartKeepalive() {
            if (_keepaliveRunning) return;
            _keepaliveRunning = true;
            _keepaliveThread = new Thread(() => {
                while (_keepaliveRunning) {
                    IntPtr h;
                    lock (_vddLock) { h = _vddHandle; }
                    if (h != IntPtr.Zero && h != new IntPtr(-1) && _activeVddIndex >= 0) {
                        VddIoctl(h, IOCTL_UPDATE, null);
                    }
                    Thread.Sleep(60);
                }
            });
            _keepaliveThread.IsBackground = true;
            _keepaliveThread.Start();
        }

        static void StopKeepaliveAndCleanup() {
            _keepaliveRunning = false;
            try {
                if (_keepaliveThread != null && _keepaliveThread.IsAlive) {
                    _keepaliveThread.Join(300);
                }
            } catch { }
            lock (_vddLock) {
                if (_vddHandle != IntPtr.Zero && _vddHandle != new IntPtr(-1)) {
                    if (_activeVddIndex >= 0) {
                        byte[] d = new byte[] { (byte)((_activeVddIndex >> 8) & 0xFF), (byte)(_activeVddIndex & 0xFF) };
                        VddIoctl(_vddHandle, IOCTL_REMOVE, d);
                        VddIoctl(_vddHandle, IOCTL_UPDATE, null);
                        _activeVddIndex = -1;
                        _activeDeviceName = "";
                    }
                    CloseHandle(_vddHandle);
                    _vddHandle = new IntPtr(-1);
                }
            }
        }

        static Dictionary<string, DISPLAY_DEVICE> GetDisplayDeviceMap() {
            var map = new Dictionary<string, DISPLAY_DEVICE>(StringComparer.OrdinalIgnoreCase);
            for (uint i = 0; i < 64; i++) {
                DISPLAY_DEVICE dd = new DISPLAY_DEVICE();
                dd.cb = Marshal.SizeOf(typeof(DISPLAY_DEVICE));
                if (!EnumDisplayDevicesW(null, i, ref dd, 0)) break;
                if (!string.IsNullOrEmpty(dd.DeviceName)) {
                    map[dd.DeviceName] = dd;
                }
            }
            return map;
        }

        static List<OutputInfo> EnumDxgiOutputs() {
            var list = new List<OutputInfo>();
            var ddMap = GetDisplayDeviceMap();
            Guid g = IID_IDXGIFactory1;
            IntPtr factory;
            if (CreateDXGIFactory1(ref g, out factory) != 0) return list;
            var enumAdapters = GetVTable<EnumAdapters1Del>(factory, 12);
            var relFactory = GetVTable<ReleaseDel>(factory, 2);
            try {
                for (uint ai = 0; ; ai++) {
                    IntPtr adapter;
                    if (enumAdapters(factory, ai, out adapter) != 0) break;
                    var getADesc = GetVTable<GetAdapterDesc1Del>(adapter, 10);
                    var enumOuts = GetVTable<EnumOutputsDel>(adapter, 7);
                    var relA = GetVTable<ReleaseDel>(adapter, 2);
                    try {
                        DXGI_ADAPTER_DESC1 ad;
                        getADesc(adapter, out ad);
                        for (uint oi = 0; ; oi++) {
                            IntPtr output;
                            if (enumOuts(adapter, oi, out output) != 0) break;
                            var getODesc = GetVTable<GetOutputDescDel>(output, 7);
                            var relO = GetVTable<ReleaseDel>(output, 2);
                            try {
                                DXGI_OUTPUT_DESC od;
                                getODesc(output, out od);
                                if (od.AttachedToDesktop == 0) continue;
                                var info = new OutputInfo {
                                    AdapterIdx = (int)ai,
                                    OutputIdx = (int)oi,
                                    DeviceName = od.DeviceName ?? "",
                                    AdapterName = ad.Description ?? "",
                                    Left = od.Left,
                                    Top = od.Top,
                                    Right = od.Right,
                                    Bottom = od.Bottom,
                                    RefreshRate = 60,
                                };
                                DISPLAY_DEVICE dd;
                                if (ddMap.TryGetValue(info.DeviceName, out dd)) {
                                    info.IsPrimary = (dd.StateFlags & DISPLAY_DEVICE_PRIMARY_DEVICE) != 0;
                                    info.IsParsec = (dd.DeviceString ?? "").IndexOf("Parsec", StringComparison.OrdinalIgnoreCase) >= 0;
                                    if (!info.IsParsec) {
                                        DISPLAY_DEVICE mon = new DISPLAY_DEVICE();
                                        mon.cb = Marshal.SizeOf(typeof(DISPLAY_DEVICE));
                                        if (EnumDisplayDevicesW(info.DeviceName, 0, ref mon, 0)) {
                                            if ((mon.DeviceID ?? "").IndexOf("PSCCDD", StringComparison.OrdinalIgnoreCase) >= 0 ||
                                                (mon.DeviceString ?? "").IndexOf("Parsec", StringComparison.OrdinalIgnoreCase) >= 0) {
                                                info.IsParsec = true;
                                            }
                                        }
                                    }
                                }
                                DEVMODE dm = new DEVMODE();
                                dm.dmSize = (short)Marshal.SizeOf(typeof(DEVMODE));
                                if (EnumDisplaySettingsW(info.DeviceName, ENUM_CURRENT_SETTINGS, ref dm) && dm.dmDisplayFrequency > 0) {
                                    info.RefreshRate = dm.dmDisplayFrequency;
                                }
                                list.Add(info);
                            } finally {
                                relO(output);
                            }
                        }
                    } finally {
                        relA(adapter);
                    }
                }
            } finally {
                relFactory(factory);
            }
            return list;
        }

        static bool ConfigureDisplayMode(string deviceName, int reqW, int reqH, int reqFps, string position) {
            // Find best supported mode on this virtual display
            DEVMODE best = new DEVMODE();
            bool hasBest = false;
            int bestScore = int.MaxValue;

            for (int m = 0; ; m++) {
                DEVMODE dm = new DEVMODE();
                dm.dmSize = (short)Marshal.SizeOf(typeof(DEVMODE));
                if (!EnumDisplaySettingsW(deviceName, m, ref dm)) break;
                if (dm.dmBitsPerPel < 32) continue;
                int diffW = Math.Abs(dm.dmPelsWidth - reqW);
                int diffH = Math.Abs(dm.dmPelsHeight - reqH);
                int diffF = Math.Abs(dm.dmDisplayFrequency - reqFps);
                int score = (diffW + diffH) * 100 + diffF;
                if (score < bestScore) {
                    bestScore = score;
                    best = dm;
                    hasBest = true;
                }
            }

            if (!hasBest) {
                best = new DEVMODE();
                best.dmSize = (short)Marshal.SizeOf(typeof(DEVMODE));
                if (!EnumDisplaySettingsW(deviceName, ENUM_CURRENT_SETTINGS, ref best)) return false;
            }

            // Compute position relative to primary monitor
            int primaryLeft = 0, primaryRight = 1920, primaryTop = 0;
            var outputs = EnumDxgiOutputs();
            foreach (var o in outputs) {
                if (o.IsPrimary) {
                    primaryLeft = o.Left;
                    primaryRight = o.Right;
                    primaryTop = o.Top;
                    break;
                }
            }

            bool isLeft = string.Equals(position, "left", StringComparison.OrdinalIgnoreCase);
            best.dmPosition.x = isLeft ? (primaryLeft - best.dmPelsWidth) : primaryRight;
            best.dmPosition.y = primaryTop;
            best.dmFields = DM_POSITION | DM_PELSWIDTH | DM_PELSHEIGHT | DM_DISPLAYFREQUENCY;

            int r1 = ChangeDisplaySettingsExW(deviceName, ref best, IntPtr.Zero, CDS_UPDATEREGISTRY | CDS_NORESET, IntPtr.Zero);
            int r2 = ChangeDisplaySettingsExW(null, IntPtr.Zero, IntPtr.Zero, 0, IntPtr.Zero);
            return r1 == 0 && r2 == 0;
        }

        static OutputInfo FindParsecOutput(HashSet<string> beforeDevices) {
            var outputs = EnumDxgiOutputs();
            foreach (var o in outputs) {
                if (o.IsParsec) return o;
            }
            if (beforeDevices != null) {
                foreach (var o in outputs) {
                    if (!beforeDevices.Contains(o.DeviceName)) return o;
                }
            }
            if (!string.IsNullOrEmpty(_activeDeviceName)) {
                foreach (var o in outputs) {
                    if (string.Equals(o.DeviceName, _activeDeviceName, StringComparison.OrdinalIgnoreCase)) return o;
                }
            }
            foreach (var o in outputs) {
                if (!o.IsPrimary) return o;
            }
            return null;
        }

        static string Esc(string s) {
            if (s == null) return "";
            return s.Replace("\\", "\\\\").Replace("\"", "\\\"").Replace("\r", "").Replace("\n", "");
        }

        static string OutputJson(OutputInfo o, int vddIndex) {
            int displayId = 1000 + o.OutputIdx;
            return string.Format(
                CultureInfo.InvariantCulture,
                "{{\"ok\":true,\"vddIndex\":{0},\"displayId\":{1},\"adapterIdx\":{2},\"outputIdx\":{3},\"deviceName\":\"{4}\",\"x\":{5},\"y\":{6},\"width\":{7},\"height\":{8},\"logicalWidth\":{7},\"logicalHeight\":{8},\"pixelWidth\":{7},\"pixelHeight\":{8},\"refreshRate\":{9},\"ready\":true,\"actualHiDPI\":false}}",
                vddIndex, displayId, o.AdapterIdx, o.OutputIdx, Esc(o.DeviceName), o.Left, o.Top, o.Width, o.Height, o.RefreshRate
            );
        }

        static string ExtractString(string json, string key, string fallback) {
            var m = Regex.Match(json, "\"" + Regex.Escape(key) + "\"\\s*:\\s*\"([^\"]*)\"");
            return m.Success ? m.Groups[1].Value : fallback;
        }

        static int ExtractInt(string json, string key, int fallback) {
            var m = Regex.Match(json, "\"" + Regex.Escape(key) + "\"\\s*:\\s*(-?\\d+)");
            int v;
            return (m.Success && int.TryParse(m.Groups[1].Value, out v)) ? v : fallback;
        }

        static string HandleCommand(string line) {
            string cmd = ExtractString(line, "cmd", "");
            if (cmd == "ping") {
                EnsureHandleOpen();
                int ver = VddIoctl(_vddHandle, IOCTL_VERSION, null);
                return string.Format(CultureInfo.InvariantCulture, "{{\"ok\":{0},\"driverVersion\":{1},\"activeVddIndex\":{2}}}", ver >= 0 ? "true" : "false", ver, _activeVddIndex);
            }

            if (cmd == "list") {
                var outs = EnumDxgiOutputs();
                var sb = new StringBuilder();
                sb.Append("{\"ok\":true,\"displays\":[");
                for (int i = 0; i < outs.Count; i++) {
                    var o = outs[i];
                    if (i > 0) sb.Append(",");
                    sb.AppendFormat(
                        CultureInfo.InvariantCulture,
                        "{{\"displayId\":{0},\"adapterIdx\":{1},\"outputIdx\":{2},\"deviceName\":\"{3}\",\"x\":{4},\"y\":{5},\"width\":{6},\"height\":{7},\"refreshRate\":{8},\"isPrimary\":{9},\"isVirtual\":{10}}}",
                        o.IsPrimary ? 0 : (1000 + o.OutputIdx),
                        o.AdapterIdx, o.OutputIdx, Esc(o.DeviceName), o.Left, o.Top, o.Width, o.Height, o.RefreshRate,
                        o.IsPrimary ? "true" : "false",
                        o.IsParsec ? "true" : "false"
                    );
                }
                sb.Append("]}");
                return sb.ToString();
            }

            if (cmd == "add") {
                int reqW = Math.Max(640, ExtractInt(line, "width", 1920));
                int reqH = Math.Max(480, ExtractInt(line, "height", 1080));
                int reqFps = Math.Max(30, Math.Min(120, ExtractInt(line, "fps", 60)));
                string pos = ExtractString(line, "position", "right");

                EnsureHandleOpen();
                if (_vddHandle == IntPtr.Zero || _vddHandle == new IntPtr(-1)) {
                    return "{\"ok\":false,\"error\":\"parsec_vdd_not_available\"}";
                }

                // Reuse already active virtual display if present
                if (_activeVddIndex >= 0) {
                    var existing = FindParsecOutput(null);
                    if (existing != null) {
                        ConfigureDisplayMode(existing.DeviceName, reqW, reqH, reqFps, pos);
                        Thread.Sleep(250);
                        existing = FindParsecOutput(null) ?? existing;
                        _activeDeviceName = existing.DeviceName;
                        return OutputJson(existing, _activeVddIndex);
                    }
                }

                var beforeSet = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                foreach (var o in EnumDxgiOutputs()) beforeSet.Add(o.DeviceName);

                int idx;
                lock (_vddLock) {
                    idx = VddIoctl(_vddHandle, IOCTL_ADD, null);
                    VddIoctl(_vddHandle, IOCTL_UPDATE, null);
                }
                if (idx < 0) {
                    return "{\"ok\":false,\"error\":\"vdd_add_failed\"}";
                }
                _activeVddIndex = idx;
                StartKeepalive();

                OutputInfo found = null;
                for (int attempt = 0; attempt < 35; attempt++) {
                    Thread.Sleep(120);
                    found = FindParsecOutput(beforeSet);
                    if (found != null) break;
                }
                if (found == null) {
                    return "{\"ok\":false,\"error\":\"vdd_output_timeout\"}";
                }

                _activeDeviceName = found.DeviceName;
                ConfigureDisplayMode(found.DeviceName, reqW, reqH, reqFps, pos);
                Thread.Sleep(300);
                found = FindParsecOutput(beforeSet) ?? found;
                _activeDeviceName = found.DeviceName;
                return OutputJson(found, _activeVddIndex);
            }

            if (cmd == "resize") {
                int reqW = Math.Max(640, ExtractInt(line, "width", 1920));
                int reqH = Math.Max(480, ExtractInt(line, "height", 1080));
                int reqFps = Math.Max(30, Math.Min(120, ExtractInt(line, "fps", 60)));
                string pos = ExtractString(line, "position", "right");

                var target = FindParsecOutput(null);
                if (target == null) {
                    return "{\"ok\":false,\"error\":\"no_active_virtual_display\"}";
                }
                ConfigureDisplayMode(target.DeviceName, reqW, reqH, reqFps, pos);
                Thread.Sleep(250);
                target = FindParsecOutput(null) ?? target;
                _activeDeviceName = target.DeviceName;
                return OutputJson(target, _activeVddIndex);
            }

            if (cmd == "remove") {
                lock (_vddLock) {
                    if (_vddHandle != IntPtr.Zero && _vddHandle != new IntPtr(-1) && _activeVddIndex >= 0) {
                        byte[] d = new byte[] { (byte)((_activeVddIndex >> 8) & 0xFF), (byte)(_activeVddIndex & 0xFF) };
                        VddIoctl(_vddHandle, IOCTL_REMOVE, d);
                        VddIoctl(_vddHandle, IOCTL_UPDATE, null);
                        _activeVddIndex = -1;
                        _activeDeviceName = "";
                    }
                }
                return "{\"ok\":true,\"removed\":true}";
            }

            return "{\"ok\":false,\"error\":\"unknown_cmd\"}";
        }

        static int Main(string[] args) {
            try { SetProcessDPIAware(); } catch { }
            Console.InputEncoding = Encoding.UTF8;
            Console.OutputEncoding = Encoding.UTF8;

            AppDomain.CurrentDomain.ProcessExit += (s, e) => StopKeepaliveAndCleanup();
            Console.CancelKeyPress += (s, e) => { StopKeepaliveAndCleanup(); };

            try {
                string line;
                while ((line = Console.ReadLine()) != null) {
                    line = line.Trim();
                    if (line.Length == 0) continue;
                    string resp;
                    try {
                        resp = HandleCommand(line);
                    } catch (Exception ex) {
                        resp = "{\"ok\":false,\"error\":\"" + Esc(ex.Message) + "\"}";
                    }
                    Console.WriteLine(resp);
                    Console.Out.Flush();
                    if (line.Contains("\"cmd\":\"quit\"")) break;
                }
            } finally {
                StopKeepaliveAndCleanup();
            }
            return 0;
        }
    }
}
