//! The crate's only unsafe code (the reviewer, 2026-11-14): the Windows
//! calls the trust checks and the lock need, each behind a safe function
//! that owns every handle and buffer it touches. Every unsafe block says
//! why it is sound. Nothing here decides anything: the rules (privateProblem,
//! lock liveness) are in safe code, trust.rs and lock.rs.

use std::ffi::c_void;
use std::fs::File;
use std::io;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::ptr;

use windows_sys::Win32::Foundation::{
    CloseHandle, ERROR_ACCESS_DENIED, ERROR_BROKEN_PIPE, ERROR_IO_PENDING, ERROR_NOT_FOUND, ERROR_OPERATION_ABORTED,
    ERROR_PIPE_NOT_CONNECTED, ERROR_SUCCESS, GENERIC_READ, GENERIC_WRITE, GetLastError, HANDLE, HANDLE_FLAG_INHERIT,
    INVALID_HANDLE_VALUE, LocalFree, STILL_ACTIVE, SetHandleInformation, WAIT_OBJECT_0, WAIT_TIMEOUT,
};
use windows_sys::Win32::Security::Authorization::{GetSecurityInfo, SE_FILE_OBJECT};
use windows_sys::Win32::Security::{
    ACE_HEADER, ACL, ACL_SIZE_INFORMATION, AclSizeInformation, DACL_SECURITY_INFORMATION, GetAce, GetAclInformation,
    GetKernelObjectSecurity, GetLengthSid, GetSecurityDescriptorOwner, GetTokenInformation, IsValidSid,
    OWNER_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR, PSID, TOKEN_QUERY, TOKEN_USER, TokenUser,
};
use windows_sys::Win32::Storage::FileSystem::{
    CreateFileW, FILE_FLAG_OVERLAPPED, OPEN_EXISTING, ReadFile, SECURITY_IDENTIFICATION, SECURITY_SQOS_PRESENT,
    WriteFile,
};
use windows_sys::Win32::System::Console::{GetStdHandle, STD_ERROR_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE};
use windows_sys::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW, TH32CS_SNAPPROCESS, TH32CS_SNAPTHREAD,
    THREADENTRY32, Thread32First, Thread32Next,
};
use windows_sys::Win32::System::IO::{CancelIoEx, GetOverlappedResult, OVERLAPPED};
use windows_sys::Win32::System::SystemInformation::{ComputerNameDnsHostname, GetComputerNameExW};
use windows_sys::Win32::System::Threading::{
    CreateEventW, GetCurrentProcess, GetExitCodeProcess, INFINITE, OpenProcess, OpenProcessToken, OpenThread,
    PROCESS_QUERY_LIMITED_INFORMATION, ResetEvent, ResumeThread, SetEvent, THREAD_SUSPEND_RESUME,
    WaitForMultipleObjects, WaitForSingleObject,
};

const ACCESS_ALLOWED_ACE_TYPE: u8 = 0;
const ACCESS_DENIED_ACE_TYPE: u8 = 1;
const OBJECT_INHERIT_ACE: u8 = 0x01;
const CONTAINER_INHERIT_ACE: u8 = 0x02;
const INHERIT_ONLY_ACE: u8 = 0x08;

/// One ACE of a DACL, as privateProblem reads it.
#[derive(Debug)]
pub struct Rule {
    pub sid: Vec<u8>,
    pub allow: bool,
    pub inherit_only: bool,
    /// OI or CI: whether it flows into anything made in the folder at all
    pub inherits: bool,
    pub mask: u32,
}

/// An object's owner and DACL, by SID. `other_aces`: the DACL holds an
/// ACE that is neither a plain allow nor a plain deny, or one that could
/// not be read, or there is no DACL at all (which grants everyone
/// everything): privateProblem fails it.
#[derive(Debug)]
pub struct Acl {
    pub owner: Vec<u8>,
    pub rules: Vec<Rule>,
    pub other_aces: bool,
}

/// A SID inside an ACE, copied out only if it lies wholly within the
/// `room` bytes the ACE has for it: its header (2 bytes: revision, count)
/// is read only when there is room for it, and its length (8 + 4 × count)
/// checked against `room` before anything else is read.
///
/// # Safety
/// `sid` must point to `room` readable bytes that stay valid for this call.
unsafe fn sid_bytes_within(sid: *const u8, room: usize) -> Option<Vec<u8>> {
    if room < 8 {
        return None;
    }
    // SAFETY: room >= 8, so byte 1 (the sub-authority count) is readable.
    let count = usize::from(unsafe { *sid.add(1) });
    let len = 8 + 4 * count;
    if len > room {
        return None;
    }
    // SAFETY: len <= room bytes are readable (the caller's contract).
    Some(unsafe { std::slice::from_raw_parts(sid, len) }.to_vec())
}

/// A SID's bytes, copied out of memory the OS gave (a token, a security
/// descriptor), which holds the whole SID.
///
/// # Safety
/// `sid` must point to a SID that stays valid for this call.
unsafe fn sid_bytes(sid: PSID) -> Option<Vec<u8>> {
    // SAFETY: the caller guarantees sid is valid; IsValidSid only reads it.
    if sid.is_null() || unsafe { IsValidSid(sid) } == 0 {
        return None;
    }
    // SAFETY: a valid SID; GetLengthSid reads its header.
    let len = unsafe { GetLengthSid(sid) } as usize;
    // SAFETY: len bytes from a valid SID are readable (GetLengthSid's
    // contract), and the slice is copied before the SID can go.
    Some(unsafe { std::slice::from_raw_parts(sid as *const u8, len) }.to_vec())
}

