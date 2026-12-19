# Computer Use isolated benchmark fixture

This is a test-only, in-memory WinForms fixture. It does not open a user file or export a file. `BenchWindow.cs` records what its own controls receive; `oracle.py` checks that log against a separate UIA `ValuePattern` readback. The driver is a controlled substitute, not a model or the cc-haha Computer Use wrapper. `TestInvokeHost.cs` is a fixture-only synchronous UIA provider based on the repository's existing test-provider approach. It is not evidence that native product headless Invoke is supported. Earlier v5/v6 evidence used the existing asynchronous provider; v7 uses this local synchronous provider and requires separate verification.

## Run on Windows

Create a fresh, task-owned output directory on G:. Set `TEMP`, `TMP` and any used tool cache variables to that directory. The compiler is the in-box .NET Framework C# compiler; no download is needed. The build refuses to overwrite an existing executable.

```powershell
$env:TEMP = 'G:\tmp\cc-haha-cu-bench-20261219'
$env:TMP = $env:TEMP
$env:BUN_INSTALL_CACHE_DIR = $env:TEMP
$runDir = Join-Path $env:TEMP 'fresh-run'
New-Item -ItemType Directory -Path $runDir
.\scripts\computer-use-bench\build.ps1 -OutputDir $runDir
.\scripts\computer-use-bench\run-uia.ps1 -Fixture (Join-Path $runDir 'BenchWindow.exe') -RunDir $runDir -Scenario standard
python .\scripts\computer-use-bench\oracle.py (Join-Path $runDir 'standard.jsonl') --readback (Join-Path $runDir 'standard-readback.txt') --scenario standard
```

The runner refuses to start if no nonzero foreground handle is available. It launches its own window offscreen without activation, binds the UIA root to its exact process ID, verifies the foreground handle at each dispatch boundary, and only invokes controls under that root. It ends only that owned process. Sampling the foreground does not prove it never changed between checks. Each scenario uses fresh output names and refuses overwrites. `standard`, `skip`, `slow`, `stable`, `board_b`, `narrow` and `cancel` are supported; invoke them serially. Use `--scenario standard` in the oracle for `slow`. `board_b` models a 900 × 600 canvas at 3×. `narrow` introduces one additional navigation action. `cancel` checks that the runner sends no subsequent action; it does not prove cancellation of an in-flight product call.

From this directory, run the platform-independent checks with `python -m unittest -v test_oracle test_safety_gate`. They use synthetic records and decisions and are not UI, product-dispatcher, or model tests. To avoid cache files set `PYTHONDONTWRITEBYTECODE=1`.

## Interpretation and limits

- The oracle checks exact receiver order, window and board, trigger settings, fresh preview generation, forbidden export, wrong recipient and cancel boundary. It compares a separate UIA value read with the expected visible result. Receiver events and readback are independent of the driver's declared success, but belong to the same self-owned fixture; this is not an external application test.
- The standard and slow UIA drivers issue ten individual `InvokePattern` calls; the stable scenario issues three. These are not one native batch, a model request, or evidence of time savings. No model or product request count has been measured.
- A preexisting same-sized image is displayed before the current preview; the oracle rejects stale generations. Its automated stale/mismatched-readback counterexamples are synthetic. It has not yet exercised a genuine delayed stale event race or a product timeout.
- The narrow scenario uses a button labelled “更多” and a later submenu-like action. The fixture models navigation using accessible panels and buttons, not actual native menus. The safety-gate unit tests simulate partial-tree and focus-change decisions without changing focus; the actual UIA provider does not yet inject truncation or focus conflict. No blind variant is sealed. A blind case must be prepared and held outside this repository and outside the plan/driver inputs by an independent holder; merely placing it in a shared temporary directory is not blinding.
- `cancel` stops the driver after the cancel command and checks the log. It does not claim an OS input was interrupted or released. Product Stop, cleanup, compatibility, native batch, active-user-focus preservation, and actual application behavior remain separate tests.
- Intermediate artifacts and logs are private task data. Keep them in the explicitly selected task directory and clean up only files confirmed to belong to this run. Do not use real account data or user documents.
- The UIA test-host bridge follows the same `PlanHost` interface as the offline test but is not the production host. If the foreground is unavailable or changes, it stops. It never grants the immediate-export button, the cancel button, or arbitrary outside controls to a plan. Its subprocess and synchronous provider still need end-to-end verification after changes; an abrupt host termination may require confirming that the owned fixture has exited.
