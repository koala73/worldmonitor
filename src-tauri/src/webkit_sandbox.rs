//! Turns on WebKitGTK's bubblewrap sandbox for web content on Linux (#12229).
//!
//! The app links the webkit2gtk-4.1 API. There WebKit sandboxes its web
//! processes only when the embedder calls
//! `webkit_web_context_set_sandbox_enabled(TRUE)` or the environment carries
//! `WEBKIT_FORCE_SANDBOX=1`. wry and Tauri create their web contexts
//! internally and never call the function, so the variable, which every web
//! context reads when it is created, is the only switch the app can reach
//! before the first web process starts.
//!
//! WebKit aborts the whole app when it cannot start a sandboxed web process,
//! so the variable is set only when:
//! - the bwrap WebKit will run starts a sandbox with fresh namespaces;
//! - the xdg-dbus-proxy WebKit starts beside a sandboxed web process exists;
//! - the last launch of this version that turned the sandbox on loaded a page.
//!
//! A user who sets `WEBKIT_FORCE_SANDBOX` or
//! `WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS` keeps their choice.

use std::ffi::OsString;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

pub const FORCE_SANDBOX_VAR: &str = "WEBKIT_FORCE_SANDBOX";
pub const DISABLE_SANDBOX_VAR: &str = "WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS";
/// Each launch that turns the sandbox on records its version in
/// `webkit-sandbox-pending.<pid>` and removes only that file once a page loads.
const PENDING_PREFIX: &str = "webkit-sandbox-pending.";

pub struct Tools {
    pub bwrap: PathBuf,
    pub dbus_proxy: PathBuf,
    pub probe_timeout: Duration,
    pub app_running: fn(u32) -> bool,
}