/// The current process's user SID.
pub fn current_user_sid() -> io::Result<Vec<u8>> {
    let mut token: HANDLE = ptr::null_mut();
    // SAFETY: GetCurrentProcess returns a pseudo-handle needing no close;
    // token is an out-pointer to a local.
    if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let result = (|| {
        let mut size = 0u32;
        // SAFETY: a size query (null buffer, length 0); fails with
        // ERROR_INSUFFICIENT_BUFFER and sets size.
        unsafe { GetTokenInformation(token, TokenUser, ptr::null_mut(), 0, &mut size) };
        if size == 0 {
            return Err(io::Error::last_os_error());
        }
        if (size as usize) < size_of::<TOKEN_USER>() {
            return Err(io::Error::other("the token's user is smaller than a TOKEN_USER"));
        }
        // u64s, so the buffer is aligned for TOKEN_USER
        let mut buf = vec![0u64; (size as usize).div_ceil(8)];
        // SAFETY: buf holds at least size bytes and outlives the call.
        if unsafe { GetTokenInformation(token, TokenUser, buf.as_mut_ptr() as *mut c_void, size, &mut size) } == 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: GetTokenInformation(TokenUser) filled buf with a TOKEN_USER
        // whose Sid points inside buf, which is alive here.
        let sid = unsafe { (*(buf.as_ptr() as *const TOKEN_USER)).User.Sid };
        // SAFETY: as above, the SID is inside buf.
        unsafe { sid_bytes(sid) }.ok_or_else(|| io::Error::other("the token's user SID is not valid"))
    })();
    // SAFETY: token was opened above and is closed once.
    unsafe { CloseHandle(token) };
    result
}

/// The owner and DACL of an open file or directory (read from the handle,
/// so what was opened is what is checked).
pub fn file_acl(file: &File) -> io::Result<Acl> {
    acl_of(file.as_raw_handle() as HANDLE)
}

