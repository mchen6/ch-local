//! The shim's own JSON-RPC answers: the crash answer, for a request relayed
//! and never answered when the connection is lost without a drain. The id
//! is the request's original bytes, unchanged.

fn one(id: &[u8], may_have_run: bool) -> Vec<u8> {
    // mayHaveRun false: a request held past a drain's bound, which never
    // reached the runtime (vectors.json drainOverflowAnswer)
    let message = if may_have_run {
        "countinghouse's runtime restarted before answering; the call may have run"
    } else {
        "countinghouse's runtime restarted before this was sent; the call did not run"
    };
    let mut out = Vec::with_capacity(256);
    out.extend_from_slice(b"{\"jsonrpc\":\"2.0\",\"id\":");
    out.extend_from_slice(id);
    out.extend_from_slice(b",\"error\":{\"code\":-32603,\"message\":");
    out.extend_from_slice(serde_json::to_string(message).expect("a string serialises").as_bytes());
    out.extend_from_slice(
        b",\"data\":{\"countinghouse/code\":\"RUNTIME_RESTARTED\",\"retryable\":true,\"mayHaveRun\":",
    );
    out.extend_from_slice(if may_have_run { &b"true"[..] } else { &b"false"[..] });
    out.extend_from_slice(b"}}}");
    out
}

/// A session refused because this shim lost one of its tightenings (the
/// vectors' sessionTighteningsLostAnswer, exact apart from the id).
pub fn tightenings_lost(id: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(400 + id.len());
    out.extend_from_slice(b"{\"jsonrpc\":\"2.0\",\"id\":");
    out.extend_from_slice(id);
    out.extend_from_slice(b",\"error\":{\"code\":-32603,\"message\":\"this session's own limits or refusals can no longer be kept, so its requests are refused rather than run without them; start a new session (restart your client, or open a new conversation)\",\"data\":{\"countinghouse/code\":\"SESSION_TIGHTENINGS_LOST\",\"countinghouse/kind\":\"runtime\"}}}");
    out
}

/// A mid-session fallback refused because this shim holds records (the
/// vectors' sessionCantFallBackAnswer, exact apart from the id).
pub fn cant_fall_back(id: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(320);
    out.extend_from_slice(b"{\"jsonrpc\":\"2.0\",\"id\":");
    out.extend_from_slice(id);
    out.extend_from_slice(b",\"error\":{\"code\":-32603,\"message\":\"countinghouse's shared runtime failed, and this session can't move to a runtime of its own without losing a limit or a refusal it holds: restart the session\",\"data\":{\"countinghouse/code\":\"SESSION_CANT_FALL_BACK\",\"retryable\":false}}}");
    out
}

/// The crash answer for a request with these id bytes.
pub fn crash(id: &[u8], may_have_run: bool) -> Vec<u8> {
    one(id, may_have_run)
}

/// For a batch: an array of crash answers, one per member that had an id;
/// None for a batch with no request in it, which JSON-RPC answers with
/// nothing at all.
pub fn crash_batch(ids: &[Vec<u8>], may_have_run: bool) -> Option<Vec<u8>> {
    if ids.is_empty() {
        return None;
    }
    let mut out = vec![b'['];
    for (i, id) in ids.iter().enumerate() {
        if i > 0 {
            out.push(b',');
        }
        out.extend_from_slice(&one(id, may_have_run));
    }
    out.push(b']');
    Some(out)
}

pub fn error(id: &[u8], code: i32, message: &str) -> Vec<u8> {
    let mut out = b"{\"jsonrpc\":\"2.0\",\"id\":".to_vec();
    out.extend_from_slice(id);
    out.extend_from_slice(format!(",\"error\":{{\"code\":{code},\"message\":").as_bytes());
    out.extend_from_slice(serde_json::to_string(message).expect("a string serialises").as_bytes());
    out.extend_from_slice(b"}}");
    out
}

/// A client line over the bound, discarded unread, so with no id
/// (vectors.json tooLongLineAnswer).
pub fn too_long(limit: usize) -> Vec<u8> {
    too_long_for(b"null", limit)
}

