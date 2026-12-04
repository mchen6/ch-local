//! What the shim keeps for replay (contract 2, section 1, control `record`,
//! `replace`, `replay`): the runtime's opaque entries, as it sent them, at
//! most 64 and 16 KiB in all, the oldest going first. In memory only. A
//! record lost -- an entry too big to keep, one pushed out by those bounds, a
//! record or replace frame that couldn't be read (its op's fields, or the
//! control frame itself: over its cap, cut short, not an object with a string
//! op), a replace that didn't fit -- is remembered as lost until a `replace` that fits: the tightening it
//! carried exists and no replay can give it back, so the session counts as
//! holding records (never looser after a restart or a loss), and its replay
//! says so (`"lost":true`, for the runtime to judge).

use std::collections::VecDeque;

use serde_json::value::RawValue;

pub const MAX_ENTRIES: usize = 64;
pub const MAX_BYTES: usize = 16 * 1024;

#[derive(Debug, Default)]
pub struct Records {
    entries: VecDeque<Box<RawValue>>,
    bytes: usize,
    lost: bool,
}

impl Records {
    /// Keeps `entry` (its bytes unchanged); the oldest go until both bounds
    /// hold. An entry larger than MAX_BYTES on its own is not kept.
    pub fn record(&mut self, entry: Box<RawValue>) -> bool {
        let n = entry.get().len();
        if n > MAX_BYTES {
            self.lost = true;
            return false;
        }
        self.entries.push_back(entry);
        self.bytes += n;
        while self.entries.len() > MAX_ENTRIES || self.bytes > MAX_BYTES {
            let old = self.entries.pop_front().expect("over a bound, so not empty");
            self.bytes -= old.get().len();
            // entries are opaque, so the shim can't tell whether a later one
            // superseded it: a replay without it may be looser, so it fails
            // closed (the reviewer's ruling on #50; B's #284 caps a session
            // at 32 recorded changes, so a well-behaved one never gets here)
            self.lost = true;
        }
        true
    }

