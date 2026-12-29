using System;
using System.IO;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;
using System.Security.AccessControl;
using System.Text;
using System.Collections;
using System.Collections.Generic;
using System.Collections.Specialized;
using System.Windows.Forms;
using System.Web.Script.Serialization;

class FileClipboard {
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool MoveFileExW(string source, string target, int flags);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    static extern int GetFileAttributesW(string path);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool GetFileSecurityW(string path, int parts, byte[] descriptor, int size, out int needed);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool SetFileSecurityW(string path, int parts, byte[] descriptor);
    [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
    static extern int DragQueryFileW(IntPtr drop, int index, StringBuilder path, int size);
    [DllImport("ole32.dll")]
    static extern void ReleaseStgMedium(ref STGMEDIUM medium);

    // .NET's own file calls and its reading of a file list stop at 260 characters. Windows takes longer names in this form, which it reads as
    // written: every caller sends full paths.
    static string Extended(string path) { return path.StartsWith(@"\\") ? @"\\?\UNC\" + path.Substring(2) : @"\\?\" + path; }

    internal static List<string> FilePaths(System.Runtime.InteropServices.ComTypes.IDataObject data) {
        var paths = new List<string>();
        var format = new FORMATETC { cfFormat = 15 /* CF_HDROP */, dwAspect = DVASPECT.DVASPECT_CONTENT, lindex = -1, tymed = TYMED.TYMED_HGLOBAL };
        if (data == null || data.QueryGetData(ref format) != 0) return paths;
        STGMEDIUM medium;
        data.GetData(ref format, out medium);
        try {
            int count = DragQueryFileW(medium.unionmember, -1, null, 0);
            for (int index = 0; index < count; index++) {
                var path = new StringBuilder(DragQueryFileW(medium.unionmember, index, null, 0) + 1);
                DragQueryFileW(medium.unionmember, index, path, path.Capacity);
                paths.Add(path.ToString());
            }
        } finally { ReleaseStgMedium(ref medium); }
        return paths;
    }

    // Who may read and change the first file, given to the second; entries it has from its folder stay marked as the folder's.
    static void CopyAccess(string source, string target) {
        const int dacl = 4;
        int size;
        GetFileSecurityW(source, dacl, null, 0, out size);
        var bytes = new byte[size];
        if (!GetFileSecurityW(source, dacl, bytes, size, out size)) throw new Win32Exception();
        var descriptor = new RawSecurityDescriptor(bytes, 0);
        if ((descriptor.ControlFlags & ControlFlags.DiscretionaryAclAutoInherited) != 0) {
            descriptor.SetFlags(descriptor.ControlFlags | ControlFlags.DiscretionaryAclAutoInheritRequired);
            descriptor.GetBinaryForm(bytes, 0);
        }
        if (!SetFileSecurityW(target, dacl, bytes)) throw new Win32Exception();
    }

    [STAThread]
    static int Main() {
        Console.InputEncoding = new UTF8Encoding(false);
        Console.OutputEncoding = new UTF8Encoding(false);
        var json = new JavaScriptSerializer();
        try {
            var input = json.Deserialize<Dictionary<string, object>>(Console.In.ReadToEnd());
            if ((string)input["action"] == "read") {
                Console.WriteLine(json.Serialize(FilePaths(Clipboard.GetDataObject() as System.Runtime.InteropServices.ComTypes.IDataObject)));
            } else if ((string)input["action"] == "move" || (string)input["action"] == "access") {
                var paths = new List<string>();
                foreach (object entry in (IEnumerable)input["paths"]) paths.Add(Extended((string)entry));
                if (paths.Count != 2) throw new IOException("无效的文件移动操作。 ");
                if ((string)input["action"] == "access") CopyAccess(paths[0], paths[1]);
                // Without flags the move never overwrites.
                else if (!MoveFileExW(paths[0], paths[1], 0)) throw new Win32Exception();
                Console.WriteLine("true");
            } else if ((string)input["action"] == "copy") {
                var paths = new List<string>();
                foreach (object entry in (IEnumerable)input["paths"]) {
                    string filename = (string)entry;
                    if (GetFileAttributesW(Extended(filename)) == -1) throw new IOException("文件已不存在。 ");
                    paths.Add(filename);
                }
                if (paths.Count == 0) throw new IOException("请选择文件。 ");
                var data = new DataObject();
                data.SetData(DataFormats.FileDrop, paths.ToArray());
                data.SetData(DataFormats.UnicodeText, String.Join("\r\n", paths));
                data.SetData("Preferred DropEffect", new MemoryStream(new byte[] { 1, 0, 0, 0 }));
                Clipboard.SetDataObject(data, true, 5, 60);
                Console.WriteLine("true");
            } else throw new IOException("不支持的剪贴板操作。 ");
            return 0;
        } catch (Exception error) {
            Console.Error.WriteLine(error.Message);
            return 1;
        }
    }
}
