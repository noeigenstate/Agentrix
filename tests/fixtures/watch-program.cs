// Stands in for the app (Agentrix.exe) and its installer (installer.exe) in a scene folder, by its own file name; by any other name
// it is a tool of the test. scene.txt holds the profile folder, the guid and the version; plan.txt the steps of each installer run.
// Every start adds a line to log.txt. Each program also ends by itself after a minute.
using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

class WatchProgram {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct WindowClass {
        public uint style; public IntPtr procedure; public int extra, windowExtra; public IntPtr instance, icon, cursor, background; public string menu, name;
    }
    [StructLayout(LayoutKind.Sequential)] struct ProcessBasic { public IntPtr status, peb, affinity, priority, pid, parent; }
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern IntPtr GetModuleHandleW(string name);
    [DllImport("kernel32.dll", CharSet = CharSet.Ansi)] static extern IntPtr GetProcAddress(IntPtr module, string name);
    [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr process, int kind, ref ProcessBasic data, int size, IntPtr used);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern ushort RegisterClassW(ref WindowClass kind);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr FindWindowExW(IntPtr parent, IntPtr after, string kind, string title);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr CreateWindowExW(uint extended, string kind, string title, uint style,
        int x, int y, int width, int height, IntPtr parent, IntPtr menu, IntPtr instance, IntPtr data);

    const string LockClass = "Chrome_MessageWindow", UninstallKey = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\";
    static readonly IntPtr MessageOnly = new IntPtr(-3);
    static readonly Process Self = Process.GetCurrentProcess();
    static readonly string Program = Self.MainModule.FileName, Folder = Path.GetDirectoryName(Program);
    static string root, profile, guid, version;

    static long Started(Process process) { return process.StartTime.ToFileTimeUtc() / 10000 - 11644473600000; }
    static bool Held() { return FindWindowExW(MessageOnly, IntPtr.Zero, LockClass, profile) != IntPtr.Zero; }

    // The flag a process group's first process passes on to all it starts.
    static bool IgnoresCtrlC() {
        var basic = new ProcessBasic();
        NtQueryInformationProcess(Self.Handle, 0, ref basic, Marshal.SizeOf(basic), IntPtr.Zero);
        return (Marshal.ReadInt32(Marshal.ReadIntPtr(basic.peb, 0x20), 0x18) & 1) != 0;
    }

    static void Retry(Action action) {
        for (int n = 0; ; n++) try { action(); return; } catch (Exception) { if (n == 200) throw; Thread.Sleep(20); }
    }

    static void Note(string kind) {
        string line = String.Join("|", Self.Id, Started(Self), kind, Path.GetFileName(Folder), IgnoresCtrlC(), Environment.CurrentDirectory, Environment.CommandLine);
        Retry(() => File.AppendAllText(Path.Combine(root, "log.txt"), line + "\n"));
    }

    static int App(string[] args) {
        if (File.Exists(Path.Combine(Folder, "crash"))) { Note("crash"); return 9; }
        if (Held()) { Note("late"); return 0; }
        var kind = new WindowClass { procedure = GetProcAddress(GetModuleHandleW("user32.dll"), "DefWindowProcW"), instance = GetModuleHandleW(null), name = LockClass };
        RegisterClassW(ref kind);
        CreateWindowExW(0, LockClass, profile, 0, 0, 0, 0, 0, MessageOnly, IntPtr.Zero, kind.instance, IntPtr.Zero);
        Note("open");
        if (args.Length == 2 && args[0] == "hold") new Thread(() => { Thread.Sleep(int.Parse(args[1])); Environment.Exit(0); }) { IsBackground = true }.Start();
        Application.Run();
        return 0;
    }

    static void Put(string folder, bool whole) {
        Directory.CreateDirectory(folder);
        Retry(() => File.Copy(Program, Path.Combine(folder, "Agentrix.exe"), true));
        if (whole) Retry(() => File.Copy(Program, Path.Combine(folder, "Uninstall Agentrix.exe"), true));
    }

    static int Installer() {
        string log = Path.Combine(root, "log.txt");
        int run = File.ReadAllText(log).Split(new[] { "|installer|" }, StringSplitOptions.None).Length - 1;
        Note("installer");
        foreach (string step in File.ReadAllLines(Path.Combine(root, "plan.txt"))[run].Split(' ')) {
            string[] part = step.Split(':');
            string folder = part.Length > 1 ? Path.Combine(root, part[1]) : "";
            if (part[0] == "remove") foreach (string file in Directory.GetFiles(folder)) Retry(() => File.Delete(file));
            else if (part[0] == "half") Put(folder, false);
            else if (part[0] == "install") {
                Put(folder, true);
                using (var key = Registry.CurrentUser.CreateSubKey(@"Software\" + guid)) key.SetValue("InstallLocation", folder);
                using (var key = Registry.CurrentUser.CreateSubKey(UninstallKey + guid)) key.SetValue("DisplayVersion", version);
            }
            else if (part[0] == "crash") File.WriteAllText(Path.Combine(folder, "crash"), "");
            else if (part[0] == "open") Process.Start(new ProcessStartInfo(Path.Combine(folder, "Agentrix.exe"), "--updated by-installer") { UseShellExecute = false });
            else if (part[0] == "hold") {
                Process.Start(new ProcessStartInfo(Path.Combine(root, "old", "Agentrix.exe"), "hold " + part[1]) { UseShellExecute = false });
                while (!Held()) Thread.Sleep(10);
            }
            else if (part[0] == "hang") Thread.Sleep(Timeout.Infinite);
            else if (part[0] == "exit") return int.Parse(part[1]);
        }
        return 0;
    }

    static int Tool(string[] args) {
        if (args[0] == "forget") {
            string key = new Guid(args[1]).ToString();
            Registry.CurrentUser.DeleteSubKeyTree(@"Software\" + key, false);
            Registry.CurrentUser.DeleteSubKeyTree(UninstallKey + key, false);
            return 0;
        }
        Process process;
        try { process = Process.GetProcessById(int.Parse(args[1])); } catch (ArgumentException) { return 1; }
        if (args[0] == "code") {
            IntPtr held = process.Handle;
            Console.Out.Write("held "); Console.Out.Flush();
            process.WaitForExit();
            Console.Out.Write(process.ExitCode);
            GC.KeepAlive(held);
        } else if (Started(process) == long.Parse(args[2])) try { process.Kill(); process.WaitForExit(5000); } catch (Exception) { }
        return 0;
    }

    static int Main(string[] args) {
        new Thread(() => { Thread.Sleep(60000); Environment.Exit(0); }) { IsBackground = true }.Start();
        string name = Path.GetFileName(Program);
        if (name != "Agentrix.exe" && name != "installer.exe") return Tool(args);
        root = name == "installer.exe" ? Folder : Path.GetDirectoryName(Folder);
        string[] scene = File.ReadAllLines(Path.Combine(root, "scene.txt"));
        profile = scene[0]; guid = scene[1]; version = scene[2];
        return name == "installer.exe" ? Installer() : App(args);
    }
}
