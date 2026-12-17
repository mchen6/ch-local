//! What the shim trusts in the home, and how it checks it before reading:
//! the run directory, daemon.json, shim.json and the secret (contract 2,
//! section 1, "The secret"). A check that fails stops the attach, naming
//! what and why.
//!
//! POSIX: a directory must be owned by this user (the effective uid), not
//! a symlink, and mode 0700 exactly; a file must be owned by this user, a
//! regular file, not a symlink, and mode 0600 exactly. A file is lstat'ed,
//! then opened with O_NOFOLLOW, then fstat'ed on the open descriptor, and
//! both stats must name the same file (device and inode): what was checked
//! is what is read. Windows: countinghouse's lib/win-acl.js privateProblem
//! rule (private_problem, in safe code, tested everywhere; a directory's
//! with its directory option), on the owner and DACL read from the open
//! handle through win_ffi; reparse points refused.

use std::fmt;
use std::io::Read;
use std::path::{Path, PathBuf};

/// Why a check failed, which decides what the attach does next.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrustKind {
    /// Not there (yet): a daemon that is starting or stopping. Try again.
    Missing,
    /// It changed while it was checked (a file replaced by write-then-rename
    /// during a restart). Try again.
    Changed,
    /// It is there and fails the rule: stop, naming it.
    Refused,
}

/// What a check says when Windows couldn't tell who this user is (its own words follow), and when it couldn't read an
/// access list: no cause the user can fix, said as such (business's words, 12-17).
pub const NO_SID: &str = "this user's SID cannot be read";
pub const NO_ACL: &str = "its access list could not be read";

#[derive(Debug)]
pub struct TrustError {
    pub path: PathBuf,
    pub kind: TrustKind,
    pub why: String,
}

impl fmt::Display for TrustError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{} is not trusted: {}", self.path.display(), self.why)
    }
}

fn refuse(path: &Path, why: impl Into<String>) -> TrustError {
    TrustError { path: path.to_path_buf(), kind: TrustKind::Refused, why: why.into() }
}

fn of_io(path: &Path, what: &str, e: std::io::Error) -> TrustError {
    let kind = if e.kind() == std::io::ErrorKind::NotFound { TrustKind::Missing } else { TrustKind::Refused };
    TrustError { path: path.to_path_buf(), kind, why: format!("it cannot be {what} ({e})") }
}

#[cfg(unix)]
mod posix {
    use std::fs::{self, File};
    use std::os::fd::{AsFd, OwnedFd};
    use std::os::unix::fs::MetadataExt;
    use std::path::Path;

    use rustix::fs::{Mode, OFlags};

    use super::{TrustError, TrustKind, of_io, refuse};

    fn euid() -> u32 {
        rustix::process::geteuid().as_raw()
    }

    fn mode(m: &fs::Metadata) -> u32 {
        m.mode() & 0o7777
    }

    fn errno(path: &Path, what: &str, e: rustix::io::Errno) -> TrustError {
        if e == rustix::io::Errno::LOOP || e == rustix::io::Errno::NOTDIR {
            // O_NOFOLLOW met a symlink, or O_DIRECTORY a non-directory
            return refuse(path, "it is a symbolic link or not what it should be");
        }
        of_io(path, what, std::io::Error::from(e))
    }

    /// A directory opened without following a final symlink, and checked on
    /// its descriptor: owned by this user, mode 0700 exactly. Files are then
    /// opened relative to the descriptor (open_in), so the directory that
    /// was checked is the one they are read from.
    pub fn open_dir(dir: &Path) -> Result<OwnedFd, TrustError> {
        let fd = rustix::fs::open(
            dir,
            OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
            Mode::empty(),
        )
        .map_err(|e| errno(dir, "opened", e))?;
        let m = File::from(fd.try_clone().map_err(|e| of_io(dir, "read", e))?)
            .metadata()
            .map_err(|e| of_io(dir, "read", e))?;
        if !m.is_dir() {
            return Err(refuse(dir, "it is not a directory"));
        }
        if m.uid() != euid() {
            return Err(refuse(dir, format!("it is owned by uid {}, not this user", m.uid())));
        }
        if mode(&m) != 0o700 {
            return Err(refuse(dir, format!("its mode is {:04o}, not 0700", mode(&m))));
        }
        Ok(fd)
    }

