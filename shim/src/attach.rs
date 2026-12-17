//! Attaching: from the home's files to a WELCOMEd connection, within the
//! spec's 20 s (contract 2, sections 1 and 6).
//!
//! Each try reads daemon.json, the secret and the endpoint, every one
//! trust-checked, then connects and makes the handshake with a nonce from
//! the OS. The connect and the handshake run bounded by min(5 s, what is
//! left of the 20 s), on a worker thread, so a runtime (or a squatter) that
//! accepts and never answers can't hold the shim past its budget on any
//! platform; a Windows pipe read has no timeout of its own.
//!
//! When there is no daemon, its pid is dead, or its socket refuses or is
//! gone (a daemon.json left by a crash, its pid reused), one is started under
//! start.lock, once per attach; then the shim polls for it. Then, by what
//! happened:
//! - a PROVE whose ms doesn't check, or BAD_PROOF: the runtime may have
//!   restarted with a new secret, so the files are read again (100 ms on);
//! - RESUME_REFUSED: at once, as a new session, without `resume` (once: a
//!   new session has no resume to refuse);
//! - BUSY, SHUTTING_DOWN, a file missing, half-written or replaced while
//!   checked, a timeout: again after 100 ms to 2 s, randomised;
//! - PROTOCOL, an unknown code, a file that fails its trust check: stop,
//!   saying why;
//! - 20 s gone: give up, saying the last reason. Only the first attach of a
//!   shim that itself started the daemon may go on to COLD_BUDGET: that daemon
//!   and its runtime are starting from nothing, and on a busy machine can
//!   outlast the plain 20 s budget.

use std::fmt;
use std::io;
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};

use crate::config::{self, ConfigError, Home};
use crate::daemon;
use crate::endpoint::{self, Conn};
use crate::frame;
use crate::handshake::{self, HandshakeError, Refusal, Welcome};
use crate::trust::TrustKind;

/// How long an attach may take in all.
pub const BUDGET: Duration = Duration::from_secs(20);
/// How long the first attach of a shim that itself started the daemon may
/// take: under Claude Code's 30 s for a stdio server's connection, which also
/// covers its one retry, with 2 s for the answer to reach it. Past BUDGET a
/// give-up there leaves the retry too little time, and the server failed for
/// the session (measured on 2.1.330, the dry run, 11-22).
pub const COLD_BUDGET: Duration = Duration::from_secs(28);
/// A daemon spawned later than this into the attach may wait its whole cold
/// bound (25 s from its own start, lib/daemon.js COLD_READY_MS) past the
/// shim's: no extension for it. 28 = 1 of this + 25 + 2 to answer.
const SPAWN_WINDOW: Duration = Duration::from_secs(1);
/// After the daemon releases start.lock, its runtime is up: one bounded last
/// attach, never on to the cold deadline.
const RELEASE_GRACE: Duration = Duration::from_secs(2);
/// The longest one connect and handshake may take.
const HANDSHAKE_LIMIT: Duration = Duration::from_secs(5);
/// The pause before the files are read again after a wrong proof.
const REREAD_PAUSE: Duration = Duration::from_millis(100);
/// How often a started daemon is looked for.
const POLL: Duration = Duration::from_millis(200);

pub struct Attached {
    pub conn: Box<dyn Conn>,
    pub welcome: Welcome,
    /// The session is new (no resume token was held, or it was refused): a
    /// session whose records were lost can't be given them back, so the
    /// caller refuses it (it replays its records on `settled`, new or not).
    pub new_session: bool,
}

/// How long the first attach -- the one holding the client's initialize -- waits, from its own start, on a shared
/// runtime's start still making progress (a fresh starting.json) past its deadline: inside the client's own connect
/// limit, so the client is answered (STILL_STARTING) before it gives up. (Only that extension: the attach's own
/// deadlines, BUDGET and COLD_BUDGET, are as they were. A re-attach mid-session waits up to starting::CEILING:
/// relay::starting_wait.) The client's MCP_TIMEOUT -- a positive whole number of milliseconds; Claude Code passes its environment to the
/// servers it starts -- less CLIENT_MARGIN, never past starting::CEILING; with none, or one that isn't that,
/// COLD_BUDGET, inside the default 30 s. A shorter MCP_TIMEOUT shortens it too: waiting longer grants nothing.
pub fn starting_cap(mcp_timeout: Option<&std::ffi::OsStr>) -> Duration {
    let ms = mcp_timeout
        .and_then(|v| v.to_str())
        .filter(|v| !v.is_empty() && v.len() <= 12 && v.bytes().all(|b| b.is_ascii_digit()))
        .and_then(|v| v.parse::<u64>().ok())
        .filter(|&ms| ms > 0);
    match ms {
        Some(ms) => Duration::from_millis(ms).saturating_sub(CLIENT_MARGIN).min(crate::starting::CEILING),
        None => COLD_BUDGET,
    }
}
/// What the starting wait leaves of the client's limit, for the answer to reach it.
const CLIENT_MARGIN: Duration = Duration::from_millis(2000);
/// After a wait on a start still making progress ends: how long more for the daemon's own end (failed.json, written
/// after lib/daemon.js GRACE_MS, 0.5 s), once.
const SETTLE: Duration = Duration::from_millis(2000);
/// The waiting session's ceiling, while the shared runtime's start is still making progress (business's words)
pub const STILL_STARTING: &str = "the shared runtime is still starting (the machine may be busy); try again";
/// The reason an unproven PROTOCOL refusal is retried for (and the attach's last reason when the budget runs out on it).
pub const UNPROVEN_PROTOCOL: &str = "a peer that has not proven this home's secret refused the protocol";
/// The reason a runtime that proved this home's secret and then refused the protocol is stopped for: a runtime of another
/// release, as after an upgrade, when the client's shim is the old one. No retry in this session meets anything else.
pub const PROVEN_PROTOCOL: &str = "the shim and the runtime are different releases (PROTOCOL)";

/// Whether an attach's reason is a runtime of another release, proven or not: said with the different-releases line,
/// never "try again".
pub fn different_releases(why: &str) -> bool {
    why == UNPROVEN_PROTOCOL || why == PROVEN_PROTOCOL
}

/// What an attach stopped for, never retried in the attach: said whole in the session's answers (its display, as
/// before), and by its parts at the session's start, the detail last.
#[derive(Debug, Clone, PartialEq)]
pub enum Stopped {
    /// A home file that is there and fails its trust check: its path, and what is wrong.
    Untrusted { path: String, why: String },
    /// The runtime's socket, as daemon.json names it, fails its check; `other_owner` when it is another account's.
    Address { what: String, other_owner: bool },
    /// A runtime that proved this home's secret refused the protocol: another release.
    Protocol,
    /// A runtime that proved this home's secret refused with a code this shim doesn't know.
    Refused { code: String, message: String },
    /// Anything else, said as it is.
    Other(String),
}

impl fmt::Display for Stopped {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Stopped::Untrusted { path, why } => write!(f, "{path} is not trusted: {why}"),
            Stopped::Address { what, .. } => write!(f, "daemon.json's socket: {what}"),
            Stopped::Protocol => write!(f, "{PROVEN_PROTOCOL}"),
            Stopped::Refused { code, message } => write!(f, "the runtime refused with {code}: {message}"),
            Stopped::Other(why) => write!(f, "{why}"),
        }
    }
}

#[derive(Debug)]
pub enum AttachError {
    /// Not to be retried: what it stopped for, for stderr and the -32603 answers.
    Stop(Stopped),
    /// A daemon gave up (a fresh, valid failed.json): the session runs its
    /// own runtime, or refuses to if it holds records (#236 section 6).
    SharedFailed(crate::failed::Reason),
    /// The budget ran out; the last reason.
    GaveUp(String),
    /// The shared runtime's start was still making progress (a fresh starting.json) when the attach's wait on it ended
    /// (its cap: starting_cap, or the ceiling): never a runtime of the session's own beside it; tried again
    StillStarting,
    /// A peer that hasn't proven this home's secret refused the protocol, until the budget ran out: a runtime of another
    /// release, most likely (or something squatting on the socket, so the session is never ended for it: still retried,
    /// its requests answered with the different-releases line meanwhile)
    DifferentReleases,
}

impl fmt::Display for AttachError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            AttachError::Stop(why) => write!(f, "{why}"),
            AttachError::SharedFailed(r) => write!(f, "the shared runtime failed ({r})"),
            AttachError::GaveUp(why) => write!(f, "no answer within {why}"),
            AttachError::StillStarting => write!(f, "{STILL_STARTING}"),
            AttachError::DifferentReleases => write!(f, "{UNPROVEN_PROTOCOL}"),
        }
    }
}

enum Next {
    /// Read the files again, after REREAD_PAUSE.
    Reread(String),
    /// RESUME_REFUSED.
    NewSession,
    /// A daemon is starting: look again after POLL.
    Poll(String),
    /// Wait 100 ms to 2 s, then try again.
    Later(String),
    /// A peer that proved nothing refused the protocol: as Later, and the budget's end is said as different releases
    Unproven,
    Stop(Stopped),
    /// A fresh, valid failed.json.
    Failed(crate::failed::Reason),
}

fn nonce() -> [u8; 32] {
    let mut nc = [0u8; 32];
    getrandom::fill(&mut nc).expect("the OS gives random bytes");
    nc
}

fn jitter() -> Duration {
    let mut b = [0u8; 2];
    getrandom::fill(&mut b).expect("the OS gives random bytes");
    Duration::from_millis(100 + u64::from(u16::from_le_bytes(b)) % 1901)
}

fn config_next(e: ConfigError) -> Next {
    match e {
        // missing, or replaced while it was checked, while a daemon starts,
        // stops or restarts: again; half-written JSON: again; a file that is
        // there and fails its trust check: stop
        ConfigError::Trust(t) if t.kind != TrustKind::Refused => Next::Later(t.to_string()),
        // daemon.json's `socket` null is Malformed too, on purpose: the daemon
        // clears it when a runtime ends and writes the successor's once that
        // one listens (C4c; a new pipe name each start on Windows), so it is
        // "not yet", never a stop (a_null_socket_in_daemon_json_is_waited_for_not_a_stop)
        ConfigError::Malformed { .. } => Next::Later(e.to_string()),
        ConfigError::Trust(t) => Next::Stop(Stopped::Untrusted { path: t.path.display().to_string(), why: t.why }),
        other => Next::Stop(Stopped::Other(other.to_string())),
    }
}

/// Runs `f` on a worker thread for at most `limit`; None past it. A worker
/// left behind ends when its blocking call does, or with the process.
fn bounded<T: Send + 'static>(limit: Duration, f: impl FnOnce() -> T + Send + 'static) -> Option<T> {
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        let _ = tx.send(f());
    });
    rx.recv_timeout(limit).ok()
}

/// Attaches within BUDGET, resuming `resume` if given.
pub fn attach(home: &Home, resume: Option<&str>) -> Result<Attached, AttachError> {
    attach_within(home, resume, Instant::now() + BUDGET, COLD_BUDGET)
}

