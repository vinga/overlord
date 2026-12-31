# Daemon mode: reads JSON lines from stdin, writes JSON results to stdout.
# Each line: {"pid":1234,"text":"hello"}
# Each response: {"ok":true} or {"ok":false,"error":"message"}

$code = @'
using System;
using System.Runtime.InteropServices;
using System.Text;
using System.Collections.Generic;

public class PipeInjector {

    [DllImport("ntdll.dll")]
    static extern int NtQuerySystemInformation(int cls, IntPtr buf, int sz, ref int needed);

    [DllImport("ntdll.dll")]
    static extern int NtQueryInformationProcess(IntPtr hProc, int cls,
        out IntPtr info, int sz, IntPtr retLen);

    [DllImport("kernel32.dll", SetLastError=true)]
    static extern IntPtr OpenProcess(int acc, bool inh, int pid);

    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool DuplicateHandle(IntPtr sp, IntPtr sh, IntPtr dp,
        out IntPtr dh, int acc, bool inh, int opts);

    [DllImport("kernel32.dll")]
    static extern int GetFileType(IntPtr h);

    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool WriteFile(IntPtr h, byte[] buf, int n, out int written, IntPtr ov);

    [DllImport("kernel32.dll")]
    static extern bool CloseHandle(IntPtr h);

    [DllImport("kernel32.dll")]
    static extern IntPtr GetCurrentProcess();

    // WriteConsoleInput fallback
    [DllImport("kernel32.dll")] static extern bool FreeConsole();
    [DllImport("kernel32.dll")] static extern bool AttachConsole(int pid);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern IntPtr CreateFile(string name, int acc, int share,
        IntPtr sec, int cre, int fl, IntPtr tpl);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern bool WriteConsoleInput(IntPtr h, INPUT_RECORD[] buf, int n, out int written);
    [DllImport("kernel32.dll")] static extern int GetLastError();

