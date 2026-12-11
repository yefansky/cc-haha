//! Click-tier clipboard protection. Payloads remain in private native session
//! storage and are never returned to the model or written to ordinary logs.
use crate::host_clipboard_access::{LockedClipboard, capture};
use crate::host_clipboard_state::{RestoreDecision, Stash, decide};
use crate::host_policy::CleanupScope;
use agent_desktop_core::{
    Action, AdapterError, Deadline, DeliverySemantics, ErrorCode, NativeHandle, PrivateFileOps,
};
use std::path::PathBuf;
const MAX_STASH_BYTES: u64 = 8 * 1024 * 1024;
fn file(scope: &CleanupScope, name: &str) -> Result<PathBuf, AdapterError> {
    agent_desktop_core::session::session_dir(&scope.native_session)
        .map(|p| p.join(name))
        .map_err(|_| AdapterError::internal("Cannot resolve owned clipboard resource"))
}
pub(crate) fn resource_path(scope: &CleanupScope, name: &str) -> Result<PathBuf, AdapterError> {
    file(scope, name)
}
pub(crate) fn isolation(reason: &str, scope: &CleanupScope) -> AdapterError {
    AdapterError::new(ErrorCode::PolicyDenied,reason).with_disposition(DeliverySemantics::uncertain()).with_details(serde_json::json!({"requires_isolation":true,"resource_cleanup":{"kind":"clipboard_stash","session_id":scope.native_session,"restore_confirmed":false}}))
}
fn read(scope: &CleanupScope) -> Result<Option<Stash>, AdapterError> {
    let bytes = match crate::system::private_file::WindowsPrivateFile.read_private_bounded(
        &file(scope, "cc-haha-clipboard-stash.json")?,
        MAX_STASH_BYTES,
    ) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(isolation("Private clipboard stash cannot be read", scope)),
    };
    let stash: Stash = serde_json::from_slice(&bytes)
        .map_err(|_| isolation("Private clipboard stash is invalid", scope))?;
    if stash.version != 1
        || stash.product_session != scope.product_session
        || stash.native_session != scope.native_session
        || stash.host_pid != scope.host_pid
        || stash.host_instance != scope.host_instance
        || stash.formats.len() > 64
    {
        return Err(isolation(
            "Clipboard stash ownership does not match this native session",
            scope,
        ));
    }
    Ok(Some(stash))
}
fn save(scope: &CleanupScope, stash: &Stash) -> Result<(), AdapterError> {
    let bytes = serde_json::to_vec(stash)
        .map_err(|_| isolation("Cannot encode private clipboard stash", scope))?;
    if bytes.len() > MAX_STASH_BYTES as usize {
        return Err(isolation(
            "Clipboard stash exceeds its private storage budget",
            scope,
        ));
    }
    crate::system::private_file::WindowsPrivateFile
        .write_atomic(&file(scope, "cc-haha-clipboard-stash.json")?, &bytes)
        .map_err(|_| isolation("Cannot persist private clipboard stash", scope))
}
fn receipt(scope: &CleanupScope, outcome: &str) -> Result<(), AdapterError> {
    let bytes=serde_json::to_vec(&serde_json::json!({"session_id":scope.native_session,"outcome":outcome,"contains_clipboard_payload":false})).map_err(|_|isolation("Cannot encode clipboard restore receipt",scope))?;
    crate::system::private_file::WindowsPrivateFile
        .write_atomic(&file(scope, "cc-haha-clipboard-restore.json")?, &bytes)
        .map_err(|_| isolation("Cannot persist clipboard restore receipt", scope))
}
fn retire(scope: &CleanupScope, outcome: &str) -> Result<(), AdapterError> {
    receipt(scope, outcome)?;
    std::fs::remove_file(file(scope, "cc-haha-clipboard-stash.json")?)
        .map_err(|_| isolation("Cannot retire completed clipboard stash", scope))
}
pub(crate) fn has_stash(scope: &CleanupScope) -> Result<bool, AdapterError> {
    read(scope).map(|s| s.is_some())
}
pub(crate) fn active_cancel_file(scope: &CleanupScope) -> Result<Option<String>, AdapterError> {
    read(scope).map(|s| s.and_then(|s| s.cancel_file))
}
/// Caller holds the native interaction lease, so the owner cannot race this
/// operation. Clipboard sequence comparisons additionally protect user copies.
pub(crate) fn restore(scope: &CleanupScope, deadline: Deadline) -> Result<(), AdapterError> {
    let Some(mut stash) = read(scope)? else {
        return Ok(());
    };
    let mut clip = LockedClipboard::open(deadline).map_err(|_| {
        isolation(
            "Clipboard restore could not acquire the clipboard; original stash was preserved",
            scope,
        )
    })?;
    match decide(&stash, clip.sequence()) {
        RestoreDecision::NoMutation => retire(scope, "not_modified"),
        RestoreDecision::Superseded => retire(scope, "superseded_by_external_clipboard_change"),
        RestoreDecision::Uncertain => Err(isolation(
            "Clipboard restore state is uncertain; the original private stash was preserved",
            scope,
        )),
        RestoreDecision::Restore => {
            stash.restore_pending = true;
            save(scope, &stash)?;
            if let Err(_error) = clip.restore(&stash.formats) {
                return Err(isolation(
                    "Clipboard formats could not all be restored; the original stash was preserved",
                    scope,
                ));
            }
            retire(scope, "restored_all_formats")
        }
    }
}
pub(crate) fn restore_with_lease(
    scope: &CleanupScope,
    deadline: Deadline,
) -> Result<(), AdapterError> {
    if !has_stash(scope)? {
        return Ok(());
    }
    let _lease=crate::system::interaction_lease::acquire(deadline).map_err(|_|isolation("Clipboard restore could not acquire the interaction lease; original stash was preserved",scope))?;
    restore(scope, deadline)
}
fn before_click(scope: &CleanupScope, deadline: Deadline) -> Result<(), AdapterError> {
    crate::host_clipboard_owner::ensure(scope, deadline)?;
    for _ in 0..2 {
        if let Some(mut stash) = read(scope)? {
            let mut clip = LockedClipboard::open(deadline).map_err(|_| {
                isolation(
                    "Protected clipboard could not be opened; original stash was preserved",
                    scope,
                )
            })?;
            match decide(&stash, clip.sequence()) {
                RestoreDecision::Restore => {
                    stash.cancel_file = scope.cancel_file.clone();
                    stash.restore_pending = true;
                    save(scope, &stash)?;
                    clip.empty().map_err(|_|isolation("Protected clipboard clear was not confirmed; original stash was preserved",scope))?;
                    let sequence = clip.sequence();
                    if sequence == 0 {
                        return Err(isolation(
                            "Protected clipboard clear sequence is unknown; original stash was preserved",
                            scope,
                        ));
                    }
                    stash.owned_sequence = Some(sequence);
                    stash.restore_pending = false;
                    save(scope, &stash)?;
                    crate::host_clipboard_owner::require_alive(scope)?;
                    return Ok(());
                }
                RestoreDecision::NoMutation => retire(scope, "not_modified")?,
                RestoreDecision::Superseded => {
                    retire(scope, "superseded_by_external_clipboard_change")?
                }
                RestoreDecision::Uncertain => {
                    return Err(isolation(
                        "Clipboard protection has an incomplete previous transaction",
                        scope,
                    ));
                }
            }
            drop(clip);
        }
        let snapshot = capture(deadline)?;
        let mut clip = LockedClipboard::open(deadline)?;
        if snapshot.sequence == 0 || clip.sequence() != snapshot.sequence {
            continue;
        }
        let mut stash = Stash {
            version: 1,
            product_session: scope.product_session.clone(),
            native_session: scope.native_session.clone(),
            host_pid: scope.host_pid,
            host_instance: scope.host_instance.clone(),
            original_sequence: snapshot.sequence,
            owned_sequence: None,
            restore_pending: false,
            cancel_file: scope.cancel_file.clone(),
            formats: snapshot.formats,
        };
        save(scope, &stash)?; // Original data is durable before any destructive call.
        crate::host_clipboard_owner::require_alive(scope)?;
        clip.empty().map_err(|_| {
            isolation(
                "Protected clipboard clear was not confirmed; original stash was preserved",
                scope,
            )
        })?;
        let sequence = clip.sequence();
        if sequence == 0 {
            return Err(isolation(
                "Protected clipboard clear sequence is unknown; original stash was preserved",
                scope,
            ));
        }
        stash.owned_sequence = Some(sequence);
        save(scope, &stash)?;
        crate::host_clipboard_owner::require_alive(scope)?;
        return Ok(());
    }
    Err(AdapterError::new(
        ErrorCode::ActionFailed,
        "Clipboard changed before protection could be established",
    )
    .with_disposition(DeliverySemantics::not_delivered()))
}
pub(crate) fn before_action(
    handle: &NativeHandle,
    action: &Action,
    deadline: Deadline,
) -> Result<(), AdapterError> {
    let Some(scope) = crate::host_policy::current_scope()? else {
        return Ok(());
    };
    if crate::host_policy::is_click_tier(handle)?
        && crate::host_policy::action_tier(action) == crate::host_policy::Tier::Click
    {
        before_click(&scope, deadline)
    } else {
        restore(&scope, deadline)
    }
}
/// Explicit host clipboard writes made while a protective stash exists must
/// retain its original bytes but update which new sequence the session owns.
pub(crate) fn before_owned_write_locked(sequence: u32) -> Result<(), AdapterError> {
    let Some(scope) = crate::host_policy::current_scope()? else {
        return Ok(());
    };
    if let Some(mut stash) = read(&scope)? {
        if decide(&stash, sequence) != RestoreDecision::Restore {
            return Err(isolation(
                "Clipboard changed outside this session while protection was active",
                &scope,
            ));
        }
        stash.restore_pending = true;
        stash.cancel_file = scope.cancel_file.clone();
        save(&scope, &stash)?;
    }
    Ok(())
}
pub(crate) fn after_owned_write_locked(sequence: u32) -> Result<(), AdapterError> {
    let Some(scope) = crate::host_policy::cleanup_scope()? else {
        return Ok(());
    };
    if let Some(mut stash) = read(&scope)? {
        if sequence == 0 {
            return Err(isolation(
                "Clipboard sequence could not be recorded after a host write",
                &scope,
            ));
        }
        stash.owned_sequence = Some(sequence);
        stash.restore_pending = false;
        save(&scope, &stash)?;
    }
    Ok(())
}
pub(crate) fn finish_owned_session(session: &str) -> Result<(), AdapterError> {
    let Some(scope) = crate::host_policy::cleanup_scope()? else {
        return Ok(());
    };
    if scope.native_session != session {
        return Err(isolation(
            "Cleanup cannot cross native session ownership",
            &scope,
        ));
    }
    crate::system::private_file::WindowsPrivateFile
        .write_atomic(
            &file(&scope, "cc-haha-clipboard-cleanup-request.json")?,
            b"{}",
        )
        .map_err(|_| isolation("Could not request owned clipboard cleanup", &scope))?;
    restore_with_lease(&scope, Deadline::after(4_000)?)?;
    crate::host_clipboard_owner::wait_for_exit(&scope)?;
    Ok(())
}