/// The startup fallback's check (#236 section 6): with no live daemon,
/// a fresh, valid failed.json's reason. A live daemon wins: it is attached to
/// as always.
pub fn startup_fallback(home: &Home) -> Option<crate::failed::Reason> {
    if let Ok(Some(info)) = config::read_daemon(home) {
        if daemon::live(&info) {
            return None;
        }
    }
    crate::failed::read(home)
}

/// cap: how long, from this attach's start, a start still making progress is waited for (starting_cap).
pub fn attach_within(
    home: &Home,
    resume: Option<&str>,
    deadline: Instant,
    cap: Duration,
) -> Result<Attached, AttachError> {
    attach_until(home, resume, deadline, None, cap)
}

/// A shim's first attach: `deadline`, or `cold` while the daemon this attach
/// itself spawned is the one starting: it has taken start.lock (a first start
/// holds it until its runtime is ready) and hasn't ended. The shim that spawned
/// a daemon releases the lock before that daemon has booted, so a second shim
/// can spawn one too; that one never gets the lock, and keeps `deadline`, as
/// does a shim that found a daemon running.
pub fn attach_first(
    home: &Home,
    resume: Option<&str>,
    deadline: Instant,
    cold: Instant,
    cap: Duration,
) -> Result<Attached, AttachError> {
    attach_until(home, resume, deadline, Some(cold), cap)
}

// The time attach_until reads its deadlines by (crate::clock: one clock for the attach, its handshake limit, the
// daemon's spawn time and the start lock's wait)
use crate::clock::now;

fn attach_until(
    home: &Home,
    resume: Option<&str>,
    deadline: Instant,
    cold: Option<Instant>,
    cap: Duration,
) -> Result<Attached, AttachError> {
    let began = now();
    let plain = deadline;
    let mut deadline = deadline;
    let mut budget = BUDGET;
    let mut took_lock = false;
    let mut released: Option<Instant> = None;
    let mut resume = resume.map(String::from);
    let mut spawned: Option<daemon::Started> = None;
    let mut last = String::from("not tried");
    // (an unproven protocol refusal met in this budget: its end is said as different releases, whatever a later try met --
    // a runtime restarting, the socket gone -- never the generic "no answer")
    let mut unproven = false;
    // (a shared runtime's start still making progress -- a fresh starting.json -- is waited for past this attach's
    // deadline, never past `cap` from its own start: inside the client's connect limit, starting_cap)
    let mut starting_until: Option<Instant> = None;
    // (whether a fresh starting.json was met at the end of a wait: the attach then ends as "still starting")
    let mut saw_starting = false;
    // (once such a wait ends before the cap: SETTLE more, once, inside the cap, for what the daemon does at its own end
    // -- failed.json comes after its grace to stop the runtime -- so a session in that gap falls back, never "still
    // starting")
    let mut settled = false;
    loop {
        let effective = starting_until.map_or(deadline, |s| s.max(deadline));
        if now() >= effective {
            if let Some(rem) = crate::starting::remaining(home) {
                saw_starting = true;
                let to = (now() + rem).min(began + cap);
                if to > now() {
                    starting_until = Some(to);
                    continue;
                }
            }
            if saw_starting && !settled {
                settled = true;
                let to = (now() + SETTLE).min(began + cap);
                if to > now() {
                    starting_until = Some(to);
                    continue;
                }
            }
            break;
        }
        let deadline_now = effective;
        let tried = try_once(home, resume.as_deref(), deadline_now, &mut spawned);
        if let (Some(child), Some(c)) = (spawned.as_ref(), cold) {
            let in_time = child.spawned_at.saturating_duration_since(began) <= SPAWN_WINDOW;
            let holds = in_time && !child.ended() && crate::lock::held_by(&home.start_lock(), child.pid);
            (deadline, budget) = if holds {
                took_lock = true;
                released = None;
                (c, COLD_BUDGET)
            } else if took_lock && !child.ended() {
                // released: its runtime is up, or it is about to say why not
                let until = *released.get_or_insert_with(|| (now() + RELEASE_GRACE).min(c));
                (plain.max(until), if until > plain { COLD_BUDGET } else { BUDGET })
            } else {
                (plain, BUDGET)
            };
        }
        let until = starting_until.map_or(deadline, |s| s.max(deadline));
        let pause = |d: Duration| thread::sleep(d.min(until.saturating_duration_since(now())));
        match tried {
            Ok((conn, welcome)) => return Ok(Attached { conn, welcome, new_session: resume.is_none() }),
            Err(Next::NewSession) if resume.is_some() => resume = None,
            Err(Next::NewSession) => {
                last = "the runtime refused a new session as a resume".into();
                pause(jitter());
            }
            Err(Next::Stop(why)) => return Err(AttachError::Stop(why)),
            Err(Next::Failed(r)) => return Err(AttachError::SharedFailed(r)),
            Err(Next::Reread(why)) => {
                last = why;
                pause(REREAD_PAUSE);
            }
            Err(Next::Poll(why)) => {
                last = why;
                pause(POLL);
            }
            Err(Next::Later(why)) => {
                last = why;
                pause(jitter());
            }
            Err(Next::Unproven) => {
                unproven = true;
                last = UNPROVEN_PROTOCOL.into();
                pause(jitter());
            }
        }
    }
    if let Some(r) = failed_at_the_end(home, spawned.is_some()) {
        return Err(AttachError::SharedFailed(r));
    }
    // (an unproven protocol refusal met meanwhile is the real reason, said first)
    if unproven {
        return Err(AttachError::DifferentReleases);
    }
    // (waited on a start still making progress, to the cap: said so, and tried again -- never a runtime of this
    // session's own beside it)
    if saw_starting {
        return Err(AttachError::StillStarting);
    }
    // (past a release the wait ended before the cold budget: the time it took)
    let waited = if released.is_some() && budget == COLD_BUDGET {
        (now().saturating_duration_since(began).as_millis() as u64 + 500) / 1000
    } else {
        budget.as_secs()
    };
    Err(AttachError::GaveUp(format!("{waited} s ({last})")))
}

/// A daemon that gave up as the deadline passed, this shim's own or the one
/// whose start.lock it waited on: its failed.json is read once more, so the
/// session falls back; never past a daemon that is there.
fn failed_at_the_end(home: &Home, own: bool) -> Option<crate::failed::Reason> {
    let none_there = || matches!(config::read_daemon(home), Ok(d) if !d.as_ref().is_some_and(daemon::live));
    if own || none_there() { crate::failed::read(home) } else { None }
}

/// No reachable daemon: start one, once per attach.
fn start(home: &Home, deadline: Instant, spawned: &mut Option<daemon::Started>) -> Next {
    if spawned.is_some() {
        // (a daemon that gave up says so in failed.json: read at every poll,
        // so the session falls back at once, never only at the budget's
        // end -- A4, the final pass)
        if let Some(r) = crate::failed::read(home) {
            return Next::Failed(r);
        }
        return Next::Poll("waiting for the daemon this shim started".into());
    }
    // the daemon.json check failed: a daemon that gave up says so here
    // (#236 section 6), read first now, and again under the start lock
    if let Some(r) = crate::failed::read(home) {
        return Next::Failed(r);
    }
    match daemon::ensure_started(home, deadline) {
        Ok(Some(child)) => {
            *spawned = Some(child);
            Next::Poll("the daemon is starting".into())
        }
        // another started one, under the lock: try it at once
        Ok(None) => Next::Reread("a daemon is running".into()),
        Err(daemon::StartError::Config(c)) => config_next(c),
        Err(daemon::StartError::Failed(r)) => Next::Failed(r),
        Err(other) => Next::Later(other.to_string()),
    }
}

/// A connection and its handshake's outcome.
type Tried = (Box<dyn Conn>, Result<Welcome, HandshakeError>);

fn unreachable_kind(e: &io::Error) -> bool {
    matches!(e.kind(), io::ErrorKind::NotFound | io::ErrorKind::ConnectionRefused)
}

fn try_once(
    home: &Home,
    resume: Option<&str>,
    deadline: Instant,
    spawned: &mut Option<daemon::Started>,
) -> Result<(Box<dyn Conn>, Welcome), Next> {
    let info = match config::read_daemon(home).map_err(config_next)? {
        Some(info) if daemon::live(&info) => info,
        _ => return Err(start(home, deadline, spawned)),
    };
    let secret = config::read_secret(home).map_err(config_next)?;
    let end = match endpoint::check(&info.socket) {
        Ok(e) => e,
        // no socket where daemon.json says: a crashed daemon's file
        Err(_) if !endpoint::exists(&info.socket) => return Err(start(home, deadline, spawned)),
        Err(e) => {
            return Err(Next::Stop(match e.untrusted {
                // (the socket's folder: a file the user can fix, said as any home file is)
                Some((path, why)) => Stopped::Untrusted { path, why },
                None => Stopped::Address { what: e.why, other_owner: e.other_owner },
            }));
        }
    };
    let limit = HANDSHAKE_LIMIT.min(deadline.saturating_duration_since(now()));
    let resume = resume.map(String::from);
    let outcome = bounded(limit, move || -> Result<Tried, io::Error> {
        let mut conn = endpoint::connect(&end)?;
        let _ = conn.set_read_timeout(Some(limit.max(Duration::from_millis(1))));
        let w = handshake::attach(&mut conn, &secret, nonce(), resume.as_deref());
        Ok((conn, w))
    });
    let (conn, result) = match outcome {
        None => return Err(Next::Later(format!("the runtime did not answer within {} ms", limit.as_millis()))),
        Some(Err(e)) if unreachable_kind(&e) => return Err(start(home, deadline, spawned)),
        Some(Err(e)) => return Err(Next::Later(format!("connecting: {e}"))),
        Some(Ok(x)) => x,
    };
    match result {
        Ok(w) => {
            let _ = conn.set_read_timeout(None);
            Ok((conn, w))
        }
        Err(HandshakeError::WrongProof) => Err(Next::Reread("the runtime's proof did not check".into())),
        // a REFUSED other than PROTOCOL before a checked PROVE counts as a
        // wrong ms (#236 §1, b17f9ca): the files are read again
        Err(HandshakeError::Unexpected(frame::Kind::Refused)) => {
            Err(Next::Reread("the runtime's proof did not check".into()))
        }
        // fixed text only: the peer proved nothing
        Err(HandshakeError::UnprovenProtocol) => Err(Next::Unproven),
        Err(HandshakeError::Refused { refusal, message }) => Err(match refusal {
            Refusal::BadProof => Next::Reread(format!("the runtime refused the proof ({message})")),
            Refusal::ResumeRefused => Next::NewSession,
            Refusal::Busy | Refusal::ShuttingDown => Next::Later(format!("the runtime is busy ({message})")),
            Refusal::Protocol => Next::Stop(Stopped::Protocol),
            Refusal::Unknown(code) => Next::Stop(Stopped::Refused { code, message }),
        }),
        Err(other) => Err(Next::Later(other.to_string())),
    }
}

#[cfg(all(test, unix))]
mod tests {
    use crate::test_files::private;
    use std::fs;
    use std::io::{Read, Write};
    use std::os::unix::fs::PermissionsExt;
    use std::os::unix::net::UnixListener;
    use std::path::{Path, PathBuf};
    use std::sync::mpsc;
    use std::thread;

