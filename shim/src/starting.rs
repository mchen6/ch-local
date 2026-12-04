//! starting.json: a shared runtime's start that is making progress past its plain bound (ch-local lib/daemon.js
//! writeStarting): {v: 1, pid, at, until}, the daemon's pid and until when it waits (ms since the epoch). Read as
//! daemon.json is (the run directory's and the file's private checks). While it is fresh -- `until` ahead, within the
//! ceiling, and its daemon alive -- a session waits for that start rather than give up on it.
use crate::config::Home;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub const NAME: &str = "starting.json";
const MAX: usize = 512;
/// The longest any attach waits on a start, counted from its own start (the daemon's own ceiling, 60 s): a re-attach's
/// wait; the first attach's is shorter when the client's connect limit is (attach::starting_cap).
pub const CEILING: Duration = Duration::from_secs(60);

/// How much longer a fresh starting.json says to wait, or None (none, not fresh, not this shape, its daemon gone).
pub fn remaining(home: &Home) -> Option<Duration> {
    let bytes = crate::trust::read_private_in(&home.run_dir(), NAME, MAX).ok()?;
    let now = SystemTime::now().duration_since(UNIX_EPOCH).ok()?.as_millis() as i64;
    let (pid, until) = parse(&bytes)?;
    if until <= now || until > now + CEILING.as_millis() as i64 + 5_000 || !crate::lock::alive(pid) {
        return None;
    }
    Some(Duration::from_millis((until - now) as u64))
}

/// Exactly {v: 1, pid, at, until}: -> (pid, until), or None.
fn parse(bytes: &[u8]) -> Option<(i64, i64)> {
    let v: serde_json::Value = serde_json::from_slice(bytes).ok()?;
    let o = v.as_object()?;
    if o.len() != 4 || o.get("v")?.as_i64()? != 1 {
        return None;
    }
    o.get("at")?.as_i64().filter(|a| *a > 0)?;
    let pid = o.get("pid")?.as_i64().filter(|p| *p > 0)?;
    let until = o.get("until")?.as_i64().filter(|u| *u > 0)?;
    Some((pid, until))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn its_shape_exactly() {
        assert_eq!(parse(br#"{"v":1,"pid":7,"at":1,"until":2}"#), Some((7, 2)));
        for bad in [
            &br#"{"v":2,"pid":7,"at":1,"until":2}"#[..],
            br#"{"v":1,"pid":7,"at":1,"until":2,"x":1}"#,
            br#"{"v":1,"pid":0,"at":1,"until":2}"#,
            br#"{"v":1,"pid":7,"at":1}"#,
            br#"{"v":1,"pid":7,"at":1,"until":"2"}"#,
            b"[]",
            b"not json",
        ] {
            assert_eq!(parse(bad), None, "{}", String::from_utf8_lossy(bad));
        }
    }
}
