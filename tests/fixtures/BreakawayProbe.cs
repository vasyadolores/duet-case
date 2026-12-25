// Пробник для тестов объекта задания: пытается запустить процесс с
// CREATE_BREAKAWAY_FROM_JOB (выход из задания) и обычный дочерний процесс.
// Печатает: «breakaway-denied <код>» или «breakaway-ok <pid>», затем «child <pid>».
//   BreakawayProbe.exe        — проба
//   BreakawayProbe.exe sleep  — просто ждёт (дочерний процесс пробы)
using System;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

static class BreakawayProbe
{
    const uint CREATE_BREAKAWAY_FROM_JOB = 0x01000000;
    const uint CREATE_NO_WINDOW = 0x08000000;

    [StructLayout(LayoutKind.Sequential)]
    struct STARTUPINFO
    {
        public int cb;
        public IntPtr lpReserved, lpDesktop, lpTitle;
        public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
        public short wShowWindow, cbReserved2;
        public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct PROCESS_INFORMATION
    {
        public IntPtr hProcess, hThread;
        public int dwProcessId, dwThreadId;
    }

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool CreateProcessW(string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags,
        IntPtr env, string cwd, ref STARTUPINFO si, out PROCESS_INFORMATION pi);

    static int Start(uint flags, out int error)
    {
        string self = System.Reflection.Assembly.GetExecutingAssembly().Location;
        var si = new STARTUPINFO();
        si.cb = Marshal.SizeOf(si);
        PROCESS_INFORMATION pi;
        error = 0;
        if (!CreateProcessW(self, new StringBuilder("\"" + self + "\" sleep"), IntPtr.Zero, IntPtr.Zero, false, flags | CREATE_NO_WINDOW,
                IntPtr.Zero, null, ref si, out pi))
        {
            error = Marshal.GetLastWin32Error();
            return 0;
        }
        return pi.dwProcessId;
    }

    static int Main(string[] args)
    {
        if (args.Length > 0 && args[0] == "sleep")
        {
            Thread.Sleep(120000);
            return 0;
        }
        int err;
        int away = Start(CREATE_BREAKAWAY_FROM_JOB, out err);
        Console.WriteLine(away == 0 ? "breakaway-denied " + err : "breakaway-ok " + away);
        int child = Start(0, out err);
        Console.WriteLine("child " + child);
        Console.Out.Flush();
        Thread.Sleep(120000);
        return 0;
    }
}
