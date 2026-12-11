//! Resolves legacy installed-app identifiers through Windows registration,
//! never PATH search or an arbitrary executable found in InstallLocation.
use agent_desktop_core::{AdapterError, ErrorCode};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
};
use windows_sys::Win32::{
    Foundation::{ERROR_NO_MORE_ITEMS, ERROR_SUCCESS},
    System::Registry::{
        HKEY, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, KEY_READ, KEY_WOW64_32KEY, KEY_WOW64_64KEY,
        REG_EXPAND_SZ, REG_SZ, RegCloseKey, RegEnumKeyExW, RegOpenKeyExW, RegQueryValueExW,
    },
};
struct Key(HKEY);
impl Drop for Key {
    fn drop(&mut self) {
        unsafe {
            RegCloseKey(self.0);
        }
    }
}
fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}
fn open(parent: HKEY, name: &str, view: u32) -> Option<Key> {
    let mut key = std::ptr::null_mut();
    (unsafe { RegOpenKeyExW(parent, wide(name).as_ptr(), 0, KEY_READ | view, &mut key) }
        == ERROR_SUCCESS)
        .then_some(Key(key))
}
fn value(key: &Key, name: &str) -> Option<String> {
    let mut kind = 0;
    let mut size = 0;
    let n = wide(name);
    if unsafe {
        RegQueryValueExW(
            key.0,
            n.as_ptr(),
            std::ptr::null_mut(),
            &mut kind,
            std::ptr::null_mut(),
            &mut size,
        )
    } != ERROR_SUCCESS
        || size > 65536
        || !(kind == REG_SZ || kind == REG_EXPAND_SZ)
    {
        return None;
    }
    let mut bytes = vec![0u8; size as usize];
    if unsafe {
        RegQueryValueExW(
            key.0,
            n.as_ptr(),
            std::ptr::null_mut(),
            &mut kind,
            bytes.as_mut_ptr(),
            &mut size,
        )
    } != ERROR_SUCCESS
    {
        return None;
    }
    let units: Vec<u16> = bytes[..size as usize]
        .chunks_exact(2)
        .map(|p| u16::from_le_bytes([p[0], p[1]]))
        .take_while(|u| *u != 0)
        .collect();
    let text = String::from_utf16(&units).ok()?;
    if kind == REG_EXPAND_SZ {
        expand_environment(&text)
    } else {
        Some(text)
    }
}
fn expand_environment(raw: &str) -> Option<String> {
    let mut out = String::new();
    let mut tail = raw;
    while let Some(start) = tail.find('%') {
        out.push_str(&tail[..start]);
        tail = &tail[start + 1..];
        let end = tail.find('%')?;
        out.push_str(&std::env::var(&tail[..end]).ok()?);
        tail = &tail[end + 1..];
    }
    out.push_str(tail);
    Some(out)
}
fn names(key: &Key) -> Vec<String> {
    let mut names = Vec::new();
    for index in 0..16384 {
        let mut buffer = vec![0u16; 32768];
        let mut len = buffer.len() as u32;
        let result = unsafe {
            RegEnumKeyExW(
                key.0,
                index,
                buffer.as_mut_ptr(),
                &mut len,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
            )
        };
        if result == ERROR_NO_MORE_ITEMS {
            break;
        }
        if result == ERROR_SUCCESS {
            if let Ok(text) = String::from_utf16(&buffer[..len as usize]) {
                names.push(text);
            }
        }
    }
    names
}
fn executable_from_icon(raw: &str) -> Option<PathBuf> {
    let raw = raw.trim();
    let path = if let Some(quoted) = raw.strip_prefix('"') {
        let end = quoted.find('"')?;
        let suffix = quoted[end + 1..].trim();
        if !suffix.is_empty()
            && suffix
                .strip_prefix(',')
                .and_then(|s| s.trim().parse::<i32>().ok())
                .is_none()
        {
            return None;
        }
        &quoted[..end]
    } else if let Some((path, index)) = raw.rsplit_once(',') {
        if index.trim().parse::<i32>().is_ok() {
            path.trim()
        } else {
            raw
        }
    } else {
        raw
    };
    let path = Path::new(path);
    if !path.is_absolute()
        || !path
            .extension()
            .is_some_and(|e| e.eq_ignore_ascii_case("exe"))
        || !path.is_file()
    {
        return None;
    }
    std::fs::canonicalize(path).ok().filter(|p| p.is_file())
}
fn same_name(id: &str, path: &Path) -> bool {
    path.file_stem()
        .is_some_and(|s| s.to_string_lossy().eq_ignore_ascii_case(id))
        || path
            .file_name()
            .is_some_and(|s| s.to_string_lossy().eq_ignore_ascii_case(id))
}
fn installed_records() -> &'static Vec<(String, PathBuf)> {
    static RECORDS: std::sync::OnceLock<Vec<(String, PathBuf)>> = std::sync::OnceLock::new();
    RECORDS.get_or_init(|| {
        let mut records = Vec::new();
        for hive in [HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE] {
            for view in [KEY_WOW64_32KEY, KEY_WOW64_64KEY] {
                if let Some(root) = open(
                    hive,
                    r"Software\Microsoft\Windows\CurrentVersion\Uninstall",
                    view,
                ) {
                    for name in names(&root) {
                        let Some(entry) = open(root.0, &name, view) else {
                            continue;
                        };
                        if value(&entry, "DisplayName").is_none() {
                            continue;
                        }
                        for field in ["DisplayIcon", "InstallLocation"] {
                            let Some(raw) = value(&entry, field) else {
                                continue;
                            };
                            // InstallLocation is accepted only when it explicitly names an exe.
                            // A directory never authorizes choosing a file inside it.
                            if let Some(path) = executable_from_icon(&raw) {
                                records.push((name.clone(), path));
                            }
                        }
                    }
                }
                if let Some(root) = open(
                    hive,
                    r"Software\Microsoft\Windows\CurrentVersion\App Paths",
                    view,
                ) {
                    for name in names(&root) {
                        let Some(entry) = open(root.0, &name, view) else {
                            continue;
                        };
                        let Some(raw) = value(&entry, "") else {
                            continue;
                        };
                        if let Some(path) = executable_from_icon(&raw) {
                            records.push((name, path));
                        }
                    }
                }
            }
        }
        records
    })
}
fn select(id: &str, records: &[(String, PathBuf)]) -> Result<Option<PathBuf>, AdapterError> {
    let mut matches = BTreeMap::new();
    for (name, path) in records {
        if name.eq_ignore_ascii_case(id) || same_name(id, path) {
            matches.insert(path.to_string_lossy().to_lowercase(), path.clone());
        }
    }
    if matches.len() > 1 {
        return Err(AdapterError::new(
            ErrorCode::PolicyDenied,
            "Legacy app identifier resolves to multiple installed executables",
        ));
    }
    Ok(matches.into_values().next())
}
pub(crate) fn resolve(id: &str) -> Result<Option<PathBuf>, AdapterError> {
    select(id, installed_records())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn icon_arguments_and_directories_are_not_executables() {
        for raw in [
            "relative.exe",
            "G:\\app.exe --unsafe",
            "\"G:\\app.exe\" --argument",
            "G:\\",
        ] {
            assert!(executable_from_icon(raw).is_none());
        }
    }
    #[test]
    fn legacy_registry_keys_and_duplicate_records_are_resolved_without_guessing() {
        let same = PathBuf::from(r"G:\Apps\Editor.exe");
        let records = vec![
            ("RegistryKey".into(), same.clone()),
            ("RegistryKey".into(), same.clone()),
        ];
        assert_eq!(select("RegistryKey", &records).unwrap(), Some(same.clone()));
        assert_eq!(select("Editor", &records).unwrap(), Some(same));
        assert!(select("unknown", &records).unwrap().is_none());
        let ambiguous = vec![
            ("one".into(), PathBuf::from(r"G:\One\Editor.exe")),
            ("two".into(), PathBuf::from(r"G:\Two\Editor.exe")),
        ];
        assert!(select("Editor", &ambiguous).is_err());
    }
    #[test]
    fn name_matching_is_exact() {
        assert!(same_name("Editor", Path::new("Editor.exe")));
        assert!(!same_name("edit", Path::new("Editor.exe")));
    }
}