impl Tools {
    pub fn for_this_build(appimage: bool) -> Self {
        // The AppImage's WebKit has its "/usr" strings rewritten to "././" and
        // runs these relative to its working directory, $APPDIR/usr, where
        // scripts/repack-linux-appimage.sh installs them. Probe the same paths.
        let (bwrap, dbus_proxy) = if appimage {
            ("././/bin/bwrap", "././/bin/xdg-dbus-proxy")
        } else {
            ("/usr/bin/bwrap", "/usr/bin/xdg-dbus-proxy")
        };
        Self {
            bwrap: PathBuf::from(bwrap),
            dbus_proxy: PathBuf::from(dbus_proxy),
            probe_timeout: Duration::from_secs(5),
            app_running: same_app_running,
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum Decision {
    Enable,
    UserSet(&'static str),
    Unavailable(String),
}

impl Decision {
    pub fn log_entry(&self) -> (&'static str, String) {
        match self {
            Decision::Enable => (
                "INFO",
                "WebKit web content runs in the bubblewrap sandbox".to_string(),
            ),
            Decision::UserSet(var) => (
                "INFO",
                format!("WebKit sandbox left to the user's {var} setting"),
            ),
            Decision::Unavailable(reason) => (
                "WARN",
                format!("WebKit web content runs without the bubblewrap sandbox: {reason}"),
            ),
        }
    }
}

/// Decides whether to turn the sandbox on. On `Enable` it has recorded the
/// attempt in `state_dir`; the caller sets the variable and calls
/// [`confirm_page_loaded`] once a page has loaded.
pub fn decide(
    env_var: impl Fn(&str) -> Option<OsString>,
    tools: &Tools,
    state_dir: Option<&Path>,
    version: &str,
) -> Decision {
    for var in [FORCE_SANDBOX_VAR, DISABLE_SANDBOX_VAR] {
        if env_var(var).is_some() {
            return Decision::UserSet(var);
        }
    }

    let Some(state_dir) = state_dir else {
        return Decision::Unavailable("no data directory to record the attempt in".to_string());
    };
    if failed_attempt(state_dir, version, tools.app_running) {
        return Decision::Unavailable(format!(
            "a launch of {version} with the sandbox on never loaded a page, so it stays off \
             until the next version (delete {} to try again)",
            state_dir.join(format!("{PENDING_PREFIX}*")).display()
        ));
    }

    if !is_executable_file(&tools.dbus_proxy) {
        return Decision::Unavailable(format!("{} is missing", tools.dbus_proxy.display()));
    }
    if let Err(reason) = probe(&tools.bwrap, tools.probe_timeout) {
        return Decision::Unavailable(format!("bubblewrap probe failed: {reason}"));
    }

    // Another launch scanning the directory must never see a half-written
    // record, so the record appears under its name only once complete.
    let pending = own_record(state_dir);
    let partial = state_dir.join(format!(".webkit-sandbox-attempt.{}", std::process::id()));
    if let Err(err) = fs::create_dir_all(state_dir)
        .and_then(|()| fs::write(&partial, version))
        .and_then(|()| fs::rename(&partial, &pending))
    {
        let _ = fs::remove_file(&partial);
        return Decision::Unavailable(format!(
            "could not record the attempt in {}: {err}",
            pending.display()
        ));
    }
    Decision::Enable
}

/// Whether `pid` is another running copy of this app. Each AppImage launch
/// mounts its own copy of the binary, so the process name is compared rather
/// than the executable path.
fn same_app_running(pid: u32) -> bool {
    pid != std::process::id()
        && fs::read(format!("/proc/{pid}/comm"))
            .is_ok_and(|comm| fs::read("/proc/self/comm").is_ok_and(|own| own == comm))
}

/// Whether a launch of `version` that turned the sandbox on is gone without
/// loading a page. A copy of the app that is still starting
/// has not had time to load one. Records of other versions are removed.
fn failed_attempt(state_dir: &Path, version: &str, app_running: fn(u32) -> bool) -> bool {
    let Ok(entries) = fs::read_dir(state_dir) else {
        return false;
    };
    let mut failed = false;
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(pid) = name.to_str().and_then(|n| n.strip_prefix(PENDING_PREFIX)) else {
            continue;
        };
        if fs::read_to_string(entry.path()).map_or(true, |recorded| recorded.trim() != version) {
            let _ = fs::remove_file(entry.path());
        } else if !pid.parse().is_ok_and(app_running) {
            failed = true;
        }
    }
    failed
}

fn own_record(state_dir: &Path) -> PathBuf {
    state_dir.join(format!("{PENDING_PREFIX}{}", std::process::id()))
}

pub fn confirm_page_loaded(state_dir: &Path) {
    let _ = fs::remove_file(own_record(state_dir));
}

fn is_executable_file(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    fs::metadata(path).is_ok_and(|meta| meta.is_file() && meta.permissions().mode() & 0o111 != 0)
}

/// Starts a sandbox with the namespaces WebKit asks bwrap for and runs `true`.
fn probe(bwrap: &Path, timeout: Duration) -> Result<(), String> {
    let mut child = Command::new(bwrap)
        .args([
            "--die-with-parent",
            "--unshare-uts",
            "--unshare-ipc",
            "--unshare-pid",
            "--unshare-net",
            "--ro-bind",
            "/",
            "/",
            "--dev",
            "/dev",
            "--proc",
            "/proc",
            "--",
            "true",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|err| format!("{}: {err}", bwrap.display()))?;

    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(10)),
            Ok(None) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!(
                    "{} did not finish within {timeout:?}",
                    bwrap.display()
                ));
            }
            Err(err) => return Err(format!("{}: {err}", bwrap.display())),
        }
    };
    if status.success() {
        return Ok(());
    }
    let mut stderr = String::new();
    if let Some(mut pipe) = child.stderr.take() {
        let _ = pipe.read_to_string(&mut stderr);
    }
    let detail = stderr.lines().next().unwrap_or("").trim();
    Err(if detail.is_empty() {
        format!("{} exited with {status}", bwrap.display())
    } else {
        detail.to_string()
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;
    use std::sync::{Mutex, MutexGuard};

    // A fork from one test thread while another holds a fake bwrap open for
    // writing makes the exec fail with ETXTBSY, so writes and spawns take turns.
    static SCRIPT_LOCK: Mutex<()> = Mutex::new(());

    fn script_lock() -> MutexGuard<'static, ()> {
        SCRIPT_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    struct Fixture {
        dir: PathBuf,
        tools: Tools,
    }

    impl Fixture {
        /// `bwrap_body` is the shell body of the fake bwrap. It appends a line
        /// to `ran` each time it runs.
        fn new(name: &str, bwrap_body: &str) -> Self {
            let _lock = script_lock();
            let dir = std::env::temp_dir()
                .join(format!("wm-webkit-sandbox-{name}-{}", std::process::id()));
            let _ = fs::remove_dir_all(&dir);
            fs::create_dir_all(&dir).unwrap();
            let bwrap = dir.join("bwrap");
            let ran = dir.join("ran");
            write_script(
                &bwrap,
                &format!("echo \"$@\" >> '{}'\n{bwrap_body}", ran.display()),
            );
            let dbus_proxy = dir.join("xdg-dbus-proxy");
            write_script(&dbus_proxy, "exit 0");
            Fixture {
                tools: Tools {
                    bwrap,
                    dbus_proxy,
                    probe_timeout: Duration::from_millis(500),
                    app_running: |_| false,
                },
                dir,
            }
        }

        fn state(&self) -> PathBuf {
            self.dir.join("state")
        }

        fn probe_runs(&self) -> usize {
            fs::read_to_string(self.dir.join("ran"))
                .map(|s| s.lines().count())
                .unwrap_or(0)
        }

        fn pending(&self) -> Option<String> {
            fs::read_to_string(own_record(&self.state())).ok()
        }

        fn decide(&self, env: &[(&str, &str)], version: &str) -> Decision {
            let env: Vec<(String, OsString)> = env
                .iter()
                .map(|(k, v)| (k.to_string(), OsString::from(v)))
                .collect();
            let _lock = script_lock();
            decide(
                |name| env.iter().find(|(k, _)| k == name).map(|(_, v)| v.clone()),
                &self.tools,
                Some(&self.state()),
                version,
            )
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.dir);
        }
    }

    fn write_script(path: &Path, body: &str) {
        fs::write(path, format!("#!/bin/sh\n{body}\n")).unwrap();
        fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
    }

    fn is_unavailable_with(decision: &Decision, needle: &str) -> bool {
        matches!(decision, Decision::Unavailable(reason) if reason.contains(needle))
    }

    #[test]
    fn enables_when_the_probe_passes_and_records_the_attempt() {
        let fx = Fixture::new("enable", "exit 0");
        assert_eq!(fx.decide(&[], "2.11.12"), Decision::Enable);
        assert_eq!(fx.probe_runs(), 1);
        assert_eq!(fx.pending().as_deref(), Some("2.11.12"));
    }

    #[test]
    fn probe_asks_for_the_namespaces_webkit_uses() {
        let fx = Fixture::new("args", "exit 0");
        fx.decide(&[], "2.11.12");
        let args = fs::read_to_string(fx.dir.join("ran")).unwrap();
        for flag in [
            "--unshare-pid",
            "--unshare-net",
            "--unshare-ipc",
            "--unshare-uts",
            "--proc /proc",
        ] {
            assert!(args.contains(flag), "probe args {args:?} lack {flag}");
        }
    }

    #[test]
    fn leaves_a_user_choice_alone_without_probing() {
        for var in [FORCE_SANDBOX_VAR, DISABLE_SANDBOX_VAR] {
            let fx = Fixture::new("user", "exit 0");
            assert_eq!(fx.decide(&[(var, "1")], "2.11.12"), Decision::UserSet(var));
            assert_eq!(fx.probe_runs(), 0);
            assert_eq!(fx.pending(), None);
        }
    }

    #[test]
    fn stays_off_when_bwrap_cannot_create_namespaces() {
        let fx = Fixture::new(
            "noperm",
            "echo 'bwrap: No permissions to create new namespace' >&2; exit 1",
        );
        let decision = fx.decide(&[], "2.11.12");
        assert!(
            is_unavailable_with(&decision, "No permissions to create new namespace"),
            "{decision:?}"
        );
        assert_eq!(fx.pending(), None);
    }

    #[test]
    fn stays_off_when_bwrap_is_missing() {
        let mut fx = Fixture::new("nobwrap", "exit 0");
        fx.tools.bwrap = fx.dir.join("absent-bwrap");
        let decision = fx.decide(&[], "2.11.12");
        assert!(
            is_unavailable_with(&decision, "absent-bwrap"),
            "{decision:?}"
        );
        assert_eq!(fx.pending(), None);
    }

    #[test]
    fn stays_off_when_the_probe_hangs() {
        let fx = Fixture::new("hang", "exec sleep 30");
        let started = Instant::now();
        let decision = fx.decide(&[], "2.11.12");
        assert!(
            is_unavailable_with(&decision, "did not finish"),
            "{decision:?}"
        );
        assert!(started.elapsed() < Duration::from_secs(10));
    }

    #[test]
    fn stays_off_without_xdg_dbus_proxy() {
        let mut fx = Fixture::new("nodbus", "exit 0");
        fx.tools.dbus_proxy = fx.dir.join("absent-xdg-dbus-proxy");
        let decision = fx.decide(&[], "2.11.12");
        assert!(
            is_unavailable_with(&decision, "absent-xdg-dbus-proxy"),
            "{decision:?}"
        );
        assert_eq!(fx.probe_runs(), 0);
    }

    #[test]
    fn stays_off_for_a_version_whose_sandboxed_launch_never_loaded_a_page() {
        let fx = Fixture::new("crashed", "exit 0");
        assert_eq!(fx.decide(&[], "2.11.12"), Decision::Enable);
        // That launch died before any page loaded, so nothing confirmed it.
        let decision = fx.decide(&[], "2.11.12");
        assert!(
            is_unavailable_with(&decision, "never loaded a page"),
            "{decision:?}"
        );
        // Overlapping launches can each leave a record, so the hint names them all.
        let every_record = fx.state().join("webkit-sandbox-pending.*");
        assert!(
            is_unavailable_with(&decision, &format!("delete {}", every_record.display())),
            "{decision:?}"
        );
        assert_eq!(fx.probe_runs(), 1);
        // A later launch of the same version stays off as well.
        assert!(is_unavailable_with(
            &fx.decide(&[], "2.11.12"),
            "never loaded a page"
        ));
    }

    #[test]
    fn a_second_instance_started_while_the_first_loads_keeps_the_sandbox() {
        let mut fx = Fixture::new("concurrent", "exit 0");
        assert_eq!(fx.decide(&[], "2.11.12"), Decision::Enable);
        // The first instance is still running and has not loaded a page yet.
        fx.tools.app_running = |_| true;
        assert_eq!(fx.decide(&[], "2.11.12"), Decision::Enable);
        assert_eq!(fx.probe_runs(), 2);
    }

    #[test]
    fn a_record_appears_only_once_it_is_complete() {
        let fx = Fixture::new("atomic", "exit 0");
        assert_eq!(fx.decide(&[], "2.11.12"), Decision::Enable);
        let names: Vec<String> = fs::read_dir(fx.state())
            .unwrap()
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .collect();
        assert_eq!(
            names,
            [format!("webkit-sandbox-pending.{}", std::process::id())]
        );
    }

    #[test]
    fn each_launch_records_its_attempt_under_its_own_pid() {
        let fx = Fixture::new("pid", "exit 0");
        assert_eq!(fx.decide(&[], "2.11.12"), Decision::Enable);
        let record = fx
            .state()
            .join(format!("webkit-sandbox-pending.{}", std::process::id()));
        assert_eq!(fs::read_to_string(record).unwrap(), "2.11.12");
    }

    #[test]
    fn only_another_running_copy_of_the_app_counts_as_a_launch_in_progress() {
        assert!(!same_app_running(std::process::id()));
        let _lock = script_lock();
        let mut other = Command::new("sleep").arg("5").spawn().unwrap();
        assert!(!same_app_running(other.id()));
        let _ = other.kill();
        let _ = other.wait();
        assert!(!same_app_running(other.id()));
    }

    #[test]
    fn a_page_load_leaves_another_launchs_attempt_alone() {
        let fx = Fixture::new("foreign", "exit 0");
        fs::create_dir_all(fx.state()).unwrap();
        let other = fx.state().join("webkit-sandbox-pending.999999");
        fs::write(&other, "2.11.12").unwrap();
        confirm_page_loaded(&fx.state());
        assert!(other.exists());
        // That launch never loaded a page, so this version stays off.
        assert!(is_unavailable_with(
            &fx.decide(&[], "2.11.12"),
            "never loaded a page"
        ));
    }

    #[test]
    fn a_new_version_tries_the_sandbox_again() {
        let fx = Fixture::new("upgrade", "exit 0");
        assert_eq!(fx.decide(&[], "2.11.12"), Decision::Enable);
        let old = fx.state().join("webkit-sandbox-pending.999999");
        fs::write(&old, "2.11.12").unwrap();
        assert_eq!(fx.decide(&[], "2.11.13"), Decision::Enable);
        assert_eq!(fx.pending().as_deref(), Some("2.11.13"));
        assert!(!old.exists());
    }

    #[test]
    fn a_loaded_page_keeps_the_sandbox_on_for_later_launches() {
        let fx = Fixture::new("confirmed", "exit 0");
        assert_eq!(fx.decide(&[], "2.11.12"), Decision::Enable);
        confirm_page_loaded(&fx.state());
        assert_eq!(fx.pending(), None);
        assert_eq!(fx.decide(&[], "2.11.12"), Decision::Enable);
    }

    #[test]
    fn stays_off_without_a_data_directory() {
        let fx = Fixture::new("nostate", "exit 0");
        let decision = decide(|_| None, &fx.tools, None, "2.11.12");
        assert!(
            is_unavailable_with(&decision, "no data directory"),
            "{decision:?}"
        );
        assert_eq!(fx.probe_runs(), 0);
    }

    #[test]
    fn appimage_builds_probe_the_cwd_relative_paths_webkit_runs() {
        let tools = Tools::for_this_build(true);
        assert_eq!(tools.bwrap, Path::new("././/bin/bwrap"));
        assert_eq!(tools.dbus_proxy, Path::new("././/bin/xdg-dbus-proxy"));
        let tools = Tools::for_this_build(false);
        assert_eq!(tools.bwrap, Path::new("/usr/bin/bwrap"));
        assert_eq!(tools.dbus_proxy, Path::new("/usr/bin/xdg-dbus-proxy"));
    }
}
