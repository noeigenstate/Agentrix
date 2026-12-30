// Compiled by the upgrade check on a GitHub runner and never shipped. That runner's user is an administrator and Windows
// approves everything there silently, so the check starts the installer as the same user without those rights.
//   run <file> <command line>  starts it without administrator rights and with medium integrity; writes the rights it has into
//                       the file before it begins, and ends with its exit code
//   rights <pid>        prints whether a process has administrator rights, its integrity level (8192 is medium), and whether its
//                       logon session may open what it creates
//   windows             prints every visible top-level window
//   screenshot <file>   saves the whole screen as a PNG file
//   elevate             asks Windows to run a harmless command as administrator; prints the Windows error, 0 when it ran
using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;

class Restricted {
    const uint TokenAccess = 0x8B; // Assign, duplicate, query, adjust the defaults.
    const uint LuaToken = 4, DisableMaxPrivilege = 1, IntegrityGroup = 0x20, NoWindow = 0x08000000, Suspended = 4, QueryLimited = 0x1000;
    const int TokenOwner = 4, TokenDefaultDacl = 6, TokenIntegrity = 25, TokenLogonSid = 28, StandardHandles = 0x100;
    const int GenericAll = 0x10000000, GenericReadExecute = unchecked((int)0xA0000000);

    // Also what a TOKEN_OWNER, a TOKEN_DEFAULT_DACL and a TOKEN_MANDATORY_LABEL begin with: one pointer.
    [StructLayout(LayoutKind.Sequential)] struct Pointed { public IntPtr data; public uint attributes; }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct StartupInfo {
        public int size; public string reserved, desktop, title; public int x, y, width, height, columns, rows, fill, flags;
        public short show, reservedBytes; public IntPtr reservedPointer, input, output, error;
    }
    [StructLayout(LayoutKind.Sequential)] struct ProcessInfo { public IntPtr process, thread; public int pid, threadId; }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct ShellExecuteInfo {
        public int size; public uint mask; public IntPtr window; public string verb, file, parameters, directory; public int show;
        public IntPtr instance, list; public string className; public IntPtr classKey; public uint hotKey; public IntPtr icon, process;
    }