    /// The runtime's records replaced whole, at once (control `replace`): kept only if every entry and the whole set fit
    /// the bounds; otherwise nothing changes but the set is marked lost (never looser: what it held stays, and the
    /// runtime's tightening that couldn't be kept counts as held). -> whether they were kept.
    pub fn replace(&mut self, entries: Vec<Box<RawValue>>) -> bool {
        let bytes: usize = entries.iter().map(|e| e.get().len()).sum();
        if entries.len() > MAX_ENTRIES || bytes > MAX_BYTES || entries.iter().any(|e| e.get().len() > MAX_BYTES) {
            self.lost = true;
            return false;
        }
        self.entries = entries.into();
        self.bytes = bytes;
        self.lost = false;
        true
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    /// A record the runtime sent that couldn't be read: its tightening is
    /// lost as surely as one too big to keep.
    pub fn lose(&mut self) {
        self.lost = true;
    }

    /// The session holds a tightening: an entry kept, or one lost.
    pub fn holds_any(&self) -> bool {
        !self.entries.is_empty() || self.lost
    }

    /// A record was lost since the last `replace` that fit (one too big to keep,
    /// one pushed out by the bounds, a record or replace frame that couldn't be
    /// read, a control frame that couldn't be read whole, a replace that didn't
    /// fit): a replay would give back less than the runtime was told, and says
    /// so (`"lost":true`).
    pub fn lost(&self) -> bool {
        self.lost
    }

    /// The `replay` control frame's payload: the entries as received, and
    /// `"lost":true` when one was lost since the last `replace` that fit (the
    /// entries are not all the runtime sent: a runtime that hasn't kept a
    /// replay of the session refuses it rather than resume it looser).
    pub fn replay_frame(&self) -> Vec<u8> {
        let mut out = b"{\"op\":\"replay\",\"entries\":[".to_vec();
        for (i, e) in self.entries.iter().enumerate() {
            if i > 0 {
                out.push(b',');
            }
            out.extend_from_slice(e.get().as_bytes());
        }
        out.push(b']');
        if self.lost {
            out.extend_from_slice(b",\"lost\":true");
        }
        out.push(b'}');
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn raw(s: &str) -> Box<RawValue> {
        RawValue::from_string(s.to_string()).unwrap()
    }

    #[test]
    fn replay_is_the_vectors_frame() {
        let v: serde_json::Value = serde_json::from_str(include_str!("../tests/vectors/contract-2.json")).unwrap();
        let mut r = Records::default();
        let record: serde_json::Value = serde_json::from_str(v["control"]["record"]["json"].as_str().unwrap()).unwrap();
        r.record(raw(&record["entry"].to_string()));
        assert_eq!(r.replay_frame(), v["control"]["replay"]["json"].as_str().unwrap().as_bytes());
    }

    // a set that lost an entry says so: the vectors' replayLost, byte for byte; a
    // replace that fits clears it, and the replay is the plain one again
    #[test]
    fn a_replay_after_a_loss_is_the_vectors_replay_lost_frame_until_a_replace_that_fits() {
        let v: serde_json::Value = serde_json::from_str(include_str!("../tests/vectors/contract-2.json")).unwrap();
        let mut r = Records::default();
        let record: serde_json::Value = serde_json::from_str(v["control"]["record"]["json"].as_str().unwrap()).unwrap();
        r.record(raw(&record["entry"].to_string()));
        r.lose();
        assert_eq!(r.replay_frame(), v["control"]["replayLost"]["json"].as_str().unwrap().as_bytes());
        assert!(r.replace(vec![raw(&record["entry"].to_string())]));
        assert_eq!(r.replay_frame(), v["control"]["replay"]["json"].as_str().unwrap().as_bytes());
    }

    #[test]
    fn the_oldest_go_first_past_64_entries_or_16_kib() {
        let mut r = Records::default();
        for i in 0..70 {
            r.record(raw(&i.to_string()));
        }
        assert_eq!(r.entries.len(), 64);
        assert_eq!(r.entries.front().unwrap().get(), "6");
        assert!(r.lost(), "the six pushed out are lost: a replay can't give them back");
        assert!(r.holds_any());
        let big = format!("\"{}\"", "x".repeat(10_000));
        r.record(raw(&big));
        r.record(raw(&big));
        assert!(r.bytes <= MAX_BYTES);
        assert_eq!(r.entries.len(), 1, "the second big entry pushed out everything else");
        assert!(!r.record(raw(&format!("\"{}\"", "x".repeat(MAX_BYTES)))), "one entry over 16 KiB alone");
        assert!(r.replace(vec![]));
        assert!(r.is_empty());
        assert!(!r.lost(), "a replace that fits clears the lost mark too");
        assert_eq!(r.replay_frame(), b"{\"op\":\"replay\",\"entries\":[]}");
        for i in 0..64 {
            r.record(raw(&i.to_string()));
        }
        assert!(!r.lost(), "64 exactly: nothing pushed out");
    }

    #[test]
    fn an_entry_too_big_to_keep_still_counts_as_held_until_a_replace() {
        let mut r = Records::default();
        assert!(!r.holds_any());
        assert!(!r.record(raw(&format!("\"{}\"", "x".repeat(MAX_BYTES)))));
        assert!(r.is_empty(), "nothing kept");
        assert!(r.holds_any(), "but a tightening exists that a replay can't give back");
        assert!(r.lost());
        r.record(raw("1"));
        assert!(r.holds_any() && r.lost(), "a later entry doesn't make up for it");
        assert!(r.replace(vec![]));
        assert!(!r.holds_any() && !r.lost(), "a replace with none drops all of them, the lost one too");
    }

    #[test]
    fn a_replace_swaps_the_whole_set_as_the_vectors_have_it() {
        let v: serde_json::Value = serde_json::from_str(include_str!("../tests/vectors/contract-2.json")).unwrap();
        let mut r = Records::default();
        for i in 0..5 {
            r.record(raw(&i.to_string()));
        }
        let frame: serde_json::Value = serde_json::from_str(v["control"]["replace"]["json"].as_str().unwrap()).unwrap();
        let entries: Vec<Box<RawValue>> =
            frame["entries"].as_array().unwrap().iter().map(|e| raw(&e.to_string())).collect();
        assert!(r.replace(entries));
        let replay: serde_json::Value = serde_json::from_slice(&r.replay_frame()).unwrap();
        assert_eq!(replay["entries"], frame["entries"], "exactly the new set, nothing of the old");
    }

    #[test]
    fn a_replace_over_the_bounds_keeps_what_was_held_and_marks_it_lost() {
        let mut r = Records::default();
        r.record(raw("\"kept\""));
        let too_many: Vec<Box<RawValue>> = (0..(MAX_ENTRIES + 1)).map(|i| raw(&i.to_string())).collect();
        assert!(!r.replace(too_many));
        assert_eq!(r.entries.len(), 1, "never less than it held");
        assert_eq!(r.entries.front().unwrap().get(), "\"kept\"");
        assert!(r.lost(), "the runtime's set couldn't be kept: counted as held");
        assert!(!r.replace(vec![raw(&format!("\"{}\"", "x".repeat(MAX_BYTES)))]));
        assert_eq!(r.entries.len(), 1);
    }

    // the bounds are the vectors' (the Reviewer's L4 on #634): the runtime and the shim keep records by one rule
    #[test]
    fn the_bounds_are_the_vectors() {
        let v: serde_json::Value = serde_json::from_str(include_str!("../tests/vectors/contract-2.json")).unwrap();
        assert_eq!(v["recordsBounds"]["maxEntries"].as_u64(), Some(MAX_ENTRIES as u64));
        assert_eq!(v["recordsBounds"]["maxBytes"].as_u64(), Some(MAX_BYTES as u64));
    }
}
