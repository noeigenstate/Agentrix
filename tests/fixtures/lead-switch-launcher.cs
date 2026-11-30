using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

// The Windows console carries xterm's bracketed paste and Enter as distinct bytes.
public static class FakeLeadSwitchCli {
    [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int handle);
    [DllImport("kernel32.dll")] static extern bool GetConsoleMode(IntPtr handle, out uint mode);
    [DllImport("kernel32.dll")] static extern bool SetConsoleMode(IntPtr handle, uint mode);

    static string Quote(string value) {
        var result = new StringBuilder("\"");
        int slashes = 0;
        foreach (char character in value) {
            if (character == '\\') { slashes++; continue; }
            result.Append('\\', character == '"' ? slashes * 2 + 1 : slashes);
            result.Append(character);
            slashes = 0;
        }
        return result.Append('\\', slashes * 2).Append('"').ToString();
    }

    public static int Main(string[] args) {
        string name = Path.GetFileNameWithoutExtension(Environment.GetCommandLineArgs()[0]);
        var start = new ProcessStartInfo(Environment.GetEnvironmentVariable("AGENTRIX_FAKE_NODE"));
        start.Arguments = Quote(Environment.GetEnvironmentVariable("AGENTRIX_FAKE_CLI")) + " " + name;
        foreach (string arg in args) start.Arguments += " " + Quote(arg);
        start.UseShellExecute = false;
        if (name != "claude" || Array.IndexOf(args, "--version") >= 0)
            using (var child = Process.Start(start)) { child.WaitForExit(); return child.ExitCode; }

        var input = GetStdHandle(-10);
        uint original;
        bool console = GetConsoleMode(input, out original);
        if (console) SetConsoleMode(input, (original & ~7u) | 0x200u);
        start.RedirectStandardInput = true;
        try {
            using (var child = Process.Start(start)) {
                var copy = new Thread(() => {
                    try {
                        Stream source = Console.OpenStandardInput(), target = child.StandardInput.BaseStream;
                        var buffer = new byte[4096];
                        int size;
                        while ((size = source.Read(buffer, 0, buffer.Length)) > 0) {
                            target.Write(buffer, 0, size);
                            target.Flush();
                        }
                        child.StandardInput.Close();
                    }
                    catch (IOException) { }
                });
                copy.IsBackground = true;
                copy.Start();
                child.WaitForExit();
                return child.ExitCode;
            }
        } finally {
            if (console) SetConsoleMode(input, original);
        }
    }
}