/// A request read whole and then found too large for the connection (a
/// line held under the default bound, then a WELCOME granting less): the
/// same answer, with the request's own id.
pub fn too_long_for(id: &[u8], limit: usize) -> Vec<u8> {
    error(id, -32600, &format!("the request is larger than countinghouse accepts ({limit} bytes)"))
}

/// A request while the shim can't reach the runtime (contract 2, section 1,
/// "If it still can't attach"). The reason is the shim's own text, its
/// control characters removed and its length capped.
pub fn unreachable(id: &[u8], reason: &str) -> Vec<u8> {
    unreachable_with(id, reason, &None)
}

/// The home's own status command for a line (the reviewer, 11-21: a command
/// that runs): `node "<root>/bin/ch-local.js" status`, as ch-local's launcher
/// form says it. None for a path a terminal would not read plainly (a quote,
/// a backtick, a dollar, a control character): the line keeps its words.
pub fn status_command(root: &std::path::Path) -> Option<String> {
    launcher_command(root, "status")
}

/// The home's own restart command, as status_command builds its own.
pub fn restart_command(root: &std::path::Path) -> Option<String> {
    launcher_command(root, "restart")
}

fn launcher_command(root: &std::path::Path, verb: &str) -> Option<String> {
    let launcher = root.join("bin").join("ch-local.js");
    // (only a launcher that is there: a partial install or a moved home
    // names none -- the medium, 4)
    if !launcher.is_file() {
        return None;
    }
    let s = launcher.to_str()?;
    if s.chars().any(|c| unsafe_in_command(c) && !(cfg!(windows) && c == '\\')) {
        return None;
    }
    Some(format!("node \"{s}\" {verb}"))
}

/// The line for a runtime of another release (an unproven PROTOCOL refusal: which side is behind can't be trusted from
/// it, so `status`, which reads trusted local files, says which): business's words, 11-30.
pub fn different_releases_line(status: &Option<String>, restart: &Option<String>) -> String {
    // (each command in its runnable form when it resolves, else its bare name: one that resolves never lost for the other)
    let restart = restart.as_ref().map_or_else(|| "ch-local restart".to_string(), |r| format!("`{r}`"));
    let status = status.as_ref().map_or_else(|| "ch-local status".to_string(), |s| format!("`{s}`"));
    format!(
        "countinghouse's runtime and this session are different releases: restart the shared runtime ({restart}) and this client; {status} says which one is behind"
    )
}

/// The answer to a request while a runtime of another release refuses this shim (still retried: an unproven refusal never
/// ends a session).
pub fn different_releases(id: &[u8], status: &Option<String>, restart: &Option<String>) -> Vec<u8> {
    error(id, -32603, &different_releases_line(status, restart))
}

/// A character a terminal would not read plainly in a printed command:
/// ch-local's own set (lib/command-line.js UNSAFE: quotes, a backtick, a
/// dollar, a percent, a bang, a caret, the typographic quotes PowerShell
/// reads as quotes, and the controls, bidi and invisible marks a terminal
/// shows as nothing -- the medium, 1). Windows' backslash is its separator.
fn unsafe_in_command(c: char) -> bool {
    c.is_control()
        || matches!(c, '"' | '`' | '$' | '\\' | '%' | '!' | '^')
        || matches!(c as u32,
            0x00AD | 0x034F | 0x061C | 0x115F | 0x1160 | 0x17B4 | 0x17B5 | 0x180B..=0x180F
            | 0x2018..=0x201F | 0x200B..=0x200F | 0x2028 | 0x2029 | 0x202A..=0x202E | 0x2060..=0x2069
            | 0x3164 | 0xFE00..=0xFE0F | 0xFEFF | 0xFFA0 | 0xFFF0..=0xFFFB | 0xE0000..=0xE007F)
}

/// unreachable, naming `status` (status_command) when it is given.
pub fn unreachable_with(id: &[u8], reason: &str, status: &Option<String>) -> Vec<u8> {
    let reason: String = reason.chars().filter(|c| !c.is_control()).take(300).collect();
    let then = match status {
        Some(cmd) => format!("run `{cmd}` in your own terminal to see why"),
        None => "countinghouse's status in your own terminal says why".to_string(),
    };
    error(
        id,
        -32603,
        &format!("countinghouse could not reach its shared runtime ({reason}); try again; if it keeps failing, {then}"),
    )
}

