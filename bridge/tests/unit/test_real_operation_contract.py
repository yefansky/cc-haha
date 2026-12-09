"""Unit contract for the deterministic real cc-haha operation smoke."""

from __future__ import annotations

from pathlib import Path
import sys
import unittest
import tempfile


SCRIPTS_ROOT = Path(__file__).resolve().parents[2] / "scripts"
if str(SCRIPTS_ROOT) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_ROOT))

from verify_real_cc_haha import _assert_real_operation_contract  # noqa: E402
from verify_real_cc_haha import _assert_single_submission, _business_snapshot


class RealOperationContractTests(unittest.TestCase):
    def test_receipt_count_rejects_missing_and_duplicate_delivery(self):
        receipt = {"type": "user", "message": {"content": "stage3-unique"}}
        _assert_single_submission([receipt], "stage3-unique")
        for receipts in [[], [receipt, receipt]]:
            with self.assertRaises(AssertionError):
                _assert_single_submission(receipts, "stage3-unique")

    def test_business_snapshot_detects_create_modify_delete(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            before = _business_snapshot(root)
            target = root / "business.txt"
            target.write_text("before", encoding="utf-8")
            created = _business_snapshot(root)
            self.assertNotEqual(before, created)
            target.write_text("after", encoding="utf-8")
            self.assertNotEqual(created, _business_snapshot(root))
            target.unlink()
            self.assertEqual(before, _business_snapshot(root))

    def test_accepts_complete_real_operation_in_protocol_order(self) -> None:
        _assert_real_operation_contract(
            [
                {"type": "connected", "sessionId": "session-123"},
                {"type": "session_state", "turnState": "idle"},
                {"type": "status", "state": "thinking"},
                {"type": "content_start", "blockType": "text"},
                {"type": "content_delta", "text": "Echo: stage3-a1b2"},
                {"type": "message_complete", "usage": {}},
            ],
            session_id="session-123",
            sentinel="stage3-a1b2",
        )

    def test_rejects_missing_state_event(self) -> None:
        with self.assertRaisesRegex(AssertionError, "status/session_state"):
            _assert_real_operation_contract(
                [
                    {"type": "connected", "sessionId": "session-123"},
                    {"type": "content_start", "blockType": "text"},
                    {"type": "content_delta", "text": "Echo: stage3-a1b2"},
                    {"type": "message_complete", "usage": {}},
                ],
                session_id="session-123",
                sentinel="stage3-a1b2",
            )

    def test_rejects_echo_delta_before_text_content_start(self) -> None:
        with self.assertRaisesRegex(AssertionError, "ordered operation events"):
            _assert_real_operation_contract(
                [
                    {"type": "connected", "sessionId": "session-123"},
                    {"type": "status", "state": "thinking"},
                    {"type": "content_delta", "text": "Echo: stage3-a1b2"},
                    {"type": "content_start", "blockType": "text"},
                    {"type": "message_complete", "usage": {}},
                ],
                session_id="session-123",
                sentinel="stage3-a1b2",
            )

    def test_rejects_connected_frame_for_another_session(self) -> None:
        with self.assertRaisesRegex(AssertionError, "connected"):
            _assert_real_operation_contract(
                [
                    {"type": "connected", "sessionId": "wrong-session"},
                    {"type": "session_state", "turnState": "idle"},
                    {"type": "content_start", "blockType": "text"},
                    {"type": "content_delta", "text": "Echo: stage3-a1b2"},
                    {"type": "message_complete", "usage": {}},
                ],
                session_id="session-123",
                sentinel="stage3-a1b2",
            )


if __name__ == "__main__":
    unittest.main()