    use base64::Engine;
    use base64::engine::general_purpose::STANDARD as B64;
    use serde_json::Value;

    use super::*;
    use crate::frame::{self, Caps, Kind};
    use crate::{mac, secret};

    const CAPS: Caps = Caps { message: 1 << 20 };

    struct TestHome {
        home: Home,
    }
    impl Drop for TestHome {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(self.home.root());
        }
    }

    fn hex(b: &[u8]) -> String {
        b.iter().map(|x| format!("{x:02x}")).collect()
    }

    fn home() -> TestHome {
        // the harness's threads mean these tests can't sweep for real
        crate::unix_ffi::assume_swept();
        let mut b = [0u8; 6];
        getrandom::fill(&mut b).unwrap();
        let root = std::env::temp_dir().join(format!("ch-shim-attach-{}", hex(&b)));
        let run = root.join("run").join("daemon");
        fs::create_dir_all(&run).unwrap();
        fs::set_permissions(&root, fs::Permissions::from_mode(0o700)).unwrap();
        fs::set_permissions(&run, fs::Permissions::from_mode(0o700)).unwrap();
        TestHome { home: Home::new(&root).unwrap() }
    }

    fn write_secret(h: &Home, bytes: &[u8; 32]) {
        private(&h.secret(), format!("{}\n", hex(bytes)).as_bytes());
    }

    fn socket_of(h: &Home) -> PathBuf {
        h.run_dir().join("s.sock")
    }

    fn write_daemon_json(h: &Home) {
        let d = serde_json::json!({"pid": std::process::id(), "socket": socket_of(h), "runtimeVersion": "8.0.0", "daemonVersion": "0.1.0", "started": "2026-11-15T00:00:00.000Z"});
        private(&h.daemon_json(), d.to_string().as_bytes());
    }

    #[derive(Clone)]
    enum Reply {
        Welcome,
        Refuse(&'static str),
        /// REFUSED right after HELLO, before any PROVE: a peer that proves nothing (an older runtime, or a squatter)
        RefuseUnproven(&'static str),
        /// PROVE made with this other secret; the runtime then writes it to
        /// the secret file, as a restarted runtime would
        RestartedWith([u8; 32]),
        /// A right PROVE, after which the peer closes: a shim's check that a daemon is running (daemon::running)
        Probe,
    }

    /// A runtime written from the contract: serves one connection per reply
    /// and reports each AUTH's `resume`.
    fn fake_runtime(h: &Home, secret_bytes: [u8; 32], replies: Vec<Reply>) -> mpsc::Receiver<Option<String>> {
        let listener = UnixListener::bind(socket_of(h)).unwrap();
        let (tx, rx) = mpsc::channel();
        let secret_path = h.secret();
        thread::spawn(move || {
            let mut key = secret_bytes;
            for reply in replies {
                let Ok((mut s, _)) = listener.accept() else { return };
                let (k, hello) = frame::read_frame(&mut s, CAPS).unwrap();
                assert_eq!(k, Kind::Hello);
                let hello: Value = serde_json::from_slice(&hello).unwrap();
                assert_eq!(hello["protocol"], crate::handshake::PROTOCOL);
                let nc: [u8; 32] = B64.decode(hello["nc"].as_str().unwrap()).unwrap().try_into().unwrap();
                if let Reply::RefuseUnproven(code) = reply {
                    let refused = format!(r#"{{"code":"{code}","message":"m"}}"#);
                    frame::write_frame(&mut s, Kind::Refused, refused.as_bytes(), CAPS).unwrap();
                    let _ = s.flush();
                    continue;
                }
                let mut ns = [0u8; 32];
                getrandom::fill(&mut ns).unwrap();
                let prove_key = match &reply {
                    Reply::RestartedWith(other) => {
                        // a restarted runtime writes its new secret before it
                        // listens: the shim's re-read finds it
                        private(&secret_path, format!("{}\n", hex(other)).as_bytes());
                        *other
                    }
                    _ => key,
                };
                let sk = secret::parse(format!("{}\n", hex(&prove_key)).as_bytes()).unwrap();
                let ms = mac::server_proof(&sk, crate::handshake::PROTOCOL, &nc, &ns);
                let prove = format!("{{\"ns\":\"{}\",\"ms\":\"{}\"}}", B64.encode(ns), B64.encode(ms));
                frame::write_frame(&mut s, Kind::Prove, prove.as_bytes(), CAPS).unwrap();
                if let Reply::Probe = reply {
                    // (a running-check: it closes once the PROVE checks)
                    let mut rest = Vec::new();
                    let _ = s.read_to_end(&mut rest);
                    continue;
                }
                if let Reply::RestartedWith(other) = reply {
                    // the shim must close, sending nothing more
                    let mut rest = Vec::new();
                    let _ = s.read_to_end(&mut rest);
                    assert!(rest.is_empty(), "the shim sent {} bytes after a wrong PROVE", rest.len());
                    key = other;
                    tx.send(None).unwrap();
                    continue;
                }
                let (k, auth) = frame::read_frame(&mut s, CAPS).unwrap();
                assert_eq!(k, Kind::Auth);
                let auth: Value = serde_json::from_slice(&auth).unwrap();
                assert_eq!(
                    B64.decode(auth["mc"].as_str().unwrap()).unwrap(),
                    mac::client_proof(&sk, crate::handshake::PROTOCOL, &nc, &ns)
                );
                tx.send(auth.get("resume").and_then(Value::as_str).map(String::from)).unwrap();
                let answer = match reply {
                    Reply::Welcome => (Kind::Welcome, r#"{"session":"s1","resumeToken":"rt_next","runtimeVersion":"8.0.0","maxToRuntime":8392704,"maxToShim":537919488}"#.to_string()),
                    Reply::Refuse(code) => (Kind::Refused, format!(r#"{{"code":"{code}","message":"m"}}"#)),
                    Reply::RestartedWith(_) | Reply::RefuseUnproven(_) | Reply::Probe => unreachable!(),
                };
                frame::write_frame(&mut s, answer.0, answer.1.as_bytes(), CAPS).unwrap();
                let _ = s.flush();
            }
        });
        rx
    }

    fn ready(replies: Vec<Reply>) -> (TestHome, mpsc::Receiver<Option<String>>) {
        let t = home();
        let key = [7u8; 32];
        write_secret(&t.home, &key);
        write_daemon_json(&t.home);
        let rx = fake_runtime(&t.home, key, replies);
        (t, rx)
    }

    #[test]
    fn it_attaches_and_is_welcomed() {
        let (t, rx) = ready(vec![Reply::Welcome]);
        let a = attach(&t.home, None).unwrap();
        assert_eq!((a.welcome.resume_token.as_str(), a.new_session), ("rt_next", true));
        assert_eq!(rx.recv().unwrap(), None, "no resume sent");
    }

    #[test]
    fn a_refused_resume_becomes_a_new_session_without_the_token() {
        let (t, rx) = ready(vec![Reply::Refuse("RESUME_REFUSED"), Reply::Welcome]);
        let a = attach(&t.home, Some("rt_old")).unwrap();
        assert!(a.new_session);
        assert_eq!(rx.recv().unwrap().as_deref(), Some("rt_old"));
        assert_eq!(rx.recv().unwrap(), None);
    }

    #[test]
    fn a_resume_accepted_is_not_a_new_session() {
        let (t, rx) = ready(vec![Reply::Welcome]);
        assert!(!attach(&t.home, Some("rt_old")).unwrap().new_session);
        assert_eq!(rx.recv().unwrap().as_deref(), Some("rt_old"));
    }

    #[test]
    fn busy_is_tried_again_and_protocol_stops() {
        let (t, _rx) = ready(vec![Reply::Refuse("BUSY"), Reply::Welcome]);
        let started = Instant::now();
        attach(&t.home, None).unwrap();
        assert!(started.elapsed() >= Duration::from_millis(100), "after the jitter");
        let (t, _rx) = ready(vec![Reply::Refuse("PROTOCOL")]);
        assert!(
            matches!(attach(&t.home, None), Err(AttachError::Stop(w)) if w.to_string().contains("different releases"))
        );
    }

    // an unproven PROTOCOL refusal met in the budget is said as different releases whatever the last try met (here: the
    // peer stops listening after it), never the generic "could not reach" (the code review of the shim PR)
    #[test]
    fn an_unproven_protocol_refusal_in_the_budget_is_different_releases_whatever_the_last_try_met() {
        let (t, _rx) = ready(vec![Reply::RefuseUnproven("PROTOCOL")]);
        let got = attach_until(&t.home, None, Instant::now() + Duration::from_secs(6), None, COLD_BUDGET);
        let said = got.as_ref().err().map(|e| e.to_string());
        // (a budget long enough for tries after the refusal: the jitter is at most 2 s)
        assert!(matches!(got, Err(AttachError::DifferentReleases)), "{said:?}");
    }

    #[test]
    fn a_runtime_restarted_with_a_new_secret_is_attached_after_the_files_are_read_again() {
        let t = home();
        write_secret(&t.home, &[7u8; 32]);
        write_daemon_json(&t.home);
        let rx = fake_runtime(&t.home, [7u8; 32], vec![Reply::RestartedWith([9u8; 32]), Reply::Welcome]);
        attach(&t.home, None).unwrap();
        assert_eq!(rx.recv().unwrap(), None, "the wrong PROVE: nothing more was sent");
        assert_eq!(rx.recv().unwrap(), None, "then attached under the new secret");
    }

    #[test]
    fn a_secret_that_fails_its_check_stops_it() {
        let (t, _rx) = ready(vec![]);
        fs::set_permissions(t.home.secret(), fs::Permissions::from_mode(0o644)).unwrap();
        assert!(matches!(attach(&t.home, None), Err(AttachError::Stop(w)) if w.to_string().contains("0644")));
    }

    /// A4 (the final pass): once this shim has started a daemon, a failed.json
    /// that daemon writes (it gave up) is seen at the next poll, never only
    /// at the budget's end: the session falls back at once, with its reason.
    #[test]
    fn a_daemon_this_shim_started_that_gives_up_is_seen_at_the_next_poll() {
        let t = home();
        let script = t.home.root().join("fake-ch-local.sh");
        let spawned = t.home.root().join("spawned");
        // (the stand-in daemon marks that it ran: failed.json is written only
        // after the spawn, so the read after it is the path that runs)
        fs::write(&script, format!("touch '{}'\n", spawned.display())).unwrap();
        let shim = serde_json::json!({"node": "/bin/sh", "chLocal": script, "env": {"PATH": "/usr/bin:/bin", "HOME": t.home.root()}});
        private(&t.home.shim_json(), shim.to_string().as_bytes());
        let failed = t.home.run_dir().join("failed.json");
        // (written after the spawn, as a daemon that never listened writes it)
        let writer = std::thread::spawn(move || {
            let until = Instant::now() + Duration::from_secs(10);
            while !spawned.exists() && Instant::now() < until {
                std::thread::sleep(Duration::from_millis(20));
            }
            assert!(appears(&spawned), "the daemon was spawned");
            let at = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis();
            private(
                &failed,
                format!(r#"{{"v":1,"at":{at},"exit":null,"signal":null,"reason":"never-listened"}}"#).as_bytes(),
            );
        });
        // (the attach's clock held until the file is there: a slow spawn runs no deadline out first)
        let (_clock, clock) = clock_from(t.home.run_dir().join("failed.json"));
        let at = clock.now();
        let r = attach_within(&t.home, None, at + Duration::from_secs(15), COLD_BUDGET);
        let took = clock.now().saturating_duration_since(at);
        writer.join().unwrap();
        assert!(matches!(r, Err(AttachError::SharedFailed(_))), "{:?}", r.as_ref().err());
        assert!(took < Duration::from_secs(5), "seen at the next poll, not the budget's end: {took:?}");
    }

    // The cold start (the dry run, 11-22): only the FIRST attach of a shim that
    // itself started the daemon may wait past BUDGET, up to COLD_BUDGET. Each
    // other attach keeps its own deadline, so the contract's "attaches within
    // its 20 s" stays true for them.
    // A stand-in daemon that takes start.lock as itself (a real first start
    // holds it until its runtime is ready), then runs `after`. It takes the
    // lock as a daemon does: its holder written aside, then hard-linked into
    // place (an exclusive create, never an empty lock), tried again until
    // the shim's own is gone, bounded as wait_for is (1200 tries, while the
    // test's home is there). A plain write could land between the shim's last
    // look at its own holder and its removal on release, and be removed with
    // it. It never clears a stale lock: each test's home is its own.
    fn stand_in(t: &TestHome, holder: &str, after: &str) -> std::path::PathBuf {
        stand_in_on(t, holder, &crate::lock::this_host(), after)
    }
    fn stand_in_on(t: &TestHome, holder: &str, host: &str, after: &str) -> std::path::PathBuf {
        stand_in_after(t, holder, host, "", after)
    }
    /// A stand-in that runs `before` (a slow machine's spawn, made explicit) before it takes the lock.
    fn stand_in_after(t: &TestHome, holder: &str, host: &str, before: &str, after: &str) -> std::path::PathBuf {
        let script = t.home.root().join("fake-ch-local.sh");
        let spawned = t.home.root().join("spawned");
        let run = t.home.run_dir();
        fs::write(
            &script,
            format!(
                "{before}\ncd '{root}' || exit 0\numask 077\nmkdir -p '{run}'\nprintf '{{\"pid\":%s,\"host\":\"{host}\",\"at\":\"a\"}}\\n' {holder} > '{lock}.stand-in'\nn=0\nuntil ln '{lock}.stand-in' '{lock}' 2>/dev/null; do [ -d '{root}' ] && [ $n -lt 1200 ] || exit 0; sleep 0.05; n=$((n+1)); done\nrm -f '{lock}.stand-in'\ntouch '{spawned}'\n{after}\n",
                root = t.home.root().display(),
                run = run.strip_prefix(t.home.root()).unwrap().display(),
                lock = t.home.start_lock().display(),
                spawned = spawned.display(),
            ),
        )
        .unwrap();
        let shim = serde_json::json!({"node": "/bin/sh", "chLocal": script, "env": {"PATH": "/usr/bin:/bin", "HOME": t.home.root()}});
        private(&t.home.shim_json(), shim.to_string().as_bytes());
        spawned
    }
    /// The attach's clock in a test (crate::clock): real time, but held still from each `hold_until` until its mark
    /// exists, so a machine slow to run a stand-in's step never runs a deadline out meanwhile. The moment a mark is
    /// first seen, by any thread that reads the clock, is the one moment both sides count from. A mark that never
    /// appears lets the clock go a minute after its hold: the test then fails, never hangs.
    #[derive(Clone)]
    struct TestClock(std::sync::Arc<std::sync::Mutex<Held>>);
    struct Held {
        // (when the clock was made: it reads this, plus the real time since, less the time held)
        base: Instant,
        // (the real time the clock has been held, in all)
        skipped: Duration,
        // (since when, real, and until what: the hold in force)
        hold: Option<(Instant, std::sync::Arc<dyn Fn() -> bool + Send + Sync>)>,
    }
    impl Held {
        /// Ends a hold whose mark is there (or whose minute is up), then reads the clock.
        fn read(&mut self) -> Instant {
            let real = Instant::now();
            if let Some((since, there)) = self.hold.clone() {
                let ends =
                    if there() { Some(real) } else { Some(since + Duration::from_secs(60)).filter(|e| real >= *e) };
                if let Some(e) = ends {
                    self.skipped += e.saturating_duration_since(since);
                    self.hold = None;
                }
            }
            let upto = self.hold.as_ref().map_or(real, |(since, _)| *since);
            self.base + upto.saturating_duration_since(self.base).saturating_sub(self.skipped)
        }
    }
    impl TestClock {
        fn new() -> Self {
            let held = Held { base: Instant::now(), skipped: Duration::ZERO, hold: None };
            TestClock(std::sync::Arc::new(std::sync::Mutex::new(held)))
        }
        fn now(&self) -> Instant {
            self.0.lock().unwrap().read()
        }
        /// Holds the clock still from now until `mark` exists.
        fn hold_until(&self, mark: PathBuf) {
            self.hold_until_that(move || mark.exists());
        }
        /// Holds the clock still from now until `there()`.
        fn hold_until_that(&self, there: impl Fn() -> bool + Send + Sync + 'static) {
            let mut h = self.0.lock().unwrap();
            let _ = h.read();
            assert!(h.hold.is_none(), "one hold at a time");
            h.hold = Some((Instant::now(), std::sync::Arc::new(there)));
        }
    }
    /// A clock held still until `mark` exists (a stand-in writes `spawned` right after it takes the lock), then run:
    /// a machine slow to run the stand-in at all never runs the deadlines out before the stand-in is there. Set for
    /// this thread (crate::clock) until the guard drops. -> (the guard, the clock, to read on any thread)
    fn clock_from(mark: PathBuf) -> (impl Drop, TestClock) {
        let clock = TestClock::new();
        clock.hold_until(mark);
        (installed(clock.clone()), clock)
    }
    /// `clock` set as this thread's (crate::clock) until the guard drops.
    fn installed(clock: TestClock) -> impl Drop {
        crate::clock::TEST.with(|c| *c.borrow_mut() = Some(Box::new(move || clock.now())));
        struct Unset;
        impl Drop for Unset {
            fn drop(&mut self) {
                crate::clock::TEST.with(|c| *c.borrow_mut() = None);
            }
        }
        Unset
    }
    /// The shell that waits until `path` exists, while the test's home does, for a minute at most.
    fn wait_for(t: &TestHome, path: &Path) -> String {
        format!(
            "n=0; while [ ! -e '{p}' ] && [ -d '{root}' ] && [ $n -lt 1200 ]; do sleep 0.05; n=$((n+1)); done",
            p = path.display(),
            root = t.home.root().display()
        )
    }
    /// The shell of a stand-in that lives on (holding start.lock, if it took it) as long as the test's home: no sleep
    /// for a slow machine to outrun.
    fn lives(t: &TestHome) -> String {
        wait_for(t, &t.home.root().join("never"))
    }
    /// The shell of a stand-in's step: it waits for the test's word (go_at), runs `step`, then marks it done.
    fn on_go(t: &TestHome, step: &str) -> String {
        format!("{}\n{step}\ntouch '{}'", wait_for(t, &t.home.root().join("go")), t.home.root().join("done").display())
    }
    /// Lets the stand-in's step (on_go) run once the attach's clock reaches `at`, the clock held from then until the
    /// step is done: the step happens at `at` on that clock, however long the machine takes to run it.
    fn go_at(t: &TestHome, clock: &TestClock, at: Instant) -> thread::JoinHandle<()> {
        let (clock, go, done) = (clock.clone(), t.home.root().join("go"), t.home.root().join("done"));
        thread::spawn(move || {
            let until = Instant::now() + Duration::from_secs(120);
            while clock.now() < at && Instant::now() < until {
                thread::sleep(Duration::from_millis(20));
            }
            clock.hold_until(done);
            fs::write(&go, b"").unwrap();
        })
    }
    /// The plain deadline of a test that needs the extension to start, on the attach's clock (clock_from: held still
    /// until the stand-in has taken the lock, so a slow spawn never runs it out first).
    const PLAIN: Duration = Duration::from_secs(3);
    /// The stand-in's own mark, given time to appear: on a loaded machine it
    /// can run after the attach under test has given up.
    fn appears(path: &Path) -> bool {
        let until = Instant::now() + Duration::from_secs(10);
        while !path.exists() && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(20));
        }
        path.exists()
    }
    fn stand_in_daemon(t: &TestHome) -> std::path::PathBuf {
        stand_in(t, "$$", &lives(t))
    }

    /// A daemon that lost the race (the first shim released start.lock before
    /// its own daemon had booted, and this shim spawned a second): the lock
    /// is the other's, so this shim keeps its deadline.
    #[test]
    fn a_first_attach_whose_daemon_does_not_hold_the_lock_keeps_its_deadline() {
        let t = home();
        let spawned = stand_in(&t, "1", &lives(&t));
        // (deadlines from the stand-in's lock, on the attach's clock: the lock is there to be judged before the plain one)
        let (_clock, clock) = clock_from(spawned.clone());
        let at = clock.now();
        let r =
            attach_first(&t.home, None, at + Duration::from_millis(500), at + Duration::from_millis(3000), COLD_BUDGET);
        let took = clock.now().saturating_duration_since(at);
        assert!(matches!(r, Err(AttachError::GaveUp(_))), "{:?}", r.as_ref().err());
        assert!(took < Duration::from_millis(2500), "the plain deadline: {took:?}");
        assert!(appears(&spawned), "it did spawn one");
        assert!(r.err().unwrap().to_string().starts_with(&format!("no answer within {} s", BUDGET.as_secs())));
    }

    /// A holder with this child's pid in another PID namespace is not this
    /// child: pids aren't comparable across hosts.
    #[test]
    fn a_holder_with_the_same_pid_on_another_host_is_not_this_shims_daemon() {
        let t = home();
        let spawned = stand_in_on(&t, "$$", "another-host#pid:[1]", &lives(&t));
        let (_clock, clock) = clock_from(spawned.clone());
        let at = clock.now();
        let r =
            attach_first(&t.home, None, at + Duration::from_millis(500), at + Duration::from_millis(3000), COLD_BUDGET);
        let took = clock.now().saturating_duration_since(at);
        assert!(matches!(r, Err(AttachError::GaveUp(_))), "{:?}", r.as_ref().err());
        assert!(took < Duration::from_millis(2500), "the plain deadline: {took:?}");
        assert!(appears(&spawned));
    }

    /// Another shim's first start hangs: its daemon writes failed.json and
    /// holds start.lock while it stops the runtime. A shim waiting on the lock
    /// meanwhile falls back as soon as the file is there.
    #[test]
    fn a_shim_waiting_on_the_lock_falls_back_once_failed_json_is_written() {
        let t = home();
        let spawned = stand_in_daemon(&t);
        fs::create_dir_all(t.home.run_dir()).unwrap();
        fs::set_permissions(t.home.run_dir(), fs::Permissions::from_mode(0o700)).unwrap();
        let held = crate::lock::acquire(&t.home.start_lock(), Instant::now() + Duration::from_secs(2)).unwrap();
        let file = t.home.run_dir().join("failed.json");
        let body = serde_json::json!({"v": 1, "at": crate::failed::now_ms() as i64, "exit": null, "signal": null, "reason": "never-listened"});
        let write = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(500));
            private(&file, body.to_string().as_bytes());
        });
        let now = Instant::now();
        let r = attach_first(&t.home, None, now + Duration::from_secs(10), now + Duration::from_secs(12), COLD_BUDGET);
        write.join().unwrap();
        assert!(
            matches!(r, Err(AttachError::SharedFailed(crate::failed::Reason::NeverListened))),
            "{:?}",
            r.as_ref().err()
        );
        assert!(now.elapsed() < Duration::from_secs(4), "{:?}", now.elapsed());
        assert!(!spawned.exists(), "it started nothing");
        drop(held);
    }

    /// Written after the last look at the lock, before the deadline: read once
    /// more at the end, for the shim that waited as for the one that started
    /// the daemon; not where a daemon is there.
    #[test]
    fn at_its_deadline_a_shim_reads_failed_json_once_more_unless_a_daemon_is_there() {
        let t = home();
        for own in [false, true] {
            assert_eq!(failed_at_the_end(&t.home, own), None, "no file yet");
        }
        let body = serde_json::json!({"v": 1, "at": crate::failed::now_ms() as i64, "exit": null, "signal": null, "reason": "never-listened"});
        private(&t.home.run_dir().join("failed.json"), body.to_string().as_bytes());
        for own in [false, true] {
            assert_eq!(failed_at_the_end(&t.home, own), Some(crate::failed::Reason::NeverListened), "own: {own}");
        }
        // a live daemon (this process's pid): a file left beside it says nothing
        let d = serde_json::json!({"pid": std::process::id(), "socket": "/x", "runtimeVersion": "0", "daemonVersion": "0", "started": "0"});
        private(&t.home.daemon_json(), d.to_string().as_bytes());
        assert_eq!(failed_at_the_end(&t.home, false), None);
        assert_eq!(failed_at_the_end(&t.home, true), Some(crate::failed::Reason::NeverListened));
    }

    /// A daemon spawned late (this shim first waited on start.lock) may wait
    /// its whole cold bound from then, past the shim's: no extension.
    #[test]
    fn a_first_attach_that_spawned_late_keeps_its_deadline() {
        let t = home();
        let spawned = stand_in_daemon(&t);
        fs::create_dir_all(t.home.run_dir()).unwrap();
        fs::set_permissions(t.home.run_dir(), fs::Permissions::from_mode(0o700)).unwrap();
        let held = crate::lock::acquire(&t.home.start_lock(), Instant::now() + Duration::from_secs(2)).unwrap();
        // (the attach's clock runs past the spawn window, then holds still from the release until the stand-in has
        // the lock: it spawns late, and holds the lock well before the plain deadline, however slow the machine)
        let clock = TestClock::new();
        let _clock = installed(clock.clone());
        let at = clock.now();
        let (theirs, mark) = (clock.clone(), spawned.clone());
        let release = std::thread::spawn(move || {
            while theirs.now() < at + SPAWN_WINDOW + Duration::from_millis(300) {
                std::thread::sleep(Duration::from_millis(20));
            }
            theirs.hold_until(mark);
            drop(held);
        });
        let r = attach_first(
            &t.home,
            None,
            at + Duration::from_millis(2600),
            at + Duration::from_millis(6000),
            COLD_BUDGET,
        );
        let took = clock.now().saturating_duration_since(at);
        release.join().unwrap();
        assert!(matches!(r, Err(AttachError::GaveUp(_))), "{:?}", r.as_ref().err());
        assert!(appears(&spawned), "it spawned once the lock was free");
        assert!(took < Duration::from_millis(4500), "the plain deadline: {took:?}");
    }

    /// The longer budget ends with the start it was for: once the daemon has
    /// released start.lock, one bounded last attach, never on to the cold
    /// deadline.
    #[test]
    fn the_extension_ends_when_the_daemon_releases_the_lock() {
        let t = home();
        let lock = t.home.start_lock();
        let after = format!("{}\n{}", on_go(&t, &format!("rm -f '{}'", lock.display())), lives(&t));
        let spawned = stand_in(&t, "$$", &after);
        // (on the attach's clock: the lock taken at its start, released 3.2 s on)
        let (_clock, clock) = clock_from(spawned.clone());
        let at = clock.now();
        let release = go_at(&t, &clock, at + PLAIN + Duration::from_millis(200));
        let r = attach_first(&t.home, None, at + PLAIN, at + Duration::from_secs(14), COLD_BUDGET);
        let waited = clock.now().saturating_duration_since(at);
        release.join().unwrap();
        assert!(matches!(r, Err(AttachError::GaveUp(_))), "{:?}", r.as_ref().err());
        assert!(waited >= PLAIN + RELEASE_GRACE, "it saw the lock held, then released: {waited:?}");
        assert!(waited < Duration::from_secs(12), "not to the cold deadline: {waited:?}");
        assert!(appears(&spawned));
        // the line says the time it waited, not the budget it no longer had
        let text = r.err().unwrap().to_string();
        let said: u64 = text
            .strip_prefix("no answer within ")
            .and_then(|rest| rest.split(' ').next())
            .and_then(|n| n.parse().ok())
            .unwrap_or_else(|| panic!("{text}"));
        assert!(said < COLD_BUDGET.as_secs() && said <= waited.as_secs() + 1, "{text} after {waited:?}");
    }

    /// A daemon that gave up and ended past the plain deadline: its failed.json
    /// is read before giving up, so the session falls back.
    #[test]
    fn a_daemon_that_gave_up_past_the_plain_deadline_is_seen() {
        let t = home();
        let after = gave_up(&t);
        let spawned = stand_in(&t, "$$", &after);
        let _ = gave_up_past_the_plain_deadline_is_seen(&t, spawned);
    }
    /// The stand-in's give-up: failed.json written at the test's word (go_at), then its exit.
    fn gave_up(t: &TestHome) -> String {
        let failed = t.home.run_dir().join("failed.json");
        let write = format!(
            "printf '{{\"v\":1,\"at\":%s000,\"exit\":null,\"signal\":null,\"reason\":\"never-listened\"}}' \"$(date +%s)\" > '{}'",
            failed.display()
        );
        format!("{}\nexit 1", on_go(t, &write))
    }
    /// The stand-in's lock, then the plain deadline and 400 ms more, on the attach's clock (held still until the lock,
    /// and while the stand-in writes failed.json): the give-up comes past the plain deadline, the extension in force.
    /// -> the real time the attach took
    fn gave_up_past_the_plain_deadline_is_seen(t: &TestHome, spawned: PathBuf) -> Duration {
        let (_clock, clock) = clock_from(spawned);
        let at = clock.now();
        let give_up = go_at(t, &clock, at + PLAIN + Duration::from_millis(400));
        let real = Instant::now();
        let r = attach_first(&t.home, None, at + PLAIN, at + Duration::from_secs(10), COLD_BUDGET);
        let took = clock.now().saturating_duration_since(at);
        give_up.join().unwrap();
        assert!(matches!(r, Err(AttachError::SharedFailed(_))), "{:?}", r.as_ref().err());
        assert!(took >= PLAIN + Duration::from_millis(400), "past the plain deadline, on the attach's clock: {took:?}");
        real.elapsed()
    }
    /// The same on a machine that takes the lock only after the plain deadline has passed in REAL time (4 s, as the
    /// emulated aarch64-linux-musl leg did): the session falls back there too.
    #[test]
    fn a_daemon_that_gave_up_past_the_plain_deadline_is_seen_on_a_slow_machine() {
        let t = home();
        let after = gave_up(&t);
        let spawned = stand_in_after(&t, "$$", &crate::lock::this_host(), "sleep 4", &after);
        let real = gave_up_past_the_plain_deadline_is_seen(&t, spawned);
        assert!(
            real > Duration::from_secs(4) + PLAIN,
            "the lock was taken past the plain deadline in real time: {real:?}"
        );
    }

    /// A daemon that held the lock and ended (with no failed.json) ends the
    /// extension: the shim doesn't poll a dead process to the cold deadline.
    #[test]
    fn a_first_attach_whose_daemon_ended_goes_back_to_its_deadline() {
        let t = home();
        let after = format!("{}\nexit 2", wait_for(&t, &t.home.root().join("go")));
        let spawned = stand_in(&t, "$$", &after);
        // (on the attach's clock: the lock held from its start; past the plain deadline the daemon is told to end, and
        // the clock holds still until it has ended (reaped: its pid gone), so the extension was in force until then)
        let (_clock, clock) = clock_from(spawned.clone());
        let at = clock.now();
        let (theirs, lock, go) = (clock.clone(), t.home.start_lock(), t.home.root().join("go"));
        let ends = thread::spawn(move || {
            while theirs.now() < at + PLAIN + Duration::from_millis(400) {
                thread::sleep(Duration::from_millis(20));
            }
            let holder: Value = serde_json::from_slice(&fs::read(&lock).unwrap()).unwrap();
            let pid = holder["pid"].as_i64().unwrap();
            theirs.hold_until_that(move || !crate::lock::alive(pid));
            fs::write(&go, b"").unwrap();
        });
        let r = attach_first(&t.home, None, at + PLAIN, at + Duration::from_secs(12), COLD_BUDGET);
        let took = clock.now().saturating_duration_since(at);
        ends.join().unwrap();
        assert!(matches!(r, Err(AttachError::GaveUp(_))), "{:?}", r.as_ref().err());
        assert!(
            took >= PLAIN + Duration::from_millis(400),
            "it waited for the daemon past the plain deadline, to its end: {took:?}"
        );
        assert!(
            took < PLAIN + Duration::from_millis(400) + RELEASE_GRACE,
            "soon after its end, not to the cold deadline: {took:?}"
        );
        assert!(appears(&spawned));
    }

    #[test]
    fn the_first_attach_of_a_shim_that_started_the_daemon_waits_to_the_cold_deadline() {
        let t = home();
        let spawned = stand_in(&t, "$$", &lives(&t));
        let (_clock, clock) = clock_from(spawned.clone());
        let at = clock.now();
        let r = attach_first(&t.home, None, at + PLAIN, at + PLAIN + Duration::from_secs(1), COLD_BUDGET);
        let took = clock.now().saturating_duration_since(at);
        assert!(matches!(r, Err(AttachError::GaveUp(_))), "{:?}", r.as_ref().err());
        assert!(took >= PLAIN + Duration::from_millis(900), "it waited past the plain deadline: {took:?}");
        assert!(appears(&spawned), "it started the daemon");
        assert!(r.err().unwrap().to_string().starts_with(&format!("no answer within {} s", COLD_BUDGET.as_secs())));
    }

    /// The point of it: a daemon that comes up after the plain deadline, and
    /// before the cold one, is attached to.
    #[test]
    fn a_daemon_that_listens_after_the_plain_deadline_is_attached_to() {
        let t = home();
        // (the stand-in holds start.lock as the daemon this shim started for as long as the test runs: a loaded
        // machine's slow spawn, or a slow write of the runtime's files, never runs past either; the test's only timing
        // claim is "after the plain deadline", which a slower machine makes truer, never false)
        let spawned = stand_in(&t, "$$", &lives(&t));
        let _ = late_daemon_is_attached_to(&t, spawned);
    }
    /// The stand-in's mark, then the plain deadline and 400 ms more, both counted on the attach's own clock (held still
    /// until the mark: deterministic however slow the machine), then a daemon: the first attach is waiting for it
    /// still. -> the real time the attach took
    fn late_daemon_is_attached_to(t: &TestHome, spawned: std::path::PathBuf) -> Duration {
        let (_clock, clock) = clock_from(spawned);
        let key = [7u8; 32];
        let root = t.home.clone();
        let at = clock.now();
        let theirs = clock.clone();
        let late = std::thread::spawn(move || {
            let until = Instant::now() + Duration::from_secs(120);
            while theirs.now() < at + PLAIN + Duration::from_millis(400) && Instant::now() < until {
                std::thread::sleep(Duration::from_millis(20));
            }
            write_secret(&root, &key);
            write_daemon_json(&root);
            fake_runtime(&root, key, vec![Reply::Welcome])
        });
        let real = Instant::now();
        let r = attach_first(&t.home, None, at + PLAIN, at + Duration::from_secs(30), COLD_BUDGET);
        let _rx = late.join().unwrap();
        assert!(r.is_ok(), "{:?}", r.as_ref().err());
        let took = clock.now().saturating_duration_since(at);
        assert!(took > PLAIN, "past the plain deadline, on the attach's clock: {took:?}");
        real.elapsed()
    }

    /// The test clock's own pin: a stand-in that takes the lock only after the plain deadline has passed in REAL time
    /// (4 s, as the emulated aarch64-linux-musl leg's slow start did) leaves the attach's deadlines untouched on its
    /// clock, so the late daemon is attached to there too. The attach's logic is the other test's; this one shows that
    /// a slow machine no longer decides it.
    #[test]
    fn a_daemon_that_listens_after_the_plain_deadline_is_attached_to_on_a_slow_machine() {
        let t = home();
        let spawned = stand_in_after(&t, "$$", &crate::lock::this_host(), "sleep 4", &lives(&t));
        let real = late_daemon_is_attached_to(&t, spawned);
        assert!(
            real > Duration::from_secs(4) + PLAIN,
            "the lock was taken past the plain deadline in real time: {real:?}"
        );
    }

    #[test]
    fn a_first_attach_that_found_a_daemon_running_keeps_its_deadline() {
        let replies = (0..60).map(|_| Reply::Refuse("BUSY")).collect();
        let (t, _rx) = ready(replies);
        let now = Instant::now();
        let r = attach_first(
            &t.home,
            None,
            now + Duration::from_millis(400),
            now + Duration::from_millis(3000),
            COLD_BUDGET,
        );
        assert!(matches!(r, Err(AttachError::GaveUp(_))), "{:?}", r.as_ref().err());
        assert!(now.elapsed() < Duration::from_millis(2500), "the plain deadline: {:?}", now.elapsed());
        assert!(r.err().unwrap().to_string().starts_with(&format!("no answer within {} s", BUDGET.as_secs())));
    }

    #[test]
    fn a_second_session_during_the_same_cold_start_keeps_its_deadline() {
        let t = home();
        let spawned = stand_in_daemon(&t);
        fs::create_dir_all(t.home.run_dir()).unwrap();
        fs::set_permissions(t.home.run_dir(), fs::Permissions::from_mode(0o700)).unwrap();
        // (the first session's daemon holds start.lock while it starts)
        let held = crate::lock::acquire(&t.home.start_lock(), Instant::now() + Duration::from_secs(2)).unwrap();
        let now = Instant::now();
        let r = attach_first(
            &t.home,
            None,
            now + Duration::from_millis(400),
            now + Duration::from_millis(3000),
            COLD_BUDGET,
        );
        drop(held);
        assert!(matches!(r, Err(AttachError::GaveUp(_))), "{:?}", r.as_ref().err());
        assert!(now.elapsed() < Duration::from_millis(2500), "the plain deadline: {:?}", now.elapsed());
        assert!(!spawned.exists(), "it started nothing");
    }

    /// starting.json, as a daemon whose start is making progress writes it: its pid, until `in_ms` from now
    fn write_starting(t: &TestHome, pid: i64, in_ms: i64) {
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as i64;
        let body = serde_json::json!({"v": 1, "pid": pid, "at": now, "until": now + in_ms});
        private(&t.home.run_dir().join(crate::starting::NAME), body.to_string().as_bytes());
    }
    fn starting_home() -> (TestHome, std::path::PathBuf, crate::lock::Held) {
        let t = home();
        let spawned = stand_in_daemon(&t);
        fs::create_dir_all(t.home.run_dir()).unwrap();
        fs::set_permissions(t.home.run_dir(), fs::Permissions::from_mode(0o700)).unwrap();
        // (the starting daemon holds start.lock)
        let held = crate::lock::acquire(&t.home.start_lock(), Instant::now() + Duration::from_secs(2)).unwrap();
        (t, spawned, held)
    }

    /// The start-timeout fix's (a): a session waits for a start still making progress (a fresh
    /// starting.json) past its own deadline, rather than give up on it, never past the file's `until`; then it says so
    /// in business's words and is tried again -- never a runtime of its own
    #[test]
    fn a_start_still_making_progress_is_waited_for_then_said_so() {
        let (t, spawned, held) = starting_home();
        write_starting(&t, std::process::id() as i64, 1500);
        let now = Instant::now();
        let r = attach_first(
            &t.home,
            None,
            now + Duration::from_millis(400),
            now + Duration::from_millis(3000),
            COLD_BUDGET,
        );
        drop(held);
        assert!(matches!(r, Err(AttachError::StillStarting)), "{:?}", r.as_ref().err());
        let took = now.elapsed();
        assert!(
            took >= Duration::from_millis(1200) && took < Duration::from_millis(1500 + 2000 + 1300),
            "the file's until, and SETTLE: {took:?}"
        );
        assert!(!spawned.exists(), "it started nothing");
        assert_eq!(r.err().unwrap().to_string(), STILL_STARTING);
    }

    /// The daemon's wait ends without a listener: starting.json goes at its `until`, and failed.json follows a moment
    /// later (its grace to end). A session whose wait ends in that gap falls back to its own runtime, never "still
    /// starting"
    #[test]
    fn a_start_that_gives_up_after_its_wait_is_fallen_back_from() {
        let (t, spawned, held) = starting_home();
        write_starting(&t, std::process::id() as i64, 1200);
        let starting = t.home.run_dir().join(crate::starting::NAME);
        let file = t.home.run_dir().join("failed.json");
        let gave_up = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(1200));
            fs::remove_file(&starting).unwrap();
            std::thread::sleep(Duration::from_millis(600));
            let body = serde_json::json!({"v": 1, "at": crate::failed::now_ms() as i64, "exit": null, "signal": null, "reason": "never-listened"});
            private(&file, body.to_string().as_bytes());
            held
        });
        let now = Instant::now();
        let r = attach_first(
            &t.home,
            None,
            now + Duration::from_millis(400),
            now + Duration::from_millis(3000),
            COLD_BUDGET,
        );
        drop(gave_up.join().unwrap());
        assert!(
            matches!(r, Err(AttachError::SharedFailed(crate::failed::Reason::NeverListened))),
            "{:?}",
            r.as_ref().err()
        );
        assert!(!spawned.exists(), "it started nothing");
    }

    /// The starting wait inside the client's own connect limit: its MCP_TIMEOUT less the margin, never past the
    /// ceiling; with none, or one that is not a positive whole number of milliseconds, the cold budget (inside the
    /// default 30 s). A shorter one shortens it too.
    #[test]
    fn the_starting_wait_is_capped_by_the_clients_mcp_timeout() {
        use std::ffi::OsStr;
        let cap = |v: Option<&str>| starting_cap(v.map(OsStr::new));
        assert_eq!(cap(None), COLD_BUDGET);
        assert_eq!(cap(Some("90000")), crate::starting::CEILING, "never past the ceiling");
        assert_eq!(cap(Some("45000")), Duration::from_secs(43));
        assert_eq!(cap(Some("10000")), Duration::from_secs(8), "a shorter limit shortens it");
        assert_eq!(cap(Some("1500")), Duration::ZERO);
        for bad in ["", "0", "-5", "abc", "1e5", " 9000", "9000 ", "90000ms", "+9000", "99999999999999999999"] {
            assert_eq!(cap(Some(bad)), COLD_BUDGET, "{bad:?}");
        }
        // (the client's default 30 s: answered inside it)
        assert!(COLD_BUDGET + Duration::from_millis(500) < Duration::from_secs(30));
    }

    /// A start still making progress past the cap: the session is answered "still starting" at the cap, never at the
    /// file's later `until` -- the client would have given up by then
    #[test]
    fn a_start_still_making_progress_is_waited_for_only_up_to_the_cap() {
        let (t, spawned, held) = starting_home();
        write_starting(&t, std::process::id() as i64, 6000);
        let now = Instant::now();
        let r = attach_first(
            &t.home,
            None,
            now + Duration::from_millis(400),
            now + Duration::from_millis(3000),
            Duration::from_millis(1500),
        );
        drop(held);
        let took = now.elapsed();
        assert!(matches!(r, Err(AttachError::StillStarting)), "{:?}", r.as_ref().err());
        assert!(
            took >= Duration::from_millis(1400) && took < Duration::from_millis(3500),
            "the cap, not the file's until: {took:?}"
        );
        assert!(!spawned.exists(), "it started nothing");
    }

    /// The settle after a wait that ends early fits inside the cap too: starting.json gone at 1.0 s and the cap at
    /// 1.5 s -- answered at the cap, before a failed.json that would come at 3 s
    #[test]
    fn the_settle_after_a_wait_fits_inside_the_cap() {
        let (t, _spawned, held) = starting_home();
        write_starting(&t, std::process::id() as i64, 1000);
        let starting = t.home.run_dir().join(crate::starting::NAME);
        let gone = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(1000));
            fs::remove_file(&starting).unwrap();
        });
        let now = Instant::now();
        let r = attach_first(
            &t.home,
            None,
            now + Duration::from_millis(400),
            now + Duration::from_millis(3000),
            Duration::from_millis(1500),
        );
        gone.join().unwrap();
        drop(held);
        let took = now.elapsed();
        assert!(matches!(r, Err(AttachError::StillStarting)), "{:?}", r.as_ref().err());
        assert!(took < Duration::from_millis(2900), "inside the cap: {took:?}");
    }

    /// A fresh starting.json met at the deadline with the cap already reached: "still starting", never the plain
    /// "no answer"
    #[test]
    fn a_start_met_at_the_cap_is_said_as_still_starting() {
        let (t, _spawned, held) = starting_home();
        write_starting(&t, std::process::id() as i64, 6000);
        let now = Instant::now();
        let r = attach_first(
            &t.home,
            None,
            now + Duration::from_millis(400),
            now + Duration::from_millis(3000),
            Duration::from_millis(300),
        );
        drop(held);
        assert!(matches!(r, Err(AttachError::StillStarting)), "{:?}", r.as_ref().err());
        assert!(now.elapsed() < Duration::from_millis(2500), "{:?}", now.elapsed());
    }

    #[test]
    fn a_start_still_making_progress_that_comes_up_is_attached_to() {
        let (t, _spawned, held) = starting_home();
        write_starting(&t, std::process::id() as i64, 3000);
        let key = [7u8; 32];
        let root = t.home.clone();
        let late = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(1000));
            write_secret(&root, &key);
            write_daemon_json(&root);
            // (the waiting session's lock wait ends with a running-check -- a PROVE, then a close -- before its attach)
            let rx = fake_runtime(&root, key, vec![Reply::Probe, Reply::Welcome]);
            drop(held);
            rx
        });
        let now = Instant::now();
        let r = attach_first(
            &t.home,
            None,
            now + Duration::from_millis(400),
            now + Duration::from_millis(3000),
            COLD_BUDGET,
        );
        let _rx = late.join().unwrap();
        assert!(r.is_ok(), "{:?}", r.as_ref().err());
        assert!(now.elapsed() > Duration::from_millis(400), "past its own deadline: {:?}", now.elapsed());
    }

    #[test]
    fn a_starting_json_whose_daemon_is_gone_is_no_reason_to_wait() {
        let (t, _spawned, held) = starting_home();
        let mut gone = std::process::Command::new("true").spawn().unwrap();
        let pid = gone.id() as i64;
        gone.wait().unwrap();
        write_starting(&t, pid, 3000);
        let now = Instant::now();
        let r = attach_first(
            &t.home,
            None,
            now + Duration::from_millis(400),
            now + Duration::from_millis(3000),
            COLD_BUDGET,
        );
        drop(held);
        assert!(matches!(r, Err(AttachError::GaveUp(_))), "{:?}", r.as_ref().err());
        assert!(now.elapsed() < Duration::from_millis(2500), "the plain deadline: {:?}", now.elapsed());
    }

    #[test]
    fn a_re_attach_that_happens_to_start_a_daemon_keeps_its_deadline() {
        let t = home();
        let spawned = stand_in_daemon(&t);
        let (_clock, clock) = clock_from(spawned.clone());
        let at = clock.now();
        let r = attach_within(&t.home, None, at + Duration::from_millis(500), COLD_BUDGET);
        let took = clock.now().saturating_duration_since(at);
        assert!(matches!(r, Err(AttachError::GaveUp(_))), "{:?}", r.as_ref().err());
        assert!(took < Duration::from_millis(1400), "its own deadline: {took:?}");
        assert!(appears(&spawned), "it did start one");
        assert!(r.err().unwrap().to_string().starts_with(&format!("no answer within {} s", BUDGET.as_secs())));
    }

    #[test]
    fn the_cold_budget_fits_under_the_clients_thirty_seconds() {
        assert_eq!((BUDGET.as_secs(), COLD_BUDGET.as_secs()), (20, 28));
    }

    #[test]
    fn the_daemon_is_started_with_a_cleared_env_in_the_home_in_its_own_process_group() {
        let t = home();
        let out = t.home.root().join("daemon-saw");
        let script = t.home.root().join("fake-ch-local.sh");
        // (written aside, then moved into place: the redirect creates the file empty and env writes it a line at a
        // time, so a read could miss a name written after PATH)
        fs::write(&script, format!("{{ echo \"args:$*\"; echo \"cwd:$(pwd -P)\"; echo \"pid:$$ pgid:$(ps -o pgid= -p $$ | tr -d ' ')\"; /usr/bin/env; }} > '{0}.part' && mv '{0}.part' '{0}'\n", out.display())).unwrap();
        let shim = serde_json::json!({"node": "/bin/sh", "chLocal": script, "env": {"PATH": "/usr/bin:/bin", "HOME": t.home.root()}});
        private(&t.home.shim_json(), shim.to_string().as_bytes());
        // no daemon.json: the attach starts the daemon, then gives up (the
        // stand-in never listens)
        assert!(matches!(
            attach_within(&t.home, None, Instant::now() + Duration::from_millis(1500), COLD_BUDGET),
            Err(AttachError::GaveUp(_))
        ));
        for _ in 0..50 {
            if out.exists() {
                break;
            }
            thread::sleep(Duration::from_millis(50));
        }
        let saw = fs::read_to_string(&out).unwrap_or_else(|e| {
            panic!("{}: {e} (its .part there: {})", out.display(), out.with_extension("part").exists())
        });
        assert!(saw.contains(&format!("args:daemon --home {}\n", t.home.root().display())), "{saw}");
        assert!(saw.contains(&format!("cwd:{}\n", fs::canonicalize(t.home.root()).unwrap().display())), "{saw}");
        let ids: Vec<&str> = saw.lines().find(|l| l.starts_with("pid:")).unwrap().split(' ').collect();
        assert_eq!(
            ids[0].trim_start_matches("pid:"),
            ids[1].trim_start_matches("pgid:"),
            "its own process group: {saw}"
        );
        for line in saw.lines().filter(|l| l.contains('=') && !l.starts_with("args:") && !l.starts_with("cwd:")) {
            let name = line.split('=').next().unwrap();
            assert!(
                ["PATH", "HOME", "PWD", "OLDPWD", "SHLVL", "_"].contains(&name),
                "the daemon was given {name}: {saw}"
            );
        }
    }

    fn script_home(t: &TestHome, runs: &Path) {
        // a stand-in ch-local whose `daemon` only counts its starts
        let script = t.home.root().join("count-starts.sh");
        fs::write(&script, format!("echo started >> '{}'\n", runs.display())).unwrap();
        let shim = serde_json::json!({"node": "/bin/sh", "chLocal": script, "env": {"PATH": "/usr/bin:/bin"}});
        private(&t.home.shim_json(), shim.to_string().as_bytes());
    }

    #[test]
    fn a_runtime_that_accepts_and_never_answers_is_given_up_on_by_the_deadline() {
        let t = home();
        write_secret(&t.home, &[7u8; 32]);
        write_daemon_json(&t.home);
        let listener = UnixListener::bind(socket_of(&t.home)).unwrap();
        thread::spawn(move || {
            let held: Vec<_> = listener.incoming().take(20).collect();
            thread::sleep(Duration::from_secs(30));
            drop(held);
        });
        let started = Instant::now();
        assert!(matches!(
            attach_within(&t.home, None, Instant::now() + Duration::from_secs(2), COLD_BUDGET),
            Err(AttachError::GaveUp(_))
        ));
        assert!(started.elapsed() < Duration::from_millis(2600), "took {:?}", started.elapsed());
    }

    #[test]
    fn a_daemon_json_whose_pid_lives_but_whose_socket_is_gone_starts_a_daemon_once() {
        let t = home();
        write_secret(&t.home, &[7u8; 32]);
        // our own pid, alive: a crashed daemon's file with its pid reused
        write_daemon_json(&t.home);
        let runs = t.home.root().join("starts");
        script_home(&t, &runs);
        assert!(matches!(
            attach_within(&t.home, None, Instant::now() + Duration::from_millis(1500), COLD_BUDGET),
            Err(AttachError::GaveUp(_))
        ));
        thread::sleep(Duration::from_millis(200));
        assert_eq!(fs::read_to_string(&runs).unwrap().lines().count(), 1, "started once, then polled");
    }

    #[test]
    fn no_daemon_starts_one_once_however_long_it_takes_to_appear() {
        let t = home();
        let runs = t.home.root().join("starts");
        script_home(&t, &runs);
        assert!(matches!(
            attach_within(&t.home, None, Instant::now() + Duration::from_millis(1500), COLD_BUDGET),
            Err(AttachError::GaveUp(_))
        ));
        thread::sleep(Duration::from_millis(200));
        assert_eq!(fs::read_to_string(&runs).unwrap().lines().count(), 1);
    }

    #[test]
    fn a_runtime_refusing_every_session_as_a_resume_ends_at_the_deadline() {
        let (t, _rx) = ready(vec![Reply::Refuse("RESUME_REFUSED"); 40]);
        let started = Instant::now();
        assert!(matches!(
            attach_within(&t.home, None, Instant::now() + Duration::from_millis(1500), COLD_BUDGET),
            Err(AttachError::GaveUp(_))
        ));
        assert!(started.elapsed() < Duration::from_millis(2100));
    }

    #[test]
    fn a_fifo_where_the_secret_should_be_is_refused_at_once() {
        let (t, _rx) = ready(vec![]);
        fs::remove_file(t.home.secret()).unwrap();
        // mkfifo(1): rustix has no mknodat on every platform this runs on
        let made = std::process::Command::new("mkfifo").arg("-m").arg("600").arg(t.home.secret()).status().unwrap();
        assert!(made.success());
        let started = Instant::now();
        assert!(
            matches!(attach(&t.home, None), Err(AttachError::Stop(w)) if w.to_string().contains("not a regular file"))
        );
        assert!(started.elapsed() < Duration::from_secs(1));
    }

    #[test]
    fn a_missing_file_is_missing_not_refused() {
        let t = home();
        let e = crate::trust::read_private_in(&t.home.run_dir(), "secret", 65).unwrap_err();
        assert_eq!(e.kind, TrustKind::Missing);
    }
}