/// Text a peer or a path gave, put in a line: control characters out (as unreachable_with's reason).
fn plain(s: &str) -> String {
    s.chars().filter(|c| !c.is_control()).collect()
}

/// A Windows read that failed (trust.rs NO_SID, NO_ACL): no cause the user can fix. None for any other trust failure,
/// which the user can.
#[derive(Clone, Copy)]
enum WindowsUnread {
    Sid,
    Acl,
}

fn windows_unread(why: &str) -> Option<WindowsUnread> {
    if why.starts_with(crate::trust::NO_SID) {
        Some(WindowsUnread::Sid)
    } else if why == crate::trust::NO_ACL {
        Some(WindowsUnread::Acl)
    } else {
        None
    }
}

/// Business's words, 12-17: at the start, and later in the session (which did start); an access list's path last, after
/// the whole fixed part, so a cut takes only the path.
fn windows_line(unread: WindowsUnread, path: &str, at_start: bool) -> String {
    match (unread, at_start) {
        (WindowsUnread::Sid, true) => {
            "Windows couldn't read who this user is, so countinghouse didn't start. Trying again is unlikely to help."
                .to_string()
        }
        (WindowsUnread::Sid, false) => "countinghouse could not reach its shared runtime: Windows couldn't read who \
             this user is. Trying again is unlikely to help."
            .to_string(),
        (WindowsUnread::Acl, true) => format!("{STARTUP_WINDOWS_ACL}{}", plain(path)),
        (WindowsUnread::Acl, false) => format!(
            "countinghouse could not reach its shared runtime: Windows couldn't read an access list. Trying again is \
             unlikely to help. {}",
            plain(path)
        ),
    }
}

/// The answer to a session's initialize when the attach failed: business's words, 12-17. Claude Code shows a model only
/// the first 200 characters of an error answering initialize (measured on 2.1.348, 12-16), so the action comes first
/// and the variable detail last, and no command stands in them (named in words: a command is never cut). None: what
/// the session's other requests get.
pub fn startup_line(e: &crate::attach::AttachError) -> Option<String> {
    use crate::attach::{AttachError, Stopped};
    Some(match e {
        AttachError::DifferentReleases | AttachError::Stop(Stopped::Protocol) => STARTUP_DIFFERENT_RELEASES.to_string(),
        AttachError::GaveUp(_) => STARTUP_NO_ANSWER.to_string(),
        AttachError::Stop(Stopped::Untrusted { path, why }) => match windows_unread(why) {
            Some(unread) => windows_line(unread, path, true),
            None => format!("{STARTUP_UNTRUSTED}{}: {}", plain(path), plain(why)),
        },
        AttachError::Stop(Stopped::Refused { code, message }) => {
            format!("{STARTUP_REFUSED}{}: {}", plain(code), plain(message))
        }
        AttachError::Stop(Stopped::Address { what, other_owner: true }) => {
            format!("{STARTUP_OTHER_OWNER}{}", plain(what))
        }
        AttachError::Stop(Stopped::Address { what, other_owner: false }) => {
            format!("{STARTUP_ADDRESS}{}", plain(what))
        }
        _ => return None,
    })
}

/// The start-up forms' fixed parts, each followed by its detail (none for the first two).
pub const STARTUP_DIFFERENT_RELEASES: &str = "countinghouse didn't start: this client and the shared runtime come from \
     different ch-local releases. Run ch-local's restart command, then restart this client.";
pub const STARTUP_NO_ANSWER: &str = "countinghouse didn't start: the shared runtime didn't answer in time (it may be \
     busy). Try again in a minute; if it keeps happening, run ch-local's status command.";
pub const STARTUP_UNTRUSTED: &str = "countinghouse didn't start; trying again won't help until this file is fixed: ";
pub const STARTUP_REFUSED: &str = "countinghouse didn't start: the shared runtime refused it. If ch-local was just \
     upgraded, restart this client; otherwise run ch-local's status command. Refused with ";
pub const STARTUP_OTHER_OWNER: &str = "countinghouse didn't start: another account on this computer holds the shared \
     runtime's address; trying again won't help until that is fixed. ";
pub const STARTUP_WINDOWS_ACL: &str =
    "countinghouse didn't start: Windows couldn't read an access list. Trying again is unlikely to help. ";