/// The owner SID of any kernel object's open handle (a named pipe here:
/// GetSecurityInfo's SE_FILE_OBJECT path refuses a pipe handle with
/// ERROR_INVALID_PARAMETER). The handle needs READ_CONTROL.
fn handle_owner(handle: HANDLE) -> io::Result<Vec<u8>> {
    let mut need = 0u32;
    // SAFETY: a size query: no buffer (length 0), need is a local.
    unsafe { GetKernelObjectSecurity(handle, OWNER_SECURITY_INFORMATION, ptr::null_mut(), 0, &mut need) };
    if need == 0 {
        return Err(io::Error::last_os_error());
    }
    // u64s: a security descriptor wants pointer alignment
    let mut buf = vec![0u64; (need as usize).div_ceil(8)];
    let len = u32::try_from(buf.len() * 8).unwrap_or(u32::MAX);
    // SAFETY: buf holds len bytes, writable, alive across the call.
    if unsafe {
        GetKernelObjectSecurity(
            handle,
            OWNER_SECURITY_INFORMATION,
            buf.as_mut_ptr() as PSECURITY_DESCRIPTOR,
            len,
            &mut need,
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    let mut owner: PSID = ptr::null_mut();
    let mut defaulted = 0;
    // SAFETY: buf now holds the self-relative descriptor just filled in;
    // owner and defaulted are locals.
    if unsafe { GetSecurityDescriptorOwner(buf.as_mut_ptr() as PSECURITY_DESCRIPTOR, &mut owner, &mut defaulted) } == 0
    {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: owner is null or points inside buf, which is alive here.
    unsafe { sid_bytes(owner) }.ok_or_else(|| io::Error::other("the pipe has no valid owner SID"))
}

/// The owner and DACL of an open file or directory's handle.
fn acl_of(handle: HANDLE) -> io::Result<Acl> {
    let mut owner: PSID = ptr::null_mut();
    let mut dacl: *mut ACL = ptr::null_mut();
    let mut sd: PSECURITY_DESCRIPTOR = ptr::null_mut();
    // SAFETY: the handle is the open file's, valid for the call; the out
    // pointers are locals; sd, on success, is ours to LocalFree, and owner and
    // dacl point inside it.
    let rc = unsafe {
        GetSecurityInfo(
            handle,
            SE_FILE_OBJECT,
            OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
            &mut owner,
            ptr::null_mut(),
            &mut dacl,
            ptr::null_mut(),
            &mut sd,
        )
    };
    if rc != ERROR_SUCCESS {
        return Err(io::Error::from_raw_os_error(rc as i32));
    }
    let result = (|| {
        // SAFETY: owner points inside sd, alive until LocalFree below.
        let owner = unsafe { sid_bytes(owner) }.ok_or_else(|| io::Error::other("the owner SID is not valid"))?;
        let mut acl = Acl { owner, rules: Vec::new(), other_aces: false };
        if dacl.is_null() {
            // no DACL: everyone has every right
            acl.other_aces = true;
            return Ok(acl);
        }
        let mut info = ACL_SIZE_INFORMATION { AceCount: 0, AclBytesInUse: 0, AclBytesFree: 0 };
        // SAFETY: dacl is valid inside sd; info is a local of the size given.
        if unsafe {
            GetAclInformation(
                dacl,
                &mut info as *mut _ as *mut c_void,
                size_of::<ACL_SIZE_INFORMATION>() as u32,
                AclSizeInformation,
            )
        } == 0
        {
            acl.other_aces = true;
            return Ok(acl);
        }
        let dacl_start = dacl as usize;
        let dacl_end = dacl_start + info.AclBytesInUse as usize;
        for i in 0..info.AceCount {
            let mut ace: *mut c_void = ptr::null_mut();
            // SAFETY: i < AceCount; GetAce sets ace to point inside the DACL.
            if unsafe { GetAce(dacl, i, &mut ace) } == 0 || ace.is_null() {
                acl.other_aces = true;
                continue;
            }
            // the ACE header must lie within the DACL's used bytes
            let at = ace as usize;
            if at < dacl_start || at + size_of::<ACE_HEADER>() > dacl_end {
                acl.other_aces = true;
                continue;
            }
            // SAFETY: the header's 4 bytes are within the DACL (checked above);
            // read unaligned, since an ACE's alignment isn't promised.
            let header = unsafe { ptr::read_unaligned(ace as *const ACE_HEADER) };
            let size = usize::from(header.AceSize);
            if at + size > dacl_end || size < 8 {
                acl.other_aces = true;
                continue;
            }
            if header.AceType != ACCESS_ALLOWED_ACE_TYPE && header.AceType != ACCESS_DENIED_ACE_TYPE {
                acl.other_aces = true;
                continue;
            }
            // SAFETY: an allow or deny ACE is a header (4 bytes), a mask (4
            // bytes) and the SID; size >= 8 and the ACE is within the DACL,
            // so the mask at offset 4 is readable.
            let mask = unsafe { ptr::read_unaligned((ace as *const u8).add(4) as *const u32) };
            // SAFETY: the SID starts at offset 8 and has size - 8 bytes of the
            // ACE for it, all within the DACL; sid_bytes_within reads no more.
            let sid = unsafe { sid_bytes_within((ace as *const u8).add(8), size - 8) };
            match sid {
                Some(sid) => acl.rules.push(Rule {
                    sid,
                    allow: header.AceType == ACCESS_ALLOWED_ACE_TYPE,
                    inherit_only: header.AceFlags & INHERIT_ONLY_ACE != 0,
                    inherits: header.AceFlags & (OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE) != 0,
                    mask,
                }),
                None => acl.other_aces = true,
            }
        }
        Ok(acl)
    })();
    // SAFETY: sd came from GetSecurityInfo and is freed once; nothing read
    // from it is used after this.
    unsafe { LocalFree(sd as _) };
    result
}

/// As Node's process.kill(pid, 0) on Windows (libuv's uv_kill): alive if
/// the process can be opened and has not exited; a process that exists but
/// can't be opened (access denied) counts as alive, as EPERM does on POSIX.
pub fn process_alive(pid: u32) -> bool {
    // libuv's uv_kill(0, 0) succeeds (a pseudo-pid for this process group's
    // idea of "self" on Windows): counted alive, as Node does
    if pid == 0 {
        return true;
    }
    // SAFETY: OpenProcess with a plain pid; the handle, if any, is closed
    // below.
    let h = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if h.is_null() {
        // SAFETY: reads the calling thread's last error.
        return unsafe { GetLastError() } == ERROR_ACCESS_DENIED;
    }
    let mut code = 0u32;
    // SAFETY: h is a live process handle; code is a local.
    let ok = unsafe { GetExitCodeProcess(h, &mut code) } != 0;
    // SAFETY: h was opened above and is closed once.
    unsafe { CloseHandle(h) };
    ok && code == STILL_ACTIVE as u32
}

/// The DNS host name (GetComputerNameExW, ComputerNameDnsHostname), as
/// Node's os.hostname() gives it on Windows.
pub fn dns_hostname() -> Option<String> {
    let mut len = 0u32;
    // SAFETY: a size query (null buffer); sets len, counting the NUL.
    unsafe { GetComputerNameExW(ComputerNameDnsHostname, ptr::null_mut(), &mut len) };
    if len == 0 {
        return None;
    }
    let mut buf = vec![0u16; len as usize];
    // SAFETY: buf holds len u16s; on success len is the length without NUL.
    if unsafe { GetComputerNameExW(ComputerNameDnsHostname, buf.as_mut_ptr(), &mut len) } == 0 {
        return None;
    }
    Some(String::from_utf16_lossy(&buf[..len as usize]))
}

/// The shim's own stdin, stdout and stderr handles made non-inheritable, so
/// a process it spawns (the daemon) never holds the client's pipes. A
/// handle that exists and can't be changed is an error: the caller then
/// refuses to spawn.
pub fn stdio_not_inherited() -> io::Result<()> {
    for which in [STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE] {
        // SAFETY: GetStdHandle returns this process's handle, null (none) or
        // INVALID_HANDLE_VALUE; it reads no memory of ours.
        let h = unsafe { GetStdHandle(which) };
        if h.is_null() || h == windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE {
            continue;
        }
        // SAFETY: h is this process's own standard handle; clearing its
        // inherit flag changes nothing else about it.
        if unsafe { SetHandleInformation(h, HANDLE_FLAG_INHERIT, 0) } == 0 {
            return Err(io::Error::last_os_error());
        }
    }
    Ok(())
}

/// A job object that kills every process in it when it is terminated, and when its last handle closes (the shim's exit,
/// however it ends): the conditions child and whatever it starts (its PowerShell) go together.
pub struct Job(OwnedHandle);

impl Job {
    pub fn kill_on_close() -> io::Result<Job> {
        use windows_sys::Win32::System::JobObjects::{
            CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
            JobObjectExtendedLimitInformation, SetInformationJobObject,
        };
        // SAFETY: no attributes and no name (both null): an anonymous job this process alone holds.
        let h = unsafe { CreateJobObjectW(ptr::null(), ptr::null()) };
        if h.is_null() {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: h is a fresh handle this process owns; OwnedHandle closes it once.
        let job = Job(unsafe { OwnedHandle::from_raw_handle(h) });
        // SAFETY: a plain C struct of integers and counters: all zero is valid (no limits).
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        // SAFETY: info is a local of exactly the size given, read only for the call.
        let ok = unsafe {
            SetInformationJobObject(
                job.0.as_raw_handle(),
                JobObjectExtendedLimitInformation,
                &info as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION as *const c_void,
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
        };
        if ok == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(job)
    }

    /// Puts `child` (and what it starts from now on) in the job.
    pub fn assign(&self, child: &std::process::Child) -> io::Result<()> {
        use windows_sys::Win32::System::JobObjects::AssignProcessToJobObject;
        // SAFETY: both handles are live and owned (the job by self, the process by child) for the call.
        if unsafe { AssignProcessToJobObject(self.0.as_raw_handle(), child.as_raw_handle()) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }

    /// Kills every process in the job; an error if it could not.
    pub fn terminate(&self) -> io::Result<()> {
        use windows_sys::Win32::System::JobObjects::TerminateJobObject;
        // SAFETY: the job's handle is live and owned by self; a failure is returned, the child's own kill to follow.
        if unsafe { TerminateJobObject(self.0.as_raw_handle(), 1) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }
}

/// The creation flag that starts a process with its first thread suspended (std's `CommandExt::creation_flags`): it runs
/// nothing until `resume_threads`, so it can join a job before it can start anything.
pub const CREATE_SUSPENDED: u32 = windows_sys::Win32::System::Threading::CREATE_SUSPENDED;

/// Resumes the threads of `pid`, a child this process started suspended (it has the one thread it was created with). Ok
/// only if every thread of it was opened and resumed and at least one had been suspended (a thread something else added,
/// running already, does not count as the start resumed); otherwise the first error. A thread whose count was above 1
/// counts as resumed: the suspension this process made is lifted, and one something else added (a debugger's, a security
/// product's) is left for it to lift, so the child runs when it does, or meets its timeout. The snapshot handle and each
/// thread handle are closed on every path. A walk of the snapshot that stops on an error other than its end is that
/// error. (The snapshot holds every thread on the system, taken under the children's lock: a cost of each conditions
/// start, of milliseconds on a busy host; the thread handle `CreateProcessW` returns would avoid it, a spawn std does not
/// give.)
pub fn resume_threads(pid: u32) -> io::Result<()> {
    // SAFETY: a thread snapshot of the whole system (the pid argument is ignored for threads); the handle, if valid, is
    // closed below on every path.
    let snap = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0) };
    if snap.is_null() || snap == windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: THREADENTRY32 is plain data; dwSize is set as the API needs.
    let mut entry: THREADENTRY32 = unsafe { std::mem::zeroed() };
    entry.dwSize = size_of::<THREADENTRY32>() as u32;
    let (mut resumed, mut failed) = (0u32, None);
    // SAFETY: snap is a valid snapshot handle and entry a local with dwSize set.
    let mut ok = unsafe { Thread32First(snap, &mut entry) } != 0;
    while ok {
        if entry.th32OwnerProcessID == pid {
            // SAFETY: opens a thread by id with only the right to resume it; the handle, if any, is closed below.
            let t = unsafe { OpenThread(THREAD_SUSPEND_RESUME, 0, entry.th32ThreadID) };
            if t.is_null() {
                failed.get_or_insert_with(io::Error::last_os_error);
            } else {
                // SAFETY: t is a live thread handle opened above with THREAD_SUSPEND_RESUME.
                match unsafe { ResumeThread(t) } {
                    u32::MAX => {
                        failed.get_or_insert_with(io::Error::last_os_error);
                    }
                    // (its suspend count before the call: 0 means it was not suspended)
                    0 => {}
                    _ => resumed += 1,
                }
                // SAFETY: t was opened above and is closed once.
                unsafe { CloseHandle(t) };
            }
        }
        // SAFETY: as above.
        ok = unsafe { Thread32Next(snap, &mut entry) } != 0;
    }
    // (the walk ends with ERROR_NO_MORE_FILES; any other error is its own, read before the handle closes)
    let walk = io::Error::last_os_error();
    if walk.raw_os_error() != Some(windows_sys::Win32::Foundation::ERROR_NO_MORE_FILES as i32) {
        failed.get_or_insert(walk);
    }
    // SAFETY: snap was opened above and is closed once.
    unsafe { CloseHandle(snap) };
    match failed {
        Some(e) => Err(e),
        None if resumed > 0 => Ok(()),
        None => Err(io::Error::new(io::ErrorKind::NotFound, "the process has no suspended thread to resume")),
    }
}

/// Whether one of this process's standard handles is inheritable (tests).
#[cfg(test)]
pub fn stdio_inheritable(which: u32) -> Option<bool> {
    let mut flags = 0u32;
    // SAFETY: as stdio_not_inherited; flags is a local.
    unsafe {
        let h = GetStdHandle(which);
        if h.is_null() || h == windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE {
            return None;
        }
        if windows_sys::Win32::Foundation::GetHandleInformation(h, &mut flags) == 0 {
            return None;
        }
    }
    Some(flags & HANDLE_FLAG_INHERIT != 0)
}

/// This process's parent's pid, from a Toolhelp process snapshot (the
/// documented way). Read once, at startup, before any wait, so the parent
/// has had the least time to exit and its pid to be reused. The snapshot
/// handle is closed on every path.
pub fn parent_pid() -> Option<u32> {
    let me = std::process::id();
    // SAFETY: a process snapshot of the whole system (pid 0); the handle, if
    // valid, is closed below on every path.
    let snap = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
    if snap.is_null() || snap == windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE {
        return None;
    }
    // SAFETY: PROCESSENTRY32W is plain data; dwSize is set as the API needs.
    let mut entry: PROCESSENTRY32W = unsafe { std::mem::zeroed() };
    entry.dwSize = size_of::<PROCESSENTRY32W>() as u32;
    let mut found = None;
    // SAFETY: snap is a valid snapshot handle and entry a local with dwSize set.
    let mut ok = unsafe { Process32FirstW(snap, &mut entry) } != 0;
    while ok {
        if entry.th32ProcessID == me {
            found = Some(entry.th32ParentProcessID);
            break;
        }
        // SAFETY: as above.
        ok = unsafe { Process32NextW(snap, &mut entry) } != 0;
    }
    // SAFETY: snap was opened above and is closed once, whatever was found.
    unsafe { CloseHandle(snap) };
    found
}

/// A named-pipe client handle opened for overlapped I/O, so a read pending
/// on one thread never holds back a write on another (Windows serializes
/// I/O on a synchronous file object: the relay deadlocked on one). Each
/// clone shares the handle and has its own events, one per direction, so
/// one read and one write can be in flight at once. Every operation is
/// waited to completion before it returns (a timed-out read is cancelled,
/// then waited), so the kernel never touches a buffer after its call.
pub struct Pipe {
    handle: std::sync::Arc<OwnedHandle>,
    /// Set once by shutdown(), shared by every clone, never reset: an
    /// operation started after it ends at once, and one pending when it is
    /// set is cancelled (a CancelIoEx alone misses a read not yet issued).
    cancel: std::sync::Arc<OwnedHandle>,
    read_event: OwnedHandle,
    write_event: OwnedHandle,
    read_timeout: std::sync::Mutex<Option<std::time::Duration>>,
}

/// `e` with what was being done, its kind kept.
fn context(what: &str, e: io::Error) -> io::Error {
    io::Error::new(e.kind(), format!("{what}: {e}"))
}

fn event() -> io::Result<OwnedHandle> {
    // SAFETY: a manual-reset, initially unset, unnamed event; the handle is
    // owned by the OwnedHandle from here.
    let h = unsafe { CreateEventW(ptr::null(), 1, 0, ptr::null()) };
    if h.is_null() {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: h is a fresh, valid handle that nothing else owns.
    Ok(unsafe { OwnedHandle::from_raw_handle(h as _) })
}

impl Pipe {
    /// Opens `name` (already checked against the pipe-name rule) with
    /// SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION, and checks the
    /// pipe's owner on the open handle: this user, SYSTEM or Administrators.
    /// The handshake's HMAC has no channel binding, so a relaying squatter
    /// is stopped here as well as by the real pipe's DACL.
    pub fn open(name: &str) -> io::Result<Pipe> {
        let wide: Vec<u16> = name.encode_utf16().chain(std::iter::once(0)).collect();
        // SAFETY: wide is NUL-terminated and lives across the call; no
        // security attributes or template; the handle, if valid, is owned
        // by an OwnedHandle at once.
        let h = unsafe {
            CreateFileW(
                wide.as_ptr(),
                GENERIC_READ | GENERIC_WRITE,
                0,
                ptr::null(),
                OPEN_EXISTING,
                FILE_FLAG_OVERLAPPED | SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION,
                ptr::null_mut(),
            )
        };
        if h == INVALID_HANDLE_VALUE {
            return Err(context("opening the pipe", io::Error::last_os_error()));
        }
        // SAFETY: h is the valid handle CreateFileW just returned, owned
        // nowhere else.
        let handle = unsafe { OwnedHandle::from_raw_handle(h as _) };
        let owner =
            handle_owner(handle.as_raw_handle() as HANDLE).map_err(|e| context("reading the pipe's owner", e))?;
        let user = current_user_sid().map_err(|e| context("reading this user's SID", e))?;
        if owner != user && owner != crate::trust::SYSTEM && owner != crate::trust::ADMINISTRATORS {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                format!(
                    "the pipe is owned by {}, not this user, SYSTEM or Administrators",
                    crate::trust::sid_string(&owner)
                ),
            ));
        }
        Ok(Pipe {
            handle: std::sync::Arc::new(handle),
            cancel: std::sync::Arc::new(event()?),
            read_event: event()?,
            write_event: event()?,
            read_timeout: std::sync::Mutex::new(None),
        })
    }

    pub fn try_clone(&self) -> io::Result<Pipe> {
        Ok(Pipe {
            handle: self.handle.clone(),
            cancel: self.cancel.clone(),
            read_event: event()?,
            write_event: event()?,
            read_timeout: std::sync::Mutex::new(None),
        })
    }

    pub fn set_read_timeout(&self, t: Option<std::time::Duration>) {
        *self.read_timeout.lock().expect("the timeout's lock") = t;
    }

    /// Cancels every operation pending on the pipe (both directions, every
    /// clone's): a reader blocked on it returns.
    pub fn shutdown(&self) -> io::Result<()> {
        // SAFETY: the cancel event is valid while self holds it.
        if unsafe { SetEvent(self.cancel.as_raw_handle() as HANDLE) } == 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: the handle is valid while self holds it; a null OVERLAPPED
        // cancels all of this process's I/O on it.
        if unsafe { CancelIoEx(self.raw(), ptr::null()) } == 0 {
            let e = io::Error::last_os_error();
            // nothing pending is not an error
            if e.raw_os_error() != Some(ERROR_NOT_FOUND as i32) {
                return Err(e);
            }
        }
        Ok(())
    }

    fn raw(&self) -> HANDLE {
        self.handle.as_raw_handle() as HANDLE
    }

    /// One overlapped operation, waited to completion (or, past `timeout`,
    /// cancelled and then waited), so `buf` is never used after it returns.
    fn op(
        &self,
        what: &str,
        event: &OwnedHandle,
        timeout: Option<std::time::Duration>,
        start: impl FnOnce(*mut OVERLAPPED) -> i32,
    ) -> io::Result<usize> {
        let cancel = self.cancel.as_raw_handle() as HANDLE;
        // SAFETY: the cancel event is valid; a zero wait only polls it.
        if unsafe { WaitForSingleObject(cancel, 0) } == WAIT_OBJECT_0 {
            return Err(io::Error::new(io::ErrorKind::ConnectionAborted, "the pipe was shut down"));
        }
        // SAFETY: OVERLAPPED is plain data; zero is its documented start.
        let mut ov: OVERLAPPED = unsafe { std::mem::zeroed() };
        let ev = event.as_raw_handle() as HANDLE;
        ov.hEvent = ev;
        // from here ov is only reached through this pointer: the kernel may
        // own it while the operation is pending
        let ovp: *mut OVERLAPPED = &mut ov;
        // SAFETY: the event is valid; reset before the operation reuses it.
        unsafe { ResetEvent(ev) };
        if start(ovp) == 0 {
            // SAFETY: reads the calling thread's last error.
            let err = unsafe { GetLastError() };
            if err == ERROR_BROKEN_PIPE || err == ERROR_PIPE_NOT_CONNECTED {
                return Ok(0);
            }
            if err != ERROR_IO_PENDING {
                return Err(context(what, io::Error::from_raw_os_error(err as i32)));
            }
            let ms = timeout.map_or(INFINITE, |t| u32::try_from(t.as_millis()).unwrap_or(INFINITE - 1).max(1));
            let both = [ev, cancel];
            // SAFETY: both events are valid for the wait; it reads nothing
            // of ours.
            let woke = unsafe { WaitForMultipleObjects(2, both.as_ptr(), 0, ms) };
            if woke != WAIT_OBJECT_0 {
                // timed out, or shut down: cancel this one operation
                // SAFETY: ov is still alive.
                unsafe { CancelIoEx(self.raw(), ovp) };
                let mut n = 0u32;
                // SAFETY: waits (bWait = 1) for the cancelled operation to
                // complete, so the kernel is done with ov and the buffer.
                if unsafe { GetOverlappedResult(self.raw(), ovp, &mut n, 1) } != 0 {
                    // it completed before the cancel took: its bytes count
                    return Ok(n as usize);
                }
                return Err(if woke == WAIT_TIMEOUT {
                    io::Error::new(io::ErrorKind::TimedOut, "the pipe gave no answer in time")
                } else {
                    io::Error::new(io::ErrorKind::ConnectionAborted, "the pipe was shut down")
                });
            }
        }
        let mut n = 0u32;
        // SAFETY: the operation has completed (or completes now, bWait = 1);
        // ov and the buffer are alive until this returns.
        if unsafe { GetOverlappedResult(self.raw(), ovp, &mut n, 1) } == 0 {
            // SAFETY: reads the calling thread's last error.
            let err = unsafe { GetLastError() };
            if err == ERROR_BROKEN_PIPE || err == ERROR_PIPE_NOT_CONNECTED {
                return Ok(0);
            }
            if err == ERROR_OPERATION_ABORTED {
                return Err(io::Error::new(io::ErrorKind::ConnectionAborted, "the pipe was shut down"));
            }
            return Err(context(what, io::Error::from_raw_os_error(err as i32)));
        }
        Ok(n as usize)
    }
}

impl io::Read for Pipe {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let len = u32::try_from(buf.len()).unwrap_or(u32::MAX);
        let timeout = *self.read_timeout.lock().expect("the timeout's lock");
        let (raw, ptr) = (self.raw(), buf.as_mut_ptr());
        self.op("reading the pipe", &self.read_event, timeout, |ov| {
            // SAFETY: buf (len bytes) and ov outlive the operation: op waits
            // for it to complete before returning.
            unsafe { ReadFile(raw, ptr, len, ptr::null_mut(), ov) }
        })
    }
}

impl io::Write for Pipe {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let len = u32::try_from(buf.len()).unwrap_or(u32::MAX);
        let (raw, ptr) = (self.raw(), buf.as_ptr());
        let n = self.op("writing the pipe", &self.write_event, None, |ov| {
            // SAFETY: as in read: buf and ov outlive the operation.
            unsafe { WriteFile(raw, ptr, len, ptr::null_mut(), ov) }
        })?;
        if n == 0 && !buf.is_empty() {
            return Err(io::Error::new(io::ErrorKind::BrokenPipe, "the pipe was closed"));
        }
        Ok(n)
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use std::process::Command;

    use super::*;
    use crate::trust::{self, sid_string};

    fn temp_file(name: &str) -> std::path::PathBuf {
        let mut b = [0u8; 6];
        getrandom::fill(&mut b).unwrap();
        let p = std::env::temp_dir()
            .join(format!("ch-shim-{name}-{}", b.iter().map(|x| format!("{x:02x}")).collect::<String>()));
        std::fs::write(&p, b"x").unwrap();
        p
    }

    // (icacls by its own path under the Windows directory, never a PATH lookup)
    fn icacls(path: &std::path::Path, args: &[&str]) {
        let exe = std::path::Path::new(&std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".into()))
            .join("System32\\icacls.exe");
        let st = Command::new(exe).arg(path).args(args).status().unwrap();
        assert!(st.success(), "icacls {args:?}");
    }

    #[test]
    fn the_current_user_sid_is_a_user_sid() {
        let sid = current_user_sid().unwrap();
        assert!(sid_string(&sid).starts_with("S-1-5-"), "{}", sid_string(&sid));
    }

    #[test]
    fn a_private_file_passes_and_one_everyone_can_read_fails() {
        let me = sid_string(&current_user_sid().unwrap());
        let f = temp_file("acl");
        icacls(&f, &["/inheritance:r", "/grant:r", &format!("*{me}:F"), "*S-1-5-18:F"]);
        let acl = file_acl(&std::fs::File::open(&f).unwrap()).unwrap();
        assert!(!acl.other_aces);
        assert!(sid_string(&acl.owner).starts_with("S-1-5-"), "{}", sid_string(&acl.owner));
        assert!(trust::read_private(&f, 64).is_ok(), "{:?}", trust::read_private(&f, 64).err());
        icacls(&f, &["/grant", "*S-1-1-0:R"]);
        let e = trust::read_private(&f, 64).unwrap_err();
        assert!(e.why.contains("accessible by S-1-1-0"), "{}", e.why);
        let _ = std::fs::remove_file(&f);
    }

    #[test]
    fn a_private_folder_with_an_inherit_only_grant_for_users_is_refused() {
        let me = sid_string(&current_user_sid().unwrap());
        struct Gone(std::path::PathBuf);
        impl Drop for Gone {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
        let d = temp_file("acl-dir");
        std::fs::remove_file(&d).unwrap();
        std::fs::create_dir(&d).unwrap();
        let _gone = Gone(d.clone());
        icacls(&d, &["/inheritance:r", "/grant:r", &format!("*{me}:(OI)(CI)F"), "*S-1-5-18:(OI)(CI)F"]);
        std::fs::write(d.join("secret"), b"x").unwrap();
        assert!(trust::check_dir(&d).is_ok(), "{:?}", trust::check_dir(&d).err());
        icacls(&d, &["/grant", "*S-1-5-32-545:(OI)(CI)(IO)(W)"]);
        let e = trust::check_dir(&d).unwrap_err();
        assert!(e.why.contains("inherit-only rule for S-1-5-32-545"), "{}", e.why);
        let e = trust::read_private_in(&d, "secret", 64).unwrap_err();
        assert!(e.why.contains("inherit-only rule for S-1-5-32-545"), "{}", e.why);
    }

    // The shared vectors' windows cases (test/fixtures/win-acl-vectors.json,
    // which win-acl.js's test makes and reads the same way): made with icacls
    // (or a NULL DACL) on a private folder or file, read by the shim's own check
    #[test]
    fn the_shared_vectors_windows_cases() {
        let v: serde_json::Value =
            serde_json::from_str(include_str!("../../test/fixtures/win-acl-vectors.json")).unwrap();
        let me = sid_string(&current_user_sid().unwrap());
        let cases = v["windows"].as_array().unwrap();
        assert_eq!(cases.len(), 7);
        // (every case runs, and every mismatch is said at the end: one CI round shows them all)
        let mut wrong = Vec::new();
        for c in cases {
            let name = c["name"].as_str().unwrap();
            let dir = c["dir"].as_bool().unwrap();
            let expect = trust::rule_tests::expect_of(c);
            let p = temp_file("vec");
            // (removed however the case ends, a failed step included)
            struct Gone(std::path::PathBuf, bool);
            impl Drop for Gone {
                fn drop(&mut self) {
                    let _ = if self.1 { std::fs::remove_dir_all(&self.0) } else { std::fs::remove_file(&self.0) };
                }
            }
            let _gone = Gone(p.clone(), dir);
            if dir {
                std::fs::remove_file(&p).unwrap();
                std::fs::create_dir(&p).unwrap();
                icacls(&p, &["/inheritance:r", "/grant:r", &format!("*{me}:(OI)(CI)F"), "*S-1-5-18:(OI)(CI)F"]);
            } else {
                icacls(&p, &["/inheritance:r", "/grant:r", &format!("*{me}:F"), "*S-1-5-18:F"]);
            }
            if c["nullDacl"].as_bool() == Some(true) {
                let t = if dir { "[System.IO.Directory]" } else { "[System.IO.File]" };
                // (the path in an environment variable, never inside a quoted
                // string: PowerShell takes U+2018-U+201B as quotes too; the
                // Access section only: writing the SACL needs a privilege a
                // developer's shell lacks)
                let line = format!(
                    "$a = {t}::GetAccessControl($env:CH_ACL_PATH); $a.SetSecurityDescriptorSddlForm('D:NO_ACCESS_CONTROL', 'Access'); {t}::SetAccessControl($env:CH_ACL_PATH, $a)"
                );
                // (Windows PowerShell by its own path, never a PATH lookup, the line as UTF-16LE base64)
                let ps = std::path::Path::new(&std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".into()))
                    .join("System32\\WindowsPowerShell\\v1.0\\powershell.exe");
                let utf16: Vec<u8> = line.encode_utf16().flat_map(u16::to_le_bytes).collect();
                use base64::Engine;
                let encoded = base64::engine::general_purpose::STANDARD.encode(utf16);
                let st = Command::new(ps)
                    .args(["-NoProfile", "-NonInteractive", "-EncodedCommand", &encoded])
                    .env("CH_ACL_PATH", &p)
                    .status()
                    .unwrap();
                assert!(st.success(), "{name}: the NULL DACL");
            }
            for g in c["grant"].as_array().map(Vec::as_slice).unwrap_or(&[]) {
                icacls(&p, &["/grant", g.as_str().unwrap()]);
            }
            let got = if dir { trust::check_dir(&p) } else { trust::read_private(&p, 64).map(|_| ()) };
            let why = got.err().map(|e| e.why);
            if why.as_deref() != expect {
                wrong.push(format!("{name}: {why:?}, not {expect:?}"));
            }
        }
        assert!(wrong.is_empty(), "{wrong:#?}");
    }

    // (an inherit-only rule that inherits into nothing -- IO with neither OI nor
    // CI -- is inert: .NET drops it and win-acl.js accepts the folder, so the shim
    // does too)
    #[test]
    fn a_private_folder_with_an_inert_inherit_only_rule_passes() {
        let me = sid_string(&current_user_sid().unwrap());
        struct Gone(std::path::PathBuf);
        impl Drop for Gone {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
        let d = temp_file("acl-dir-io");
        std::fs::remove_file(&d).unwrap();
        std::fs::create_dir(&d).unwrap();
        let _gone = Gone(d.clone());
        icacls(&d, &["/inheritance:r", "/grant:r", &format!("*{me}:(OI)(CI)F"), "*S-1-5-18:(OI)(CI)F"]);
        icacls(&d, &["/grant", "*S-1-5-32-545:(IO)(W)"]);
        assert!(trust::check_dir(&d).is_ok(), "{:?}", trust::check_dir(&d).err());
    }

    #[test]
    fn process_alive_as_node_s_kill_0() {
        assert!(process_alive(std::process::id()));
        assert!(process_alive(0), "libuv counts 0 as alive");
        let mut child = Command::new("cmd").args(["/C", "exit 0"]).spawn().unwrap();
        let pid = child.id();
        child.wait().unwrap();
        drop(child);
        assert!(!process_alive(pid), "an exited child");
    }

    #[test]
    fn the_host_name_is_node_s_os_hostname() {
        let Ok(out) = Command::new("node").args(["-e", "process.stdout.write(require('os').hostname())"]).output()
        else {
            assert!(std::env::var("CI").is_err(), "node is needed for this test in CI");
            return;
        };
        assert_eq!(dns_hostname().unwrap(), String::from_utf8_lossy(&out.stdout));
    }

    #[test]
    fn the_parent_pid_is_read() {
        assert!(parent_pid().is_some_and(|p| p != 0 && p != std::process::id()));
    }

    #[test]
    fn the_standard_handles_end_up_not_inheritable() {
        stdio_not_inherited().unwrap();
        for which in [STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE] {
            if let Some(inheritable) = stdio_inheritable(which) {
                assert!(!inheritable, "standard handle {which} is still inheritable");
            }
        }
    }

    /// A pipe server (node, this user's), for the Pipe tests: it accepts
    /// and sends nothing.
    fn quiet_server() -> (std::process::Child, String) {
        use std::io::BufRead;
        let mut b = [0u8; 8];
        getrandom::fill(&mut b).unwrap();
        let name = format!(r"\\.\pipe\countinghouse-test-{}", b.iter().map(|x| format!("{x:02x}")).collect::<String>());
        let mut child = std::process::Command::new("node")
            .args([
                "-e",
                "require('net').createServer(() => {}).listen(process.argv[1], () => console.log('up'))",
                &name,
            ])
            .stdout(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        let mut line = String::new();
        io::BufReader::new(child.stdout.take().unwrap()).read_line(&mut line).unwrap();
        assert_eq!(line.trim(), "up");
        (child, name)
    }

    #[test]
    fn a_shutdown_with_no_read_pending_still_ends_the_next_read() {
        use std::io::Read;
        let (mut server, name) = quiet_server();
        let p = Pipe::open(&name).unwrap();
        let mut r = p.try_clone().unwrap();
        p.shutdown().unwrap(); // nothing is pending yet
        let started = std::time::Instant::now();
        let e = r.read(&mut [0u8; 8]).unwrap_err();
        assert_eq!(e.kind(), io::ErrorKind::ConnectionAborted);
        assert!(started.elapsed() < std::time::Duration::from_secs(2));
        let _ = server.kill();
        let _ = server.wait();
    }

    #[test]
    fn a_shutdown_ends_a_read_pending_on_another_clone() {
        use std::io::Read;
        let (mut server, name) = quiet_server();
        let p = Pipe::open(&name).unwrap();
        let mut r = p.try_clone().unwrap();
        let reader = std::thread::spawn(move || r.read(&mut [0u8; 8]).map_err(|e| e.kind()));
        std::thread::sleep(std::time::Duration::from_millis(300));
        p.shutdown().unwrap();
        assert_eq!(reader.join().unwrap(), Err(io::ErrorKind::ConnectionAborted));
        let _ = server.kill();
        let _ = server.wait();
    }

    #[test]
    fn a_pipe_opens_writes_and_reads_step_by_step() {
        use std::io::{BufRead, Read, Write};
        let mut b = [0u8; 8];
        getrandom::fill(&mut b).unwrap();
        let name = format!(r"\\.\pipe\countinghouse-test-{}", b.iter().map(|x| format!("{x:02x}")).collect::<String>());
        let mut server = std::process::Command::new("node")
            .args([
                "-e",
                "require('net').createServer((c) => c.pipe(c)).listen(process.argv[1], () => console.log('up'))",
                &name,
            ])
            .stdout(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        let mut line = String::new();
        io::BufReader::new(server.stdout.take().unwrap()).read_line(&mut line).unwrap();
        let mut p = Pipe::open(&name).unwrap_or_else(|e| panic!("open: {e}"));
        p.write_all(b"ping").unwrap_or_else(|e| panic!("write: {e}"));
        p.set_read_timeout(Some(std::time::Duration::from_secs(5)));
        let mut got = [0u8; 4];
        p.read_exact(&mut got).unwrap_or_else(|e| panic!("read: {e}"));
        assert_eq!(&got, b"ping");
        let _ = server.kill();
        let _ = server.wait();
    }
}