/// The Windows path, end to end, on CI's Windows legs: a runtime written
/// from the contract in Node (net's pipe server, crypto's HMAC; no unsafe
/// test code), a home made private with icacls, and the attach loop over
/// the named pipe: trust::windows check_dir and the file checks, the strict
/// pipe name, the SQOS open, the handshake.
#[cfg(all(test, windows))]
mod windows_tests {
    use std::ffi::OsString;
    use std::io::{BufRead, BufReader};
    use std::path::Path;
    use std::process::{Command, Stdio};

    use super::*;

    const SERVER: &str = r#"
const net = require('net'), crypto = require('crypto');
const secret = Buffer.from(process.argv[1], 'hex'), name = process.argv[2];
const frame = (k, p) => { const h = Buffer.alloc(5); h[0] = k.charCodeAt(0); h.writeUInt32BE(p.length, 1); return Buffer.concat([h, p]); };
const mac = (label, a, b) => crypto.createHmac('sha256', secret).update(Buffer.concat([Buffer.from(label), Buffer.from([2]), a, b])).digest();
net.createServer((s) => {
  let buf = Buffer.alloc(0), stage = 0, nc, ns;
  s.on('error', () => {});
  s.on('data', (d) => {
    buf = Buffer.concat([buf, d]);
    while (buf.length >= 5 && buf.length >= 5 + buf.readUInt32BE(1)) {
      const kind = String.fromCharCode(buf[0]), len = buf.readUInt32BE(1), p = buf.subarray(5, 5 + len);
      buf = buf.subarray(5 + len);
      if (stage === 0 && kind === 'H') {
        nc = Buffer.from(JSON.parse(p).nc, 'base64'); ns = crypto.randomBytes(32);
        s.write(frame('P', Buffer.from(JSON.stringify({ns: ns.toString('base64'), ms: mac('ch-server', nc, ns).toString('base64')}))));
        stage = 1;
      } else if (stage === 1 && kind === 'A') {
        if (JSON.parse(p).mc !== mac('ch-client', ns, nc).toString('base64')) { s.end(frame('R', Buffer.from('{"code":"BAD_PROOF","message":"m"}'))); return; }
        const welcome = () => s.write(frame('W', Buffer.from(JSON.stringify({session: 's', resumeToken: 'rt_pipe', runtimeVersion: '8.0.0', maxToRuntime: 65536, maxToShim: 65536}))));
        // (a marker file named: the welcome waits until it exists, as a daemon's boot holds an attach; never there: refused)
        const mark = process.argv[3];
        if (mark) {
          const until = Date.now() + 15000;
          const look = () => (require('fs').existsSync(mark) ? welcome() : Date.now() > until ? s.end(frame('R', Buffer.from('{"code":"NO_CHILD","message":"m"}'))) : setTimeout(look, 20));
          look();
        } else welcome();
        stage = 2;
      } else if (stage === 2 && kind === 'C') {
        // the session side: settled after the first client frame
        const op = JSON.parse(p);
        if (op.op === 'client' && op.seq === undefined) s.write(frame('C', Buffer.from('{"op":"settled"}')));
        if (op.op === 'bye') s.end();
      } else if (stage === 2 && kind === 'M') {
        // a request (a seq header) is answered with that seq
        const hn = p.readUInt16BE(0), line = JSON.parse(p.subarray(2 + hn));
        if (hn > 0) {
          const header = p.subarray(0, 2 + hn);
          const body = Buffer.from(JSON.stringify({jsonrpc: '2.0', id: line.id, result: {over: 'the pipe'}}));
          s.write(frame('M', Buffer.concat([header, body])));
        }
      }
    }
  });
}).listen(name, () => console.log('listening'));
"#;