pub const STARTUP_ADDRESS: &str = "countinghouse didn't start: run ch-local's restart command, then restart this \
     client. The shared runtime's address file isn't as expected: ";

/// The answer to a session's other requests, said whole, for what the attach stopped for: business's words, 12-17. None:
/// the forms as before (unreachable_with, different_releases, still_starting).
pub fn session_line(
    e: &crate::attach::AttachError,
    status: &Option<String>,
    restart: &Option<String>,
) -> Option<String> {
    use crate::attach::{AttachError, Stopped};
    let AttachError::Stop(stopped) = e else { return None };
    Some(match stopped {
        Stopped::Untrusted { path, why } => match windows_unread(why) {
            Some(unread) => windows_line(unread, path, false),
            None => format!(
                "countinghouse could not reach its shared runtime ({}); trying again won't help until that is fixed",
                plain(&stopped.to_string())
            ),
        },
        Stopped::Refused { code, message } => {
            let status = status.as_ref().map_or_else(|| "ch-local status".to_string(), |s| format!("`{s}`"));
            format!(
                "countinghouse could not reach its shared runtime: it refused this session. If ch-local was just \
                 upgraded, restart this client; otherwise run {status} in your own terminal. Refused with {}: {}",
                plain(code),
                plain(message)
            )
        }
        Stopped::Address { what, other_owner: true } => format!(
            "countinghouse could not reach its shared runtime: another account on this computer holds its address; \
             trying again won't help until that is fixed. {}",
            plain(what)
        ),
        Stopped::Address { what, other_owner: false } => {
            let restart = restart.as_ref().map_or_else(|| "ch-local restart".to_string(), |r| format!("`{r}`"));
            format!(
                "countinghouse could not reach its shared runtime: its address file isn't as expected ({}). Restart the \
                 shared runtime ({restart}) and this client.",
                plain(what)
            )
        }
        Stopped::Protocol | Stopped::Other(_) => return None,
    })
}

/// The shared runtime's start still making progress when this session's wait came to its ceiling: said in business's
/// words, alone, never wrapped in "could not reach" (still retried, never a runtime of the session's own).
pub fn still_starting(id: &[u8]) -> Vec<u8> {
    error(id, -32603, crate::attach::STILL_STARTING)
}

/// A request past the in-flight table's bound: answered by the shim, never
/// forwarded.
pub fn too_many(id: &[u8]) -> Vec<u8> {
    error(id, -32603, "countinghouse has too many requests in flight on this session; try again")
}

#[cfg(test)]
mod tests {
    use super::*;

    // The start-up forms (business's words, 12-17): Claude Code shows a model only the first 200 characters of an error
    // answering initialize, so each starts with its fixed part, which names the action, then the detail; no command
    // stands in one (a command is never cut); and the fixed part, with a 60-character home's path where the detail
    // names one, stays inside 200
    #[test]
    fn the_start_up_forms_put_the_action_first_and_never_name_a_command() {
        use crate::attach::{AttachError, Stopped};
        let home = format!("/home/{}", "h".repeat(54));
        assert_eq!(home.chars().count(), 60);
        let file = format!("{home}/run/daemon/daemon.json");
        let socket = format!("{home}/run/daemon/s.sock");
        let cases: Vec<(AttachError, &str, &str)> = vec![
            (AttachError::DifferentReleases, STARTUP_DIFFERENT_RELEASES, ""),
            (AttachError::Stop(Stopped::Protocol), STARTUP_DIFFERENT_RELEASES, ""),
            (AttachError::GaveUp("28 s (the runtime is busy (draining))".into()), STARTUP_NO_ANSWER, ""),
            (
                AttachError::Stop(Stopped::Untrusted { path: file.clone(), why: "its mode is 0644, not 0600".into() }),
                STARTUP_UNTRUSTED,
                "its mode is 0644, not 0600",
            ),
            (
                AttachError::Stop(Stopped::Refused { code: "NEW_CODE".into(), message: "m".repeat(200) }),
                STARTUP_REFUSED,
                "NEW_CODE: ",
            ),
            (
                AttachError::Stop(Stopped::Address {
                    what: format!("{socket} is owned by uid 4294967294, not this user"),
                    other_owner: true,
                }),
                STARTUP_OTHER_OWNER,
                "not this user",
            ),
            (
                AttachError::Stop(Stopped::Address { what: format!("{socket} is not a socket"), other_owner: false }),
                STARTUP_ADDRESS,
                "is not a socket",
            ),
            (
                AttachError::Stop(Stopped::Untrusted { path: file.clone(), why: crate::trust::NO_ACL.into() }),
                STARTUP_WINDOWS_ACL,
                "daemon.json",
            ),
        ];
        for (e, fixed, detail) in &cases {
            let line = startup_line(e).unwrap();
            assert!(line.starts_with(fixed), "{line}");
            assert!(line.contains(detail), "{line}");
            assert!(!line.contains('`') && !line.contains("ch-local.js"), "a command in {line}");
            assert!(fixed.chars().count() <= 170, "{} for {fixed}", fixed.chars().count());
        }
        // the untrusted file: its path and what's wrong, after the fixed part, whole within 200 with a 60-character home
        let line = startup_line(&cases[3].0).unwrap();
        assert_eq!(line, format!("{STARTUP_UNTRUSTED}{file}: its mode is 0644, not 0600"));
        assert!(line.chars().count() <= 200, "{}", line.chars().count());
        // still starting keeps its own line; anything else said as before
        assert!(startup_line(&AttachError::StillStarting).is_none());
        assert!(startup_line(&AttachError::Stop(Stopped::Other("x".into()))).is_none());
    }

