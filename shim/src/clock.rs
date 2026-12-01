//! The time the shim's deadlines are read by: the attach's (attach_until), the handshake limit taken from it, the
//! daemon's spawn time compared with it, and the start lock's wait against it. One clock for all of them: the real one,
//! but for a test's own, set for its thread, which a test holds still while a slow machine runs its stand-in, so a
//! deadline says what the shim does, never how fast the machine is.
use std::time::Instant;

#[cfg(not(test))]
pub fn now() -> Instant {
    Instant::now()
}

#[cfg(test)]
pub fn now() -> Instant {
    TEST.with(|c| c.borrow().as_ref().map_or_else(Instant::now, |f| f()))
}

#[cfg(test)]
thread_local! {
    // A test's own clock for this thread: none, the real one.
    pub static TEST: std::cell::RefCell<Option<Box<dyn Fn() -> Instant>>> = const { std::cell::RefCell::new(None) };
}
