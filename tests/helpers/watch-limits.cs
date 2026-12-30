// Compiled only by the tests, beside integration/process-job.cs: takes `field=value` lines from <program>.limits. The released
// program is built without this file and has nothing that reads one. A watcher also writes its pid to <program>.pid, and gets no
// further while <program>.hold is there, for some 20 seconds at most.
using System;
using System.IO;
using System.Reflection;
using System.Threading;

partial class ProcessJob {
    static partial void Adjust() {
        string program = Assembly.GetExecutingAssembly().Location;
        foreach (string line in File.ReadAllLines(program + ".limits")) {
            string[] pair = line.Split('=');
            var field = typeof(ProcessJob).GetField(pair[0], BindingFlags.NonPublic | BindingFlags.Static);
            field.SetValue(null, field.FieldType == typeof(int) ? (object)int.Parse(pair[1]) : pair[1]);
        }
        if (Environment.GetCommandLineArgs()[1] != "watch") return;
        File.WriteAllText(program + ".pid", GetCurrentProcessId() + "\n");
        for (int n = 0; n < 1500 && File.Exists(program + ".hold"); n++) Thread.Sleep(10);
    }
}