    // Windows' own reads that failed: no cause the user can fix, said so in business's words (12-17), at the start and
    // later in the session; an access list's path last, after the whole fixed part
    #[test]
    fn windows_reads_that_failed_say_trying_again_is_unlikely_to_help() {
        use crate::attach::{AttachError, Stopped};
        let path = r"C:\Users\u\AppData\Local\countinghouse\run\daemon\secret";
        let sid = AttachError::Stop(Stopped::Untrusted {
            path: path.into(),
            why: format!("{} (os error 5)", crate::trust::NO_SID),
        });
        let acl = AttachError::Stop(Stopped::Untrusted { path: path.into(), why: crate::trust::NO_ACL.into() });
        assert_eq!(
            startup_line(&sid).as_deref(),
            Some(
                "Windows couldn't read who this user is, so countinghouse didn't start. Trying again is unlikely to help."
            )
        );
        assert_eq!(
            session_line(&sid, &None, &None).as_deref(),
            Some(
                "countinghouse could not reach its shared runtime: Windows couldn't read who this user is. Trying again \
                 is unlikely to help."
            )
        );
        assert_eq!(
            startup_line(&acl),
            Some(format!(
                "countinghouse didn't start: Windows couldn't read an access list. Trying again is unlikely to help. {path}"
            ))
        );
        assert_eq!(
            session_line(&acl, &None, &None),
            Some(format!(
                "countinghouse could not reach its shared runtime: Windows couldn't read an access list. Trying again is \
                 unlikely to help. {path}"
            ))
        );
        assert!(startup_line(&acl).unwrap().starts_with(STARTUP_WINDOWS_ACL));
    }