    /// A file in an open directory: lstat'ed (at the directory), opened with
    /// O_NOFOLLOW and O_NONBLOCK (a FIFO never blocks the shim), and fstat'ed
    /// on the open descriptor; both stats must name the same file. A regular
    /// file, owned by this user, mode 0600 exactly.
    pub fn open_in(dir: impl AsFd, name: &str, shown: &Path) -> Result<File, TrustError> {
        let before = rustix::fs::statat(&dir, name, rustix::fs::AtFlags::SYMLINK_NOFOLLOW)
            .map_err(|e| errno(shown, "read", e))?;
        if rustix::fs::FileType::from_raw_mode(before.st_mode) != rustix::fs::FileType::RegularFile {
            return Err(refuse(shown, "it is not a regular file (or it is a symbolic link)"));
        }
        let fd = rustix::fs::openat(
            &dir,
            name,
            OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC,
            Mode::empty(),
        )
        .map_err(|e| errno(shown, "opened", e))?;
        let file = File::from(fd);
        let m = file.metadata().map_err(|e| of_io(shown, "read", e))?;
        if (m.dev(), m.ino()) != (before.st_dev as u64, before.st_ino as u64) {
            return Err(TrustError {
                path: shown.to_path_buf(),
                kind: TrustKind::Changed,
                why: "it was replaced while it was being opened".into(),
            });
        }
        if !m.is_file() {
            return Err(refuse(shown, "it is not a regular file"));
        }
        if m.uid() != euid() {
            return Err(refuse(shown, format!("it is owned by uid {}, not this user", m.uid())));
        }
        if mode(&m) != 0o600 {
            return Err(refuse(shown, format!("its mode is {:04o}, not 0600", mode(&m))));
        }
        Ok(file)
    }

    /// A file whose directory is not itself private (shim.json in <home>):
    /// the directory is opened (its final component not followed) only to
    /// bind the file's open to it.
    pub fn open_private(path: &Path) -> Result<File, TrustError> {
        let (dir, name) = split(path)?;
        let fd = rustix::fs::open(dir, OFlags::RDONLY | OFlags::DIRECTORY | OFlags::CLOEXEC, Mode::empty())
            .map_err(|e| errno(dir, "opened", e))?;
        open_in(&fd, name, path)
    }

    pub fn split(path: &Path) -> Result<(&Path, &str), TrustError> {
        match (path.parent(), path.file_name().and_then(|n| n.to_str())) {
            (Some(d), Some(n)) => Ok((d, n)),
            _ => Err(refuse(path, "it has no directory or no name")),
        }
    }
}

/// A directory checked: owned by this user, not a symlink, private (POSIX
/// 0700; Windows privateProblem).
pub fn check_dir(dir: &Path) -> Result<(), TrustError> {
    #[cfg(unix)]
    return posix::open_dir(dir).map(|_| ());
    #[cfg(windows)]
    return windows::check_dir(dir);
}

/// Reads `name` in the private directory `dir`, checking the directory and
/// then the file through the directory's descriptor (POSIX), at most `max`
/// bytes (more is refused, never cut).
pub fn read_private_in(dir: &Path, name: &str, max: usize) -> Result<Vec<u8>, TrustError> {
    let shown = dir.join(name);
    #[cfg(unix)]
    let file = {
        let fd = posix::open_dir(dir)?;
        posix::open_in(&fd, name, &shown)?
    };
    // (Windows: what is read is checked, the folder and then the file, each through its own handle, owner and
    // every rule; not the folder's parent, whose check is the runtime's: it makes things there, which would take
    // the parent's inherit-only rules, while a reader meets only what is already made, and a folder or file
    // swapped in through the parent is owned by whoever made it, which the owner rule refuses)
    #[cfg(windows)]
    let file = {
        windows::check_dir(dir)?;
        windows::open_private(&shown)?
    };
    read_bounded(file, &shown, max)
}

