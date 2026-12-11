"""Parse server HTML and enforce the single fixed copy-script CSP contract."""

import base64
import hashlib
from html.parser import HTMLParser


class KeyCopyHTML(HTMLParser):
    def __init__(self, body):
        super().__init__(convert_charrefs=True)
        self.nodes = []
        self.scripts = []
        self.textareas = {}
        self.ids = {}
        self._script = None
        self._textarea = None
        self.feed(body)

    def handle_starttag(self, tag, attrs):
        values = dict(attrs)
        self.nodes.append((tag, values))
        if values.get("id"):
            self.ids.setdefault(values["id"], []).append((tag, values))
        if tag == "script":
            self._script = {"attrs": values, "text": ""}
            self.scripts.append(self._script)
        if tag == "textarea":
            self._textarea = values.get("id", "")
            self.textareas[self._textarea] = ""

    def handle_endtag(self, tag):
        if tag == "script":
            self._script = None
        if tag == "textarea":
            self._textarea = None

    def handle_data(self, data):
        if self._script is not None:
            self._script["text"] += data
        if self._textarea is not None:
            self.textareas[self._textarea] += data


def assert_copy_script_policy(test, body, policy):
    # Import only when testing served HTML (the Node unit harness loads ui.py directly).
    from cc_haha_gateway.app import _DEVICE_LIST_SCRIPT, _DEVICE_LIST_SCRIPT_HASH
    from cc_haha_gateway.ui import CONFIRM_SCRIPT, CONFIRM_SCRIPT_HASH, KEY_COPY_SCRIPT, KEY_COPY_SCRIPT_HASH

    allowed_scripts = {
        KEY_COPY_SCRIPT: KEY_COPY_SCRIPT_HASH,
        CONFIRM_SCRIPT: CONFIRM_SCRIPT_HASH,
        _DEVICE_LIST_SCRIPT: _DEVICE_LIST_SCRIPT_HASH,
    }

    parsed = KeyCopyHTML(body)
    directives = {}
    for directive in policy.split(";"):
        parts = directive.split()
        if parts:
            test.assertNotIn(parts[0], directives, "Duplicate CSP directive")
            directives[parts[0]] = parts[1:]
    test.assertEqual(["'none'"], directives.get("default-src"))
    test.assertNotIn("'unsafe-inline'", policy)
    test.assertNotIn("'unsafe-eval'", policy)
    for tag, attrs in parsed.nodes:
        test.assertFalse(any(name.lower().startswith("on") for name in attrs),
                         "Inline event handlers must never appear in HTML")
        for name in ("href", "src", "action"):
            test.assertFalse((attrs.get(name) or "").lower().startswith("javascript:"))
    if parsed.scripts:
        test.assertLessEqual(len(parsed.scripts), len(allowed_scripts))
        script_hashes = []
        for script in parsed.scripts:
            test.assertNotIn("src", script["attrs"])
            script_hash = allowed_scripts.get(script["text"])
            test.assertIsNotNone(script_hash, "Only fixed reviewed inline scripts are allowed")
            script_hashes.append(script_hash)
        test.assertEqual(len(set(script_hashes)), len(script_hashes))
        for script, actual_hash in zip(parsed.scripts, script_hashes):
            calculated_hash = base64.b64encode(hashlib.sha256(script["text"].encode("utf-8")).digest()).decode()
            test.assertEqual(actual_hash, calculated_hash)
        expected_sources = [f"'sha256-{script_hash}'" for script_hash in script_hashes]
        test.assertCountEqual(expected_sources, directives.get("script-src"))
        if "script-src-elem" in directives:
            test.assertCountEqual(expected_sources, directives["script-src-elem"])
    else:
        test.assertIn(directives.get("script-src"), (None, ["'none'"]))
    return parsed
