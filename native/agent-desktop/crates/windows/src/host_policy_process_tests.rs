//! Real child-process checks: no UI Automation, desktop input, network, or user files.
use super::*;
use std::{
    fs,
    path::PathBuf,
    process::{Child, Command},
    thread,
    time::{Duration, Instant},
};

fn root() -> PathBuf {
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let path = std::env::temp_dir().join(format!(
        "cc-haha-native-policy-{}-{nonce}",
        std::process::id()
    ));
    fs::create_dir(&path).unwrap();
    path
}
fn spawn_probe(root: &std::path::Path, mode: &str, tier: &str) -> Child {
    let lock = root.join("computer-use.lock");
    fs::write(
        &lock,
        serde_json::to_vec(
            &serde_json::json!({"sessionId":"owned-product-session","pid":std::process::id()}),
        )
        .unwrap(),
    )
    .unwrap();
    let mut policy = serde_json::json!({
        "version":1,"sessionId":"owned-product-session","hostPid":std::process::id(),
        "lockPath":lock,"allowedApps":[{"bundleId":std::env::current_exe().unwrap(),"tier":tier}],
        "grantFlags":{"clipboardRead":false,"clipboardWrite":false,"systemKeyCombos":false},
        "globalDesktop":false,"expiresAt":if mode == "expired" { 1 } else { now_ms()+15_000 },
        "cancelFile":root.join("cancel")
    });
    if mode == "zero-grant-command" {
        policy["allowedApps"] = serde_json::json!([]);
    }
    if mode == "stash-error" {
        policy["nativeSessionId"] = serde_json::json!("owned-stash-test");
    }
    Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "host_policy::process_tests::child_probe",
            "--nocapture",
        ])
        .env(POLICY_ENV, policy.to_string())
        .env("AGENT_DESKTOP_HOME", root.join("private-native-stash"))
        .env("CC_HAHA_POLICY_PROBE_MODE", mode)
        .env("CC_HAHA_POLICY_PROBE_ROOT", root)
        .spawn()
        .unwrap()
}
fn wait_for(path: &std::path::Path) {
    let end = Instant::now() + Duration::from_secs(8);
    while !path.exists() {
        assert!(Instant::now() < end, "probe did not become ready");
        thread::sleep(Duration::from_millis(10));
    }
}
#[test]
fn child_probe() {
    let Ok(mode) = std::env::var("CC_HAHA_POLICY_PROBE_MODE") else {
        return;
    };
    let root = PathBuf::from(std::env::var_os("CC_HAHA_POLICY_PROBE_ROOT").unwrap());
    if mode == "expired" {
        assert!(check().is_err());
        return;
    }
    if mode == "stash-error" {
        crate::host_clipboard::verify_owned_write_error_without_clipboard_for_test();
        return;
    }
    if mode == "zero-grant-command" {
        validate_context(None).unwrap();
        let error = validate_command("find").unwrap_err();
        assert_eq!(error.code, ErrorCode::PolicyDenied);
        assert_eq!(error.disposition, DeliverySemantics::not_delivered());
        validate_command("list-apps").unwrap();
        validate_command("session").unwrap();
        return;
    }
    validate_context(None).unwrap();
    let own_pid = ProcessId::new(std::process::id());
    let token = crate::system::process_identity::token_for_pid(own_pid)
        .unwrap()
        .unwrap();
    process(own_pid, Some(&token), Tier::Read).unwrap();
    assert!(process(own_pid, Some("windows-proc-v1:1:1"), Tier::Read).is_err());
    assert!(clipboard(false).is_err());
    assert!(clipboard(true).is_err());
    assert!(global().is_err());
    if mode == "click-tier" {
        use agent_desktop_core::Action;
        for action in [
            Action::Click,
            Action::DoubleClick,
            Action::TripleClick,
            Action::ScrollTo,
        ] {
            process(own_pid, Some(&token), action_tier(&action)).unwrap();
        }
        assert!(
            with_command_tier("set-value", || process(own_pid, Some(&token), Tier::Read)).is_err(),
            "full command must refuse at target resolution before scrolling"
        );
        process(own_pid, Some(&token), Tier::Read).unwrap();
        for action in [
            Action::RightClick,
            Action::SetFocus,
            Action::Select("choice".into()),
            Action::SetValue("value".into()),
            Action::Toggle,
            Action::Check,
            Action::Uncheck,
            Action::Expand,
            Action::Collapse,
        ] {
            assert!(
                process(own_pid, Some(&token), action_tier(&action)).is_err(),
                "{} must require full",
                action.name()
            );
        }
        return;
    }
    if mode == "read-tier" {
        assert!(process(own_pid, Some(&token), Tier::Click).is_err());
        return;
    }
    process(own_pid, Some(&token), Tier::Full).unwrap();
    fs::write(root.join("ready"), b"ready").unwrap();
    let end = Instant::now() + Duration::from_secs(8);
    while !root.join("release").exists() {
        assert!(Instant::now() < end, "parent did not release probe");
        thread::sleep(Duration::from_millis(10));
    }
    if mode == "cancel" {
        assert!(check().is_err());
    } else {
        check().unwrap();
    }
}
#[test]
fn retained_legacy_lock_blocks_delete_and_write_until_child_exit() {
    let dir = root();
    let mut child = spawn_probe(&dir, "lock", "full");
    wait_for(&dir.join("ready"));
    assert!(fs::remove_file(dir.join("computer-use.lock")).is_err());
    assert!(
        std::fs::OpenOptions::new()
            .write(true)
            .open(dir.join("computer-use.lock"))
            .is_err()
    );
    fs::read(dir.join("computer-use.lock")).unwrap();
    fs::write(dir.join("release"), b"release").unwrap();
    assert!(child.wait().unwrap().success());
    fs::remove_file(dir.join("computer-use.lock")).unwrap();
    fs::remove_dir_all(dir).unwrap();
}
#[test]
fn cancellation_is_seen_after_start_without_releasing_the_host_lock() {
    let dir = root();
    let mut child = spawn_probe(&dir, "cancel", "full");
    wait_for(&dir.join("ready"));
    fs::write(dir.join("cancel"), b"cancel").unwrap();
    fs::write(dir.join("release"), b"release").unwrap();
    assert!(child.wait().unwrap().success());
    fs::remove_dir_all(dir).unwrap();
}
#[test]
fn read_tier_does_not_grant_click_or_write_and_expired_request_is_denied() {
    for (mode, tier) in [
        ("read-tier", "read"),
        ("click-tier", "click"),
        ("expired", "full"),
    ] {
        let dir = root();
        let mut child = spawn_probe(&dir, mode, tier);
        assert!(child.wait().unwrap().success());
        fs::remove_dir_all(dir).unwrap();
    }
}

#[test]
fn protected_write_errors_keep_fake_private_stash_and_require_isolation() {
    let dir = root();
    let mut child = spawn_probe(&dir, "stash-error", "full");
    assert!(child.wait().unwrap().success());
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn owned_host_without_app_grants_refuses_target_commands_before_inventory() {
    let dir = root();
    let mut child = spawn_probe(&dir, "zero-grant-command", "full");
    assert!(child.wait().unwrap().success());
    fs::remove_dir_all(dir).unwrap();
}