/// A private file whose directory needn't be private (shim.json).
pub fn read_private(path: &Path, max: usize) -> Result<Vec<u8>, TrustError> {
    #[cfg(unix)]
    let file = posix::open_private(path)?;
    #[cfg(windows)]
    let file = windows::open_private(path)?;
    read_bounded(file, path, max)
}

fn read_bounded(file: std::fs::File, path: &Path, max: usize) -> Result<Vec<u8>, TrustError> {
    let mut out = Vec::new();
    file.take(max as u64 + 1).read_to_end(&mut out).map_err(|e| of_io(path, "read", e))?;
    if out.len() > max {
        return Err(refuse(path, format!("it is larger than {max} bytes")));
    }
    Ok(out)
}

/// SYSTEM (S-1-5-18) and Administrators (S-1-5-32-544), as SID bytes.
pub const SYSTEM: &[u8] = &[1, 1, 0, 0, 0, 0, 0, 5, 18, 0, 0, 0];
pub const ADMINISTRATORS: &[u8] = &[1, 2, 0, 0, 0, 0, 0, 5, 32, 0, 0, 0, 0x20, 2, 0, 0];
/// CREATOR OWNER (S-1-3-0), never CREATOR GROUP (S-1-3-1).
pub const CREATOR_OWNER: &[u8] = &[1, 1, 0, 0, 0, 0, 0, 3, 0, 0, 0, 0];
/// What an allow ACE may grant someone else without letting them read or
/// change the file: SYNCHRONIZE, READ_CONTROL, FILE_READ_ATTRIBUTES.
pub const HARMLESS: u32 = 0x10_0000 | 0x2_0000 | 0x80;

/// A SID's bytes as S-R-A-S1-S2…, for messages.
pub fn sid_string(sid: &[u8]) -> String {
    if sid.len() < 8 || sid.len() != 8 + 4 * usize::from(sid[1]) {
        return "an unreadable SID".into();
    }
    let authority = sid[2..8].iter().fold(0u64, |a, b| (a << 8) | u64::from(*b));
    let mut out = format!("S-{}-{authority}", sid[0]);
    for c in sid[8..].chunks_exact(4) {
        out.push_str(&format!("-{}", u32::from_le_bytes([c[0], c[1], c[2], c[3]])));
    }
    out
}

/// One ACE, as privateProblem reads it.
pub struct Ace<'a> {
    pub sid: &'a [u8],
    pub allow: bool,
    pub inherit_only: bool,
    /// OI or CI set: it flows into what is made in the folder; an
    /// inherit-only rule with neither is inert (.NET drops it)
    pub inherits: bool,
    pub mask: u32,
}