    // WM_CHAR / window-message fallback
    [DllImport("user32.dll")] static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);

    // Process tree traversal
    [DllImport("kernel32.dll")] static extern IntPtr CreateToolhelp32Snapshot(uint dwFlags, uint th32ProcessID);
    [DllImport("kernel32.dll")] static extern bool Process32First(IntPtr hSnapshot, ref PROCESSENTRY32 lppe);
    [DllImport("kernel32.dll")] static extern bool Process32Next(IntPtr hSnapshot, ref PROCESSENTRY32 lppe);

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Auto)]
    struct PROCESSENTRY32 {
        public uint   dwSize;
        public uint   cntUsage;
        public uint   th32ProcessID;
        public IntPtr th32DefaultHeapID;
        public uint   th32ModuleID;
        public uint   cntThreads;
        public uint   th32ParentProcessID;
        public int    pcPriClassBase;
        public uint   dwFlags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
        public string szExeFile;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct COORD2 { public short X, Y; }

    [StructLayout(LayoutKind.Sequential)]
    struct SMALL_RECT2 { public short Left, Top, Right, Bottom; }

    [StructLayout(LayoutKind.Sequential)]
    struct CONSOLE_SCREEN_BUFFER_INFO2 {
        public COORD2 dwSize;
        public COORD2 dwCursorPosition;
        public short wAttributes;
        public SMALL_RECT2 srWindow;
        public COORD2 dwMaximumWindowSize;
    }

    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool GetConsoleScreenBufferInfo(IntPtr hConsoleOutput, out CONSOLE_SCREEN_BUFFER_INFO2 lpConsoleScreenBufferInfo);

    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern bool ReadConsoleOutputCharacter(IntPtr hConsoleOutput, StringBuilder lpCharacter, uint nLength, COORD2 dwReadCoord, out uint lpNumberOfCharsRead);

    const int STATUS_INFO_LENGTH_MISMATCH = unchecked((int)0xC0000004);
    const int GENERIC_READ  = unchecked((int)0x80000000);
    const int GENERIC_WRITE = unchecked((int)0x40000000);
    const int SystemExtendedHandleInformation = 64;
    const int ProcessConsoleHostProcess = 49;
    const int PROCESS_DUP_HANDLE  = 0x0040;
    const int PROCESS_QUERY_INFO  = 0x0400;
    const int DUPLICATE_SAME_ACCESS = 2;
    const int FILE_TYPE_PIPE = 3;
    const int FILE_WRITE_DATA = 0x0002;
    const int FILE_READ_DATA  = 0x0001;

    [StructLayout(LayoutKind.Sequential)]
    struct HENTRY {
        public IntPtr Object;
        public IntPtr UniqueProcessId;
        public IntPtr HandleValue;
        public uint   GrantedAccess;
        public ushort CreatorBackTraceIndex;
        public ushort ObjectTypeIndex;
        public uint   HandleAttributes;
        public uint   Reserved;
    } // 40 bytes on 64-bit

    [StructLayout(LayoutKind.Explicit, CharSet=CharSet.Unicode, Size=20)]
    public struct INPUT_RECORD {
        [FieldOffset(0)]  public ushort EventType;
        [FieldOffset(4)]  public int    bKeyDown;
        [FieldOffset(8)]  public ushort wRepeatCount;
        [FieldOffset(10)] public ushort wVirtualKeyCode;
        [FieldOffset(12)] public ushort wVirtualScanCode;
        [FieldOffset(14)] public char   UnicodeChar;
        [FieldOffset(16)] public uint   dwControlKeyState;
    }

    // ── Enumerate all handles ────────────────────────────────────────────────
    static IntPtr EnumHandles(out long count) {
        count = 0;
        int sz = 32 * 1024 * 1024, needed = 0;
        IntPtr buf = IntPtr.Zero;
        int st;
        do {
            if (buf != IntPtr.Zero) Marshal.FreeHGlobal(buf);
            buf = Marshal.AllocHGlobal(sz);
            st = NtQuerySystemInformation(SystemExtendedHandleInformation, buf, sz, ref needed);
            sz = Math.Max(sz * 2, needed + 65536);
        } while (st == STATUS_INFO_LENGTH_MISMATCH);
        if (st < 0) { Marshal.FreeHGlobal(buf); return IntPtr.Zero; }
        count = Marshal.ReadIntPtr(buf).ToInt64(); // ULONG_PTR at offset 0
        return buf; // caller frees
    }

    // ── Pipe strategy ────────────────────────────────────────────────────────
    // Strategy: find read-only pipe handles in the target process (its stdin),
    // then find write-only handles with the same Object pointer anywhere in the
    // system (the write end, held by WT/conhost/node/etc.) and write to them.
    // This works for both ConPTY (Windows Terminal) and classic conhost.
    static int TryPipeInject(int targetPid, byte[] bytes) {
        // 1. Open target process for handle duplication
        IntPtr hTgt = OpenProcess(PROCESS_DUP_HANDLE, false, targetPid);
        if (hTgt == IntPtr.Zero) return -1;

        // 2. Enumerate all handles system-wide
        long count;
        IntPtr allBuf = EnumHandles(out count);
        if (allBuf == IntPtr.Zero) { CloseHandle(hTgt); return -4; }

        int esz     = Marshal.SizeOf<HENTRY>();
        IntPtr base_ = allBuf + 2 * IntPtr.Size;

        // 3. Find read-only pipe handles in the target process (stdin candidates)
        var stdinObjects = new HashSet<IntPtr>();
        for (long i = 0; i < count; i++) {
            var e = Marshal.PtrToStructure<HENTRY>(base_ + (int)(i * esz));
            if ((int)e.UniqueProcessId.ToInt64() != targetPid) continue;
            bool hasRead  = (e.GrantedAccess & FILE_READ_DATA)  != 0;
            bool hasWrite = (e.GrantedAccess & FILE_WRITE_DATA) != 0;
            if (!hasRead || hasWrite) continue;
            IntPtr hd;
            if (!DuplicateHandle(hTgt, e.HandleValue, GetCurrentProcess(),
                    out hd, 0, false, DUPLICATE_SAME_ACCESS)) continue;
            if (GetFileType(hd) == FILE_TYPE_PIPE) stdinObjects.Add(e.Object);
            CloseHandle(hd);
        }
        CloseHandle(hTgt);

        if (stdinObjects.Count == 0) { Marshal.FreeHGlobal(allBuf); return -5; }

        // 4. Find write-only handles with matching Object pointers in any other process
        var candidates = new List<KeyValuePair<int,IntPtr>>();
        for (long i = 0; i < count; i++) {
            var e = Marshal.PtrToStructure<HENTRY>(base_ + (int)(i * esz));
            int pid = (int)e.UniqueProcessId.ToInt64();
            if (pid == targetPid || pid == 0) continue;
            if (!stdinObjects.Contains(e.Object)) continue;
            bool hasWrite = (e.GrantedAccess & FILE_WRITE_DATA) != 0;
            bool hasRead  = (e.GrantedAccess & FILE_READ_DATA)  != 0;
            if (hasWrite && !hasRead)
                candidates.Add(new KeyValuePair<int,IntPtr>(pid, e.HandleValue));
        }

        Marshal.FreeHGlobal(allBuf);

        if (candidates.Count == 0) return -6;

        // 5. Try writing to each candidate
        var procCache = new Dictionary<int, IntPtr>();
        int result = -7;
        foreach (var kv in candidates) {
            IntPtr hProc;
            if (!procCache.TryGetValue(kv.Key, out hProc)) {
                hProc = OpenProcess(PROCESS_DUP_HANDLE, false, kv.Key);
                procCache[kv.Key] = hProc;
            }
            if (hProc == IntPtr.Zero) continue;
            IntPtr hd;
            if (!DuplicateHandle(hProc, kv.Value, GetCurrentProcess(),
                    out hd, 0, false, DUPLICATE_SAME_ACCESS)) continue;
            int written = 0;
            bool ok = WriteFile(hd, bytes, bytes.Length, out written, IntPtr.Zero);
            CloseHandle(hd);
            if (ok && written == bytes.Length) { result = 0; break; }
        }
        foreach (var kv in procCache)
            if (kv.Value != IntPtr.Zero) CloseHandle(kv.Value);
        return result;
    }

    static ushort CharToVK(char c) {
        if (c >= '0' && c <= '9') return (ushort)c;
        if (c >= 'A' && c <= 'Z') return (ushort)c;
        if (c >= 'a' && c <= 'z') return (ushort)(c - 32);
        if (c == '\r' || c == '\n') return 0x0D;
        if (c == ' ') return 0x20;
        return 0;
    }

    static ushort CharToScan(char c) {
        switch (c) {
            case '1': return 2;  case '2': return 3;  case '3': return 4;
            case '4': return 5;  case '5': return 6;  case '6': return 7;
            case '7': return 8;  case '8': return 9;  case '9': return 10;
            case '0': return 11; case '\r': return 28; case ' ': return 57;
            default: return 0;
        }
    }

    // Returns list of (vk, scan, unicodeChar, dwControlKeyState) tuples, parsing VT escape sequences
    static List<Tuple<ushort, ushort, char, uint>> ParseKeys(string s) {
        var keys = new List<Tuple<ushort, ushort, char, uint>>();
        int i = 0;
        while (i < s.Length) {
            char c = s[i];
            // VT escape sequences: ESC [ X
            if (c == '\x1b' && i + 2 < s.Length && s[i+1] == '[') {
                char dir = s[i+2];
                if (dir == 'A') { keys.Add(Tuple.Create((ushort)0x26, (ushort)0x48, '\x00', (uint)0x100)); i += 3; continue; } // VK_UP + ENHANCED_KEY
                if (dir == 'B') { keys.Add(Tuple.Create((ushort)0x28, (ushort)0x50, '\x00', (uint)0x100)); i += 3; continue; } // VK_DOWN + ENHANCED_KEY
                if (dir == 'C') { keys.Add(Tuple.Create((ushort)0x27, (ushort)0x4D, '\x00', (uint)0x100)); i += 3; continue; } // VK_RIGHT + ENHANCED_KEY
                if (dir == 'D') { keys.Add(Tuple.Create((ushort)0x25, (ushort)0x4B, '\x00', (uint)0x100)); i += 3; continue; } // VK_LEFT + ENHANCED_KEY
            }
            // Bare ESC
            if (c == '\x1b') { keys.Add(Tuple.Create((ushort)0x1B, (ushort)0x01, '\x1b', (uint)0)); i++; continue; }
            // Regular character
            keys.Add(Tuple.Create(CharToVK(c), CharToScan(c), c, (uint)0));
            i++;
        }
        return keys;
    }

    // ── WriteConsoleInput fallback ───────────────────────────────────────────
    public static int TryConsoleInput(int pid, string text, bool raw = false) {
        FreeConsole();
        if (!AttachConsole(pid)) return -(GetLastError());

        IntPtr hIn = CreateFile("CONIN$",
            GENERIC_READ | GENERIC_WRITE,
            0x00000001 | 0x00000002, // FILE_SHARE_READ | FILE_SHARE_WRITE
            IntPtr.Zero, 3, 0, IntPtr.Zero);
        if (hIn == new IntPtr(-1)) {
            FreeConsole();
            return -(GetLastError());
        }

        string full = raw ? text : ((text == "\x1b" || text.EndsWith("\r")) ? text : text + "\r");
        var keys = ParseKeys(full);
        var recs = new INPUT_RECORD[keys.Count * 2];
        for (int i = 0; i < keys.Count; i++) {
            recs[i*2].EventType        = 1;
            recs[i*2].bKeyDown         = 1;
            recs[i*2].wRepeatCount     = 1;
            recs[i*2].wVirtualKeyCode  = keys[i].Item1;
            recs[i*2].wVirtualScanCode = keys[i].Item2;
            recs[i*2].UnicodeChar      = keys[i].Item3;
            recs[i*2].dwControlKeyState = keys[i].Item4;
            recs[i*2+1]                = recs[i*2];
            recs[i*2+1].bKeyDown       = 0;
        }
        int written = 0;
        bool ok = WriteConsoleInput(hIn, recs, recs.Length, out written);
        int err = ok ? 0 : GetLastError();
        CloseHandle(hIn);
        FreeConsole();
        return err;
    }

    public static string ReadScreen(int pid, int lineCount) {
        FreeConsole();
        if (!AttachConsole(pid)) {
            FreeConsole();
            return null;
        }
        try {
            IntPtr hOut = CreateFile("CONOUT$",
                unchecked((int)0x80000000) | unchecked((int)0x40000000), // GENERIC_READ | GENERIC_WRITE
                0x00000001 | 0x00000002,
                IntPtr.Zero, 3, 0, IntPtr.Zero);
            if (hOut == new IntPtr(-1)) return null;

            CONSOLE_SCREEN_BUFFER_INFO2 info;
            if (!GetConsoleScreenBufferInfo(hOut, out info)) {
                CloseHandle(hOut);
                return null;
            }

            int cursorY = info.dwCursorPosition.Y;
            int width = info.dwSize.X;
            int startY = Math.Max(0, cursorY - lineCount + 1);

            var sb = new System.Text.StringBuilder();
            for (int y = startY; y <= cursorY; y++) {
                var line = new StringBuilder(width);
                COORD2 coord;
                coord.X = 0; coord.Y = (short)y;
                uint read = 0;
                ReadConsoleOutputCharacter(hOut, line, (uint)width, coord, out read);
                if (sb.Length > 0) sb.Append('\n');
                sb.Append(line.ToString().TrimEnd());
            }
            CloseHandle(hOut);
            return sb.ToString();
        } finally {
            FreeConsole();
        }
    }

    // ── Process-tree helper ──────────────────────────────────────────────────
    static int GetParentPid(int pid) {
        const uint TH32CS_SNAPPROCESS = 0x00000002;
        IntPtr snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if (snap == new IntPtr(-1)) return -1;
        try {
            var entry = new PROCESSENTRY32();
            entry.dwSize = (uint)Marshal.SizeOf<PROCESSENTRY32>();
            if (!Process32First(snap, ref entry)) return -1;
            do {
                if ((int)entry.th32ProcessID == pid)
                    return (int)entry.th32ParentProcessID;
            } while (Process32Next(snap, ref entry));
            return -1;
        } finally { CloseHandle(snap); }
    }

    // ── WM_CHAR window-message fallback ─────────────────────────────────────
    public static int TryWindowMessage(int claudePid, string text) {
        const uint WM_CHAR = 0x0102;

        // Walk up the process tree up to 4 levels to find a process with a window
        int pid = claudePid;
        System.Diagnostics.Process winProc = null;
        for (int depth = 0; depth < 4; depth++) {
            try {
                var p = System.Diagnostics.Process.GetProcessById(pid);
                if (p.MainWindowHandle != IntPtr.Zero) {
                    winProc = p;
                    break;
                }
            } catch { }
            int parent = GetParentPid(pid);
            if (parent <= 0) break;
            pid = parent;
        }

        if (winProc == null) return -1;

        IntPtr hwnd = winProc.MainWindowHandle;
        string full = text + "\r";
        foreach (char c in full) {
            PostMessage(hwnd, WM_CHAR, (IntPtr)c, IntPtr.Zero);
        }
        return 0;
    }

    public static string Inject(int targetPid, string text, bool extraEnter, bool raw = false) {
        byte[] bytes = raw
            ? Encoding.UTF8.GetBytes(text)
            : Encoding.UTF8.GetBytes(text.EndsWith("\r") ? text : text + "\r");
        byte[] enterBytes = new byte[] { 0x0D }; // bare CR

        int pr = TryPipeInject(targetPid, bytes);
        Console.Error.WriteLine("[inject-debug] pid=" + targetPid + " pipe=" + pr);
        if (pr == 0) {
            if (extraEnter) {
                // Retry at 600ms and 1400ms — covers variable autocomplete settle time.
                System.Threading.Thread.Sleep(600);
                int er1 = TryPipeInject(targetPid, enterBytes);
                Console.Error.WriteLine("[extraEnter] pipe@600ms=" + er1);
                if (er1 != 0) {
                    System.Threading.Thread.Sleep(800);
                    int er2 = TryPipeInject(targetPid, enterBytes);
                    Console.Error.WriteLine("[extraEnter] pipe@1400ms=" + er2);
                }
            }
            return null; // success
        }

        int cr = TryConsoleInput(targetPid, text, raw);
        Console.Error.WriteLine("[inject-debug] pid=" + targetPid + " console=" + cr);
        if (cr == 0) {
            if (extraEnter) {
                System.Threading.Thread.Sleep(1400);
                TryConsoleInput(targetPid, "");
            }
            return null; // success
        }

        int wm = TryWindowMessage(targetPid, text);
        Console.Error.WriteLine("[inject-debug] pid=" + targetPid + " window=" + wm);
        if (wm == 0) return null;

        return string.Format("pipe={0} console={1} window={2}", pr, cr, wm);
    }
}
'@