pub(crate) fn restore_before_full_action(deadline: Deadline) -> Result<(), AdapterError> {
    let Some(scope) = crate::host_policy::current_scope()? else {
        return Ok(());
    };
    restore(&scope, deadline)
}

/// Centralize every failure after a protected explicit write began. Standalone
/// and no-stash clipboard operations keep their original error contract.
pub(crate) fn owned_write_error(error: AdapterError) -> AdapterError {
    let Ok(Some(scope)) = crate::host_policy::cleanup_scope() else {
        return error;
    };
    match read(&scope) {
        Ok(Some(stash)) if stash.restore_pending => isolation(
            "Protected clipboard write did not complete; the original private stash was preserved",
            &scope,
        ),
        Err(isolation_error) => isolation_error,
        _ => error,
    }
}
#[cfg(test)]
pub(crate) fn verify_owned_write_error_without_clipboard_for_test() {
    let scope = crate::host_policy::cleanup_scope().unwrap().unwrap();
    let original_error = AdapterError::new(ErrorCode::ActionFailed, "owned fake write failed");
    assert!(owned_write_error(original_error).details.is_none());
    let stash = Stash {
        version: 1,
        product_session: scope.product_session.clone(),
        native_session: scope.native_session.clone(),
        host_pid: scope.host_pid,
        host_instance: scope.host_instance.clone(),
        original_sequence: 10,
        owned_sequence: Some(11),
        restore_pending: true,
        cancel_file: None,
        formats: vec![crate::host_clipboard_state::FormatPayload {
            format: 13,
            name: None,
            data: "cHJpdmF0ZS1vcmlnaW5hbA==".into(),
        }],
    };
    save(&scope, &stash).unwrap();
    let mapped = owned_write_error(AdapterError::new(
        ErrorCode::Timeout,
        "fake mutation failure",
    ));
    assert_eq!(mapped.details.unwrap()["requires_isolation"], true);
    let preserved = read(&scope).unwrap().unwrap();
    assert_eq!(preserved.formats[0].data, stash.formats[0].data);
    assert!(preserved.restore_pending);
}
