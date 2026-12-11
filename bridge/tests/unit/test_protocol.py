from __future__ import annotations

import unittest

from cc_haha_gateway.protocol import (
    MAX_DECODED_CHUNK,
    CREDIT_WINDOW_CAPABILITY,
    MAX_SAFE_SEQUENCE,
    ProtocolLimits,
    ErrorCode,
    ProtocolError,
    decode_chunk,
    decode_message,
    encode_message,
    make_chunk,
    make_ws_data,
    normalize_headers,
)


STREAM_ID = "stream_identifier_1234"


class ProtocolTests(unittest.TestCase):
    def test_hello_round_trip_is_compact_text_json(self) -> None:
        message = {
            "type": "hello",
            "protocol_version": 1,
            "client_version": "test-client/1",
            "capabilities": ["http", "websocket", CREDIT_WINDOW_CAPABILITY],
        }
        encoded = encode_message(message)
        self.assertNotIn(" ", encoded)
        self.assertEqual(message, decode_message(encoded))

    def test_binary_transport_frame_is_rejected(self) -> None:
        with self.assertRaises(ProtocolError):
            decode_message(b'{"type":"stream.end"}')

    def test_chunk_round_trip_and_decoded_limit(self) -> None:
        payload = b"x" * MAX_DECODED_CHUNK
        message = make_chunk(STREAM_ID, payload, seq=1)
        self.assertEqual(payload, decode_chunk(decode_message(encode_message(message))))
        with self.assertRaises(ProtocolError) as raised:
            make_chunk(STREAM_ID, payload + b"x")
        self.assertEqual(ErrorCode.LIMIT_EXCEEDED, raised.exception.code)

    def test_invalid_base64_is_rejected(self) -> None:
        with self.assertRaises(ProtocolError):
            decode_message(
                '{"type":"stream.data","stream_id":"stream_identifier_1234",'
                '"seq":1,"data":"not+base64!"}'
            )

    def test_headers_preserve_duplicates_and_reject_injection(self) -> None:
        headers = normalize_headers(
            [["Set-Cookie", "one=1"], ["Set-Cookie", "two=2"]]
        )
        self.assertEqual(
            [["Set-Cookie", "one=1"], ["Set-Cookie", "two=2"]], headers
        )
        with self.assertRaises(ProtocolError):
            normalize_headers([["X-Test", "safe\r\ninjected: yes"]])

    def test_stream_message_requires_valid_identifier(self) -> None:
        with self.assertRaises(ProtocolError):
            encode_message({"type": "stream.end", "stream_id": "short"})

    def test_capability_required_in_both_handshake_directions(self) -> None:
        for message in (
            {"type": "hello", "protocol_version": 1, "client_version": "test"},
            {"type": "ready", "protocol_version": 1, "connection_id": STREAM_ID, "limits": ProtocolLimits().to_wire()},
        ):
            for caps in (None, [], ["http"], [CREDIT_WINDOW_CAPABILITY] * 2, [True]):
                candidate = dict(message)
                if caps is not None:
                    candidate["capabilities"] = caps
                with self.subTest(type=message["type"], caps=caps), self.assertRaises(ProtocolError):
                    encode_message(candidate)
            message["capabilities"] = [CREDIT_WINDOW_CAPABILITY]
            self.assertEqual(message, decode_message(encode_message(message)))
            message["protocol_version"] = True
            with self.assertRaises(ProtocolError):
                encode_message(message)

    def test_all_flow_counter_types_and_boundaries(self) -> None:
        frames = [
            (make_chunk(STREAM_ID, b"x"), "seq", 1),
            (make_ws_data(STREAM_ID, "binary", b"x"), "seq", 1),
            ({"type": "stream.end", "stream_id": STREAM_ID}, "last_seq", 0),
            ({"type": "stream.credit", "stream_id": STREAM_ID}, "consumed", 0),
        ]
        for frame, field, minimum in frames:
            with self.subTest(type=frame["type"]):
                with self.assertRaises(ProtocolError):
                    encode_message(frame)
                for invalid in (True, False, -1, 1.0, "1", None, MAX_SAFE_SEQUENCE + 1):
                    with self.subTest(value=invalid), self.assertRaises(ProtocolError):
                        encode_message({**frame, field: invalid})
                for valid in (minimum, MAX_SAFE_SEQUENCE):
                    candidate = {**frame, field: valid}
                    self.assertEqual(candidate, decode_message(encode_message(candidate)))
                if minimum:
                    with self.assertRaises(ProtocolError):
                        encode_message({**frame, field: 0})

    def test_ws_text_sequence_and_security_limits_remain(self) -> None:
        frame = {"type": "ws.message", "stream_id": STREAM_ID, "kind": "text", "text": "\x00" * 32768, "seq": 1}
        self.assertEqual(frame, decode_message(encode_message(frame)))
        frame["text"] += "x"
        with self.assertRaises(ProtocolError):
            encode_message(frame)

    def test_helper_legacy_construction_is_not_wire_downgrade(self) -> None:
        self.assertEqual(b"x", decode_chunk(make_chunk(STREAM_ID, b"x")))
        with self.assertRaises(ProtocolError):
            encode_message(make_chunk(STREAM_ID, b"x"))


if __name__ == "__main__":
    unittest.main()
