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


## cc-haha host lifecycle (updated 2026-12-12)

The earlier per-application permission layer has been removed at the product owner's request. The native CLI operates on the desktop without application grants, read/click/full tiers, installed-executable permission resolution, command tier wrappers, or per-node UIA authorization. `host_registry.rs` and the obsolete click-tier capture/worker startup chains are removed. Existing clipboard recovery readers and owners remain available for prior stashes.

`host_policy.rs` now carries lifecycle only: cooperative cancellation, host/session ownership, shared input-lock retention, and explicit direct clipboard read/write preferences. It does not determine which applications may be inspected or controlled. The upstream element/window lifetime checks and input-release behavior remain in the engine.

UIA property batching follows the upstream provider policy again. Product-host mode no longer disables the cache, and window observation does not repeat product permission checks. A real owned cross-process fixture reproduces the old missing cache and verifies the restored cache.

The transient host envelope has `version: 1`, `sessionId`, `lockOwnerId`, optional `nativeSessionId`, `hostPid`, `lockPath`, `grantFlags: { clipboardRead, clipboardWrite }`, `expiresAt`, and optional `cancelFile`. Old sender metadata is ignored rather than interpreted as application authority; current senders omit application and system-shortcut grants altogether.

The TypeScript adapter forwards a complete native batch once, allowing the original executor to own ordering, timeout and stop-on-error. It no longer launches one CLI process per batch entry or hashes the complete executable before every invocation. Build/install staging still produces the native artifact and metadata.

## Windows physical input without integrity preflight (2026-12-12)

The fixed upstream input path compared process integrity before named-app and
ref-addressed physical input. At the product owner's request, those comparisons
and their pre-delivery refusals are removed: the requested keyboard/mouse input
reaches the Windows sender without querying the target's token integrity.
Existing cancellation, input release, focus delivery, and OS result reporting
remain. Integrity helpers retained here only explain a window-activation failure
after actual activation was attempted; they do not authorize physical input.
Regression tests use the existing fake Win32 keyboard sender and a test-only
higher-target token probe, proving no target token read precedes synthesis.

## Windows unified-input migration primitives (2026-12-13)

- Display screenshot results carry same-capture physical bounds, display selection/topology, and optional read-only target-window context. `--target-window-id` selects the intersecting display when `--screen` is absent; it never focuses or restores the window. Existing window screenshot output stays available without an unproved frame-origin mapping.
- `text-input TEXT [--window-id WINDOW]` is a headed no-ref Unicode route. It keeps current focus and checks an explicit window before each chunk; no clipboard or integrity preflight is added.
- Keyboard and pointer SendInput seams retain requested/accepted counts and stop on zero or partial acceptance. Composers preserve accepted prefixes and release only edges that were accepted. Partial Unicode pairs receive their missing up-edge only. Counts describe OS acceptance rather than application delivery; incomplete operations report uncertain. Pointer moves are read back before dependent click/wheel input.
- Cross-command hold support, release acknowledgement, and legacy-helper retirement remain outside this patch.

## Windows host-bound observation guard (2026-12-13)

- Host-owned `--observation` binds original capture metadata and/or a native snapshot id to the existing synchronous CLI/batch context. Topology is read once; each physical pointer action checks geometry/visibility and exact root-window hit, while targeted text/keys check identity/visibility and exact foreground without rejecting a moved/resized window or changed display layout.
- Guarded core ref/key paths skip implicit target activation. Actual physical send boundaries enforce the observation; semantic UIA writes retain background support. Stale facts return structured `STALE_REF`, and existing SendInput accounting preserves any accepted prefix as uncertain.
- Optional capture menu surfaces require stable existing-locator association to the target. Unknown/classic menu associations remain unproved; no same-PID or owner-window exception is introduced. Same-window content changes and the check-to-send race remain outside these facts. An observation without an app target does not claim app occlusion protection. No release-acknowledgement protocol or real desktop input validation is added here.

## Windows invocation-owned release acknowledgement (2026-12-13)

- Optional top-level `input_release` accompanies the original success/error envelope for a covered physical invocation with an existing native session. Explicit guard finalization and accepted down/up ownership establish confirmed/unconfirmed status; corrective up counts are distinct from B1 total input acceptance.
- Key, text, click, wheel-modifier and drag routes finalize before output, including ordinary failures and cooperative cancellation. Each remaining owned edge gets one necessary corrective up; failed explicit cleanup is not retried by Drop. Drop-only, incomplete finalization or any failed cleanup cannot yield confirmed, even if a later action clears the same edge.
- The scope is the current child invocation, including every started batch action. Partial delivery remains uncertain, and neither a new empty `session end` nor exit0 proves release of a previously killed/lost child. No native session, no physical route, or legacy Shell input outside the covered sender omits the ACK. Existing `emergency_release_*` compatibility fields remain, with no new authority assigned to them. Host-side consumption and recovery are a separate phase; no daemon, persistent held ledger or real desktop validation is introduced.

## Windows text Tab/Return semantics (2026-12-13)

The old helper sent Tab/Return as physical keys, while the migrated Unicode-only text route inserted control characters. Owned WinForms evidence distinguished a literal Tab from focus navigation and a Unicode CRLF from a real Enter event. Text now splits spans only at Tab/CR/LF inside each original UTF-16 chunk, using the existing physical key sender and its existing settle/release behavior in the same invocation. CRLF produces one Return, including across original chunk boundaries; independent CR/LF each produces Return. Other characters retain Unicode packets, budgets and surrogate boundaries. Failures preserve accepted prefixes and stop without replay; real key corrections remain covered by the existing owned-input ACK. No helper, process, delay mechanism, focus preflight or permission change is added.
