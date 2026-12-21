param([string]$Request, [string]$Action = 'run', [string]$JobName)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;
using System.ComponentModel;
using System.Threading;
public static class HurryUpJob {
  [StructLayout(LayoutKind.Sequential)] struct IO_COUNTERS { public ulong a,b,c,d,e,f; }
  [StructLayout(LayoutKind.Sequential)] struct BASIC_LIMITS { public long PerProcess,PerJob; public uint Flags; public UIntPtr Min,Max; public uint Active; public UIntPtr Affinity; public uint Priority,Scheduling; }
  [StructLayout(LayoutKind.Sequential)] struct EXTENDED_LIMITS { public BASIC_LIMITS Basic; public IO_COUNTERS IO; public UIntPtr ProcessMemory,JobMemory,PeakProcess,PeakJob; }
  [StructLayout(LayoutKind.Sequential)] struct ACCOUNTING { public long User,Kernel,PeriodUser,PeriodKernel; public uint Faults,Total,Active,Terminated; }
  [StructLayout(LayoutKind.Sequential,CharSet=CharSet.Unicode)] struct STARTUPINFO { public uint cb; public string reserved,desktop,title; public uint x,y,width,height,charsX,charsY,fill,flags; public ushort show,reserved2; public IntPtr reserved3,input,output,error; }
  [StructLayout(LayoutKind.Sequential)] struct PROCESS_INFORMATION { public IntPtr Process,Thread; public uint Pid,Tid; }
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern IntPtr CreateJobObject(IntPtr security,string name);
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern IntPtr OpenJobObject(uint access,bool inherit,string name);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job,int kind,ref EXTENDED_LIMITS info,uint size);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool QueryInformationJobObject(IntPtr job,int kind,out ACCOUNTING info,uint size,IntPtr returned);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr job,IntPtr process);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool TerminateJobObject(IntPtr job,uint code);
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern bool CreateProcess(string app,StringBuilder command,IntPtr psa,IntPtr tsa,bool inherit,uint flags,IntPtr environment,string cwd,ref STARTUPINFO startup,out PROCESS_INFORMATION pi);
  [DllImport("kernel32.dll",SetLastError=true)] static extern uint ResumeThread(IntPtr thread);
  [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int kind);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool SetHandleInformation(IntPtr handle,uint mask,uint flags);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle,uint timeout);
  [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr process,out uint code);
  [DllImport("kernel32.dll")] static extern bool TerminateProcess(IntPtr process,uint code);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  static void Require(bool ok) { if(!ok) throw new Win32Exception(Marshal.GetLastWin32Error()); }
  public static uint Count(IntPtr job) { ACCOUNTING a;Require(QueryInformationJobObject(job,1,out a,(uint)Marshal.SizeOf(typeof(ACCOUNTING)),IntPtr.Zero));return a.Active; }
  public static bool Stop(string name) {
    IntPtr job=OpenJobObject(0x0008|0x0004,false,name);
    if(job==IntPtr.Zero){int error=Marshal.GetLastWin32Error();if(error==2)return true;throw new Win32Exception(error);}
    try{Require(TerminateJobObject(job,130));for(int i=0;i<200;i++){if(Count(job)==0)return true;Thread.Sleep(25);}return false;}finally{CloseHandle(job);}
  }
  public static int Run(string name,string executable,string commandLine,string cwd,string[] environment) {
    IntPtr job=CreateJobObject(IntPtr.Zero,name);Require(job!=IntPtr.Zero);
    // Reject an existing named object. A nonce identifies this launch only.
    if(Marshal.GetLastWin32Error()==183){CloseHandle(job);throw new InvalidOperationException("job already exists");}
    IntPtr block=IntPtr.Zero;PROCESS_INFORMATION pi=new PROCESS_INFORMATION();bool started=false;
    try {
      EXTENDED_LIMITS limits=new EXTENDED_LIMITS();limits.Basic.Flags=0x2000; // KILL_ON_JOB_CLOSE; breakaway is not enabled.
      Require(SetInformationJobObject(job,9,ref limits,(uint)Marshal.SizeOf(typeof(EXTENDED_LIMITS))));
      STARTUPINFO si=new STARTUPINFO();si.cb=(uint)Marshal.SizeOf(typeof(STARTUPINFO));si.flags=0x100;
      si.input=GetStdHandle(-10);si.output=GetStdHandle(-11);si.error=GetStdHandle(-12);
      foreach(IntPtr h in new[]{si.input,si.output,si.error})Require(SetHandleInformation(h,1,1));
      Array.Sort(environment,StringComparer.OrdinalIgnoreCase);block=Marshal.StringToHGlobalUni(String.Join("\0",environment)+"\0\0");
      // The exact command line the launcher built (bench/process.mjs windowsInvocation): cmd.exe shim lines are verbatim.
      StringBuilder command=new StringBuilder(commandLine);
      Require(CreateProcess(executable,command,IntPtr.Zero,IntPtr.Zero,true,0x00000004|0x00000400|0x08000000,block,cwd,ref si,out pi));started=true;
      // No user code runs before assignment. Assignment failure kills the suspended process.
      Require(AssignProcessToJobObject(job,pi.Process));Require(ResumeThread(pi.Thread)!=0xffffffff);CloseHandle(pi.Thread);pi.Thread=IntPtr.Zero;
      WaitForSingleObject(pi.Process,0xffffffff);uint code;Require(GetExitCodeProcess(pi.Process,out code));
      // Root exit is not tree completion. Keep the job handle open until every descendant exits.
      while(Count(job)!=0)Thread.Sleep(25);
      return unchecked((int)code);
    } finally {
      if(job!=IntPtr.Zero){TerminateJobObject(job,130);CloseHandle(job);}
      if(started&&pi.Process!=IntPtr.Zero){TerminateProcess(pi.Process,130);CloseHandle(pi.Process);}
      if(pi.Thread!=IntPtr.Zero)CloseHandle(pi.Thread);if(block!=IntPtr.Zero)Marshal.FreeHGlobal(block);
    }
  }
}
'@
if ($Action -eq 'stop') {
  if ($JobName -notmatch '^Local\\HurryUpBench_[a-f0-9]{48}$') { throw 'Invalid job identity' }
  if (-not [HurryUpJob]::Stop($JobName)) { throw 'Owned job did not empty' }
  exit 0
}
$spec = Get-Content -LiteralPath $Request -Raw | ConvertFrom-Json
if ($spec.jobName -notmatch '^Local\\HurryUpBench_[a-f0-9]{48}$') { throw 'Invalid job identity' }
$deadline = [DateTime]::UtcNow.AddSeconds(30)
while (-not (Test-Path -LiteralPath $spec.barrier)) {
  if ([DateTime]::UtcNow -gt $deadline) { throw 'Ownership journal was not acknowledged' }
  Start-Sleep -Milliseconds 10
}
$environment = @($spec.env.psobject.Properties | ForEach-Object { $_.Name + '=' + [string]$_.Value })
$code = [HurryUpJob]::Run($spec.jobName, $spec.executable, [string]$spec.commandLine, $spec.cwd, [string[]]$environment)
@{version=1;jobName=$spec.jobName;empty=$true;exitCode=$code} | ConvertTo-Json -Compress | Set-Content -LiteralPath $spec.result -Encoding UTF8
exit $code
