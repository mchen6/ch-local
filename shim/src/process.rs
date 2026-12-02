//! This process's parent, for the conditions child's `--for <pid>`
//! (contract 2, section 5): the client that launched the shim. Read once,
//! at startup, before any wait, so the parent has had the least time to
//! exit and its pid to be reused.

/// The parent's pid, or None if it can't be read.
pub fn parent_pid() -> Option<u32> {
    #[cfg(unix)]
    return rustix::process::getppid().map(|p| p.as_raw_nonzero().get() as u32);
    #[cfg(windows)]
    return crate::win_ffi::parent_pid();
}

/// What the shim knows of the client that started it, for the conditions child's `--for`: its pid; none, when the
/// shim has no parent process (it is a container's first process, or was started across a PID-namespace or sandbox
/// boundary -- docker exec, nsenter, flatpak -- where getppid() reads 0); or unreadable (Windows' process snapshot
/// failed). Only a pid is ever passed: never process 0, and never a client named that the shim couldn't see.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Parent {
    Pid(u32),
    NoneSeen,
    Unreadable,
}

impl Parent {
    /// Read once, at startup, before any wait (pid reuse).
    pub fn read() -> Parent {
        #[cfg(unix)]
        return Parent::from_unix(parent_pid());
        #[cfg(windows)]
        return Parent::from_windows(parent_pid());
    }

    /// getppid()'s reading: none is a parent outside the shim's sight (0), never an unreadable one.
    pub fn from_unix(raw: Option<u32>) -> Parent {
        match raw {
            Some(p) if p != 0 => Parent::Pid(p),
            _ => Parent::NoneSeen,
        }
    }

    /// The process snapshot's reading: 0 is no parent; none is a snapshot that failed.
    pub fn from_windows(raw: Option<u32>) -> Parent {
        match raw {
            Some(0) => Parent::NoneSeen,
            Some(p) => Parent::Pid(p),
            None => Parent::Unreadable,
        }
    }

    /// Why no client can be named, as the conditions-failed hand-over says it (shown to the user in start's line).
    pub fn unnamed_why(self) -> Option<&'static str> {
        match self {
            Parent::Pid(_) => None,
            Parent::NoneSeen => Some("the shim has no parent process, as when it is a container's first process"),
            Parent::Unreadable => Some("the shim's parent process could not be read"),
        }
    }
}

/// Windows: the shim's own stdin, stdout and stderr made non-inheritable, so nothing it starts holds the client's pipes
/// (CreateProcessW runs with handle inheritance on); a child's own stdio is set for it. Elsewhere nothing to do.
pub fn keep_stdio_from_children() -> std::io::Result<()> {
    #[cfg(windows)]
    return crate::win_ffi::stdio_not_inherited();
    #[cfg(not(windows))]
    Ok(())
}

#[cfg(test)]
mod tests {

    #[test]
    fn a_raw_parent_reading_maps_to_a_pid_none_seen_or_unreadable_on_each_platform() {
        use super::Parent;
        assert_eq!(Parent::from_unix(Some(42)), Parent::Pid(42));
        assert_eq!(Parent::from_unix(None), Parent::NoneSeen);
        assert_eq!(Parent::from_unix(Some(0)), Parent::NoneSeen);
        assert_eq!(Parent::from_windows(Some(42)), Parent::Pid(42));
        assert_eq!(Parent::from_windows(Some(0)), Parent::NoneSeen);
        assert_eq!(Parent::from_windows(None), Parent::Unreadable);
    }
    // main keeps the client's pipes from what the shim starts before the relay (its first spawn is the conditions child),
    // and kills the relay's children once it ends: in that order, around the relay
    #[test]
    fn main_keeps_stdio_from_children_before_the_relay_and_kills_its_children_after() {
        let main = include_str!("main.rs");
        // (each called once, so none can sit on another path unseen: a branch, an early return)
        let at = |what: &str| {
            assert_eq!(main.matches(what).count(), 1, "main.rs has {what} other than once");
            main.find(what).unwrap()
        };
        let (keep, relay, run, kill) = (
            at("process::keep_stdio_from_children()"),
            at("Relay::new("),
            at("relay.run(io::stdin())"),
            at("children.kill_all()"),
        );
        assert!(keep < relay && relay < run && run < kill, "out of order: {keep} {relay} {run} {kill}");
    }

    #[test]
    fn the_parent_is_another_process() {
        assert!(super::parent_pid().is_some_and(|p| p != std::process::id()));
    }
}