/// ch-local's lib/win-acl.js privateProblem (and the plugin's copy of it),
/// exactly, as the shared vectors pin (test/fixtures/win-acl-vectors.json;
/// countinghouse's own copy has yet to take the inherits rule and the NULL
/// DACL reading): the owner must be this user, SYSTEM or Administrators; every ACE a plain allow or deny (`other_aces`
/// otherwise, or for one unreadable); deny ACEs skipped; an allow ACE for
/// anyone else may grant nothing beyond HARMLESS. `dir`: the ACL is a
/// directory's, whose inherit-only allow ACEs are read too: they flow into
/// the files made there, so one granting anyone else more than HARMLESS fails
/// (CREATOR OWNER's is admitted: it grants only to whoever makes a child
/// there). A file's inherit-only ACEs are skipped, and so is a folder's that
/// inherits into nothing (IO without OI or CI). -> a problem, or None.
pub fn private_problem(
    what: &str,
    user: &[u8],
    owner: &[u8],
    aces: &[Ace<'_>],
    other_aces: bool,
    dir: bool,
) -> Option<String> {
    if other_aces {
        return Some(format!(
            "{what} has an access rule other than a plain allow or deny, or its rules could not all be read"
        ));
    }
    let own = |sid: &[u8]| sid == user || sid == SYSTEM || sid == ADMINISTRATORS;
    if !own(owner) {
        return Some(format!("{what} is owned by {}, not this user, Administrators or SYSTEM", sid_string(owner)));
    }
    for a in aces {
        if !a.allow {
            continue;
        }
        if a.inherit_only {
            // (inherit-only and inheriting into nothing: inert, skipped, as .NET and win-acl.js read it)
            if !a.inherits {
                continue;
            }
            if dir && a.sid != CREATOR_OWNER && !own(a.sid) && a.mask & !HARMLESS != 0 {
                return Some(format!(
                    "{what} has an inherit-only rule for {}, which the files made in it would take",
                    sid_string(a.sid)
                ));
            }
            continue;
        }
        if !own(a.sid) && a.mask & !HARMLESS != 0 {
            return Some(format!("{what} is accessible by {}", sid_string(a.sid)));
        }
    }
    None
}

#[cfg(windows)]
mod windows {
    use std::fs::{self, File, OpenOptions};
    use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
    use std::path::Path;

    use super::{Ace, TrustError, private_problem, refuse};
    use crate::win_ffi;

    const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
    const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
    const READ_CONTROL: u32 = 0x2_0000;
    const GENERIC_READ: u32 = 0x8000_0000;

    fn check_open(path: &Path, f: &File, dir: bool) -> Result<(), TrustError> {
        let m = f.metadata().map_err(|e| refuse(path, format!("it cannot be read ({e})")))?;
        if m.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(refuse(path, "it is a symbolic link or another reparse point"));
        }
        if dir && !m.is_dir() {
            return Err(refuse(path, "it is not a directory"));
        }
        if !dir && !m.is_file() {
            return Err(refuse(path, "it is not a regular file"));
        }
        let user = win_ffi::current_user_sid().map_err(|e| refuse(path, format!("{} ({e})", super::NO_SID)))?;
        let acl = win_ffi::file_acl(f).map_err(|_| refuse(path, super::NO_ACL))?;
        let aces: Vec<Ace<'_>> = acl
            .rules
            .iter()
            .map(|r| Ace {
                sid: &r.sid,
                allow: r.allow,
                inherit_only: r.inherit_only,
                inherits: r.inherits,
                mask: r.mask,
            })
            .collect();
        match private_problem("it", &user, &acl.owner, &aces, acl.other_aces, dir) {
            Some(p) => Err(refuse(path, p.trim_start_matches("it ").to_string())),
            None => Ok(()),
        }
    }

    fn not_a_link(path: &Path) -> Result<(), TrustError> {
        let m = fs::symlink_metadata(path).map_err(|e| super::of_io(path, "read", e))?;
        if m.file_type().is_symlink() || m.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(refuse(path, "it is a symbolic link or another reparse point"));
        }
        Ok(())
    }

    pub fn check_dir(dir: &Path) -> Result<(), TrustError> {
        not_a_link(dir)?;
        let f = OpenOptions::new()
            .access_mode(READ_CONTROL)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
            .open(dir)
            .map_err(|e| super::of_io(dir, "opened", e))?;
        check_open(dir, &f, true)
    }

    /// Opened without following a reparse point, then checked on the open
    /// handle: what was checked is what is read.
    pub fn open_private(path: &Path) -> Result<File, TrustError> {
        not_a_link(path)?;
        let f = OpenOptions::new()
            .access_mode(GENERIC_READ | READ_CONTROL)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .open(path)
            .map_err(|e| super::of_io(path, "opened", e))?;
        check_open(path, &f, false)?;
        Ok(f)
    }
}

#[cfg(test)]
pub(crate) mod rule_tests {
    use super::*;

    const ME: &[u8] = &[1, 5, 0, 0, 0, 0, 0, 5, 21, 0, 0, 0, 1, 0, 0, 0, 2, 0, 0, 0, 3, 0, 0, 0, 0xe9, 3, 0, 0];
    const OTHER: &[u8] = &[1, 5, 0, 0, 0, 0, 0, 5, 21, 0, 0, 0, 1, 0, 0, 0, 2, 0, 0, 0, 3, 0, 0, 0, 0xea, 3, 0, 0];
    const EVERYONE: &[u8] = &[1, 1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0];

