// Ends every process Agentrix started when its main process is gone, however it ended: Windows closes the job's only
// handle with the process that holds it. Each command runs and exits; nothing of this program stays.
//   attach                  puts the calling process in a new job and prints the job handle it now holds
//   own <pid>               puts a child of the calling process, with what it started so far, in a new job inside that one; prints its handle
//   end <handle>            ends what is left in a job of `own` and gives its handle back
//   under <pid> <started> <program> [args]  starts it as a child of the app's main process, so outside the job of the conversation
//                           that asks for it; prints its pid, then waits for it (its exit code) or for the end of the input (0)
//   list <handle>           the job's other processes as JSON
//   open <file or URL>      opens it from the desktop's Explorer, outside the job
//   start <program> [args]  starts it as a child of Explorer, outside the job
//   update <app pid> <app start, ms> <profile folder> <running Agentrix.exe> <guid> <new version> <installer> <its args>
//                           starts `watch` with the same arguments and its own input as a child of Explorer; prints its pid once it is ready,
//                           then waits until it has the caller's `go` line from that input: only then the app may quit
//   watch ...               waits for `go` and the app's end, installs, and sees to it that an app is open again; only `update` starts it
//   guard <app pid> <app start, ms> <profile folder> <guid> <mark> <run> <not before, ms> <program> [args]
//                           waits for the app's end and opens it again when the mark still names this run: it ended without a quit
// Exit codes: 0 done, 1 failed (message on stderr), 2 the program of `start` or the installer of `update` was refused (its Windows
// error on stderr), 3 another watcher is at work. `watch`, once ready: 0 an app holds the lock, 4 the app did not end, nothing
// installed, 5 nothing could be started, 6 Windows is shutting down, nothing installed. 7 at any time before `go`: its input ended.
// `guard`: 0 it was a quit, or an app is open, 3 an update, Setup or an uninstall is at work (the mark says `setup` for the last two), 5 it could not be opened, 6 Windows is
// shutting down, 8 it opened too often and stays closed.
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.IO.Pipes;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using Microsoft.Win32;
using Microsoft.Win32.SafeHandles;

