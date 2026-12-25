// Помощник Dashboard для Windows: запускает один процесс приостановленным внутри
// собственного объекта задания (Job Object): задание назначается при создании
// (PROC_THREAD_ATTRIBUTE_JOB_LIST), и только после проверки принадлежности
// процессу разрешается выполнение. Останавливает задание целиком и подтверждает
// остановку по числу активных процессов задания. Только документированные
// функции Win32 (kernel32). Собирается штатным csc.exe из .NET Framework 4.
//
// Запуск: dashboard-jobhost.exe <имя канала управления>
// Первая строка stdin — секрет для канала управления; остальное содержимое
// stdin, как и stdout/stderr, достаётся целевому процессу.
//
// Протокол канала (строки ASCII; текстовые поля — Base64 UTF-8):
//   помощник → Node: HELLO <секрет>
//   Node → помощник: SPAWN <приложение> <командная строка> <папка> <неисправности>
//   помощник → Node: CREATED <pid>                 — только с неисправностью pause-after-create
//                    STARTED <pid> <время запуска FILETIME>
//                    FAILED <этап> <код ошибки> <pid или 0> <завершён 0|1> <сообщение>
//                    PROC <pid> <время запуска>      — новый процесс в задании
//                    ROOTEXIT <код выхода>
//   Node → помощник: TERMINATE <ожидание, мс> <неисправности>
//   помощник → Node: TERMINATED <вызов удался 0|1> <активных> <pid,pid,...|-> <код ошибки>
//   Node → помощник: CLOSE  — помощник выходит (дескриптор задания закрывается)
// Неисправности — только для тестов: no-terminate, deny-assign, pause-after-create; «-» — нет.
using System;
using System.Collections.Generic;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

static class Native
{
    public const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;
    public const int JobObjectBasicAccountingInformation = 1;
    public const int JobObjectBasicProcessIdList = 3;
    public const int JobObjectExtendedLimitInformation = 9;
    public const uint JOB_OBJECT_QUERY = 0x0004;
    public const uint CREATE_SUSPENDED = 0x00000004;
    public const uint CREATE_UNICODE_ENVIRONMENT = 0x00000400;
    public const uint EXTENDED_STARTUPINFO_PRESENT = 0x00080000;
    public const uint CREATE_NO_WINDOW = 0x08000000;
    public const int STARTF_USESHOWWINDOW = 0x00000001;
    public const int STARTF_USESTDHANDLES = 0x00000100;
    public const int STD_INPUT_HANDLE = -10;
    public const int STD_OUTPUT_HANDLE = -11;
    public const int STD_ERROR_HANDLE = -12;
    public const uint HANDLE_FLAG_INHERIT = 0x1;
    public static readonly IntPtr PROC_THREAD_ATTRIBUTE_HANDLE_LIST = (IntPtr)0x00020002;
    // ProcThreadAttributeValue(ProcThreadAttributeJobList = 13, Thread = FALSE, Input = TRUE, Additive = FALSE); Windows 10+.
    public static readonly IntPtr PROC_THREAD_ATTRIBUTE_JOB_LIST = (IntPtr)0x0002000D;
    public const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
    public const uint INFINITE = 0xFFFFFFFF;