    [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int which);
    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle, int milliseconds);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetExitCodeProcess(IntPtr process, out int code);
    [DllImport("kernel32.dll", SetLastError = true)] static extern int ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll")] static extern bool TerminateProcess(IntPtr process, int code);
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
    [DllImport("advapi32.dll", SetLastError = true)]
    static extern bool CreateRestrictedToken(IntPtr token, uint flags, int disabledCount, ref Pointed disabled, int privilegeCount,
        IntPtr privileges, int restrictingCount, IntPtr restricting, out IntPtr restricted);
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool SetTokenInformation(IntPtr token, int kind, ref Pointed value, int size);
    [DllImport("advapi32.dll", SetLastError = true)]
    static extern bool GetTokenInformation(IntPtr token, int kind, IntPtr value, int size, out int needed);
    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool CreateProcessAsUserW(IntPtr token, string file, StringBuilder line, IntPtr processSecurity, IntPtr threadSecurity,
        bool inherit, uint flags, IntPtr environment, string folder, ref StartupInfo startup, out ProcessInfo started);
    [DllImport("shell32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool ShellExecuteExW(ref ShellExecuteInfo info);

    delegate bool SeeWindow(IntPtr window, IntPtr data);
    [DllImport("user32.dll", SetLastError = true)] static extern bool EnumWindows(SeeWindow see, IntPtr data);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out int pid);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowTextW(IntPtr window, StringBuilder text, int size);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassNameW(IntPtr window, StringBuilder text, int size);

    static void Check(bool done) { if (!done) throw new Win32Exception(); }

    static IntPtr TokenOf(IntPtr process, uint access) {
        IntPtr token;
        Check(OpenProcessToken(process, access, out token));
        return token;
    }

    // Unmanaged memory is left to the end of this short program.
    static Pointed Point(byte[] bytes, uint attributes = 0) {
        IntPtr data = Marshal.AllocHGlobal(bytes.Length);
        Marshal.Copy(bytes, 0, data, bytes.Length);
        return new Pointed { data = data, attributes = attributes };
    }

    static byte[] Bytes(SecurityIdentifier sid) {
        var bytes = new byte[sid.BinaryLength];
        sid.GetBinaryForm(bytes, 0);
        return bytes;
    }

    static void Set(IntPtr token, int kind, Pointed value) { Check(SetTokenInformation(token, kind, ref value, Marshal.SizeOf(value))); }

    static IntPtr Information(IntPtr token, int kind) {
        int needed;
        GetTokenInformation(token, kind, IntPtr.Zero, 0, out needed);
        IntPtr value = Marshal.AllocHGlobal(needed);
        Check(GetTokenInformation(token, kind, value, needed, out needed));
        return value;
    }

    // A TOKEN_GROUPS with one group: its count, then the pointer to its SID.
    static SecurityIdentifier LogonOf(IntPtr token) {
        return new SecurityIdentifier(Marshal.ReadIntPtr(Information(token, TokenLogonSid), IntPtr.Size));
    }

    static IntPtr RestrictedToken() {
        IntPtr token;
        var administrators = Point(Bytes(new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null)));
        Check(CreateRestrictedToken(TokenOf(GetCurrentProcess(), TokenAccess), LuaToken | DisableMaxPrivilege, 1, ref administrators,
            0, IntPtr.Zero, 0, IntPtr.Zero, out token));
        // An administrator's new objects belong to the administrators: without this the process could not open its own children.
        SecurityIdentifier user = WindowsIdentity.GetCurrent().User, system = new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null);
        var access = new RawAcl(GenericAcl.AclRevision, 3);
        foreach (var sid in new[] { user, system })
            access.InsertAce(access.Count, new CommonAce(AceFlags.None, AceQualifier.AccessAllowed, GenericAll, sid, false, null));
        // As Windows does for a user: Chromium's sandboxed processes reach the app's objects only as part of the logon session.
        access.InsertAce(access.Count, new CommonAce(AceFlags.None, AceQualifier.AccessAllowed, GenericReadExecute, LogonOf(token), false, null));
        var accessBytes = new byte[access.BinaryLength];
        access.GetBinaryForm(accessBytes, 0);
        Set(token, TokenOwner, Point(Bytes(user)));
        Set(token, TokenDefaultDacl, Point(accessBytes));
        Set(token, TokenIntegrity, Point(Bytes(new SecurityIdentifier("S-1-16-8192")), IntegrityGroup));
        return token;
    }

    static int Run(string file, string line) {
        var startup = new StartupInfo { flags = StandardHandles, input = GetStdHandle(-10), output = GetStdHandle(-11), error = GetStdHandle(-12) };
        startup.size = Marshal.SizeOf(startup);
        ProcessInfo started;
        Check(CreateProcessAsUserW(RestrictedToken(), null, new StringBuilder(line), IntPtr.Zero, IntPtr.Zero, true, NoWindow | Suspended,
            IntPtr.Zero, null, ref startup, out started));
        try {
            File.WriteAllText(file, Rights(started.process));
            Check(ResumeThread(started.thread) != -1);
        } catch { TerminateProcess(started.process, 1); throw; }
        int code;
        WaitForSingleObject(started.process, -1);
        Check(GetExitCodeProcess(started.process, out code));
        return code;
    }

    static IntPtr Opened(int pid) {
        IntPtr process = OpenProcess(QueryLimited, false, pid);
        Check(process != IntPtr.Zero);
        return process;
    }

    static string Rights(IntPtr process) {
        IntPtr token = TokenOf(process, 0x0A); // Duplicate, query.
        string level = new SecurityIdentifier(Marshal.ReadIntPtr(Information(token, TokenIntegrity))).Value;
        bool admin = new WindowsPrincipal(new WindowsIdentity(token)).IsInRole(WindowsBuiltInRole.Administrator);
        return "{\"admin\":" + (admin ? "true" : "false") + ",\"integrity\":" + level.Substring(level.LastIndexOf('-') + 1)
            + ",\"logon\":" + (LetsLogonIn(token) ? "true" : "false") + "}";
    }

    static bool LetsLogonIn(IntPtr token) {
        IntPtr access = Marshal.ReadIntPtr(Information(token, TokenDefaultDacl));
        if (access == IntPtr.Zero) return true; // No list at all lets everybody in.
        var bytes = new byte[Marshal.ReadInt16(access, 2)];
        Marshal.Copy(access, bytes, 0, bytes.Length);
        SecurityIdentifier logon = LogonOf(token);
        foreach (GenericAce entry in new RawAcl(bytes, 0)) {
            var known = entry as CommonAce;
            if (known != null && known.AceQualifier == AceQualifier.AccessAllowed && known.SecurityIdentifier == logon) return true;
        }
        return false;
    }

    // Only ASCII, so the console's code page does not matter.
    static string Quote(StringBuilder text) {
        var quoted = new StringBuilder("\"");
        foreach (char c in text.ToString()) {
            if (c < ' ' || c > '~' || c == '"' || c == '\\') quoted.Append("\\u").Append(((int)c).ToString("x4")); else quoted.Append(c);
        }
        return quoted.Append('"').ToString();
    }

    static string Windows() {
        var found = new System.Collections.Generic.List<string>();
        Check(EnumWindows((window, data) => {
            if (!IsWindowVisible(window)) return true;
            int pid;
            StringBuilder title = new StringBuilder(512), kind = new StringBuilder(256);
            GetWindowThreadProcessId(window, out pid);
            GetWindowTextW(window, title, title.Capacity);
            GetClassNameW(window, kind, kind.Capacity);
            found.Add("{\"pid\":" + pid + ",\"title\":" + Quote(title) + ",\"kind\":" + Quote(kind) + "}");
            return true;
        }, IntPtr.Zero));
        return "[" + string.Join(",", found) + "]";
    }

    static string Screenshot(string file) {
        var area = System.Windows.Forms.SystemInformation.VirtualScreen;
        using (var picture = new System.Drawing.Bitmap(area.Width, area.Height))
        using (var canvas = System.Drawing.Graphics.FromImage(picture)) {
            canvas.CopyFromScreen(area.Location, System.Drawing.Point.Empty, area.Size);
            picture.Save(file, System.Drawing.Imaging.ImageFormat.Png);
        }
        return "true";
    }

    static int Elevate() {
        // Wait for the answer (0x100) and show no message of its own (0x400).
        var info = new ShellExecuteInfo { mask = 0x500, verb = "runas", file = Path.Combine(Environment.SystemDirectory, "cmd.exe"), parameters = "/c exit" };
        info.size = Marshal.SizeOf(info);
        return ShellExecuteExW(ref info) ? 0 : Marshal.GetLastWin32Error();
    }

    [STAThread] static int Main(string[] args) {
        try {
            switch (args[0]) {
                case "run": return Run(args[1], args[2]);
                case "rights": Console.Out.Write(Rights(Opened(int.Parse(args[1])))); return 0;
                case "windows": Console.Out.Write(Windows()); return 0;
                case "screenshot": Console.Out.Write(Screenshot(args[1])); return 0;
                case "elevate": Console.Out.Write(Elevate()); return 0;
                default: throw new ArgumentException("Unknown command: " + args[0]);
            }
        } catch (Exception error) { Console.Error.WriteLine(error.Message); return 1; }
    }
}
