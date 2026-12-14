use super::*;
use crate::input::keyboard::keyboard_map::{VK_RETURN, VK_TAB};
use crate::input::keyboard::keyboard_send::keyboard_send_fake_sink as sink;

fn deadline() -> Deadline {
    Deadline::after(5000).unwrap()
}
fn key_down_count(vk: u16) -> usize {
    sink::recorded()
        .iter()
        .filter(|event| event.vk == vk && event.flags == 0 && event.scan == 0)
        .count()
}
#[test]
fn tab_uses_real_virtual_key_edges_instead_of_a_unicode_packet() {
    sink::reset();
    synthesize_text("\t", deadline(), |_| Ok(())).unwrap();
    let events = sink::recorded();
    assert_eq!(
        events,
        vec![
            super::super::keyboard_event::key_input(VK_TAB, false),
            super::super::keyboard_event::key_input(VK_TAB, true)
        ]
    );
}
#[test]
fn crlf_is_exactly_one_real_return_with_unicode_text_on_each_side() {
    sink::reset();
    synthesize_text("甲\r\n乙", deadline(), |_| Ok(())).unwrap();
    assert_eq!(key_down_count(VK_RETURN), 1);
    assert!(
        sink::recorded()
            .iter()
            .all(|event| event.flags & KEYEVENTF_UNICODE == 0 || ![13, 10].contains(&event.scan))
    );
    let text: Vec<u16> = sink::recorded()
        .iter()
        .filter(|event| event.flags == KEYEVENTF_UNICODE)
        .map(|event| event.scan)
        .collect();
    assert_eq!(text, "甲乙".encode_utf16().collect::<Vec<_>>());
}
#[test]
fn crlf_across_the_original_chunk_boundary_still_sends_one_real_return() {
    sink::reset();
    let text = format!("{}\r\n🙂乙", "a".repeat(TEXT_CHUNK_UTF16 - 1));
    assert_eq!(preflight_text(&text, deadline()).unwrap(), 2);
    synthesize_text(&text, deadline(), |_| Ok(())).unwrap();
    assert_eq!(key_down_count(VK_RETURN), 1);
    let unicode: Vec<u16> = sink::recorded()
        .iter()
        .filter(|event| event.flags == KEYEVENTF_UNICODE)
        .map(|event| event.scan)
        .collect();
    assert_eq!(
        unicode,
        format!("{}🙂乙", "a".repeat(TEXT_CHUNK_UTF16 - 1))
            .encode_utf16()
            .collect::<Vec<_>>()
    );
}
#[test]
fn independent_cr_and_lf_each_press_return_without_collapsing_lf_cr() {
    sink::reset();
    synthesize_text("a\rb\nc\n\rd", deadline(), |_| Ok(())).unwrap();
    assert_eq!(key_down_count(VK_RETURN), 4);
}
#[test]
fn ordinary_unicode_and_emoji_keep_the_same_pairs_and_original_chunk_budget() {
    sink::reset();
    synthesize_text("中🙂A", deadline(), |_| Ok(())).unwrap();
    assert_eq!(
        sink::recorded(),
        chunk_events(&"中🙂A".encode_utf16().collect::<Vec<_>>())
    );
    assert_eq!(
        preflight_text(&"\t".repeat(TEXT_CHUNK_UTF16), deadline()).unwrap(),
        1
    );
}

#[test]
fn tab_splits_unicode_spans_in_order_without_changing_the_outer_chunk() {
    sink::reset();
    let mut verified = 0;
    synthesize_text("甲\t🙂乙", deadline(), |_| {
        verified += 1;
        Ok(())
    })
    .unwrap();
    let expected = [
        chunk_events(&"甲".encode_utf16().collect::<Vec<_>>()),
        vec![
            super::super::keyboard_event::key_input(VK_TAB, false),
            super::super::keyboard_event::key_input(VK_TAB, true),
        ],
        chunk_events(&"🙂乙".encode_utf16().collect::<Vec<_>>()),
    ]
    .concat();
    assert_eq!(sink::recorded(), expected);
    assert_eq!(
        verified, 1,
        "the original chunk focus callback is unchanged"
    );
}
#[test]
fn cancellation_at_the_next_original_chunk_after_return_does_not_send_the_suffix() {
    sink::reset();
    let text = format!("{}\r\n后缀", "中".repeat(TEXT_CHUNK_UTF16 - 1));
    let mut verified = 0;
    let error = synthesize_text(&text, deadline(), |_| {
        verified += 1;
        if verified == 2 {
            Err(AdapterError::new(
                ErrorCode::PolicyDenied,
                "pure cancellation before next chunk",
            ))
        } else {
            Ok(())
        }
    })
    .unwrap_err();
    assert_eq!(error.disposition, DeliverySemantics::uncertain());
    assert_eq!(key_down_count(VK_RETURN), 1);
    assert_eq!(sink::recorded().len(), 64);
    assert_eq!(verified, 2);
}
