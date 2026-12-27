// Ends every process Agentrix started when its main process is gone, however it ended: Windows closes the job's only
// handle with the process that holds it. Each command runs and exits; nothing of this program stays.
//   attach                  puts the calling process in a new job and prints the job handle it now holds
//   list <handle>           the job's other processes as JSON
//   open <file or URL>      opens it from the desktop's Explorer, outside the job
//   start <program> [args]  starts it as a child of Explorer, outside the job
// Exit codes: 0 done, 1 failed (message on stderr), 2 the program of `start` was refused (its Windows error on stderr).
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Web.Script.Serialization;

class ProcessJob {
    const uint KillOnJobClose = 0x2000, SameAccess = 2, CloseSource = 1, JobQuery = 4;
    const uint Terminate = 1, DuplicateHandles = 0x40, CreateProcessRight = 0x80, SetQuota = 0x100, QueryLimited = 0x1000;
    const uint DetachedProcess = 8, NewProcessGroup = 0x200, ExtendedStartup = 0x80000;
    const int MoreData = 234, InvalidParameter = 87;

    [StructLayout(LayoutKind.Sequential)] struct JobLimits {
        public long processTime, jobTime; public uint flags; public UIntPtr minimumSet, maximumSet; public uint activeProcesses;
        public UIntPtr affinity; public uint priority, scheduling;
        public ulong reads, writes, others, readBytes, writeBytes, otherBytes; public UIntPtr processMemory, jobMemory, peakProcess, peakJob;
    }
    [StructLayout(LayoutKind.Sequential)] struct ProcessBasic { public IntPtr status, peb, affinity, priority, pid, parent; }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct StartupInfo {
        public int size; public string reserved, desktop, title; public int x, y, width, height, columns, rows, fill, flags;
        public short show, reservedBytes; public IntPtr reservedPointer, input, output, error, attributes;
    }
    [StructLayout(LayoutKind.Sequential)] struct ProcessInfo { public IntPtr process, thread; public int pid, threadId; }
    delegate bool WindowVisitor(IntPtr window, IntPtr state);

    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateJobObjectW(IntPtr security, IntPtr name);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr job, int kind, ref JobLimits limits, int size);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool QueryInformationJobObject(IntPtr job, int kind, IntPtr data, int size, IntPtr used);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll")] static extern int GetCurrentProcessId();
    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool DuplicateHandle(IntPtr from, IntPtr handle, IntPtr to, out IntPtr copy, uint access, bool inherit, uint options);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetProcessTimes(IntPtr process, out long created, out long exited, out long kernel, out long user);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool QueryFullProcessImageNameW(IntPtr process, int flags, StringBuilder name, ref int size);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attribute, ref IntPtr value, IntPtr size, IntPtr old, IntPtr used);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool CreateProcessW(string file, StringBuilder line, IntPtr processSecurity, IntPtr threadSecurity, bool inherit, uint flags,
        IntPtr environment, string folder, ref StartupInfo startup, out ProcessInfo started);
    [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr process, int kind, ref ProcessBasic data, int size, IntPtr used);
    [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr process, int kind, IntPtr data, int size, out int used);
    [DllImport("user32.dll")] static extern IntPtr GetShellWindow();
    [DllImport("user32.dll")] static extern int GetWindowThreadProcessId(IntPtr window, out int pid);
    [DllImport("user32.dll")] static extern bool EnumWindows(WindowVisitor visit, IntPtr state);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr window, uint relation);
    [DllImport("user32.dll")] static extern int GetWindowLongW(IntPtr window, int index);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassNameW(IntPtr window, StringBuilder name, int size);
    [DllImport("user32.dll")] static extern bool AllowSetForegroundWindow(int pid);

    static void Check(bool done) { if (!done) throw new Win32Exception(); }

    // Always the process that started this one, never a pid passed in.
    static int Caller() {
        var basic = new ProcessBasic();
        if (NtQueryInformationProcess(GetCurrentProcess(), 0, ref basic, Marshal.SizeOf(basic), IntPtr.Zero) != 0) throw new Exception("The calling process is unknown.");
        return basic.parent.ToInt32();
    }

    // The caller holds its handle before it joins the job: from then on no failure here can close the last handle and end it.
    static void Attach() {
        IntPtr caller = OpenProcess(Terminate | SetQuota | DuplicateHandles | QueryLimited, false, Caller()), held, job;
        Check(caller != IntPtr.Zero);
        Check((job = CreateJobObjectW(IntPtr.Zero, IntPtr.Zero)) != IntPtr.Zero);
        var limits = new JobLimits { flags = KillOnJobClose };
        Check(SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(limits)));
        Check(DuplicateHandle(GetCurrentProcess(), job, caller, out held, 0, false, SameAccess));
        try {
            Console.Out.Write(held.ToInt64());
            Console.Out.Flush();
            Check(AssignProcessToJobObject(job, caller));
        } catch {
            IntPtr dropped;
            if (DuplicateHandle(caller, held, GetCurrentProcess(), out dropped, 0, false, SameAccess | CloseSource)) CloseHandle(dropped);
            throw;
        }
    }

    static List<int> ProcessIds(IntPtr job) {
        for (int size = 16384; ; size *= 2) {
            IntPtr data = Marshal.AllocHGlobal(size);
            try {
                if (!QueryInformationJobObject(job, 3, data, size, IntPtr.Zero)) {
                    if (Marshal.GetLastWin32Error() == MoreData) continue;
                    throw new Win32Exception();
                }
                var pids = new List<int>();
                for (int index = 0, count = Marshal.ReadInt32(data, 4); index < count; index++) pids.Add(Marshal.ReadIntPtr(data, 8 + index * IntPtr.Size).ToInt32());
                return pids;
            } finally { Marshal.FreeHGlobal(data); }
        }
    }

    // Processes with a window the owner can see. A terminal's hidden console host has one of its own class, which is not one.
    static HashSet<int> Windowed() {
        var pids = new HashSet<int>();
        EnumWindows((window, state) => {
            const int ExtendedStyle = -20, ToolWindow = 0x80; const uint Owner = 4;
            if (!IsWindowVisible(window) || GetWindow(window, Owner) != IntPtr.Zero || (GetWindowLongW(window, ExtendedStyle) & ToolWindow) != 0) return true;
            var name = new StringBuilder(64);
            GetClassNameW(window, name, name.Capacity);
            int pid;
            if (name.ToString() != "PseudoConsoleWindow" && GetWindowThreadProcessId(window, out pid) != 0) pids.Add(pid);
            return true;
        }, IntPtr.Zero);
        return pids;
    }

    static string CommandLine(IntPtr process) {
        const int CommandLineInformation = 60;
        int size;
        NtQueryInformationProcess(process, CommandLineInformation, IntPtr.Zero, 0, out size);
        if (size <= 0) return "";
        IntPtr data = Marshal.AllocHGlobal(size);
        try {
            if (NtQueryInformationProcess(process, CommandLineInformation, data, size, out size) != 0) return "";
            return Marshal.PtrToStringUni(Marshal.ReadIntPtr(data, IntPtr.Size), (ushort)Marshal.ReadInt16(data) / 2);
        } finally { Marshal.FreeHGlobal(data); }
    }

    // Null once the process has ended. One that cannot be read is still listed, by its pid alone.
    static Dictionary<string, object> Describe(int pid, bool hasWindow) {
        IntPtr process = OpenProcess(QueryLimited, false, pid);
        if (process == IntPtr.Zero && Marshal.GetLastWin32Error() == InvalidParameter) return null;
        long created = 0, exited, kernel, user;
        var file = new StringBuilder(32768);
        int length = file.Capacity;
        string line = "";
        if (process != IntPtr.Zero) try {
            if (!GetProcessTimes(process, out created, out exited, out kernel, out user)) created = 0;
            if (!QueryFullProcessImageNameW(process, 0, file, ref length)) file.Length = 0;
            line = CommandLine(process);
        } finally { CloseHandle(process); }
        string path = file.ToString();
        return new Dictionary<string, object> {
            { "pid", pid }, { "startedAt", created == 0 ? null : (object)(created / 10000 - 11644473600000) },
            { "name", path.Substring(path.LastIndexOf('\\') + 1) }, { "hasWindow", hasWindow }, { "commandLine", line },
        };
    }

    static void List(long handle) {
        int parent = Caller();
        IntPtr caller = OpenProcess(DuplicateHandles, false, parent), job;
        Check(caller != IntPtr.Zero);
        Check(DuplicateHandle(caller, new IntPtr(handle), GetCurrentProcess(), out job, JobQuery, false, 0));
        List<int> pids;
        try { pids = ProcessIds(job); } finally { CloseHandle(job); }
        var windowed = Windowed();
        var rows = new List<object>();
        foreach (int pid in pids) {
            if (pid == parent || pid == GetCurrentProcessId()) continue;
            var row = Describe(pid, windowed.Contains(pid));
            if (row != null) rows.Add(row);
        }
        byte[] json = new UTF8Encoding(false).GetBytes(new JavaScriptSerializer { MaxJsonLength = int.MaxValue }.Serialize(rows));
        using (var output = Console.OpenStandardOutput()) output.Write(json, 0, json.Length);
    }

    static object Call(object target, string name, BindingFlags kind, params object[] args) {
        return target.GetType().InvokeMember(name, kind, null, target, args);
    }

    // Explorer opens it as if double-clicked on the desktop, so the program it starts belongs to Explorer.
    static void Open(string target) {
        const int Desktop = 8, NeedDispatch = 1, ShowNormal = 1, AnyProcess = -1;
        object windows = Activator.CreateInstance(Type.GetTypeFromCLSID(new Guid("9BA05972-F6A8-11CF-A442-00A0C90A8F39")));
        var byReference = new ParameterModifier(5);
        byReference[3] = true;
        object desktop = windows.GetType().InvokeMember("FindWindowSW", BindingFlags.InvokeMethod, null, windows,
            new object[] { 0, null, Desktop, 0, NeedDispatch }, new[] { byReference }, null, null);
        if (desktop == null) throw new Exception("Explorer is not running.");
        object shell = Call(Call(desktop, "Document", BindingFlags.GetProperty), "Application", BindingFlags.GetProperty);
        AllowSetForegroundWindow(AnyProcess);
        string folder = target.Contains("://") ? "" : Path.GetDirectoryName(target) ?? "";
        Call(shell, "ShellExecute", BindingFlags.InvokeMethod, target, "", folder, "", ShowNormal);
    }

    // The quoting Node and the C runtime use: backslashes count only before a quote.
    static string Quote(string value) {
        if (value.Length > 0 && value.IndexOfAny(new[] { ' ', '\t', '"' }) < 0) return value;
        var quoted = new StringBuilder("\"");
        int slashes = 0;
        foreach (char letter in value) {
            if (letter == '"') quoted.Append('\\', slashes + 1);
            slashes = letter == '\\' ? slashes + 1 : 0;
            quoted.Append(letter);
        }
        return quoted.Append('\\', slashes).Append('"').ToString();
    }

    static int Start(string[] command) {
        int explorer;
        if (GetWindowThreadProcessId(GetShellWindow(), out explorer) == 0) throw new Exception("Explorer is not running.");
        IntPtr parent = OpenProcess(CreateProcessRight, false, explorer), size = IntPtr.Zero;
        Check(parent != IntPtr.Zero);
        InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref size);
        var startup = new StartupInfo { attributes = Marshal.AllocHGlobal(size) };
        startup.size = Marshal.SizeOf(startup);
        Check(InitializeProcThreadAttributeList(startup.attributes, 1, 0, ref size));
        IntPtr parentProcess = new IntPtr(0x20000);
        Check(UpdateProcThreadAttribute(startup.attributes, 0, parentProcess, ref parent, new IntPtr(IntPtr.Size), IntPtr.Zero, IntPtr.Zero));
        ProcessInfo started;
        if (CreateProcessW(command[0], new StringBuilder(String.Join(" ", Array.ConvertAll(command, Quote))), IntPtr.Zero, IntPtr.Zero, false,
            DetachedProcess | NewProcessGroup | ExtendedStartup, IntPtr.Zero, null, ref startup, out started)) return 0;
        Console.Error.Write(Marshal.GetLastWin32Error());
        return 2;
    }

    [STAThread]
    static int Main(string[] args) {
        try {
            string command = args.Length > 0 ? args[0] : "";
            if (command == "attach" && args.Length == 1) Attach();
            else if (command == "list" && args.Length == 2) List(long.Parse(args[1]));
            else if (command == "open" && args.Length == 2) Open(args[1]);
            else if (command == "start" && args.Length > 1) return Start(new List<string>(args).GetRange(1, args.Length - 1).ToArray());
            else throw new Exception("Unknown command.");
            return 0;
        } catch (Exception error) {
            Console.Error.Write(error.GetBaseException().Message);
            return 1;
        }
    }
}