    fn icacls_private(path: &Path, me: &str) {
        let st = Command::new("icacls")
            .arg(path)
            .args(["/inheritance:r", "/grant:r", &format!("*{me}:F"), "*S-1-5-18:F"])
            .status()
            .unwrap();
        assert!(st.success(), "icacls {}", path.display());
    }

    fn hex(b: &[u8]) -> String {
        b.iter().map(|x| format!("{x:02x}")).collect()
    }

    /// A private home whose daemon.json names a pipe a Node server holds.
    fn pipe_home() -> Option<(Home, std::process::Child)> {
        pipe_home_marked(false).map(|(h, c, _)| (h, c))
    }

    /// The same, and with `marked` a marker file in the home that the server waits for before its welcome.
    fn pipe_home_marked(marked: bool) -> Option<(Home, std::process::Child, std::path::PathBuf)> {
        if Command::new("node").arg("-v").output().is_err() {
            assert!(std::env::var("CI").is_err(), "node is needed for this test in CI");
            return None;
        }
        let me = crate::trust::sid_string(&crate::win_ffi::current_user_sid().unwrap());
        let mut b = [0u8; 16];
        getrandom::fill(&mut b).unwrap();
        let root = std::env::temp_dir().join(format!("ch-shim-pipe-{}", hex(&b[..6])));
        let run = root.join("run").join("daemon");
        std::fs::create_dir_all(&run).unwrap();
        icacls_private(&run, &me);
        let secret = [7u8; 32];
        let pipe = format!(r"\\.\pipe\countinghouse-{}", hex(&b));
        let files = [
            ("secret", format!("{}\n", hex(&secret))),
            ("daemon.json", serde_json::json!({"pid": std::process::id(), "socket": pipe, "runtimeVersion": "8.0.0", "daemonVersion": "0.1.0", "started": "x"}).to_string()),
        ];
        for (name, body) in files {
            let p = run.join(name);
            std::fs::write(&p, body).unwrap();
            icacls_private(&p, &me);
        }
        let mark = root.join("child-started");
        let mut args = vec![OsString::from("-e"), SERVER.into(), hex(&secret).into(), pipe.clone().into()];
        if marked {
            args.push(mark.clone().into());
        }
        let mut server = Command::new("node").args(&args).stdout(Stdio::piped()).spawn().unwrap();
        let mut first = String::new();
        BufReader::new(server.stdout.as_mut().unwrap()).read_line(&mut first).unwrap();
        assert_eq!(first.trim(), "listening");
        Some((Home::new(&root).unwrap(), server, mark))
    }