Add-Type -TypeDefinition $code -Language CSharp -ErrorAction Stop

# Talk UTF-8 on both pipes. Windows PowerShell defaults to the OEM code page:
# Polish text arrived garbled, and a bullet on the screen was written as a raw
# control byte (0x07), which made the JSON answer invalid.
$utf8 = New-Object System.Text.UTF8Encoding($false)
$stdin = New-Object System.IO.StreamReader([Console]::OpenStandardInput(), $utf8)
$stdout = New-Object System.IO.StreamWriter([Console]::OpenStandardOutput(), $utf8)
$stdout.AutoFlush = $true

# Signal ready
$stdout.WriteLine('{"ready":true}')

# Main loop: read one JSON command per line, respond with result
while ($true) {
    $line = $stdin.ReadLine()
    if ($line -eq $null) { break }
    try {
        $cmd = ConvertFrom-Json $line
        if ($cmd.action -eq "consoleInput") {
            $err = [PipeInjector]::Inject([int]$cmd.pid, [string]$cmd.text, $false)
            if ($err -eq $null) {
                $stdout.WriteLine('{"ok":true}')
            } else {
                $escaped = $err -replace '\\','\\' -replace '"','\"'
                $stdout.WriteLine("{`"ok`":false,`"error`":`"$escaped`"}")
            }
        } elseif ($cmd.action -eq "read") {
            $text = [PipeInjector]::ReadScreen([int]$cmd.pid, [int]$cmd.lines)
            if ($text -ne $null) {
                $jsonText = $text | ConvertTo-Json -Compress
                $stdout.WriteLine("{`"ok`":true,`"text`":$jsonText}")
            } else {
                $stdout.WriteLine('{"ok":false,"error":"ReadScreen returned null"}')
            }
        } else {
            $raw = if ($cmd.PSObject.Properties['raw']) { [bool]$cmd.raw } else { $false }
            $err = [PipeInjector]::Inject([int]$cmd.pid, [string]$cmd.text, [bool]$cmd.extraEnter, $raw)
            if ($err -eq $null) {
                $stdout.WriteLine('{"ok":true}')
            } else {
                $escaped = $err -replace '\\','\\' -replace '"','\"'
                $stdout.WriteLine("{`"ok`":false,`"error`":`"$escaped`"}")
            }
        }
    } catch {
        $msg = $_.Exception.Message -replace '\\','\\' -replace '"','\"'
        $stdout.WriteLine("{`"ok`":false,`"error`":`"$msg`"}")
    }
}
