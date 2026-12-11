use serde::{Deserialize, Serialize};
#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct FormatPayload {
    pub format: u32,
    pub name: Option<String>,
    pub data: String,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct Stash {
    pub version: u32,
    pub product_session: String,
    pub native_session: String,
    pub host_pid: u32,
    pub host_instance: String,
    pub original_sequence: u32,
    pub owned_sequence: Option<u32>,
    pub restore_pending: bool,
    pub cancel_file: Option<String>,
    pub formats: Vec<FormatPayload>,
}
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum RestoreDecision {
    NoMutation,
    Restore,
    Superseded,
    Uncertain,
}
pub(crate) fn decide(stash: &Stash, current: u32) -> RestoreDecision {
    if current == 0 || stash.restore_pending {
        return RestoreDecision::Uncertain;
    }
    match stash.owned_sequence {
        Some(owned) if current == owned => RestoreDecision::Restore,
        Some(_) => RestoreDecision::Superseded,
        None if current == stash.original_sequence => RestoreDecision::NoMutation,
        None => RestoreDecision::Uncertain,
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    fn stash() -> Stash {
        Stash {
            version: 1,
            product_session: "p".into(),
            native_session: "n".into(),
            host_pid: 1,
            host_instance: "generation".into(),
            original_sequence: 10,
            owned_sequence: None,
            restore_pending: false,
            cancel_file: None,
            formats: vec![FormatPayload {
                format: 13,
                name: None,
                data: "original-private-bytes".into(),
            }],
        }
    }
    #[test]
    fn prepared_stash_never_guesses_after_an_unrecorded_change() {
        let s = stash();
        assert_eq!(decide(&s, 10), RestoreDecision::NoMutation);
        assert_eq!(decide(&s, 11), RestoreDecision::Uncertain);
    }
    #[test]
    fn restores_only_the_sequence_owned_by_this_session() {
        let mut s = stash();
        s.owned_sequence = Some(11);
        assert_eq!(decide(&s, 11), RestoreDecision::Restore);
        assert_eq!(decide(&s, 12), RestoreDecision::Superseded);
        assert_eq!(decide(&s, 0), RestoreDecision::Uncertain);
    }
    #[test]
    fn incomplete_restore_keeps_original_payload_and_requires_isolation() {
        let mut s = stash();
        s.owned_sequence = Some(11);
        s.restore_pending = true;
        assert_eq!(decide(&s, 11), RestoreDecision::Uncertain);
        assert_eq!(s.formats[0].data, "original-private-bytes");
    }
    #[test]
    fn rich_format_payloads_roundtrip_without_entering_a_tool_result() {
        let mut s = stash();
        s.formats.push(FormatPayload {
            format: 0xc001,
            name: Some("HTML Format".into()),
            data: "rich-private-bytes".into(),
        });
        let raw = serde_json::to_vec(&s).unwrap();
        let restored: Stash = serde_json::from_slice(&raw).unwrap();
        assert_eq!(restored.formats.len(), 2);
        assert_eq!(restored.formats[1].name.as_deref(), Some("HTML Format"));
    }
}