    #[test]
    fn it_attaches_over_a_named_pipe_to_a_runtime_that_proves_the_secret() {
        let Some((home, mut server)) = pipe_home() else { return };
        let a = attach(&home, None);
        let _ = server.kill();
        let a = a.unwrap_or_else(|e| panic!("{e}"));
        assert_eq!(a.welcome.resume_token, "rt_pipe");
        assert!(a.new_session);
    }

    /// The relay over a real named pipe (the native review: a synchronous
    /// pipe handle shared by the reader and main deadlocks on Windows,
    /// where I/O on one file object is serialized). A request must be
    /// answered within 20 s; the test fails at that deadline rather than
    /// hanging the job.
    #[test]
    fn the_relay_answers_a_request_over_a_named_pipe() {
        use std::io::Write;
        use std::sync::{Arc, Mutex};

        #[derive(Clone, Default)]
        struct Sink(Arc<Mutex<Vec<u8>>>);
        impl Write for Sink {
            fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
                self.0.lock().unwrap().extend_from_slice(b);
                Ok(b.len())
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }
        let Some((home, mut server)) = pipe_home() else { return };
        // a shim.json whose conditions child answers at once
        let me = crate::trust::sid_string(&crate::win_ffi::current_user_sid().unwrap());
        let node = String::from_utf8(Command::new("node").args(["-p", "process.execPath"]).output().unwrap().stdout)
            .unwrap()
            .trim()
            .to_string();
        let script = home.root().join("conditions.js");
        std::fs::write(
            &script,
            "console.log(JSON.stringify({status: 'ok', conditions: 'no', repo: null, token: null}))",
        )
        .unwrap();
        let shim = serde_json::json!({"node": node, "chLocal": script, "env": {"SystemRoot": std::env::var("SystemRoot").unwrap()}});
        std::fs::write(home.shim_json(), shim.to_string()).unwrap();
        icacls_private(&home.shim_json(), &me);
        let (reader, mut writer) = std::io::pipe().unwrap();
        let sink = Sink::default();
        let relay = crate::relay::Relay::new(
            crate::relay::Setup {
                home,
                rest: vec![],
                client_env: vec![],
                parent: crate::process::Parent::Pid(std::process::id()),
                timing: Default::default(),
            },
            crate::out::Out::new(Box::new(sink.clone())),
        );
        std::thread::spawn(move || relay.run(reader));
        writer.write_all(b"{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"a\"}\n").unwrap();
        let until = Instant::now() + Duration::from_secs(20);
        let answered = loop {
            let got = String::from_utf8_lossy(&sink.0.lock().unwrap()).into_owned();
            if got.contains("the pipe") || Instant::now() > until {
                break got;
            }
            std::thread::sleep(Duration::from_millis(50));
        };
        let _ = server.kill();
        assert!(
            answered.contains(r#""id":1"#) && answered.contains("the pipe"),
            "no answer over the pipe within 20 s: {answered:?}"
        );
    }

    /// Cold start, overlapped (the cold-start sizing's option A): the conditions child's first run starts with the shim, not
    /// after the attach. The server holds its welcome until the child has written its marker, as a daemon's boot holds an
    /// attach, and refuses the attach if it never does; a child started only after the welcome never answers here.
    #[test]
    fn the_conditions_child_runs_while_the_shim_attaches_over_a_named_pipe() {
        use std::io::Write;
        use std::sync::{Arc, Mutex};

        #[derive(Clone, Default)]
        struct Sink(Arc<Mutex<Vec<u8>>>);
        impl Write for Sink {
            fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
                self.0.lock().unwrap().extend_from_slice(b);
                Ok(b.len())
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }
        let Some((home, mut server, mark)) = pipe_home_marked(true) else { return };
        let me = crate::trust::sid_string(&crate::win_ffi::current_user_sid().unwrap());
        let node = String::from_utf8(Command::new("node").args(["-p", "process.execPath"]).output().unwrap().stdout)
            .unwrap()
            .trim()
            .to_string();
        let script = home.root().join("conditions.js");
        std::fs::write(
            &script,
            format!(
                "require('fs').writeFileSync({}, ''); console.log(JSON.stringify({{status: 'ok', conditions: 'no', repo: null, token: null}}))",
                serde_json::to_string(&mark.to_string_lossy()).unwrap()
            ),
        )
        .unwrap();
        let shim = serde_json::json!({"node": node, "chLocal": script, "env": {"SystemRoot": std::env::var("SystemRoot").unwrap()}});
        std::fs::write(home.shim_json(), shim.to_string()).unwrap();
        icacls_private(&home.shim_json(), &me);
        let (reader, mut writer) = std::io::pipe().unwrap();
        let sink = Sink::default();
        let relay = crate::relay::Relay::new(
            crate::relay::Setup {
                home,
                rest: vec![],
                // (the client's environment, as a real launch gives the shim: the child needs one to start)
                client_env: std::env::vars_os().collect(),
                parent: crate::process::Parent::Pid(std::process::id()),
                timing: Default::default(),
            },
            crate::out::Out::new(Box::new(sink.clone())),
        );
        std::thread::spawn(move || relay.run(reader));
        writer.write_all(b"{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"a\"}\n").unwrap();
        let until = Instant::now() + Duration::from_secs(25);
        let answered = loop {
            let got = String::from_utf8_lossy(&sink.0.lock().unwrap()).into_owned();
            if got.contains("the pipe") || Instant::now() > until {
                break got;
            }
            std::thread::sleep(Duration::from_millis(50));
        };
        let _ = server.kill();
        assert!(mark.exists(), "the conditions child never ran");
        assert!(
            answered.contains(r#""id":1"#) && answered.contains("the pipe"),
            "no answer: the server welcomes only once the child has started: {answered:?}"
        );
    }

    #[test]
    fn a_run_directory_everyone_can_read_stops_the_attach() {
        let Some((home, mut server)) = pipe_home() else { return };
        let st = Command::new("icacls").arg(home.run_dir()).args(["/grant", "*S-1-1-0:R"]).status().unwrap();
        assert!(st.success());
        let r = attach(&home, None);
        let _ = server.kill();
        match r {
            Err(AttachError::Stop(w)) => assert!(w.to_string().contains("accessible by S-1-1-0"), "{w}"),
            Err(e) => panic!("stopped for another reason: {e}"),
            Ok(_) => panic!("attached through a run directory Everyone can read"),
        }
    }
}