    fn allow(sid: &[u8], mask: u32) -> Ace<'_> {
        Ace { sid, allow: true, inherit_only: false, inherits: false, mask }
    }

    #[test]
    fn the_sids_print_as_windows_does() {
        assert_eq!(sid_string(SYSTEM), "S-1-5-18");
        assert_eq!(sid_string(ADMINISTRATORS), "S-1-5-32-544");
        assert_eq!(sid_string(ME), "S-1-5-21-1-2-3-1001");
    }

    #[test]
    fn private_problem_s_rule() {
        let full = 0x1f_01ff;
        assert_eq!(
            private_problem(
                "f",
                ME,
                ME,
                &[allow(ME, full), allow(SYSTEM, full), allow(ADMINISTRATORS, full)],
                false,
                false
            ),
            None
        );
        assert_eq!(private_problem("f", ME, SYSTEM, &[allow(ME, full)], false, false), None, "SYSTEM may own it");
        assert_eq!(
            private_problem("f", ME, ME, &[allow(ME, full), allow(EVERYONE, HARMLESS)], false, false),
            None,
            "harmless rights only"
        );
        assert!(
            private_problem("f", ME, OTHER, &[allow(ME, full)], false, false)
                .unwrap()
                .contains("owned by S-1-5-21-1-2-3-1002")
        );
        assert!(
            private_problem("f", ME, ME, &[allow(EVERYONE, 0x1)], false, false)
                .unwrap()
                .contains("accessible by S-1-1-0")
        );
        assert_eq!(
            private_problem(
                "f",
                ME,
                ME,
                &[Ace { sid: EVERYONE, allow: false, inherit_only: false, inherits: false, mask: full }],
                false,
                false
            ),
            None,
            "a deny is skipped"
        );
        assert_eq!(
            private_problem(
                "f",
                ME,
                ME,
                &[Ace { sid: EVERYONE, allow: true, inherit_only: true, inherits: true, mask: full }],
                false,
                false
            ),
            None,
            "inherit-only is skipped"
        );
        assert!(private_problem("f", ME, ME, &[], true, false).unwrap().contains("other than a plain allow or deny"));
    }

    // Users (S-1-5-32-545), as SID bytes
    const USERS: &[u8] = &[1, 2, 0, 0, 0, 0, 0, 5, 32, 0, 0, 0, 0x21, 2, 0, 0];

    fn inherit_only(sid: &[u8], mask: u32) -> Ace<'_> {
        Ace { sid, allow: true, inherit_only: true, inherits: true, mask }
    }

    #[test]
    fn an_inherit_only_rule_that_inherits_into_nothing_is_inert() {
        let full = 0x1f01ff;
        let inert = Ace { sid: USERS, allow: true, inherit_only: true, inherits: false, mask: full };
        assert_eq!(private_problem("d", ME, ME, &[allow(ME, full), allow(SYSTEM, full), inert], false, true), None);
    }

    #[test]
    fn a_directory_s_inherit_only_allow_rules_are_read_as_win_acl_reads_them() {
        let full = 0x1f_01ff;
        let write_data = 0x2;
        let with = |a: Ace<'static>| vec![allow(ME, full), allow(SYSTEM, full), a];
        // (the repro: a run\daemon folder carrying an inherit-only Allow of write data for Users)
        assert_eq!(
            private_problem("d", ME, ME, &with(inherit_only(USERS, write_data)), false, true).as_deref(),
            Some("d has an inherit-only rule for S-1-5-32-545, which the files made in it would take")
        );
        assert!(private_problem("d", ME, ME, &with(inherit_only(EVERYONE, full)), false, true).is_some());
        assert_eq!(
            private_problem("d", ME, ME, &with(inherit_only(CREATOR_OWNER, full)), false, true),
            None,
            "CREATOR OWNER's is admitted"
        );
        // (CREATOR GROUP, S-1-3-1: it becomes a grant to the creator's primary group, so never admitted)
        assert!(
            private_problem("d", ME, ME, &with(inherit_only(&[1, 1, 0, 0, 0, 0, 0, 3, 1, 0, 0, 0], full)), false, true)
                .unwrap()
                .contains("inherit-only rule for S-1-3-1")
        );
        assert_eq!(private_problem("d", ME, ME, &with(inherit_only(ME, full)), false, true), None, "this user's own");
        assert_eq!(
            private_problem("d", ME, ME, &with(inherit_only(ADMINISTRATORS, full)), false, true),
            None,
            "Administrators'"
        );
        assert_eq!(
            private_problem("d", ME, ME, &with(inherit_only(USERS, HARMLESS)), false, true),
            None,
            "harmless rights only"
        );
        assert_eq!(
            private_problem(
                "d",
                ME,
                ME,
                &with(Ace { sid: USERS, allow: false, inherit_only: true, inherits: true, mask: full }),
                false,
                true
            ),
            None,
            "an inherit-only deny is skipped"
        );
        assert_eq!(
            private_problem("f", ME, ME, &with(inherit_only(USERS, write_data)), false, false),
            None,
            "a file's inherit-only rules are skipped, as before"
        );
    }

    // The shared vectors (test/fixtures/win-acl-vectors.json, which win-acl.js's
    // test reads too): every rule case, its exact problem or none.
    fn sid_of(s: &str) -> Vec<u8> {
        let parts: Vec<&str> = s.split('-').collect();
        assert!(parts.len() >= 3 && parts[0] == "S" && parts[1] == "1", "{s}");
        let auth: u64 = parts[2].parse().unwrap();
        let subs: Vec<u32> = parts[3..].iter().map(|x| x.parse().unwrap()).collect();
        let mut b = vec![1u8, u8::try_from(subs.len()).unwrap()];
        b.extend_from_slice(&auth.to_be_bytes()[2..]);
        for x in subs {
            b.extend_from_slice(&x.to_le_bytes());
        }
        b
    }

    #[test]
    fn the_shared_vectors_rule_cases() {
        let v: serde_json::Value =
            serde_json::from_str(include_str!("../../test/fixtures/win-acl-vectors.json")).unwrap();
        let user = sid_of(v["user"].as_str().unwrap());
        assert_eq!(user, ME);
        let cases = v["rule"].as_array().unwrap();
        assert_eq!(cases.len(), 27);
        for c in cases {
            let name = c["name"].as_str().unwrap();
            let expect = expect_of(c);
            let owner = sid_of(c["owner"].as_str().unwrap());
            let given = c["aces"].as_array().unwrap();
            let sids: Vec<Vec<u8>> = given.iter().map(|a| sid_of(a["sid"].as_str().unwrap())).collect();
            let mut other = c["otherAces"].as_bool().unwrap();
            let mut aces = Vec::new();
            for (a, sid) in given.iter().zip(&sids) {
                let t = a["type"].as_str().unwrap();
                if t != "A" && t != "D" {
                    other = true;
                    continue;
                }
                let flags: Vec<&str> = a["flags"].as_str().unwrap().split_whitespace().collect();
                // ("?": an inheritance the reader did not give -- taken as
                // inheriting, as win-acl.js takes it; the shim always reads one)
                let inherits = flags.contains(&"?") || flags.contains(&"OI") || flags.contains(&"CI");
                let mask = u32::try_from(a["mask"].as_u64().unwrap()).unwrap();
                aces.push(Ace {
                    sid: sid.as_slice(),
                    allow: t == "A",
                    inherit_only: flags.contains(&"IO"),
                    inherits,
                    mask,
                });
            }
            let got = private_problem("X", &user, &owner, &aces, other, c["dir"].as_bool().unwrap());
            assert_eq!(got.as_deref(), expect, "{name}");
        }
    }

    // A vector's "expect" is required, a problem's words or null (private): a
    // case without it, or with anything else there, is a mistake in the table,
    // never "no problem"
    pub(crate) fn expect_of(c: &serde_json::Value) -> Option<&str> {
        match c.get("expect") {
            Some(serde_json::Value::Null) => None,
            Some(serde_json::Value::String(s)) => Some(s.as_str()),
            _ => panic!("a vector without \"expect\" (a string or null): {c}"),
        }
    }

    #[test]
    fn a_vector_without_expect_is_refused() {
        assert_eq!(expect_of(&serde_json::json!({"expect": null})), None);
        assert_eq!(
            expect_of(&serde_json::json!({"expect": "is accessible by S-1-1-0"})),
            Some("is accessible by S-1-1-0")
        );
        for bad in [
            serde_json::json!({"name": "x"}),
            serde_json::json!({"expected": null}),
            serde_json::json!({"expect": false}),
        ] {
            assert!(std::panic::catch_unwind(|| expect_of(&bad)).is_err(), "{bad}");
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use std::fs;
    use std::os::unix::fs::{PermissionsExt, symlink};

    use super::*;

    struct Home(PathBuf);
    impl Drop for Home {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn home() -> Home {
        let mut name = [0u8; 8];
        getrandom::fill(&mut name).unwrap();
        let dir = std::env::temp_dir()
            .join(format!("ch-shim-trust-{}", name.iter().map(|b| format!("{b:02x}")).collect::<String>()));
        fs::create_dir(&dir).unwrap();
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).unwrap();
        Home(dir)
    }

    fn private(dir: &Path, name: &str, body: &[u8], mode: u32) -> PathBuf {
        let p = dir.join(name);
        fs::write(&p, body).unwrap();
        fs::set_permissions(&p, fs::Permissions::from_mode(mode)).unwrap();
        p
    }

    #[test]
    fn a_private_directory_and_file_are_trusted() {
        let h = home();
        check_dir(&h.0).unwrap();
        let f = private(&h.0, "secret", b"x", 0o600);
        assert_eq!(read_private(&f, 64).unwrap(), b"x");
    }

    #[test]
    fn a_directory_open_to_others_or_a_symlink_to_one_is_refused() {
        let h = home();
        fs::set_permissions(&h.0, fs::Permissions::from_mode(0o750)).unwrap();
        assert!(check_dir(&h.0).unwrap_err().why.contains("0750"));
        fs::set_permissions(&h.0, fs::Permissions::from_mode(0o700)).unwrap();
        let link = h.0.join("link");
        let real = h.0.join("real");
        fs::create_dir(&real).unwrap();
        fs::set_permissions(&real, fs::Permissions::from_mode(0o700)).unwrap();
        symlink(&real, &link).unwrap();
        assert!(check_dir(&link).unwrap_err().why.contains("symbolic link"));
    }

    #[test]
    fn a_file_with_other_bits_a_symlink_or_not_a_file_is_refused() {
        let h = home();
        for mode in [0o644, 0o640, 0o700, 0o4600, 0o400] {
            let f = private(&h.0, "s", b"x", mode);
            assert!(read_private(&f, 64).unwrap_err().why.contains("mode"), "{mode:o}");
            fs::remove_file(&f).unwrap();
        }
        let real = private(&h.0, "real", b"x", 0o600);
        symlink(&real, h.0.join("link")).unwrap();
        assert!(read_private(&h.0.join("link"), 64).unwrap_err().why.contains("symbolic link"));
        let d = h.0.join("dir");
        fs::create_dir(&d).unwrap();
        fs::set_permissions(&d, fs::Permissions::from_mode(0o600)).unwrap();
        assert!(read_private(&d, 64).is_err(), "a directory");
    }

    #[test]
    fn a_file_over_its_bound_is_refused_never_cut() {
        let h = home();
        let f = private(&h.0, "daemon.json", &[b'x'; 65], 0o600);
        assert!(read_private(&f, 64).unwrap_err().why.contains("larger than 64"));
        assert_eq!(read_private(&f, 65).unwrap().len(), 65);
    }
}