    // the session's forms, said whole: the status slot is the home's own command, never `npx ...@latest`
    #[test]
    fn the_session_forms_name_the_homes_own_commands() {
        use crate::attach::{AttachError, Stopped};
        let status = Some(r#"node "/h/bin/ch-local.js" status"#.to_string());
        let restart = Some(r#"node "/h/bin/ch-local.js" restart"#.to_string());
        let refused = AttachError::Stop(Stopped::Refused { code: "NEW_CODE".into(), message: "m".into() });
        assert_eq!(
            session_line(&refused, &status, &restart).as_deref(),
            Some(
                "countinghouse could not reach its shared runtime: it refused this session. If ch-local was just \
                 upgraded, restart this client; otherwise run `node \"/h/bin/ch-local.js\" status` in your own \
                 terminal. Refused with NEW_CODE: m"
            )
        );
        let address =
            AttachError::Stop(Stopped::Address { what: "/h/s.sock is not a socket".into(), other_owner: false });
        assert_eq!(
            session_line(&address, &status, &restart).as_deref(),
            Some(
                "countinghouse could not reach its shared runtime: its address file isn't as expected (/h/s.sock is not \
                 a socket). Restart the shared runtime (`node \"/h/bin/ch-local.js\" restart`) and this client."
            )
        );
        // (a command that doesn't resolve: its bare name)
        assert!(session_line(&address, &status, &None).unwrap().contains("(ch-local restart)"));
        assert!(session_line(&refused, &None, &restart).unwrap().contains("run ch-local status in"));
        let other = AttachError::Stop(Stopped::Address {
            what: "/h/s.sock is owned by uid 1001, not this user".into(),
            other_owner: true,
        });
        assert_eq!(
            session_line(&other, &status, &restart).as_deref(),
            Some(
                "countinghouse could not reach its shared runtime: another account on this computer holds its address; \
                 trying again won't help until that is fixed. /h/s.sock is owned by uid 1001, not this user"
            )
        );
        let untrusted = AttachError::Stop(Stopped::Untrusted {
            path: "/h/run/daemon/secret".into(),
            why: "its mode is 0644, not 0600".into(),
        });
        let said = session_line(&untrusted, &status, &restart).unwrap();
        assert!(said.ends_with("not 0600); trying again won't help until that is fixed"), "{said}");
        assert!(!said.contains("try again;"), "{said}");
        // the rest as before
        assert!(session_line(&AttachError::Stop(Stopped::Protocol), &status, &restart).is_none());
        assert!(session_line(&AttachError::GaveUp("20 s (x)".into()), &status, &restart).is_none());
    }

    // No period after a variable detail, in any form, at the start or after (business's rule, 12-17): a period after a
    // path or a message can be read as part of it. A detail in parentheses ends with ")" before its period. Every
    // detail here ends with a marker, and each form is checked where the marker stands
    #[test]
    fn no_form_puts_a_period_after_a_variable_detail() {
        use crate::attach::{AttachError, Stopped};
        const END: &str = "~end";
        let errors = vec![
            AttachError::Stop(Stopped::Untrusted { path: format!("/h/f{END}"), why: format!("its mode is 0644{END}") }),
            AttachError::Stop(Stopped::Untrusted { path: format!("/h/f{END}"), why: crate::trust::NO_ACL.into() }),
            AttachError::Stop(Stopped::Untrusted {
                path: format!("/h/f{END}"),
                why: format!("{} (os error 5{END})", crate::trust::NO_SID),
            }),
            AttachError::Stop(Stopped::Refused { code: format!("C{END}"), message: format!("m{END}") }),
            AttachError::Stop(Stopped::Address { what: format!("/h/s{END}"), other_owner: true }),
            AttachError::Stop(Stopped::Address { what: format!("/h/s{END}"), other_owner: false }),
            AttachError::Stop(Stopped::Protocol),
            AttachError::DifferentReleases,
            AttachError::GaveUp(format!("20 s (x{END})")),
        ];
        // (the commands, which name no detail of the failure, in their bare form)
        let mut checked = 0;
        for e in &errors {
            for line in [startup_line(e), session_line(e, &None, &None)].into_iter().flatten() {
                for (at, _) in line.match_indices(END) {
                    assert!(!line[at + END.len()..].starts_with('.'), "a period after a detail: {line}");
                    checked += 1;
                }
            }
        }
        assert!(checked >= 12, "{checked} details checked");
    }

    #[test]
    fn the_too_long_answer_is_the_vectors() {
        let v: serde_json::Value = serde_json::from_str(include_str!("../tests/vectors/contract-2.json")).unwrap();
        let t = &v["tooLongLineAnswer"];
        assert_eq!(too_long(t["limit"].as_u64().unwrap() as usize), t["json"].as_str().unwrap().as_bytes());
    }

    // (the runtime's catalogue row for a session refused because it lost one
    // of its tightenings: one answer whichever side refuses, not the
    // cant-fall-back one)
    #[test]
    fn the_tightenings_lost_answer_is_the_vectors_in_these_words() {
        let v: serde_json::Value = serde_json::from_str(include_str!("../tests/vectors/contract-2.json")).unwrap();
        let want = v["sessionTighteningsLostAnswer"]["json"].as_str().unwrap();
        assert_eq!(String::from_utf8(tightenings_lost(b"7")).unwrap(), want);
        assert_eq!(
            want,
            r#"{"jsonrpc":"2.0","id":7,"error":{"code":-32603,"message":"this session's own limits or refusals can no longer be kept, so its requests are refused rather than run without them; start a new session (restart your client, or open a new conversation)","data":{"countinghouse/code":"SESSION_TIGHTENINGS_LOST","countinghouse/kind":"runtime"}}}"#
        );
    }

    #[test]
    fn the_unreachable_answer_keeps_no_control_character_and_is_valid_json() {
        let a = unreachable(b"\"x\"", "a\u{1b}[2Jb\nc");
        let v: serde_json::Value = serde_json::from_slice(&a).unwrap();
        assert_eq!(v["id"], "x");
        assert_eq!(v["error"]["code"], -32603);
        assert!(v["error"]["message"].as_str().unwrap().contains("(a[2Jbc)"));
    }

    /// The reviewer, 11-21: the line names a command that runs, the home's
    /// own launcher's status; a home no terminal reads plainly keeps the words
    #[test]
    fn the_unreachable_answer_names_the_homes_status_command() {
        let line = |root: &str| {
            let a = unreachable_with(b"1", "no answer", &status_command(std::path::Path::new(root)));
            let v: serde_json::Value = serde_json::from_slice(&a).unwrap();
            v["error"]["message"].as_str().unwrap().to_string()
        };
        // (a home with its launcher there)
        let mut b = [0u8; 6];
        getrandom::fill(&mut b).unwrap();
        let root = std::env::temp_dir()
            .join(format!("ch-shim-answer-{}", b.iter().map(|x| format!("{x:02x}")).collect::<String>()));
        std::fs::create_dir_all(root.join("bin")).unwrap();
        std::fs::write(root.join("bin").join("ch-local.js"), "").unwrap();
        let plain = line(root.to_str().unwrap());
        let want = format!(
            "if it keeps failing, run `node \"{}\" status` in your own terminal to see why",
            root.join("bin").join("ch-local.js").display()
        );
        let _ = std::fs::remove_dir_all(&root);
        assert!(plain.ends_with(&want), "{plain}");
        let words = "if it keeps failing, countinghouse's status in your own terminal says why";
        // (no launcher there: the words, never a command that fails)
        assert!(line("/nonexistent-home-for-a-test/.countinghouse").ends_with(words));
        // (a character a terminal would not read plainly: refused)
        for c in ['"', '^', '\u{2019}', '\u{202e}', '\u{200b}'] {
            assert!(unsafe_in_command(c), "{c:?}");
        }
        assert!(!unsafe_in_command('a') && !unsafe_in_command('/'));
    }

    // each command in its runnable form when it resolves, whatever the other does (the code review of the shim PR)
    #[test]
    fn the_different_releases_line_keeps_each_command_that_resolves() {
        let (st, rs) = (
            Some("node \"/h/bin/ch-local.js\" status".to_string()),
            Some("node \"/h/bin/ch-local.js\" restart".to_string()),
        );
        let both = different_releases_line(&st, &rs);
        assert!(
            both.contains("(`node \"/h/bin/ch-local.js\" restart`)")
                && both.contains("; `node \"/h/bin/ch-local.js\" status` says"),
            "{both}"
        );
        let one = different_releases_line(&st, &None);
        assert!(
            one.contains("(ch-local restart)") && one.contains("; `node \"/h/bin/ch-local.js\" status` says"),
            "{one}"
        );
        let answer: serde_json::Value = serde_json::from_slice(&different_releases(b"7", &None, &None)).unwrap();
        assert_eq!((answer["id"].as_i64(), answer["error"]["code"].as_i64()), (Some(7), Some(-32603)));
        assert_eq!(answer["error"]["message"].as_str(), Some(different_releases_line(&None, &None).as_str()));
    }

    /// The start-timeout fix's (a): the waiting session's ceiling, in business's words, alone
    #[test]
    fn a_start_still_making_progress_is_said_in_business_words_alone() {
        let v: serde_json::Value = serde_json::from_slice(&still_starting(b"7")).unwrap();
        assert_eq!(v["error"]["code"], -32603);
        assert_eq!(v["error"]["message"], "the shared runtime is still starting (the machine may be busy); try again");
    }
}
