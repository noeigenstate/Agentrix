// The Windows side of bench/lib/resources.cjs: one quiet process that watches the driver and everything started under it.
// A job object tells it of each new process as it starts, so one that lives a few milliseconds is still seen, and it holds a
// handle to each until it ends, so its whole processor time counts and its number cannot pass to another process meanwhile.
// One system call per look reads every process. Commands come on standard input, one JSON line per look goes out.
// Written in C# 5, which Windows PowerShell's Add-Type compiles; 64-bit layouts only.
using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class BenchSampler {
  [DllImport("ntdll.dll")] static extern int NtQuerySystemInformation(int kind, IntPtr buffer, int size, out int needed);
  [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr process, int kind, IntPtr buffer, int size, out int needed);
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle, uint ms);
  [DllImport("kernel32.dll")] static extern bool TerminateProcess(IntPtr handle, uint code);
  [DllImport("kernel32.dll")] static extern bool GetProcessTimes(IntPtr handle, out long created, out long exited, out long kernel, out long user);
  [DllImport("kernel32.dll")] static extern bool GetSystemTimes(out long idle, out long kernel, out long user);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool QueryFullProcessImageNameW(IntPtr handle, int flags, StringBuilder name, ref int size);
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateJobObjectW(IntPtr security, IntPtr name);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr job, int kind, IntPtr info, int size);
  [DllImport("kernel32.dll")] static extern bool QueryInformationJobObject(IntPtr job, int kind, IntPtr info, int size, IntPtr needed);
  [DllImport("kernel32.dll")] static extern IntPtr CreateIoCompletionPort(IntPtr file, IntPtr port, IntPtr key, int threads);
  [DllImport("kernel32.dll")] static extern bool GetQueuedCompletionStatus(IntPtr port, out uint message, out IntPtr key, out IntPtr value, uint ms);
  [DllImport("kernel32.dll")] static extern bool GlobalMemoryStatusEx(IntPtr status);
  [DllImport("pdh.dll", CharSet = CharSet.Unicode)] static extern uint PdhOpenQueryW(IntPtr source, IntPtr user, out IntPtr query);
  [DllImport("pdh.dll", CharSet = CharSet.Unicode)] static extern uint PdhAddEnglishCounterW(IntPtr query, string path, IntPtr user, out IntPtr counter);
  [DllImport("pdh.dll")] static extern uint PdhCollectQueryData(IntPtr query);
  [DllImport("pdh.dll", CharSet = CharSet.Unicode)] static extern uint PdhGetFormattedCounterArrayW(IntPtr counter, uint format, ref int size, out int count, IntPtr items);

  const uint TERMINATE = 0x1, SYNCHRONIZE = 0x100000, SET_QUOTA = 0x100, QUERY_LIMITED = 0x1000, RUNNING = 258;
  const double MB = 1048576;

  class Proc {
    public int Pid, ParentPid;
    public long Created, Exited, Cpu;
    public IntPtr Handle;
    public string File, Command;
    public Proc Parent;
    public bool Told, Alive = true, Job;
    public string Key { get { return Pid + ":" + Created; } }
  }
  struct Row { public long Created, Cpu, Memory; public int Parent; public string Name; }

  static readonly object Gate = new object();
  static readonly Dictionary<int, Proc> ByPid = new Dictionary<int, Proc>();
  static readonly List<Proc> All = new List<Proc>(), Live = new List<Proc>();
  static readonly BlockingCollection<string> Commands = new BlockingCollection<string>();
  static readonly System.Diagnostics.Stopwatch Clock = System.Diagnostics.Stopwatch.StartNew();
  static readonly StringBuilder Out = new StringBuilder();
  static IntPtr job, port, gpuQuery, gpuCounter, table = Marshal.AllocHGlobal(1 << 20);
  static int tableSize = 1 << 20;
  static long lastIdle, lastBusy;
  static double lastLook = -1;

  static long CpuOf(IntPtr handle, out long created, out long exited) {
    long kernel, user;
    return GetProcessTimes(handle, out created, out exited, out kernel, out user) ? kernel + user : -1;
  }

  static string CommandOf(IntPtr handle) {
    int needed, size = 66000;
    IntPtr buffer = Marshal.AllocHGlobal(size);
    try {
      if (NtQueryInformationProcess(handle, 60, buffer, size, out needed) != 0) return null;
      return Marshal.PtrToStringUni(Marshal.ReadIntPtr(buffer, 8), (ushort)Marshal.ReadInt16(buffer) / 2);
    } finally { Marshal.FreeHGlobal(buffer); }
  }

  static int ParentOf(IntPtr handle) {
    int needed;
    IntPtr buffer = Marshal.AllocHGlobal(48);
    try { return NtQueryInformationProcess(handle, 0, buffer, 48, out needed) == 0 ? (int)Marshal.ReadInt64(buffer, 40) : 0; }
    finally { Marshal.FreeHGlobal(buffer); }
  }

  // Adds a process once. `row` is what the table said of it when it was found there; a process already gone has neither.
  static Proc Add(int pid, Row? row, bool inJob, bool fresh) {
    IntPtr handle = OpenProcess(SYNCHRONIZE | QUERY_LIMITED, false, pid);
    long created = 0, exited = 0, cpu = handle == IntPtr.Zero ? -1 : CpuOf(handle, out created, out exited);
    if (cpu < 0 && row.HasValue) { created = row.Value.Created; cpu = row.Value.Cpu; }
    Proc known;
    if (ByPid.TryGetValue(pid, out known)) {
      if (known.Created == created) { known.Job |= inJob; if (handle != IntPtr.Zero) CloseHandle(handle); return known; }
      End(known);
    }
    var proc = new Proc { Pid = pid, Created = created, Handle = handle, Job = inJob, Cpu = fresh ? 0 : Math.Max(0, cpu) };
    if (handle != IntPtr.Zero) {
      int size = 2048;
      var name = new StringBuilder(size);
      if (QueryFullProcessImageNameW(handle, 0, name, ref size)) proc.File = name.ToString();
      proc.Command = CommandOf(handle);
      proc.ParentPid = ParentOf(handle);
    } else if (row.HasValue) { proc.File = row.Value.Name; proc.ParentPid = row.Value.Parent; }
    else proc.Alive = false;
    Proc parent;
    if (ByPid.TryGetValue(proc.ParentPid, out parent) && Started(parent, created)) proc.Parent = parent;
    ByPid[pid] = proc;
    All.Add(proc);
    if (proc.Alive) Live.Add(proc);
    return proc;
  }

  // Whether `parent` was running when a process with this creation time started: its number may have been reused since.
  static bool Started(Proc parent, long created) {
    return created == 0 || parent.Created <= created && (parent.Exited == 0 || created <= parent.Exited);
  }

  // The processor time a process used since the last look, its last share included when it has ended.
  static long Used(Proc proc, Dictionary<int, Row> rows) {
    long cpu = -1, created, exited = 0;
    Row row;
    bool listed = rows.TryGetValue(proc.Pid, out row) && row.Created == proc.Created;
    if (proc.Handle != IntPtr.Zero) {
      cpu = CpuOf(proc.Handle, out created, out exited);
      if (WaitForSingleObject(proc.Handle, 0) != RUNNING) { proc.Exited = exited; End(proc); }
    } else if (listed) cpu = row.Cpu;
    else { proc.Exited = DateTime.UtcNow.ToFileTimeUtc(); End(proc); }
    long used = cpu < 0 ? 0 : Math.Max(0, cpu - proc.Cpu);
    if (cpu >= 0) proc.Cpu = cpu;
    return used;
  }

  static void End(Proc proc) {
    proc.Alive = false;
    if (proc.Handle != IntPtr.Zero) CloseHandle(proc.Handle);
    proc.Handle = IntPtr.Zero;
  }

  // Every process of the computer: creation time, processor time, private working set (Task Manager's memory column), parent.
  static Dictionary<int, Row> Table() {
    int needed, status;
    while ((status = NtQuerySystemInformation(5, table, tableSize, out needed)) == unchecked((int)0xC0000004)) {
      Marshal.FreeHGlobal(table);
      table = Marshal.AllocHGlobal(tableSize = Math.Max(needed, tableSize) + (1 << 18));
    }
    var rows = new Dictionary<int, Row>();
    if (status != 0) return rows;
    for (IntPtr at = table; ; at = IntPtr.Add(at, Marshal.ReadInt32(at))) {
      IntPtr name = Marshal.ReadIntPtr(at, 64);
      rows[(int)Marshal.ReadInt64(at, 80)] = new Row { Memory = Marshal.ReadInt64(at, 8), Created = Marshal.ReadInt64(at, 32),
        Cpu = Marshal.ReadInt64(at, 40) + Marshal.ReadInt64(at, 48), Parent = (int)Marshal.ReadInt64(at, 88),
        Name = name == IntPtr.Zero ? "" : Marshal.PtrToStringUni(name, Marshal.ReadInt16(at, 56) / 2) };
      if (Marshal.ReadInt32(at) == 0) return rows;
    }
  }

  // Descendants the job did not tell of (started before the job, or broken away from it), found by their parent.
  static void AddByParent(Dictionary<int, Row> rows) {
    for (bool added = true; added; ) {
      added = false;
      foreach (var pair in rows) {
        Proc known, parent;
        if (ByPid.TryGetValue(pair.Key, out known) && known.Created == pair.Value.Created) continue;
        if (!ByPid.TryGetValue(pair.Value.Parent, out parent) || !Started(parent, pair.Value.Created)) continue;
        Add(pair.Key, pair.Value, false, lastLook >= 0);
        added = true;
      }
    }
  }

  // Dedicated graphics memory by process number, or null when Windows does not report it.
  static Dictionary<int, long> Graphics() {
    if (gpuCounter == IntPtr.Zero || PdhCollectQueryData(gpuQuery) != 0) return null;
    int size = 0, count;
    if (PdhGetFormattedCounterArrayW(gpuCounter, 0x400, ref size, out count, IntPtr.Zero) != 0x800007D2) return null;
    IntPtr items = Marshal.AllocHGlobal(size);
    try {
      if (PdhGetFormattedCounterArrayW(gpuCounter, 0x400, ref size, out count, items) != 0) return null;
      var used = new Dictionary<int, long>();
      for (int index = 0; index < count; index++) {
        string[] words = Marshal.PtrToStringUni(Marshal.ReadIntPtr(items, index * 24)).Split('_');
        int pid;
        if (Marshal.ReadInt32(items, index * 24 + 8) > 1 || words.Length < 2 || !int.TryParse(words[1], out pid)) continue;
        long before;
        used.TryGetValue(pid, out before);
        used[pid] = before + Marshal.ReadInt64(items, index * 24 + 16);
      }
      return used;
    } finally { Marshal.FreeHGlobal(items); }
  }

  static string Number(double value) { return value.ToString("0.##", CultureInfo.InvariantCulture); }
  static double UnixMs(long fileTime) { return Math.Floor((fileTime - 116444736000000000L) / 10000.0); }

  static StringBuilder Text(string value) {
    if (value == null) return Out.Append("null");
    Out.Append('"');
    foreach (char c in value) {
      if (c == '"' || c == '\\') Out.Append('\\').Append(c);
      else if (c < ' ' || c > '~') Out.Append("\\u").Append(((int)c).ToString("x4"));
      else Out.Append(c);
    }
    return Out.Append('"');
  }

  static void Send() { Console.Out.WriteLine(Out.ToString()); Console.Out.Flush(); Out.Clear(); }

  static void SystemPart() {
    long idle, kernel, user;
    GetSystemTimes(out idle, out kernel, out user);
    long busy = kernel + user;
    string cpu = lastLook < 0 || busy == lastBusy ? "null" : Number(100.0 * (1 - (double)(idle - lastIdle) / (busy - lastBusy)));
    lastIdle = idle; lastBusy = busy;
    IntPtr memory = Marshal.AllocHGlobal(64);
    Marshal.WriteInt32(memory, 64);
    string used = GlobalMemoryStatusEx(memory) ? Number((Marshal.ReadInt64(memory, 8) - Marshal.ReadInt64(memory, 16)) / MB) : "null";
    Marshal.FreeHGlobal(memory);
    Out.Append("\"system\":{\"cpu\":").Append(cpu).Append(",\"memUsedMB\":").Append(used).Append('}');
  }

  static void Look(string id) {
    // Processor time is counted in steps of 15.6 ms: a share over a shorter span than this says little.
    if (id != null && lastLook >= 0) Thread.Sleep((int)Math.Max(0, 300 - (Clock.Elapsed.TotalMilliseconds - lastLook)));
    lock (Gate) {
      var rows = Table();
      double now = Clock.Elapsed.TotalMilliseconds, span = now - lastLook;
      AddByParent(rows);
      var graphics = Graphics();
      Out.Append("{\"look\":").Append(id ?? "null").Append(",\"at\":").Append(Number(UnixMs(DateTime.UtcNow.ToFileTimeUtc()))).Append(',');
      SystemPart();
      Out.Append(",\"procs\":[");
      bool first = true;
      foreach (var proc in Live.ToArray()) {
        long used = Used(proc, rows), gpu = 0;
        Row row;
        bool listed = rows.TryGetValue(proc.Pid, out row) && row.Created == proc.Created;
        if (graphics != null) graphics.TryGetValue(proc.Pid, out gpu);
        Out.Append(first ? "" : ",").Append("[\"").Append(proc.Key).Append("\",").Append(proc.Alive ? 1 : 0).Append(',')
          .Append(lastLook < 0 ? "null" : Number(used / 100.0 / span)).Append(',').Append(proc.Alive && listed ? Number(row.Memory / MB) : "null")
          .Append(',').Append(proc.Alive && graphics != null ? Number(gpu / MB) : "null").Append(']');
        first = false;
      }
      Live.RemoveAll(proc => !proc.Alive);
      Out.Append("],\"seen\":[");
      first = true;
      foreach (var proc in All) {
        if (proc.Told) continue;
        proc.Told = true;
        Out.Append(first ? "" : ",").Append("{\"key\":\"").Append(proc.Key).Append("\",\"pid\":").Append(proc.Pid).Append(",\"startedAt\":")
          .Append(proc.Created == 0 ? "null" : Number(UnixMs(proc.Created))).Append(",\"parent\":").Append(proc.ParentPid).Append(",\"parentKey\":");
        Text(proc.Parent == null ? null : proc.Parent.Key).Append(",\"file\":");
        Text(proc.File).Append(",\"command\":");
        Text(proc.Command).Append('}');
        first = false;
      }
      Out.Append("]}");
      lastLook = now;
      Send();
    }
  }

  static void Listen() {
    uint message; IntPtr key, value;
    for (;;) {
      if (!GetQueuedCompletionStatus(port, out message, out key, out value, uint.MaxValue)) return;
      if (message == 6) lock (Gate) Add((int)value, null, true, true); // JOB_OBJECT_MSG_NEW_PROCESS
    }
  }

  // Puts the driver in the job; everything it starts from now on is in it too. Nothing in the job is limited or ended by it,
  // and a program that asks to leave a job still may.
  static int Track(int pid) {
    job = CreateJobObjectW(IntPtr.Zero, IntPtr.Zero);
    port = CreateIoCompletionPort(new IntPtr(-1), IntPtr.Zero, IntPtr.Zero, 1);
    IntPtr info = Marshal.AllocHGlobal(144);
    for (int at = 0; at < 144; at += 8) Marshal.WriteInt64(info, at, 0);
    Marshal.WriteInt32(info, 16, 0x800); // JOB_OBJECT_LIMIT_BREAKAWAY_OK
    SetInformationJobObject(job, 9, info, 144);
    Marshal.WriteInt64(info, 0, 1);
    Marshal.WriteIntPtr(info, 8, port);
    SetInformationJobObject(job, 7, info, 16);
    Marshal.FreeHGlobal(info);
    lock (Gate) {
      Add(pid, null, false, false);
      IntPtr handle = OpenProcess(SET_QUOTA | TERMINATE, false, pid);
      int error = handle != IntPtr.Zero && AssignProcessToJobObject(job, handle) ? 0 : Marshal.GetLastWin32Error();
      if (handle != IntPtr.Zero) CloseHandle(handle);
      if (error == 0) new Thread(Listen) { IsBackground = true }.Start();
      return error;
    }
  }

  // Ends one process, only while its number still belongs to the process that was seen.
  static bool Kill(string wanted) {
    string[] words = wanted.Split(':');
    long created, exited;
    IntPtr handle = OpenProcess(TERMINATE | SYNCHRONIZE | QUERY_LIMITED, false, int.Parse(words[0]));
    if (handle == IntPtr.Zero) return false;
    try {
      return CpuOf(handle, out created, out exited) >= 0 && created == long.Parse(words[1]) && TerminateProcess(handle, 1)
        && WaitForSingleObject(handle, 5000) != RUNNING;
    } finally { CloseHandle(handle); }
  }

  // How many processes the job counted against how many the sampler saw of them: the difference is what it missed.
  static void Finish(string id) {
    IntPtr info = Marshal.AllocHGlobal(48);
    lock (Gate) {
      int counted = job != IntPtr.Zero && QueryInformationJobObject(job, 1, info, 48, IntPtr.Zero) ? Marshal.ReadInt32(info, 36) : -1;
      int seen = 0;
      foreach (var proc in All) if (proc.Job) seen++;
      Out.Append("{\"look\":").Append(id).Append(",\"counted\":").Append(counted).Append(",\"seen\":").Append(seen).Append('}');
      Send();
    }
    Marshal.FreeHGlobal(info);
  }

  public static void Run(int intervalMs) {
    PdhOpenQueryW(IntPtr.Zero, IntPtr.Zero, out gpuQuery);
    if (PdhAddEnglishCounterW(gpuQuery, "\\GPU Process Memory(*)\\Dedicated Usage", IntPtr.Zero, out gpuCounter) != 0) gpuCounter = IntPtr.Zero;
    new Thread(() => {
      for (string line; (line = Console.In.ReadLine()) != null; ) Commands.Add(line);
      Commands.Add("0 stop");
    }) { IsBackground = true }.Start();
    for (double next = 0; ; ) {
      string line;
      if (!Commands.TryTake(out line, (int)Math.Max(0, next - Clock.Elapsed.TotalMilliseconds))) {
        next = Math.Max(next + intervalMs, Clock.Elapsed.TotalMilliseconds + intervalMs / 2);
        if (ByPid.Count > 0) Look(null);
        continue;
      }
      string[] words = line.Split(' ');
      if (words[1] == "stop") return;
      if (words[1] == "track") { Out.Append("{\"look\":").Append(words[0]).Append(",\"error\":").Append(Track(int.Parse(words[2]))).Append('}'); Send(); next = 0; }
      else if (words[1] == "look") Look(words[0]);
      else if (words[1] == "count") Finish(words[0]);
      else if (words[1] == "kill") { bool ended = Kill(words[2]); Out.Append("{\"look\":").Append(words[0]).Append(",\"ended\":").Append(ended ? "true" : "false").Append('}'); Send(); }
    }
  }
}
