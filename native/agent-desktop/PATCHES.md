# Vendored agent-desktop

Source: [vercel-labs/agent-desktop](https://github.com/vercel-labs/agent-desktop/tree/9eb9b296192fcb70bda25e918cd6dd66abfa3d0d), version 1.0.2, Apache-2.0.

`UPSTREAM.json` records the original SHA-256 for each copied upstream file. The copy contains the Rust workspace, embedded skills, tests, and their compile-time include dependencies. The documentation site, unrelated probe scripts, media assets, build output, and Git history are excluded. `THIRD-PARTY-NOTICES` preserves license texts from the dependencies fixed by `Cargo.lock`.

## Local changes

- Windows `launch --activate` requires headed CLI policy before launch/attach, then reuses the caller's existing interaction lease and the exact-window focus implementation for both created and attached processes. A missing window stays a legal launch result with explicit not-activated guidance. Activation refusal preserves the already-launched PID/process generation and advises against relaunching; it never retries process creation. `--activate` absent does not request focus. Pure command/activation tests replace only the adapter/Win32 focus boundary.

- This product deliberately omits the vendored `AGENTS.md` instructions. `src/cli/doc_literal_drift_tests.rs` therefore checks the remaining documentation without including that file; `UPSTREAM.json` retains the original manifest and its hash for provenance.

- `crates/core/src/cursor_overlay/product_cursor.rs` defines the seven-point arrow shared by Windows and X11. Its hotspot, 22-point reference height, notched tail, and 1.5-point outline follow the product's Swift helper. Its tests preserve the hotspot and shape across scaling.
- `crates/windows/src/system/cursor_overlay/geometry.rs` uses that arrow and a 64-point click ripple. The corresponding geometry tests follow the product reference.
- `crates/linux/src/system/overlay/cursor_overlay_draw.rs` uses the same arrow dimensions and outline width. Its window remains click-through and keeps the hotspot at the requested screen coordinate.
- `src/cli/product_bridge_tests.rs`, registered in `src/cli/mod.rs`, checks the product bridge's actual cursor configuration, screenshot, clipboard image, and batch argument contracts without opening a desktop.
- `crates/core/tests/product_cursor_visuals.rs` runs the Windows geometry and raster tests without linking an OS adapter or opening a window.
- `status --check-session-storage` probes private session storage with a temporary file and no native session or overlay. It uses a private Unix directory and the existing Windows DACL checks, and pins the Windows directory chain during the write, readback, and cleanup.
- Headed cursor lifecycle controls target the active agent renderer. With the product cursor feedback environment enabled, optional presentation acknowledgements and warnings travel on stderr independently of the input receipt.
- The Windows renderer scales the cursor and badge to the active monitor while keeping the hotspot in physical pixels. Its updated pipe protocol distinguishes a failed frame from a successful paint and retires older same-session renderers. The product may extend the idle display time through `AGENT_DESKTOP_CURSOR_IDLE_MS`, capped at 60 seconds.
- Headless clicks and writable value edits on native Windows Forms BUTTON and EDIT controls use their direct legacy accessibility patterns. The UI Automation proxy paths for these controls can activate their window. Headed calls and controls on other frameworks keep the upstream dispatch order.
- `.gitignore` excludes the local Cargo target and test state directories.
- `tests/e2e-windows/scenarios/Interaction.ps1`, `tests/fixture-app-windows/FixtureCardsClicks.cs`, and the collected dependency notices have trailing whitespace normalized. Source statements and license wording are unchanged.
- `NOTICE`, `THIRD-PARTY-NOTICES`, this file, and `UPSTREAM.json` provide distribution and source attribution.

Other headless and headed policies, OS input delivery, interaction leases, and private-file protection are inherited from upstream. Windows retains its existing cursor animation and effects. The X11 overlay remains a static arrow at each action position. The product's macOS path continues to use its Swift helper.

## Build

Prepare the installed stable Rust toolchain, its target standard library, and Cargo dependencies before running the offline native gate:

```sh
cargo +stable fetch --locked --manifest-path native/agent-desktop/Cargo.toml
```

`desktop/scripts/native-agent-desktop.ts` builds with `cargo +stable build --locked --offline`. It sets an explicit target directory under this source tree and stages the Windows or Linux CLI into `desktop/src-tauri/binaries`. Linux also stages `agent-desktop-linux-clipboard-owner`, which must remain beside the CLI. The scripts stage license texts and upstream metadata into `agent-desktop-licenses` in the same directory. They do not download a prebuilt executable.

For a focused development build, pass the platform target explicitly:

```sh
bun desktop/scripts/native-agent-desktop.ts --target-triple x86_64-unknown-linux-gnu --debug
```

The development executable remains at `native/agent-desktop/target/<target>/debug/agent-desktop`. A direct host Cargo build instead writes to `native/agent-desktop/target/debug`. Windows uses the `.exe` suffix. Cross builds require the selected target's linker and standard library; use the matching platform build runner for release packaging.


## cc-haha production host policy (2026-12-10)

- `crates/windows/src/host_policy.rs` accepts a strict per-command `CC_HAHA_DESKTOP_POLICY_JSON` envelope from the product wrapper. It validates the product session/host pid against the existing lock, retains a read handle with no delete/write sharing until this native process exits, and checks expiry, cooperative cancellation, host generation and target process generation at native adapter execution/read points. No policy preserves the standalone upstream CLI; this is not an operating-system boundary against trusted same-user code running its own executable.
- Application grants retain `read`/`click`/`full` tiers (absent means the existing `full` contract), while clipboard, system shortcuts and explicit full-desktop permission remain separate. App/window inventory results are filtered. UIA walks authorize each node before property reads, disable speculative property prefetch in policy mode, and reject unapproved cross-process subtrees. Native live reads and actions also verify the actual element process against stored generation evidence.
- `host_registry.rs` resolves legacy executable stems and registry keys through the installed application's explicit `DisplayIcon`, executable-valued `InstallLocation`, and App Paths registrations across user/machine and 32/64-bit views. Distinct executable paths are ambiguous and refused. Directories never license choosing an arbitrary file. Portable applications use an explicitly approved absolute executable path. Launch rewrites an approved legacy id to its unique canonical executable, and launched business apps do not inherit the host's policy envelope.
- `host_policy_process_tests.rs` verifies the real Windows lock-sharing behavior and cooperative cancellation in owned child processes, plus tier/flags/generation refusals without issuing desktop input. Native policy checks run between action-chain rungs and physical text/drag/mouse chunks; corrective input release guards still run on cooperative errors. Forced process termination cannot acknowledge physical key/button release, so the product must preserve an isolation state for uncertain physical delivery.
- Policy-backed cursor renderers are confined to the same native session, retain their own product lock handle, and retire when their originating host request is cancelled, expires, or loses its host process. A private PID/generation receipt is recorded when this product creates a renderer. `cursor-overlay disable` and `session end` wait on that recorded process generation and only report success after process exit, not merely after a pipe ACK. Target application processes are never part of this cleanup.
- `private_file/replace.rs` supplies extended-length absolute Win32 paths to `ReplaceFileW` so the private temp suffix also works for long configured roots. Existing private ACL/ownership/no-follow checks are preserved. Real private atomic create/replace/read tests exceed 310 path characters. Test scratch roots use the native private-directory creator so G-drive TEMP does not depend on broad inherited ACLs.
- The unconnected authorization-channel and child-evidence prototypes from the earlier experimental branch are intentionally excluded from this candidate. Their source and tests remain preserved on that branch and in the task's preservation receipt.

The host envelope has `version: 1`, `sessionId` (logical product session), `lockOwnerId` (opaque product lock owner, with legacy session fallback), optional `nativeSessionId` (must exactly match the CLI session), `hostPid`, absolute `lockPath`, `allowedApps: [{ bundleId, tier? }]`, `grantFlags: { clipboardRead, clipboardWrite, systemKeyCombos }`, `globalDesktop`, `expiresAt` (Unix milliseconds), and optional absolute `cancelFile`. It must be generated by the host after approval, never accepted from model tool arguments. The host owns native session ids, private state roots and artifact paths. It must obtain the existing product lock before spawning and wait for native exit before releasing it.

- Target operations check their minimum app tier before target discovery. With no qualifying grant and no global consent, they return `POLICY_DENIED` without probing whether a target exists; inventory continues to filter unauthorized entries.
- `host_clipboard.rs`, `host_clipboard_access.rs`, `host_clipboard_state.rs`, and `host_clipboard_owner.rs` keep a private, owner-bound restore stash for temporary native clipboard use. Unsupported formats are refused before clearing. Restoration only occurs while the task still owns the clipboard sequence, preserving a newer external copy. A cleanup-only owner retains the product lock and records its process generation; uncertain writes, restoration, or child exit preserve isolation and the stash rather than guessing or replaying input.
- A request cancel marker remains until native `session end` confirms all owned cleanup resources have exited. A short-lived command process exiting does not itself prove its clipboard owner or renderer has finished.

- Windows notification surfaces (2026-12-11): the existing runtime Windows build selector uses Win+N for the Action Center notification surface on build 22000+, while Windows 10 retains Win+A. Resolve/open/toggle-close share the same row; known class/process/landmark checks remain strict. This fixes the measured Win11 accelerator mismatch; actual Win11 UIA notification acceptance remains separate. Quick Settings and other surface mappings are unchanged.