    [StructLayout(LayoutKind.Sequential)]
    public struct JOBOBJECT_BASIC_LIMIT_INFORMATION
    {
        public long PerProcessUserTimeLimit;
        public long PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize;
        public UIntPtr MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass;
        public uint SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct IO_COUNTERS
    {
        public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount;
        public ulong ReadTransferCount, WriteTransferCount, OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
    {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
        public IO_COUNTERS IoInfo;
        public UIntPtr ProcessMemoryLimit;
        public UIntPtr JobMemoryLimit;
        public UIntPtr PeakProcessMemoryUsed;
        public UIntPtr PeakJobMemoryUsed;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct STARTUPINFO
    {
        public int cb;
        public IntPtr lpReserved, lpDesktop, lpTitle;
        public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
        public short wShowWindow, cbReserved2;
        public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct STARTUPINFOEX
    {
        public STARTUPINFO StartupInfo;
        public IntPtr lpAttributeList;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct PROCESS_INFORMATION
    {
        public IntPtr hProcess, hThread;
        public int dwProcessId, dwThreadId;
    }

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    public static extern IntPtr CreateJobObjectW(IntPtr lpJobAttributes, string lpName);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool SetInformationJobObject(IntPtr hJob, int infoClass, ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION info, int cbInfo);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool QueryInformationJobObject(IntPtr hJob, int infoClass, IntPtr info, int cbInfo, IntPtr returnLength);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool TerminateJobObject(IntPtr hJob, uint exitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool IsProcessInJob(IntPtr hProcess, IntPtr hJob, out bool result);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    public static extern bool CreateProcessW(string lpApplicationName, StringBuilder lpCommandLine, IntPtr lpProcessAttributes,
        IntPtr lpThreadAttributes, bool bInheritHandles, uint dwCreationFlags, IntPtr lpEnvironment, string lpCurrentDirectory,
        ref STARTUPINFOEX lpStartupInfo, out PROCESS_INFORMATION lpProcessInformation);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern uint ResumeThread(IntPtr hThread);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool TerminateProcess(IntPtr hProcess, uint exitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool CloseHandle(IntPtr h);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern IntPtr GetStdHandle(int nStdHandle);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool SetStdHandle(int nStdHandle, IntPtr h);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool SetHandleInformation(IntPtr h, uint mask, uint flags);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool ReadFile(IntPtr h, byte[] buffer, int toRead, out int read, IntPtr overlapped);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attribute, IntPtr value, IntPtr size,
        IntPtr previousValue, IntPtr returnSize);

    [DllImport("kernel32.dll")]
    public static extern void DeleteProcThreadAttributeList(IntPtr list);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern IntPtr OpenProcess(uint access, bool inherit, int pid);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool GetProcessTimes(IntPtr h, out long creation, out long exit, out long kernel, out long user);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern uint WaitForSingleObject(IntPtr h, uint ms);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool GetExitCodeProcess(IntPtr h, out uint code);

    [DllImport("kernel32.dll")]
    public static extern IntPtr GetCurrentProcess();

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool DuplicateHandle(IntPtr srcProcess, IntPtr src, IntPtr dstProcess, out IntPtr dst, uint access,
        bool inherit, uint options);
}

static class JobHost
{
    static readonly object WriteLock = new object();
    static StreamWriter writer;
    static IntPtr job = IntPtr.Zero;
    static readonly HashSet<string> Seen = new HashSet<string>();
    static Thread watcher;

    static int Main(string[] args)
    {
        try
        {
            return Run(args);
        }
        catch (Exception e)
        {
            // Любой сбой помощника — выход; дескриптор задания закрывается, и ОС
            // завершает процессы задания (KILL_ON_JOB_CLOSE).
            TrySend("FAILED host " + Marshal.GetLastWin32Error() + " 0 0 " + B64(e.GetType().Name + ": " + e.Message));
            return 3;
        }
    }

    static int Run(string[] args)
    {
        if (args.Length != 1 || args[0].Length < 8 || args[0].Length > 200) return 2;

        // Секрет — первая строка stdin. Читается побайтно, чтобы не забрать
        // данные, предназначенные целевому процессу.
        string secret = ReadStdinLine(Native.GetStdHandle(Native.STD_INPUT_HANDLE), 200);
        if (secret == null) return 2;

        // Асинхронный режим: чтение и запись канала из разных потоков не блокируют друг друга.
        var pipe = new NamedPipeClientStream(".", args[0], PipeDirection.InOut, PipeOptions.Asynchronous);
        pipe.Connect(10000);
        writer = new StreamWriter(pipe, new UTF8Encoding(false)) { AutoFlush = true, NewLine = "\n" };
        var reader = new StreamReader(pipe, new UTF8Encoding(false));
        Send("HELLO " + secret);

        string spawn = reader.ReadLine();
        if (spawn == null) return 0;
        string[] sp = spawn.Split(' ');
        if (sp.Length != 5 || sp[0] != "SPAWN") return 2;
        IntPtr process;
        if (!Spawn(Unb64(sp[1]), Unb64(sp[2]), Unb64(sp[3]), Faults(sp[4]), out process)) return 1;

        watcher = new Thread(() =>
        {
            Native.WaitForSingleObject(process, Native.INFINITE);
            uint code;
            Native.GetExitCodeProcess(process, out code);
            Send("ROOTEXIT " + code);
        }) { IsBackground = true };
        watcher.Start();
        var poller = new Thread(() =>
        {
            for (;;)
            {
                ReportMembers();
                Thread.Sleep(200);
            }
        }) { IsBackground = true };
        poller.Start();

        for (;;)
        {
            string line;
            try
            {
                line = reader.ReadLine();
            }
            catch (IOException)
            {
                line = null;
            }
            if (line == null)
            {
                // Dashboard пропал: задание завершается, затем выход закрывает его дескриптор.
                Native.TerminateJobObject(job, 1);
                return 0;
            }
            string[] p = line.Split(' ');
            if (p[0] == "TERMINATE" && p.Length == 3)
            {
                Terminate(int.Parse(p[1]), Faults(p[2]));
            }
            else if (p[0] == "CLOSE")
            {
                return 0;
            }
        }
    }

    static bool Spawn(string app, string cmdline, string cwd, HashSet<string> faults, out IntPtr process)
    {
        process = IntPtr.Zero;
        job = Native.CreateJobObjectW(IntPtr.Zero, null);
        if (job == IntPtr.Zero) return Fail("job", Marshal.GetLastWin32Error(), 0, false, "CreateJobObjectW");
        var limits = new Native.JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
        // Только KILL_ON_JOB_CLOSE: без BREAKAWAY_OK и SILENT_BREAKAWAY_OK потомки не могут выйти из задания.
        limits.BasicLimitInformation.LimitFlags = Native.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if (!Native.SetInformationJobObject(job, Native.JobObjectExtendedLimitInformation, ref limits, Marshal.SizeOf(limits)))
            return Fail("job", Marshal.GetLastWin32Error(), 0, false, "SetInformationJobObject");

        // Наследуются только три канала stdio — явно, списком.
        var handles = new List<IntPtr>();
        foreach (int std in new[] { Native.STD_INPUT_HANDLE, Native.STD_OUTPUT_HANDLE, Native.STD_ERROR_HANDLE })
        {
            IntPtr h = Native.GetStdHandle(std);
            if (h == IntPtr.Zero || h == (IntPtr)(-1)) return Fail("stdio", Marshal.GetLastWin32Error(), 0, false, "GetStdHandle");
            if (!Native.SetHandleInformation(h, Native.HANDLE_FLAG_INHERIT, Native.HANDLE_FLAG_INHERIT))
                return Fail("stdio", Marshal.GetLastWin32Error(), 0, false, "SetHandleInformation");
            if (!handles.Contains(h)) handles.Add(h);
        }

        // Процесс создаётся сразу в задании (PROC_THREAD_ATTRIBUTE_JOB_LIST): нет промежутка, в котором
        // созданный процесс ещё вне задания и KILL_ON_JOB_CLOSE его бы не убрал. Если назначить
        // задание нельзя, CreateProcessW завершается ошибкой; запасного пути вне задания нет.
        IntPtr assignJob = job;
        if (faults.Contains("deny-assign"))
        {
            // Тест: дескриптор задания без права JOB_OBJECT_ASSIGN_PROCESS — настоящий отказ назначения при создании.
            if (!Native.DuplicateHandle(Native.GetCurrentProcess(), job, Native.GetCurrentProcess(), out assignJob, Native.JOB_OBJECT_QUERY, false, 0))
                return Fail("assign", Marshal.GetLastWin32Error(), 0, false, "DuplicateHandle");
        }

        IntPtr size = IntPtr.Zero;
        Native.InitializeProcThreadAttributeList(IntPtr.Zero, 2, 0, ref size);
        IntPtr attrs = Marshal.AllocHGlobal(size);
        IntPtr list = Marshal.AllocHGlobal(IntPtr.Size * handles.Count);
        IntPtr jobs = Marshal.AllocHGlobal(IntPtr.Size);
        bool initialized = false;
        try
        {
            if (!Native.InitializeProcThreadAttributeList(attrs, 2, 0, ref size))
                return Fail("attributes", Marshal.GetLastWin32Error(), 0, false, "InitializeProcThreadAttributeList");
            initialized = true;
            for (int i = 0; i < handles.Count; i++) Marshal.WriteIntPtr(list, i * IntPtr.Size, handles[i]);
            if (!Native.UpdateProcThreadAttribute(attrs, 0, Native.PROC_THREAD_ATTRIBUTE_HANDLE_LIST, list,
                    (IntPtr)(IntPtr.Size * handles.Count), IntPtr.Zero, IntPtr.Zero))
                return Fail("attributes", Marshal.GetLastWin32Error(), 0, false, "UpdateProcThreadAttribute (HANDLE_LIST)");
            Marshal.WriteIntPtr(jobs, 0, assignJob);
            if (!Native.UpdateProcThreadAttribute(attrs, 0, Native.PROC_THREAD_ATTRIBUTE_JOB_LIST, jobs,
                    (IntPtr)IntPtr.Size, IntPtr.Zero, IntPtr.Zero))
                return Fail("attributes", Marshal.GetLastWin32Error(), 0, false, "UpdateProcThreadAttribute (JOB_LIST)");

            var si = new Native.STARTUPINFOEX();
            si.StartupInfo.cb = Marshal.SizeOf(si);
            si.StartupInfo.dwFlags = Native.STARTF_USESTDHANDLES | Native.STARTF_USESHOWWINDOW;
            si.StartupInfo.wShowWindow = 0; // SW_HIDE
            si.StartupInfo.hStdInput = Native.GetStdHandle(Native.STD_INPUT_HANDLE);
            si.StartupInfo.hStdOutput = Native.GetStdHandle(Native.STD_OUTPUT_HANDLE);
            si.StartupInfo.hStdError = Native.GetStdHandle(Native.STD_ERROR_HANDLE);
            si.lpAttributeList = attrs;

            Native.PROCESS_INFORMATION pi;
            uint flags = Native.CREATE_SUSPENDED | Native.CREATE_UNICODE_ENVIRONMENT | Native.EXTENDED_STARTUPINFO_PRESENT | Native.CREATE_NO_WINDOW;
            if (!Native.CreateProcessW(app, new StringBuilder(cmdline), IntPtr.Zero, IntPtr.Zero, true, flags, IntPtr.Zero, cwd, ref si, out pi))
            {
                int err = Marshal.GetLastWin32Error();
                return Fail(err == 5 ? "assign" : "create", err, 0, false, "CreateProcessW (PROC_THREAD_ATTRIBUTE_JOB_LIST)");
            }
            if (faults.Contains("pause-after-create"))
            {
                // Тест: помощник «погибает» сразу после создания, до проверки и ResumeThread.
                Send("CREATED " + pi.dwProcessId);
                Thread.Sleep(Timeout.Infinite);
            }

            // Свои копии stdio закрываются: каналы принадлежат только целевому процессу и его потомкам.
            foreach (int std in new[] { Native.STD_INPUT_HANDLE, Native.STD_OUTPUT_HANDLE, Native.STD_ERROR_HANDLE })
            {
                IntPtr h = Native.GetStdHandle(std);
                Native.SetStdHandle(std, IntPtr.Zero);
                Native.CloseHandle(h);
            }

            // Принадлежность заданию проверяется до того, как процессу разрешено выполнение.
            bool inJob;
            if (!Native.IsProcessInJob(pi.hProcess, job, out inJob) || !inJob)
                return Abort(pi, "assign", Marshal.GetLastWin32Error(), "IsProcessInJob");

            long created, exited, kernel, user;
            Native.GetProcessTimes(pi.hProcess, out created, out exited, out kernel, out user);
            Seen.Add(pi.dwProcessId + "@" + created);
            if (Native.ResumeThread(pi.hThread) == 0xFFFFFFFF)
            {
                int err = Marshal.GetLastWin32Error();
                Native.TerminateJobObject(job, 1);
                return Fail("resume", err, pi.dwProcessId, Native.WaitForSingleObject(pi.hProcess, 5000) == 0, "ResumeThread");
            }
            Native.CloseHandle(pi.hThread);
            process = pi.hProcess;
            Send("STARTED " + pi.dwProcessId + " " + created);
            return true;
        }
        finally
        {
            if (initialized) Native.DeleteProcThreadAttributeList(attrs);
            Marshal.FreeHGlobal(jobs);
            Marshal.FreeHGlobal(list);
            Marshal.FreeHGlobal(attrs);
        }
    }

    /** Отказ после создания: приостановленный процесс завершается, так и не начав работу. */
    static bool Abort(Native.PROCESS_INFORMATION pi, string stage, int err, string what)
    {
        Native.TerminateProcess(pi.hProcess, 1);
        bool gone = Native.WaitForSingleObject(pi.hProcess, 5000) == 0;
        Native.CloseHandle(pi.hThread);
        Native.CloseHandle(pi.hProcess);
        return Fail(stage, err, pi.dwProcessId, gone, what);
    }

    static bool Fail(string stage, int err, int pid, bool terminated, string what)
    {
        Send("FAILED " + stage + " " + err + " " + pid + " " + (terminated ? 1 : 0) + " " + B64(what));
        return false;
    }

    static void Terminate(int waitMs, HashSet<string> faults)
    {
        bool ok = true;
        int err = 0;
        if (!faults.Contains("no-terminate"))
        {
            ok = Native.TerminateJobObject(job, 1);
            if (!ok) err = Marshal.GetLastWin32Error();
        }
        var until = DateTime.UtcNow.AddMilliseconds(Math.Max(0, Math.Min(waitMs, 60000)));
        int active;
        for (;;)
        {
            active = ActiveProcesses();
            if (active == 0 || DateTime.UtcNow >= until) break;
            Thread.Sleep(25);
        }
        // Выход корня сообщается раньше ответа об остановке, чтобы код выхода не потерялся.
        if (active == 0) watcher.Join(2000);
        List<int> pids = ProcessIds();
        Send("TERMINATED " + (ok ? 1 : 0) + " " + active + " " + (pids.Count > 0 ? string.Join(",", pids) : "-") + " " + err);
    }

    /** Число активных процессов задания; -1, если запрос не удался. */
    static int ActiveProcesses()
    {
        // JOBOBJECT_BASIC_ACCOUNTING_INFORMATION — ровно 48 байт; другой размер функция отклоняет.
        IntPtr buf = Marshal.AllocHGlobal(48);
        try
        {
            if (!Native.QueryInformationJobObject(job, Native.JobObjectBasicAccountingInformation, buf, 48, IntPtr.Zero)) return -1;
            // 4 × LARGE_INTEGER, затем TotalPageFaultCount, TotalProcesses, ActiveProcesses.
            return Marshal.ReadInt32(buf, 32 + 8);
        }
        finally
        {
            Marshal.FreeHGlobal(buf);
        }
    }

    static List<int> ProcessIds()
    {
        var result = new List<int>();
        int capacity = 64;
        for (;;)
        {
            int bytes = 8 + capacity * IntPtr.Size;
            IntPtr buf = Marshal.AllocHGlobal(bytes);
            try
            {
                Marshal.WriteInt32(buf, 0, 0);
                if (Native.QueryInformationJobObject(job, Native.JobObjectBasicProcessIdList, buf, bytes, IntPtr.Zero))
                {
                    int count = Marshal.ReadInt32(buf, 4);
                    for (int i = 0; i < count; i++) result.Add((int)Marshal.ReadIntPtr(buf, 8 + i * IntPtr.Size).ToInt64());
                    return result;
                }
                if (Marshal.GetLastWin32Error() != 234 || capacity >= 65536) return result; // ERROR_MORE_DATA
                capacity *= 4;
            }
            finally
            {
                Marshal.FreeHGlobal(buf);
            }
        }
    }

    /** Сообщить о новых процессах задания с личностью (PID + время запуска), подтверждённой IsProcessInJob. */
    static void ReportMembers()
    {
        foreach (int pid in ProcessIds())
        {
            IntPtr h = Native.OpenProcess(Native.PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
            if (h == IntPtr.Zero) continue;
            try
            {
                bool inJob;
                long created, exited, kernel, user;
                if (!Native.IsProcessInJob(h, job, out inJob) || !inJob) continue;
                if (!Native.GetProcessTimes(h, out created, out exited, out kernel, out user)) continue;
                string id = pid + "@" + created;
                lock (Seen)
                {
                    if (!Seen.Add(id)) continue;
                }
                Send("PROC " + pid + " " + created);
            }
            finally
            {
                Native.CloseHandle(h);
            }
        }
    }

    static string ReadStdinLine(IntPtr h, int max)
    {
        var bytes = new List<byte>();
        var one = new byte[1];
        while (bytes.Count < max)
        {
            int read;
            if (!Native.ReadFile(h, one, 1, out read, IntPtr.Zero) || read == 0) return null;
            if (one[0] == (byte)'\n') return Encoding.ASCII.GetString(bytes.ToArray()).TrimEnd('\r');
            bytes.Add(one[0]);
        }
        return null;
    }

    static HashSet<string> Faults(string s)
    {
        var set = new HashSet<string>();
        if (s != "-") foreach (string f in s.Split(',')) set.Add(f);
        return set;
    }

    static string B64(string s)
    {
        return Convert.ToBase64String(Encoding.UTF8.GetBytes(s));
    }

    static string Unb64(string s)
    {
        return Encoding.UTF8.GetString(Convert.FromBase64String(s));
    }

    static void Send(string line)
    {
        lock (WriteLock)
        {
            writer.WriteLine(line);
        }
    }

    static void TrySend(string line)
    {
        try
        {
            if (writer != null) Send(line);
        }
        catch
        {
            // канала уже нет
        }
    }
}
