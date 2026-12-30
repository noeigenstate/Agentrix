// Compiled by the upgrade check on a GitHub runner and never shipped. That runner's user is an administrator and Windows
// approves everything there silently, so the check goes on in a process of the same user without those rights.
//   run <command line>  starts it without administrator rights and with medium integrity; ends with its exit code
//   rights <pid>        prints whether a process has administrator rights, and its integrity level (8192 is medium)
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
    const uint LuaToken = 4, DisableMaxPrivilege = 1, IntegrityGroup = 0x20, NoWindow = 0x08000000, QueryLimited = 0x1000;
    const int TokenOwner = 4, TokenDefaultDacl = 6, TokenIntegrity = 25, StandardHandles = 0x100, GenericAll = 0x10000000;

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

    static IntPtr RestrictedToken() {
        IntPtr token;
        var administrators = Point(Bytes(new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null)));
        Check(CreateRestrictedToken(TokenOf(GetCurrentProcess(), TokenAccess), LuaToken | DisableMaxPrivilege, 1, ref administrators,
            0, IntPtr.Zero, 0, IntPtr.Zero, out token));
        // An administrator's new objects belong to the administrators: without this the process could not open its own children.
        SecurityIdentifier user = WindowsIdentity.GetCurrent().User, system = new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null);
        var access = new RawAcl(GenericAcl.AclRevision, 2);
        foreach (var sid in new[] { user, system })
            access.InsertAce(access.Count, new CommonAce(AceFlags.None, AceQualifier.AccessAllowed, GenericAll, sid, false, null));
        var accessBytes = new byte[access.BinaryLength];
        access.GetBinaryForm(accessBytes, 0);
        Set(token, TokenOwner, Point(Bytes(user)));
        Set(token, TokenDefaultDacl, Point(accessBytes));
        Set(token, TokenIntegrity, Point(Bytes(new SecurityIdentifier("S-1-16-8192")), IntegrityGroup));
        return token;
    }

    static int Run(string line) {
        var startup = new StartupInfo { flags = StandardHandles, input = GetStdHandle(-10), output = GetStdHandle(-11), error = GetStdHandle(-12) };
        startup.size = Marshal.SizeOf(startup);
        ProcessInfo started;
        Check(CreateProcessAsUserW(RestrictedToken(), null, new StringBuilder(line), IntPtr.Zero, IntPtr.Zero, true, NoWindow,
            IntPtr.Zero, null, ref startup, out started));
        int code;
        WaitForSingleObject(started.process, -1);
        Check(GetExitCodeProcess(started.process, out code));
        return code;
    }

    static string Rights(int pid) {
        IntPtr process = OpenProcess(QueryLimited, false, pid);
        Check(process != IntPtr.Zero);
        IntPtr token = TokenOf(process, 0x0A); // Duplicate, query.
        int needed;
        GetTokenInformation(token, TokenIntegrity, IntPtr.Zero, 0, out needed);
        IntPtr label = Marshal.AllocHGlobal(needed);
        Check(GetTokenInformation(token, TokenIntegrity, label, needed, out needed));
        string level = new SecurityIdentifier(Marshal.ReadIntPtr(label)).Value;
        bool admin = new WindowsPrincipal(new WindowsIdentity(token)).IsInRole(WindowsBuiltInRole.Administrator);
        return "{\"admin\":" + (admin ? "true" : "false") + ",\"integrity\":" + level.Substring(level.LastIndexOf('-') + 1) + "}";
    }

    static int Elevate() {
        // Wait for the answer (0x100) and show no message of its own (0x400).
        var info = new ShellExecuteInfo { mask = 0x500, verb = "runas", file = Path.Combine(Environment.SystemDirectory, "cmd.exe"), parameters = "/c exit" };
        info.size = Marshal.SizeOf(info);
        return ShellExecuteExW(ref info) ? 0 : Marshal.GetLastWin32Error();
    }

    [STAThread] static int Main(string[] args) {
        try {
            if (args[0] == "run") return Run(args[1]);
            Console.Out.Write(args[0] == "rights" ? Rights(int.Parse(args[1])) : Elevate().ToString());
            return 0;
        } catch (Exception error) { Console.Error.WriteLine(error.Message); return 1; }
    }
}