partial class ProcessJob {
    const uint KillOnJobClose = 0x2000, SameAccess = 2, CloseSource = 1, JobQuery = 4, JobTerminate = 8;
    const uint Terminate = 1, DuplicateHandles = 0x40, CreateProcessRight = 0x80, SetQuota = 0x100, QueryLimited = 0x1000;
    const uint DetachedProcess = 8, NewProcessGroup = 0x200, ExtendedStartup = 0x80000, Synchronize = 0x100000;
    const int MoreData = 234, InvalidParameter = 87;
    // What a CLI that has just ended leaves gets a moment to finish and leave by itself: its tool servers may still be saving.
    const int LeaveMs = 500, EndMs = 5000;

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
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct ProcessEntry {
        public int size, usage, pid; public IntPtr heap; public int module, threads, parent, priority, flags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string name;
    }
    delegate bool WindowVisitor(IntPtr window, IntPtr state);

    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateJobObjectW(IntPtr security, IntPtr name);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr job, int kind, ref JobLimits limits, int size);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool QueryInformationJobObject(IntPtr job, int kind, IntPtr data, int size, IntPtr used);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateJobObject(IntPtr job, uint exitCode);
    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateToolhelp32Snapshot(uint what, int pid);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool Process32FirstW(IntPtr snapshot, ref ProcessEntry entry);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool Process32NextW(IntPtr snapshot, ref ProcessEntry entry);
    [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle, int milliseconds);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetExitCodeProcess(IntPtr process, out int code);
    [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int which);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern IntPtr CreateFileW(string file, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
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
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attribute, IntPtr value, IntPtr size, IntPtr old, IntPtr used);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool CreateProcessW(string file, StringBuilder line, IntPtr processSecurity, IntPtr threadSecurity, bool inherit, uint flags,
        IntPtr environment, string folder, ref StartupInfo startup, out ProcessInfo started);
    [DllImport("kernel32.dll")] static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateProcess(IntPtr process, uint exitCode);
    [DllImport("kernel32.dll")] static extern bool SetConsoleCtrlHandler(IntPtr handler, bool add);
    [DllImport("kernel32.dll")] static extern bool QueryUnbiasedInterruptTime(out long time);
    [DllImport("kernel32.dll")] static extern bool SetProcessWorkingSetSize(IntPtr process, IntPtr least, IntPtr most);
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
    [DllImport("user32.dll")] static extern int GetSystemMetrics(int which);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr FindWindowExW(IntPtr parent, IntPtr after, string kind, string title);

    static void Check(bool done) { if (!done) throw new Win32Exception(); }

    // Always the process that started this one, never a pid passed in.
    static int Caller() {
        var basic = new ProcessBasic();
        if (NtQueryInformationProcess(GetCurrentProcess(), 0, ref basic, Marshal.SizeOf(basic), IntPtr.Zero) != 0) throw new Exception("The calling process is unknown.");
        return basic.parent.ToInt32();
    }

    static IntPtr CreateJob() {
        IntPtr job = CreateJobObjectW(IntPtr.Zero, IntPtr.Zero);
        Check(job != IntPtr.Zero);
        Check(LimitJob(job, KillOnJobClose));
        return job;
    }

    static bool LimitJob(IntPtr job, uint flags) {
        var limits = new JobLimits { flags = flags };
        return SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(limits));
    }

    static void DropFrom(IntPtr holder, IntPtr held) {
        IntPtr dropped;
        if (DuplicateHandle(holder, held, GetCurrentProcess(), out dropped, 0, false, SameAccess | CloseSource)) CloseHandle(dropped);
    }

    // The caller holds the job's handle before `fill` puts a process in it: from then on no failure here can close the last handle and end it.
    static void GiveJob(IntPtr caller, Action<IntPtr> fill) {
        IntPtr held, job = CreateJob();
        Check(DuplicateHandle(GetCurrentProcess(), job, caller, out held, 0, false, SameAccess));
        try {
            Console.Out.Write(held.ToInt64());
            Console.Out.Flush();
            fill(job);
        } catch { DropFrom(caller, held); throw; }
    }

    static void Attach() {
        IntPtr caller = OpenProcess(Terminate | SetQuota | DuplicateHandles | QueryLimited, false, Caller());
        Check(caller != IntPtr.Zero);
        GiveJob(caller, job => Check(AssignProcessToJobObject(job, caller)));
    }

    // A Windows file time as JavaScript counts.
    static long Milliseconds(long time) { return time / 10000 - 11644473600000; }
    static long FileTime(long milliseconds) { return (milliseconds + 11644473600000) * 10000; }

    static long Created(IntPtr process) {
        long created, exited, kernel, user;
        Check(GetProcessTimes(process, out created, out exited, out kernel, out user));
        return created;
    }

    static List<KeyValuePair<int, int>> ParentsOfAll() {
        var rows = new List<KeyValuePair<int, int>>();
        IntPtr snapshot = CreateToolhelp32Snapshot(2, 0);
        Check(snapshot != new IntPtr(-1));
        var entry = new ProcessEntry();
        entry.size = Marshal.SizeOf(entry);
        try { for (bool more = Process32FirstW(snapshot, ref entry); more; more = Process32NextW(snapshot, ref entry)) rows.Add(new KeyValuePair<int, int>(entry.pid, entry.parent)); }
        finally { CloseHandle(snapshot); }
        return rows;
    }

    // A pid is a child of `parent` only when it started after it: Windows keeps naming the pid of a parent long gone.
    static IntPtr OpenChild(int pid, long parentCreated) {
        IntPtr process = OpenProcess(Terminate | SetQuota | QueryLimited | Synchronize, false, pid);
        if (process == IntPtr.Zero) return process;
        if (Created(process) >= parentCreated) return process;
        CloseHandle(process);
        return IntPtr.Zero;
    }

    static void AssignChildren(IntPtr job, int parent, long parentCreated, List<KeyValuePair<int, int>> all) {
        foreach (var row in all) {
            if (row.Value != parent || row.Key == parent) continue;
            IntPtr child = OpenChild(row.Key, parentCreated);
            if (child == IntPtr.Zero) continue;
            try {
                AssignProcessToJobObject(job, child);
                AssignChildren(job, row.Key, Created(child), all);
            } finally { CloseHandle(child); }
        }
    }

    static void Own(int pid) {
        int parent = Caller();
        IntPtr caller = OpenProcess(DuplicateHandles | QueryLimited, false, parent);
        Check(caller != IntPtr.Zero);
        if (!ParentsOfAll().Contains(new KeyValuePair<int, int>(pid, parent))) throw new Exception("Not a running child of the calling process.");
        IntPtr process = OpenChild(pid, Created(caller));
        Check(process != IntPtr.Zero);
        GiveJob(caller, job => {
            Check(AssignProcessToJobObject(job, process));
            // From here on its new children are in the job; the snapshot has those it started before.
            AssignChildren(job, pid, Created(process), ParentsOfAll());
        });
    }

    static bool Empties(IntPtr job, int milliseconds) {
        for (var end = Environment.TickCount + milliseconds; ProcessIds(job).Count > 0; Thread.Sleep(10)) if (Environment.TickCount - end >= 0) return false;
        return true;
    }

    static void End(long handle) {
        IntPtr caller = OpenProcess(DuplicateHandles, false, Caller()), held = new IntPtr(handle), job;
        Check(caller != IntPtr.Zero);
        Check(DuplicateHandle(caller, held, GetCurrentProcess(), out job, JobQuery | JobTerminate, false, 0));
        if (!Empties(job, LeaveMs)) {
            Check(TerminateJobObject(job, 1));
            if (!Empties(job, EndMs)) throw new Exception("Some processes have not ended.");
        }
        DropFrom(caller, held);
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
            { "pid", pid }, { "startedAt", created == 0 ? null : (object)Milliseconds(created) },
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

    static StartupInfo WithAttributes(int count) {
        IntPtr size = IntPtr.Zero;
        InitializeProcThreadAttributeList(IntPtr.Zero, count, 0, ref size);
        var startup = new StartupInfo { attributes = Marshal.AllocHGlobal(size) };
        startup.size = Marshal.SizeOf(startup);
        Check(InitializeProcThreadAttributeList(startup.attributes, count, 0, ref size));
        return startup;
    }

    // Starts it as a child of `parent`, in whose job it then is. `output` (or none) is written to by the program alone; `source`, its input, may be none.
    static bool StartUnder(IntPtr parent, string[] command, IntPtr source, IntPtr output, out ProcessInfo started) {
        const int StandardHandles = 0x100;
        IntPtr input = IntPtr.Zero, handles = IntPtr.Zero;
        bool lends = output != IntPtr.Zero;
        var startup = WithAttributes(lends ? 2 : 1);
        IntPtr parentProcess = new IntPtr(0x20000), handleList = new IntPtr(0x20002);
        Check(UpdateProcThreadAttribute(startup.attributes, 0, parentProcess, ref parent, new IntPtr(IntPtr.Size), IntPtr.Zero, IntPtr.Zero));
        // Windows takes the handles to inherit from the parent, so it holds copies of these two for the length of the call.
        try {
            if (lends) {
                const uint Read = 0x80000000, ShareAll = 7, OpenExisting = 3;
                if (source == IntPtr.Zero) source = CreateFileW("NUL", Read, ShareAll, IntPtr.Zero, OpenExisting, 0, IntPtr.Zero);
                Check(DuplicateHandle(GetCurrentProcess(), source, parent, out input, 0, true, SameAccess));
                Check(DuplicateHandle(GetCurrentProcess(), output, parent, out output, 0, true, SameAccess));
                handles = Marshal.AllocHGlobal(2 * IntPtr.Size);
                Marshal.WriteIntPtr(handles, input);
                Marshal.WriteIntPtr(handles, IntPtr.Size, output);
                Check(UpdateProcThreadAttribute(startup.attributes, 0, handleList, handles, new IntPtr(2 * IntPtr.Size), IntPtr.Zero, IntPtr.Zero));
                startup.flags = StandardHandles; startup.input = input; startup.output = startup.error = output;
            }
            return CreateProcessW(command[0], new StringBuilder(String.Join(" ", Array.ConvertAll(command, Quote))), IntPtr.Zero, IntPtr.Zero, lends,
                DetachedProcess | NewProcessGroup | ExtendedStartup, IntPtr.Zero, null, ref startup, out started);
        } finally {
            if (input != IntPtr.Zero) DropFrom(parent, input);
            if (handles != IntPtr.Zero) DropFrom(parent, output);
        }
    }

    static IntPtr OpenExplorer(uint access) {
        int explorer;
        if (GetWindowThreadProcessId(GetShellWindow(), out explorer) == 0) throw new Exception("Explorer is not running.");
        IntPtr process = OpenProcess(access, false, explorer);
        Check(process != IntPtr.Zero);
        return process;
    }

    static int Start(string[] command) {
        ProcessInfo started;
        if (StartUnder(OpenExplorer(CreateProcessRight), command, IntPtr.Zero, IntPtr.Zero, out started)) return 0;
        Console.Error.Write(Marshal.GetLastWin32Error());
        return 2;
    }

    // The app's main process. Another process can have the pid of one that is gone.
    static IntPtr OpenMain(uint access, int pid, long startedAt) {
        const int ClockMs = 60000;
        IntPtr process = OpenProcess(access, false, pid);
        Check(process != IntPtr.Zero);
        if (Math.Abs(Milliseconds(Created(process)) - startedAt) > ClockMs) throw new Exception("The main process is gone.");
        return process;
    }

    // The program's own end is told by the exit code. The caller lets go of it by closing the input: the program runs on.
    static int Under(int pid, long startedAt, string[] command) {
        const int StandardError = -12;
        IntPtr parent = OpenMain(CreateProcessRight | DuplicateHandles | QueryLimited, pid, startedAt);
        ProcessInfo started;
        if (!StartUnder(parent, command, IntPtr.Zero, GetStdHandle(StandardError), out started)) throw new Win32Exception();
        Console.Out.Write(started.pid);
        Console.Out.Flush();
        new Thread(() => { using (var input = Console.OpenStandardInput()) while (input.Read(new byte[1], 0, 1) > 0) { } Environment.Exit(0); }) { IsBackground = true }.Start();
        WaitForSingleObject(started.process, Timeout.Infinite);
        int code;
        Check(GetExitCodeProcess(started.process, out code));
        return code;
    }

    // The limits of `update` and `watch` in milliseconds. The tests compile a file of their own beside this one that sets shorter
    // ones; the program that is released has no way to change them.
    static int ReadyMs = 50000, AppEndMs = 30000, InstallMs = 300000, InstallAllMs = 900000, UpMs = 15000, LivingMs = 90000, PauseMs = 2000;
    // An instance that is quitting holds the lock for up to 5 s more: only a lock that stays longer is an open app.
    static int SettleMs = 6000;
    static int ShuttingDownMetric = 0x2000;
    static string UpdateMutex = @"Local\agentrix-update";
    const int Starts = 3, Installs = 3;
    const string Ready = "ready", GoOn = "go";
    static partial void Adjust();

    // Milliseconds the computer was awake: one that slept must not cut off a healthy installation.
    static long Awake() { long time; QueryUnbiasedInterruptTime(out time); return time / 10000; }

    class Order {
        public readonly int pid;
        public readonly long startedAt;
        public readonly string profile, running, guid, version, installer;
        public readonly string[] options;
        public Order(string[] args) {
            pid = int.Parse(args[1]); startedAt = long.Parse(args[2]); profile = args[3]; running = args[4];
            guid = new Guid(args[5]).ToString(); version = args[6]; installer = args[7];
            options = new List<string>(args).GetRange(8, args.Length - 8).ToArray();
            if (profile == "" || version == "" || !Path.IsPathRooted(running)) throw new ArgumentException("The update is not described in full.");
        }
    }

    // `watch` answers with one line through a pipe that ends with it, so a watcher that dies before it is ready is noticed at once.
    // One that was ready writes a second line when it has read `go`. This process stays until then: Node closes the input of a program that has ended.
    static int Update(string[] args) {
        const int StandardInput = -10;
        Adjust();
        new Order(args);
        long began = Awake();
        var command = new List<string>(args);
        command[0] = "watch";
        command.Insert(0, Assembly.GetExecutingAssembly().Location);
        using (var pipe = new AnonymousPipeServerStream(PipeDirection.In)) {
            ProcessInfo watcher;
            IntPtr parent = OpenExplorer(CreateProcessRight | DuplicateHandles | QueryLimited);
            if (!StartUnder(parent, command.ToArray(), GetStdHandle(StandardInput), pipe.ClientSafePipeHandle.DangerousGetHandle(), out watcher)) throw new Win32Exception();
            pipe.DisposeLocalCopyOfClientHandle();
            var output = new StreamReader(pipe);
            var answer = Task.Factory.StartNew(() => output.ReadLine());
            if (!answer.Wait((int)Math.Max(0, ReadyMs - (Awake() - began)))) {
                TerminateProcess(watcher.process, 1);
                throw new Exception("The watcher was not ready in time.");
            }
            if (answer.Result == Ready) {
                Console.Out.WriteLine(watcher.pid);
                Console.Out.Flush();
                output.ReadLine();
                return 0;
            }
            Console.Error.Write(answer.Result == null ? "The watcher ended early." : answer.Result);
            int code;
            return WaitForSingleObject(watcher.process, EndMs) == 0 && GetExitCodeProcess(watcher.process, out code) && (code == 2 || code == 3) ? code : 1;
        }
    }

    static void Answer(string text) {
        const int StandardOutput = -11;
        byte[] bytes = Encoding.UTF8.GetBytes(text + "\n");
        using (var output = new FileStream(new SafeFileHandle(GetStdHandle(StandardOutput), false), FileAccess.Write)) output.Write(bytes, 0, bytes.Length);
    }

    // Set once the app has said that it has this watcher's pid. The app alone holds the other end of the input, so one that is gone or
    // has given up ends it, and this process with it, whatever it is doing: the job of the installer closes, and with it the installer.
    static ManualResetEvent AppConfirms() {
        var confirmed = new ManualResetEvent(false);
        new Thread(() => {
            string line = null;
            try { using (var input = new StreamReader(Console.OpenStandardInput())) line = input.ReadLine(); } catch (IOException) { }
            if (line == GoOn) confirmed.Set(); else TerminateProcess(GetCurrentProcess(), 7);
        }) { IsBackground = true }.Start();
        return confirmed;
    }

    static int Watch(string[] args) {
        bool answered = false;
        var confirmed = AppConfirms();
        Func<int, string, int> refuse = (code, text) => { answered = true; Answer(text); return code; };
        try {
            Adjust();
            var order = new Order(args);
            // The folder the app runs in must not be held while the installer replaces it.
            Environment.CurrentDirectory = Path.GetDirectoryName(Assembly.GetExecutingAssembly().Location);
            // As the first of a process group this process ignores Ctrl+C; the app and its terminals would inherit that.
            SetConsoleCtrlHandler(IntPtr.Zero, false);
            var alone = new Mutex(false, UpdateMutex);
            try { if (!alone.WaitOne(0)) return refuse(3, "Another watcher is at work."); } catch (AbandonedMutexException) { }
            IntPtr app = OpenMain(Synchronize | Terminate | QueryLimited, order.pid, order.startedAt), job = CreateJob();
            ProcessInfo installer;
            string line = InstallerLine(order, order.options);
            if (!CreateInstaller(order, line, job, out installer)) return refuse(2, Marshal.GetLastWin32Error().ToString());
            string folder = InstallLocation(order);
            answered = true;
            Answer(Ready);
            confirmed.WaitOne();
            // An app that quits at once takes `update` with it: nobody has to read this.
            try { Answer(GoOn); } catch (IOException) { }
            int result = Replace(order, app, job, installer, folder);
            GC.KeepAlive(alone);
            return result;
        } catch (Exception error) {
            return answered ? 5 : refuse(1, error.GetBaseException().Message);
        }
    }

    static bool Create(string file, string line, out ProcessInfo started) {
        var startup = new StartupInfo();
        startup.size = Marshal.SizeOf(startup);
        return CreateProcessW(file, new StringBuilder(line), IntPtr.Zero, IntPtr.Zero, false, 0, IntPtr.Zero, null, ref startup, out started);
    }

    static string InstallerLine(Order order, string[] options) {
        return Quote(order.installer) + " " + String.Join(" ", Array.ConvertAll(options, Quote));
    }

    // Suspended, and in the job from its first moment: gone with this process until it is let run.
    static bool CreateInstaller(Order order, string line, IntPtr job, out ProcessInfo installer) {
        const uint Suspended = 4;
        var jobList = new IntPtr(0x2000D);
        var startup = WithAttributes(1);
        Check(UpdateProcThreadAttribute(startup.attributes, 0, jobList, ref job, new IntPtr(IntPtr.Size), IntPtr.Zero, IntPtr.Zero));
        return CreateProcessW(order.installer, new StringBuilder(line), IntPtr.Zero, IntPtr.Zero, false, Suspended | ExtendedStartup, IntPtr.Zero, null, ref startup, out installer);
    }

    static int Replace(Order order, IntPtr app, IntPtr job, ProcessInfo installer, string folder) {
        if (WaitForSingleObject(app, AppEndMs) != 0) {
            TerminateProcess(app, 1);
            if (WaitForSingleObject(app, EndMs) != 0) return 4;
        }
        string code = "", silent = "/S";
        for (int run = 1; ; run++) {
            if (GetSystemMetrics(ShuttingDownMetric) != 0) return 6;
            code = Install(order, job, installer, run < Installs);
            bool installed;
            if (run == Installs || Copies(order, out installed).Count > 0) break;
            // An uninstalled copy has no key left to tell its folder. /D is last and unquoted, however the folder is written.
            string[] options = run + 1 < Installs ? order.options : Array.FindAll(order.options, option => option != silent);
            string line = InstallerLine(order, options) + " /currentuser /D=" + (InstallLocation(order) ?? folder ?? Path.GetDirectoryName(order.running));
            job = CreateJob();
            if (!CreateInstaller(order, line, job, out installer)) break;
        }
        return Reopen(order, code) ? 0 : 5;
    }

    // Returns how it ended. The last run shows its windows and may wait for the owner: without a copy to open it is left there.
    static string Install(Order order, IntPtr job, ProcessInfo installer, bool ends) {
        bool installed;
        LimitJob(job, 0);
        ResumeThread(installer.thread);
        bool done = WaitForSingleObject(installer.process, InstallMs) == 0;
        if (!done && Copies(order, out installed).Count == 0) done = WaitForSingleObject(installer.process, InstallAllMs - InstallMs) == 0;
        int code;
        if (done && GetExitCodeProcess(installer.process, out code)) return "installer-" + (uint)code;
        if ((ends || Copies(order, out installed).Count > 0) && TerminateJobObject(job, 1)) Empties(job, EndMs);
        return "timeout";
    }

    static string Registered(string key, string name) {
        try { using (var values = Registry.CurrentUser.OpenSubKey(key)) return values == null ? null : values.GetValue(name) as string; }
        catch (Exception) { return null; }
    }

    static string InstallLocation(Order order) {
        string folder = Registered(@"Software\" + order.guid, "InstallLocation");
        return String.IsNullOrEmpty(folder) ? null : folder.TrimEnd('\\');
    }

    // The copies that can be started, the one to open first. The installer writes the uninstaller last: without it the copy is incomplete.
    static List<string> Copies(Order order, out bool installed) {
        var found = new List<string>();
        Func<string, bool> add = folder => {
            string app = folder + @"\Agentrix.exe";
            if (!File.Exists(app) || !File.Exists(folder + @"\Uninstall Agentrix.exe")) return false;
            if (!found.Exists(other => other.Equals(app, StringComparison.OrdinalIgnoreCase))) found.Add(app);
            return true;
        };
        string fresh = InstallLocation(order), old = Path.GetDirectoryName(order.running);
        installed = fresh != null && Registered(@"Software\Microsoft\Windows\CurrentVersion\Uninstall\" + order.guid, "DisplayVersion") == order.version && add(fresh);
        add(old);
        if (fresh != null) add(fresh);
        return found;
    }

    // Whether an app is open is asked of the lock Electron's single instance holds: a window without a screen, titled with the profile folder.
    static bool Locked(string profile) {
        var messageOnly = new IntPtr(-3);
        Func<IntPtr> holder = () => FindWindowExW(messageOnly, IntPtr.Zero, "Chrome_MessageWindow", profile);
        IntPtr first = holder();
        for (long began = Awake(); first != IntPtr.Zero && Awake() - began < SettleMs; Thread.Sleep(100)) if (holder() != first) return false;
        return first != IntPtr.Zero;
    }

    // Waits `milliseconds` for an open app, and up to LivingMs while the process that is to become it lives: a virus scanner can hold a new program.
    static bool Opened(string profile, int milliseconds, Func<bool> lives) {
        for (long began = Awake(); ; Thread.Sleep(100)) {
            bool living = lives();
            if (Locked(profile)) return true;
            long past = Awake() - began;
            if (past >= LivingMs || past >= milliseconds && !living) return false;
        }
    }

    static bool Runs(string file) {
        foreach (var row in ParentsOfAll()) {
            IntPtr process = OpenProcess(QueryLimited, false, row.Key);
            if (process == IntPtr.Zero) continue;
            var name = new StringBuilder(32768);
            int length = name.Capacity;
            bool same = QueryFullProcessImageNameW(process, 0, name, ref length) && file.Equals(name.ToString(), StringComparison.OrdinalIgnoreCase);
            CloseHandle(process);
            if (same) return true;
        }
        return false;
    }

    static bool Reopen(Order order, string code) {
        bool installed;
        var copies = Copies(order, out installed);
        // The installer opens the app itself, without waiting for it.
        if (Opened(order.profile, UpMs, () => copies.Exists(Runs))) return true;
        foreach (string copy in copies) {
            string failure = !installed ? code : copy == copies[0] ? null : "new-copy";
            string line = Quote(copy) + " --updated" + (failure == null ? "" : " --update-failed=" + failure);
            for (int start = 0; start < Starts; start++, Thread.Sleep(PauseMs)) if (Opens(copy, line, order.profile)) return true;
        }
        return Locked(order.profile);
    }

    // One that ends without the lock met an instance that was still quitting, or cannot run.
    static bool Opens(string copy, string line, string profile) {
        ProcessInfo app;
        if (Locked(profile)) return true;
        if (!Create(copy, line, out app)) return false;
        if (Opened(profile, 0, () => WaitForSingleObject(app.process, 0) != 0)) return true;
        TerminateProcess(app.process, 1);
        return false;
    }

    // How long what the app had started may take to go: its job has already ended it.
    const int GoneMs = 30000;

    static int Guard(string[] args) {
        Adjust();
        string profile = args[3], guid = args[4], mark = args[5], run = args[6], program = args[8];
        int pid = int.Parse(args[1]);
        long startedAt = long.Parse(args[2]), notBefore = long.Parse(args[7]);
        // As in `watch`: no folder of the app is held, and the terminals of the next one keep Ctrl+C.
        Environment.CurrentDirectory = Path.GetDirectoryName(Assembly.GetExecutingAssembly().Location);
        SetConsoleCtrlHandler(IntPtr.Zero, false);
        IntPtr app = IntPtr.Zero;
        // Of an app that is gone before this point the mark tells as much.
        try { app = OpenMain(Synchronize | QueryLimited, pid, startedAt); } catch (Exception) { }
        // The memory its own start took goes back to Windows for the days it only waits.
        SetProcessWorkingSetSize(GetCurrentProcess(), new IntPtr(-1), new IntPtr(-1));
        if (app != IntPtr.Zero) WaitForSingleObject(app, Timeout.Infinite);
        if (!Names(mark, run)) return 0;
        var left = new List<IntPtr>();
        Descendants(pid, FileTime(startedAt), ParentsOfAll(), left);
        if (!left.TrueForAll(process => WaitForSingleObject(process, GoneMs) == 0)) return 5;
        if (GetSystemMetrics(ShuttingDownMetric) != 0) return 6;
        if (MutexExists(UpdateMutex)) return 3;
        // They end an open app themselves: that is no accident, and the next start does not take it for one.
        if (MutexExists(guid) || Uninstalls(Path.GetDirectoryName(program))) {
            Say(mark, run, "setup");
            return 3;
        }
        if (Milliseconds(DateTime.UtcNow.ToFileTimeUtc()) < notBefore) {
            Say(mark, run, "stayed");
            return 8;
        }
        return Opens(program, String.Join(" ", Array.ConvertAll(new List<string>(args).GetRange(8, args.Length - 8).ToArray(), Quote)), profile) ? 0 : 5;
    }

    // A virus scanner can hold a file for a moment.
    static bool Names(string mark, string run) {
        for (int tries = 0; ; tries++, Thread.Sleep(50)) {
            try { return File.ReadAllText(mark).Contains(run); }
            catch (FileNotFoundException) { return false; }
            catch (IOException) { if (tries == 40) return false; }
        }
    }

    // A word for the next start in place of the run.
    static void Say(string mark, string run, string word) {
        for (int tries = 0; Names(mark, run); tries++, Thread.Sleep(50)) {
            try { File.WriteAllText(mark, File.ReadAllText(mark).Replace(run, word)); }
            catch (IOException) { if (tries == 40) throw; }
        }
    }

    static void Descendants(int parent, long parentCreated, List<KeyValuePair<int, int>> all, List<IntPtr> found) {
        foreach (var row in all) {
            if (row.Value != parent || row.Key == parent) continue;
            IntPtr child = OpenChild(row.Key, parentCreated);
            if (child == IntPtr.Zero) continue;
            found.Add(child);
            Descendants(row.Key, Created(child), all, found);
        }
    }

    static bool MutexExists(string name) {
        Mutex found;
        try { if (!Mutex.TryOpenExisting(name, out found)) return false; } catch (UnauthorizedAccessException) { return true; }
        found.Dispose();
        return true;
    }

    // An uninstaller holds no mutex. It works from a copy of itself in the temp folder, which is told the folder it is for.
    static bool Uninstalls(string folder) {
        foreach (var row in ParentsOfAll()) {
            IntPtr process = OpenProcess(QueryLimited, false, row.Key);
            if (process == IntPtr.Zero) continue;
            string line = CommandLine(process);
            CloseHandle(process);
            if (line.IndexOf("_?=" + folder, StringComparison.OrdinalIgnoreCase) >= 0) return true;
        }
        return false;
    }

    [STAThread]
    static int Main(string[] args) {
        try {
            string command = args.Length > 0 ? args[0] : "";
            if (command == "attach" && args.Length == 1) Attach();
            else if (command == "list" && args.Length == 2) List(long.Parse(args[1]));
            else if (command == "open" && args.Length == 2) Open(args[1]);
            else if (command == "own" && args.Length == 2) Own(int.Parse(args[1]));
            else if (command == "end" && args.Length == 2) End(long.Parse(args[1]));
            else if (command == "under" && args.Length > 3) return Under(int.Parse(args[1]), long.Parse(args[2]), new List<string>(args).GetRange(3, args.Length - 3).ToArray());
            else if (command == "update" && args.Length > 8) return Update(args);
            else if (command == "watch" && args.Length > 8) return Watch(args);
            else if (command == "guard" && args.Length > 8) return Guard(args);
            else if (command == "start" && args.Length > 1) return Start(new List<string>(args).GetRange(1, args.Length - 1).ToArray());
            else throw new Exception("Unknown command.");
            return 0;
        } catch (Exception error) {
            Console.Error.Write(error.GetBaseException().Message);
            return 1;
        }
    }
}
