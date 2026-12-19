import { createUnifiedLegacyAdapter } from './unifiedLegacyAdapter.js'
import { createUnifiedCoordinator } from './unifiedCoordinator.js'
import { createUnifiedCapabilities } from './unifiedCapabilities.js'
import { createPlanHost } from './planHost.js'
import { findPlansInputSchema, runPlanInputSchema } from './planTool.js'
import { outlineRecipe, outlineExperienceHint } from './recipes/outline.js'
import { createPracticeMemory } from './recipes/library/practice.js'
import { readPracticeAuthority } from './practiceAuthority.js'
import { readEquivalentAuthority } from './equivalentAuthority.js'
import { attemptEquivalentRepair } from './equivalentSession.js'
import { repairScopeOf } from './repairSession.js'
import { isDeepStrictEqual } from 'node:util'
import { runPlan, type BoundTarget, type PlanObservation } from './recipes/runtime.js'
import { validateRecipe } from './recipes/validate.js'
import { createPlanLibrary } from './recipes/library/index.js'
import type { Selection } from './recipes/library/schema.js'
import { getCcHahaDir } from '../envUtils.js'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { createRepairLedger, readRepairAuthority } from './repairAuthority.js'
import { attemptRepair, attemptRepairReuse } from './repairSession.js'
import type { VerifiedSource } from './recipes/repair/memory.js'
import { hasPermissionsToUseTool } from '../permissions/permissions.js'
import { isUnifiedToolName, type NativeObservationBinding } from './unifiedProtocol.js'
import type { ToolResultBlockParam } from '@anthropic-ai/sdk/resources/index.mjs';
/**
 * The `.call()` override — thin adapter between `ToolUseContext` and
 * `bindSessionContext`. Spread into the MCP tool object in `client.ts`
 * (same pattern as Chrome's rendering overrides, plus `.call()`).
 *
 * The wrapper-closure logic (build overrides fresh, lock gate, permission
 * merge, screenshot stash) lives in `@ant/computer-use-mcp`'s
 * `bindSessionContext`. This file binds it once per process,
 * caches the dispatcher, and updates a per-call ref for the pieces of
 * `ToolUseContext` that vary per-call (`abortController`, `setToolJSX`,
 * `sendOSNotification`). AppState accessors are read through the ref too —
 * they're likely stable but we don't depend on that.
 *
 * External callers reach this via the lazy require thunk in `client.ts`, gated
 * on `feature('CHICAGO_MCP')`. Runtime enablement is controlled by the
 * GrowthBook gate `tengu_malort_pedway` (see gates.ts).
 */

import { bindSessionContext, type ComputerUseSessionContext, type CuCallToolResult, type CuPermissionRequest, type CuPermissionResponse, DEFAULT_GRANT_FLAGS, type ScreenshotDims } from '../../vendor/computer-use-mcp/index.js';
import * as React from 'react';
import { getSessionId } from '../../bootstrap/state.js';
import { ComputerUseApproval } from '../../components/permissions/ComputerUseApproval/ComputerUseApproval.js';
import type { Tool, ToolUseContext } from '../../Tool.js';
import { logForDebugging } from '../debug.js';
import { checkComputerUseLock, tryAcquireComputerUseLock } from './computerUseLock.js';
import { registerEscHotkey } from './escHotkey.js';
import { executeProductDesktop, cleanupProductDesktop, recordProductDesktopConsent, getProductDesktopConfigGeneration, recordComputerUseTurnOwner, isProductDesktopIsolated } from './nativeProductHost.js';
import { cleanupLegacyComputerUseAfterTurn, isLegacyComputerUseIsolated, hasLegacyHeldInput } from './pythonBridge.js';
import { assertComputerUseRequestActive, withComputerUseRequest } from './requestGuard.js';
import { ComputerUseTurnQueue } from './turnQueue.js';
import { getChicagoEnabled, getChicagoCoordinateMode } from './gates.js';
import { getComputerUseHostAdapter } from './hostAdapter.js';
import { getComputerUseMCPRenderingOverrides } from './toolRendering.js';
import {
  buildPreAuthorizedAppGrants,
  loadStoredComputerUseConfig,
  isStoredComputerUseEnabledNow,
} from './preauthorizedConfig.js';
type CallOverride = Pick<Tool, 'call'>['call'];
type Binding = {
  legacyAdapter?: ReturnType<typeof createUnifiedLegacyAdapter>;
  ctx: ComputerUseSessionContext;
  dispatch: (name: string, args: unknown) => Promise<CuCallToolResult>;
};

/**
 * Cached binding — built on first `.call()`, reused for process lifetime.
 * The dispatcher's closure-held screenshot blob persists across calls.
 *
 * `currentToolUseContext` is updated on every call. Every getter/callback in
 * `ctx` reads through it, so the per-call pieces (`abortController`,
 * `setToolJSX`, `sendOSNotification`) are always current.
 *
 * Module-level `let` is a deliberate exception to the no-module-scope-state
 * rule (src/CLAUDE.md): the dispatcher closure must persist across calls so
 * its internal screenshot blob survives, but `ToolUseContext` is per-call.
 * Tests will need to either inject the cache or run serially.
 */
let binding: Binding | undefined;
let currentToolUseContext: ToolUseContext | undefined;
const desktopServerUrl = process.env.CC_HAHA_DESKTOP_SERVER_URL;
function tuc(): ToolUseContext {
  // Safe: `binding` is only populated when `currentToolUseContext` is set.
  // Called only from within `ctx` callbacks, which only fire during dispatch.
  return currentToolUseContext!;
}
function formatLockHeld(holder: string): string {
  return `Computer use is in use by another Claude session (${holder.slice(0, 8)}…). Wait for that session to finish or run /exit there.`;
}
export function buildSessionContext(): ComputerUseSessionContext {
  return {
    // ── Read state fresh via the per-call ref ─────────────────────────────
    getAllowedApps: () => tuc().getAppState().computerUseMcpState?.allowedApps ?? [],
    getGrantFlags: () => tuc().getAppState().computerUseMcpState?.grantFlags ?? DEFAULT_GRANT_FLAGS,
    // cc-2 has no Settings page for user-denied apps yet.
    getUserDeniedBundleIds: () => [],
    getSelectedDisplayId: () => tuc().getAppState().computerUseMcpState?.selectedDisplayId,
    getDisplayPinnedByModel: () => tuc().getAppState().computerUseMcpState?.displayPinnedByModel ?? false,
    getDisplayResolvedForApps: () => tuc().getAppState().computerUseMcpState?.displayResolvedForApps,
    getLastScreenshotDims: (): ScreenshotDims | undefined => {
      const d = tuc().getAppState().computerUseMcpState?.lastScreenshotDims;
      return d ? {
        ...d,
        displayId: d.displayId ?? 0,
        originX: d.originX ?? 0,
        originY: d.originY ?? 0
      } : undefined;
    },
    // ── Write-backs ────────────────────────────────────────────────────────
    // `setToolJSX` is guaranteed present — the gate in `main.tsx` excludes
    // non-interactive sessions. The package's `_dialogSignal` (tool-finished
    // dismissal) is irrelevant here: `setToolJSX` blocks the tool call, so
    // the dialog can't outlive it. Ctrl+C is what matters, and
    // `runPermissionDialog` wires that from the per-call ref's abortController.
    onPermissionRequest: (req, _dialogSignal) => runPermissionDialog(req),
    // Package does the merge (dedupe + truthy-only flags). We just persist.
    onAllowedAppsChanged: (apps, flags) => tuc().setAppState(prev => {
      const cu = prev.computerUseMcpState;
      const prevApps = cu?.allowedApps;
      const prevFlags = cu?.grantFlags;
      const sameApps = prevApps?.length === apps.length && apps.every((a, i) => prevApps[i]?.bundleId === a.bundleId);
      const sameFlags = prevFlags?.clipboardRead === flags.clipboardRead && prevFlags?.clipboardWrite === flags.clipboardWrite && prevFlags?.systemKeyCombos === flags.systemKeyCombos && prevFlags?.globalDesktop === flags.globalDesktop;
      return sameApps && sameFlags ? prev : {
        ...prev,
        computerUseMcpState: {
          ...cu,
          allowedApps: [...apps],
          grantFlags: flags
        }
      };
    }),
    onAppsHidden: ids => {
      if (ids.length === 0) return;
      tuc().setAppState(prev => {
        const cu = prev.computerUseMcpState;
        const existing = cu?.hiddenDuringTurn;
        if (existing && ids.every(id => existing.has(id))) return prev;
        return {
          ...prev,
          computerUseMcpState: {
            ...cu,
            hiddenDuringTurn: new Set([...(existing ?? []), ...ids])
          }
        };
      });
    },
    // Resolver writeback only fires under a pin when Swift fell back to main
    // (pinned display unplugged) — the pin is semantically dead, so clear it
    // and the app-set key so the chase chain runs next time. When autoResolve
    // was true, onDisplayResolvedForApps re-sets the key in the same tick.
    onResolvedDisplayUpdated: id => tuc().setAppState(prev => {
      const cu = prev.computerUseMcpState;
      if (cu?.selectedDisplayId === id && !cu.displayPinnedByModel && cu.displayResolvedForApps === undefined) {
        return prev;
      }
      return {
        ...prev,
        computerUseMcpState: {
          ...cu,
          selectedDisplayId: id,
          displayPinnedByModel: false,
          displayResolvedForApps: undefined
        }
      };
    }),
    // switch_display(name) pins; switch_display("auto") unpins and clears the
    // app-set key so the next screenshot auto-resolves fresh.
    onDisplayPinned: id => tuc().setAppState(prev => {
      const cu = prev.computerUseMcpState;
      const pinned = id !== undefined;
      const nextResolvedFor = pinned ? cu?.displayResolvedForApps : undefined;
      if (cu?.selectedDisplayId === id && cu?.displayPinnedByModel === pinned && cu?.displayResolvedForApps === nextResolvedFor) {
        return prev;
      }
      return {
        ...prev,
        computerUseMcpState: {
          ...cu,
          selectedDisplayId: id,
          displayPinnedByModel: pinned,
          displayResolvedForApps: nextResolvedFor
        }
      };
    }),
    onDisplayResolvedForApps: key => tuc().setAppState(prev => {
      const cu = prev.computerUseMcpState;
      if (cu?.displayResolvedForApps === key) return prev;
      return {
        ...prev,
        computerUseMcpState: {
          ...cu,
          displayResolvedForApps: key
        }
      };
    }),
    onScreenshotCaptured: dims => tuc().setAppState(prev => {
      const cu = prev.computerUseMcpState;
      const p = cu?.lastScreenshotDims;
      return p?.width === dims.width && p?.height === dims.height && p?.displayWidth === dims.displayWidth && p?.displayHeight === dims.displayHeight && p?.displayId === dims.displayId && p?.originX === dims.originX && p?.originY === dims.originY ? prev : {
        ...prev,
        computerUseMcpState: {
          ...cu,
          lastScreenshotDims: dims
        }
      };
    }),
    // ── Lock — async, direct file-lock calls ───────────────────────────────
    // No `lockHolderForGate` dance: the package's gate is async now. It
    // awaits `checkCuLock`, and on `holder: undefined` + non-deferring tool
    // awaits `acquireCuLock`. `defersLockAcquire` is the PACKAGE's set —
    // the local copy is gone.
    checkCuLock: async () => {
      const c = await checkComputerUseLock();
      switch (c.kind) {
        case 'free':
          return {
            holder: undefined,
            isSelf: false
          };
        case 'held_by_self':
          return {
            holder: getSessionId(),
            isSelf: true
          };
        case 'blocked':
          return {
            holder: c.by,
            isSelf: false
          };
      }
    },
    // Called only when checkCuLock returned `holder: undefined`. The O_EXCL
    // acquire is atomic — if another process grabbed it in the gap (rare),
    // throw so the tool fails instead of proceeding without the lock.
    // `fresh: false` (re-entrant) shouldn't happen given check said free,
    // but is possible under parallel tool-use interleaving — don't spam the
    // notification in that case.
    acquireCuLock: async () => {
      const r = await tryAcquireComputerUseLock();
      if (r.kind === 'blocked') {
        throw new Error(formatLockHeld(r.by));
      }
      if (r.fresh) {
        // Global Escape → abort. Consumes the event (PI defense — prompt
        // injection can't dismiss dialogs with Escape). The CGEventTap's
        // CFRunLoopSource is processed by the drainRunLoop pump, so this
        // holds a pump retain until unregisterEscHotkey() in cleanup.ts.
        const escRegistered = registerEscHotkey(() => {
          logForDebugging('[cu-esc] user escape, aborting turn');
          tuc().abortController.abort();
        });
        tuc().sendOSNotification?.({
          message: escRegistered ? 'Claude is using your computer · press Esc to stop' : 'Claude is using your computer · press Ctrl+C to stop',
          notificationType: 'computer_use_enter'
        });
      }
    },
    formatLockHeldMessage: formatLockHeld
  };
}

async function runDesktopPermissionDialog(
  req: CuPermissionRequest,
  signal: AbortSignal,
): Promise<CuPermissionResponse> {
  if (!desktopServerUrl) {
    throw new Error('Desktop server URL is not configured')
  }

  const endpoint = new URL('/api/computer-use/request-access', desktopServerUrl);
  const loopback = ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(endpoint.hostname);
  const localToken = loopback ? process.env.CC_HAHA_LOCAL_ACCESS_TOKEN : undefined;
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(localToken ? { Authorization: `Bearer ${localToken}` } : {}),
    },
    body: JSON.stringify({
      sessionId: getSessionId(),
      request: req
    }),
    signal
  })

  if (!response.ok) {
    const message = await response.text().catch(() => '')
    throw new Error(
      `Desktop Computer Use approval failed (${response.status}): ${message || response.statusText}`,
    )
  }

  return await response.json() as CuPermissionResponse
}

/**
 * Load pre-authorized apps from ~/.claude/cc-haha/computer-use-config.json.
 * Called once when the binding is first created. Pre-authorized apps
 * are injected into appState so `getAllowedApps()` returns them
 * immediately — no runtime permission dialog needed.
 */
async function loadPreAuthorizedApps(): Promise<void> {
  if (!currentToolUseContext) {
    return
  }

  const resolved = await loadStoredComputerUseConfig()
  const apps = buildPreAuthorizedAppGrants(resolved.authorizedApps)
  const flags = {
    ...DEFAULT_GRANT_FLAGS,
    ...resolved.grantFlags,
  }

  // Inject into appState so getAllowedApps()/getGrantFlags() return persisted
  // desktop settings immediately, even when no apps are pre-authorized yet.
  currentToolUseContext.setAppState(prev => {
    const existing = prev.computerUseMcpState?.allowedApps ?? []
    const existingIds = new Set(existing.map((a: { bundleId: string }) => a.bundleId))
    const merged = [...existing, ...apps.filter(a => !existingIds.has(a.bundleId))]
    const currentFlags = prev.computerUseMcpState?.grantFlags
    const sameFlags =
      currentFlags?.clipboardRead === flags.clipboardRead &&
      currentFlags?.clipboardWrite === flags.clipboardWrite &&
      currentFlags?.systemKeyCombos === flags.systemKeyCombos &&
      currentFlags?.globalDesktop === flags.globalDesktop
    const sameApps = existing.length === merged.length

    if (sameFlags && sameApps) {
      return prev
    }

    return {
      ...prev,
      computerUseMcpState: {
        ...prev.computerUseMcpState,
        allowedApps: merged,
        grantFlags: flags,
      },
    }
  })

  logForDebugging(
    `[Computer Use] Loaded ${apps.length} pre-authorized apps and grant flags from config`,
  )
}

const permissionStates = new WeakMap<ToolUseContext['getAppState'], { sessionId: string; generation: string }>()
let bindingSession: string | undefined
let unifiedCoordinator: ReturnType<typeof createUnifiedCoordinator> | undefined
let explicitlySelectedPlanWindow: { sessionId: string; generation: string; windowId: string } | undefined
const planHandles = new Map<string, { sessionId: string; generation: number; hostGeneration: string; root: string; selection: Selection; kind: 'plan' | 'experience'; expiresAt: number }>()
const searchCursors = new Map<string, { sessionId: string; generation: number; hostGeneration: string; root: string; filter: { app?: string; intent?: string; layout?: string }; fingerprint: string; offset: number; expiresAt: number }>()
const unconfirmedPlanOperations = new Set<Promise<unknown>>()
let planIsolation = false
// Re-enable only after the isolated repair namespace and atomic store are wired.
async function boundedLibraryRead<T>(signal: AbortSignal, read: (signal: AbortSignal) => Promise<T>): Promise<T> {
  if (signal.aborted) throw new Error('Plan library read cancelled');
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      read(controller.signal),
      new Promise<never>((_, reject) => {
        onAbort = () => { controller.abort(); reject(new Error('Plan library read cancelled or timed out')); };
        signal.addEventListener('abort', onAbort, { once: true });
        timer = setTimeout(onAbort, 10000);
        if (signal.aborted) onAbort();
      }),
    ]);
  } finally { if (timer) clearTimeout(timer); if (onAbort) signal.removeEventListener('abort', onAbort); }
}
const callQueue = new ComputerUseTurnQueue()

/** Serializes old and native actions so per-call UI state cannot be borrowed by another call. */
export async function settleComputerUseCalls(signal?: AbortSignal, finish?: (ownerSessionId: string) => Promise<void>): Promise<string | undefined> {
  return callQueue.settle(signal, async () => {
  if (planIsolation && unconfirmedPlanOperations.size) throw new Error('Plan native operation has not settled; Computer Use remains isolated');
  const failures: unknown[] = [];
  try { await cleanupLegacyComputerUseAfterTurn(signal); } catch (error) { failures.push(error); }
  let owner: string | undefined;
  try { owner = await cleanupProductDesktop(getSessionId(), signal); } catch (error) { failures.push(error); }
  if (failures.length) throw new AggregateError(failures, 'Computer Use cleanup is unconfirmed; the shared lock remains held');
  if (planIsolation && !owner) throw new Error('Plan cleanup owner is unavailable; Computer Use remains isolated');
  planIsolation = false;
  // Cache/serialize the ENTIRE turn teardown, including the shared lock. A
  // duplicate old-turn cleanup must never release a later turn's same-session lock.
  if (owner) { unifiedCoordinator?.clear(); await finish?.(owner); }
  return owner;
  });
}


function getOrBind(): Binding {
  if (binding) return binding;
  const ctx = buildSessionContext();
  let legacyAdapter: ReturnType<typeof createUnifiedLegacyAdapter> | undefined;
  if (process.platform === 'win32') {
    const coordinator = unifiedCoordinator ??= createUnifiedCoordinator(getSessionId());
    const nativeExecutor = (input: Parameters<typeof executeProductDesktop>[0], observation?: NativeObservationBinding) => executeProductDesktop(input, tuc(), getSessionId(), undefined, observation);
    legacyAdapter = createUnifiedLegacyAdapter({
      coordinator, nativeExecutor,
      legacyDispatcher: (name, args) => coordinator.executeCompatibility(name, args, (innerName, innerArgs) => getOrBind().dispatch(innerName, innerArgs)),
      coordinateMode: getChicagoCoordinateMode(), getSelectedDisplayId: ctx.getSelectedDisplayId,
      hasHeldInput: hasLegacyHeldInput,
      observeScreenshot: () => coordinator.observeLegacyScreenshot(ctx.getSelectedDisplayId(), id => getComputerUseHostAdapter().executor.getDisplaySize(id), nativeExecutor),
      cancel: async () => { tuc().abortController.abort(); coordinator.session.invalidateObservation('cancelled'); },
    });
    ctx.getUnifiedScreenshot = () => coordinator.getLegacyScreenshot();
    ctx.onUnifiedScreenshot = shot => { coordinator.recordLegacyScreenshot(shot); };
    ctx.unifiedTeaching = legacyAdapter.teaching;
  }
  binding = {
    ctx, legacyAdapter,
    dispatch: bindSessionContext(getComputerUseHostAdapter(), getChicagoCoordinateMode(), ctx)
  };
  return binding;
}

/**
 * Returns the full override object for a single `mcp__computer-use__{toolName}`
 * tool: rendering overrides from `toolRendering.tsx` plus a `.call()` that
 * dispatches through the cached binder.
 */
type ComputerUseMCPToolOverrides = ReturnType<typeof getComputerUseMCPRenderingOverrides> & {
  call: CallOverride;
  checkPermissions?: Tool['checkPermissions'];
  mapToolResultToToolResultBlockParam?: Tool['mapToolResultToToolResultBlockParam'];
};
export function getComputerUseMCPToolOverrides(toolName: string): ComputerUseMCPToolOverrides {
  const invoke: CallOverride = async (args, context: ToolUseContext, canUseTool, parentMessage) => {
    if (planIsolation || isProductDesktopIsolated() || isLegacyComputerUseIsolated()) throw new Error('Computer Use remains isolated until its owned resources and input release are confirmed');
    if (context.abortController.signal.aborted || !getChicagoEnabled() || !isStoredComputerUseEnabledNow()) throw new Error('Computer Use call disabled or cancelled');
    const sessionId = getSessionId();
    if (bindingSession !== sessionId) {
      binding = undefined;
      bindingSession = sessionId;
      unifiedCoordinator = createUnifiedCoordinator(sessionId);
      explicitlySelectedPlanWindow = undefined;
      planHandles.clear();
      searchCursors.clear();
    }
    currentToolUseContext = context;
    const generation = getProductDesktopConfigGeneration();
    if (explicitlySelectedPlanWindow && (explicitlySelectedPlanWindow.sessionId !== sessionId || explicitlySelectedPlanWindow.generation !== generation)) explicitlySelectedPlanWindow = undefined;
    const permissions = permissionStates.get(context.getAppState);
    if (!permissions || permissions.sessionId !== sessionId || permissions.generation !== generation) {
      // Settings changes revoke temporary approvals as well as old persisted
      // grants. Rebuild from the current file rather than unioning stale state.
      context.setAppState(previous => ({ ...previous, computerUseMcpState: {
        ...previous.computerUseMcpState, allowedApps: [], grantFlags: { ...DEFAULT_GRANT_FLAGS },
      } }));
      await loadPreAuthorizedApps();
      assertComputerUseRequestActive();
      permissionStates.set(context.getAppState, { sessionId, generation });
    }
    const legacyBatch = toolName === 'computer_batch' && args && typeof args === 'object' && 'actions' in args && !('steps' in args);
    if (process.platform === 'win32' && toolName === 'computer_find_plans') {
      const parsed = findPlansInputSchema.safeParse(args);
      if (!parsed.success) throw new Error('Invalid plan search');
      const root = join(getCcHahaDir(), 'computer-use', 'plan-library');
      const library = createPlanLibrary({ root });
      if (parsed.data.plan_handle) {
        const validHandle = (handle: string, kind: 'plan' | 'experience') => {
          const item = planHandles.get(handle)
          if (!item || item.kind !== kind || item.sessionId !== sessionId || item.hostGeneration !== generation || item.root !== root || item.expiresAt <= Date.now()) throw new Error('Plan handle expired or unavailable')
          return item
        }
        const planHandle = validHandle(parsed.data.plan_handle, 'plan')
        const experienceHandle = parsed.data.experience_handle ? validHandle(parsed.data.experience_handle, 'experience') : undefined
        const result = await boundedLibraryRead(context.abortController.signal, async signal => {
          const state = await library.inspectState()
          if (state.generation !== planHandle.generation || experienceHandle && experienceHandle.generation !== state.generation) throw new Error('Plan source changed')
          const plan = await library.resolveSelection(planHandle.selection)
          const experience = experienceHandle ? await library.resolveSelection(experienceHandle.selection) : undefined
          await library.checkSelection(planHandle.selection, signal)
          if (experienceHandle) await library.checkSelection(experienceHandle.selection, signal)
          const after = await library.inspectState()
          if (signal.aborted || after.generation !== state.generation || sessionId !== getSessionId() || generation !== getProductDesktopConfigGeneration() || root !== join(getCcHahaDir(), 'computer-use', 'plan-library') || planHandle.expiresAt <= Date.now() || experienceHandle && experienceHandle.expiresAt <= Date.now()) throw new Error('Plan source changed')
          if (plan.kind !== 'plan' || experience && experience.kind !== 'experience') throw new Error('Plan source changed')
          const authorityRoot = join(getCcHahaDir(), 'computer-use')
          const practiceAuthority = await readPracticeAuthority(authorityRoot, signal)
          const candidates = practiceAuthority?.authority.contracts.filter(item => item.enabled && item.planDigest === planHandle.selection.digest && item.planId === plan.recipe.id && (!parsed.data.layout || item.layout === parsed.data.layout)) ?? []
          let history: { scope: { app: string; intent: string; layout: string; version: string; planDigest: string }; lessons: Awaited<ReturnType<ReturnType<typeof createPracticeMemory>['query']>>['entries']; failures?: Awaited<ReturnType<ReturnType<typeof createPracticeMemory>['query']>>['failures']; truncated: boolean } | undefined
          if (candidates.length === 1) {
            const contract = candidates[0]!, scope = { app: contract.app, intent: contract.intent, layout: contract.layout, version: contract.version, planDigest: contract.planDigest }
            const memory = createPracticeMemory({ root: join(authorityRoot, 'practice-memory') }), found = await memory.query(scope, 0, 20)
            const renewed = await readPracticeAuthority(authorityRoot, signal)
            if (!renewed || renewed.digest !== practiceAuthority?.digest || signal.aborted) throw new Error('Practice context changed')
            if (found.enabled) history = { scope, lessons: found.entries, ...(contract.recordFailures ? { failures: found.failures } : {}), truncated: found.truncated }
          }
          await library.checkSelection(planHandle.selection, signal)
          if (experienceHandle) await library.checkSelection(experienceHandle.selection, signal)
          if ((await library.inspectState()).generation !== state.generation || signal.aborted || sessionId !== getSessionId() || generation !== getProductDesktopConfigGeneration() || planHandle.expiresAt <= Date.now() || experienceHandle && experienceHandle.expiresAt <= Date.now() || root !== join(getCcHahaDir(), 'computer-use', 'plan-library')) throw new Error('Plan source changed')
          const outline = outlineRecipe(plan.recipe, { subplanId: parsed.data.subplan_id, nodeId: parsed.data.node_id, offset: parsed.data.offset, limit: parsed.data.limit, maxBytes: parsed.data.max_bytes, ...(history ? { history } : {}) })
          const hint = experience?.kind === 'experience' ? outlineExperienceHint(plan.recipe, experience.experience, parsed.data.layout) : undefined
          return { ok: outline.ok, outline, ...(hint ? { hint } : {}), content_is_untrusted: true }
        }).catch(() => { throw new Error('Plan source changed or is unavailable') })
        return { data: [{ type: 'text' as const, text: JSON.stringify(result) }] }
      }
      const cursor = parsed.data.cursor ? searchCursors.get(parsed.data.cursor) : undefined;
      if (parsed.data.cursor && (!cursor || cursor.sessionId !== sessionId || cursor.hostGeneration !== generation || cursor.root !== root || cursor.expiresAt <= Date.now())) throw new Error('Search cursor expired or unavailable');
      if (parsed.data.cursor) searchCursors.delete(parsed.data.cursor);
      const filter = cursor?.filter ?? { ...(parsed.data.app ? { app: parsed.data.app } : {}), ...(parsed.data.intent ? { intent: parsed.data.intent } : {}), ...(parsed.data.layout ? { layout: parsed.data.layout } : {}) };
      const result = await boundedLibraryRead(context.abortController.signal, () => library.listSummaries(filter, { offset: cursor?.offset ?? 0, limit: 20 })).catch(() => { throw new Error('Plan library unavailable'); });
      if (sessionId !== getSessionId() || generation !== getProductDesktopConfigGeneration() || context.abortController.signal.aborted || cursor && (cursor.generation !== result.generation || cursor.fingerprint !== result.fingerprint)) throw new Error('Plan search source changed');
      for (const [key, item] of planHandles) if (item.expiresAt <= Date.now() || item.sessionId !== sessionId || item.hostGeneration !== generation || item.root !== root || item.generation !== result.generation) planHandles.delete(key);
      const entries = result.entries.slice(0, 20).map(item => {
        const { source, id, revision, digest, kind, app, intent, title, layout, availability } = item;
        while (planHandles.size >= 100) planHandles.delete(planHandles.keys().next().value!);
        const handle = randomUUID();
        planHandles.set(handle, { sessionId, generation: result.generation, hostGeneration: generation, root, selection: { source, id, revision, digest }, kind, expiresAt: Date.now() + 300000 });
        return { source, id, revision, digest, kind, app, intent, title, layout, availability, ...(kind === 'plan' ? { handle } : { experience_handle: handle }) };
      });
      let next_cursor: string | undefined;
      for (const [key, item] of searchCursors) if (item.expiresAt <= Date.now() || item.sessionId !== sessionId || item.hostGeneration !== generation || item.root !== root) searchCursors.delete(key);
      if (result.nextOffset !== null) {
        while (searchCursors.size >= 100) searchCursors.delete(searchCursors.keys().next().value!);
        next_cursor = randomUUID();
        searchCursors.set(next_cursor, { sessionId, generation: result.generation, hostGeneration: generation, root, filter, fingerprint: result.fingerprint, offset: result.nextOffset, expiresAt: Date.now() + 300000 });
      }
      return { data: [{ type: 'text' as const, text: JSON.stringify({ ok: true, entries, truncated: result.truncated, ...(next_cursor ? { next_cursor } : {}), unavailable: result.unavailable, content_is_untrusted: true }) }] };
    }
    if (process.platform === 'win32' && toolName === 'computer_run_plan') {
      if (hasLegacyHeldInput()) throw new Error('Release held input before running a plan');
      const parsed = runPlanInputSchema.safeParse(args);
      if (!parsed.success) throw new Error('Invalid plan request');
      const libraryRoot = join(getCcHahaDir(), 'computer-use', 'plan-library');
      const library = createPlanLibrary({ root: libraryRoot });
      const libraryMetrics = { planResolutions: 0, sourceChecks: 0, objectReads: 0, objectBytes: 0, sourceCheckMs: 0 };
      let memorySource: VerifiedSource | undefined;
      let memoryEpoch = 0;
      let selectedSource: { selection: Selection; generation: number; requireSelected: boolean; expiresAt?: number } | undefined;
      if (parsed.data.plan_handle) {
        const handle = planHandles.get(parsed.data.plan_handle);
        if (!handle || handle.kind !== 'plan' || handle.sessionId !== sessionId || handle.hostGeneration !== generation || handle.root !== libraryRoot || handle.expiresAt <= Date.now()) throw new Error('Plan handle expired or unavailable');
        selectedSource = { selection: handle.selection, generation: handle.generation, requireSelected: false, expiresAt: handle.expiresAt };
      } else if (parsed.data.use_selected) {
        const state = await boundedLibraryRead(context.abortController.signal, () => library.inspectState()).catch(() => { throw new Error('Plan library unavailable'); });
        if (!state.selected) throw new Error('No user-selected plan');
        selectedSource = { selection: state.selected, generation: state.generation, requireSelected: true };
      }
      const libraryCurrent = async (signal: AbortSignal) => {
        if (!selectedSource) return true;
        if (libraryRoot !== join(getCcHahaDir(), 'computer-use', 'plan-library') || (selectedSource.expiresAt !== undefined && selectedSource.expiresAt <= Date.now())) return false;
        const started = performance.now(); libraryMetrics.sourceChecks++;
        try {
          return await boundedLibraryRead(signal, async readSignal => {
            const sourceAtStart = memorySource, epochAtStart = memoryEpoch;
            if (!sourceAtStart) {
              const checked = await library.checkSelection(selectedSource!.selection, readSignal, { expectedGeneration: selectedSource!.generation, requireSelected: selectedSource!.requireSelected });
              libraryMetrics.objectReads += checked.objectReads; libraryMetrics.objectBytes += checked.objectBytes;
              return !readSignal.aborted && memoryEpoch === epochAtStart && memorySource === undefined && sessionId === getSessionId() && generation === getProductDesktopConfigGeneration() && libraryRoot === join(getCcHahaDir(), 'computer-use', 'plan-library') && (selectedSource!.expiresAt === undefined || selectedSource!.expiresAt > Date.now());
            }
            const state = await library.inspectState();
            if (readSignal.aborted || state.generation !== selectedSource!.generation || (selectedSource!.requireSelected && JSON.stringify(state.selected) !== JSON.stringify(selectedSource!.selection))) return false;
            const checked = await library.checkSelection(selectedSource!.selection, readSignal);
            libraryMetrics.objectReads += checked.objectReads; libraryMetrics.objectBytes += checked.objectBytes;
            if (sourceAtStart.generation !== state.generation) return false;
            const memoryChecked = await library.checkVerifiedRepair(sourceAtStart.recordId, sourceAtStart.scope, sourceAtStart.generation, readSignal);
            libraryMetrics.objectReads += memoryChecked.objectReads; libraryMetrics.objectBytes += memoryChecked.objectBytes;
            const after = await library.inspectState();
            return !readSignal.aborted && memoryEpoch === epochAtStart && memorySource === sourceAtStart && after.generation === state.generation && (!selectedSource!.requireSelected || JSON.stringify(after.selected) === JSON.stringify(selectedSource!.selection)) && sessionId === getSessionId() && generation === getProductDesktopConfigGeneration() && libraryRoot === join(getCcHahaDir(), 'computer-use', 'plan-library') && (selectedSource!.expiresAt === undefined || selectedSource!.expiresAt > Date.now());
          });
        } catch { return false; } finally { libraryMetrics.sourceCheckMs += performance.now() - started; }
      };
      let recipe = parsed.data.recipe;
      if (selectedSource) {
        const document = await boundedLibraryRead(context.abortController.signal, async signal => {
          const state = await library.inspectState();
          if (signal.aborted || state.generation !== selectedSource!.generation || (selectedSource!.requireSelected && JSON.stringify(state.selected) !== JSON.stringify(selectedSource!.selection))) throw new Error('Plan source changed');
          libraryMetrics.planResolutions++;
          const resolved = await library.resolveSelection(selectedSource!.selection);
          const after = await library.inspectState();
          if (signal.aborted || after.generation !== state.generation || (selectedSource!.requireSelected && JSON.stringify(after.selected) !== JSON.stringify(selectedSource!.selection))) throw new Error('Plan source changed');
          return resolved;
        }).catch(() => { throw new Error('Plan source changed or is unavailable'); });
        if (document.kind !== 'plan') throw new Error('Selected item is not a plan');
        recipe = document.recipe;
      }
      const validated = validateRecipe(recipe);
      if (validated.ok === false) return { data: [{ type: 'text' as const, text: JSON.stringify({ ok: false, outcome: 'failure', reason: 'invalid_plan', issues: validated.issues }) }] };
      unifiedCoordinator ??= createUnifiedCoordinator(sessionId);
      const coordinator = unifiedCoordinator;
      if (!explicitlySelectedPlanWindow || parsed.data.window_id !== explicitlySelectedPlanWindow.windowId || coordinator.session.getTarget()?.window_id !== parsed.data.window_id) {
        throw new Error('Observe the explicitly selected window in this session before running a plan');
      }
      const useId = context.toolUseId;
      const planAbort = new AbortController();
      const stopPlan = () => planAbort.abort();
      context.abortController.signal.addEventListener('abort', stopPlan, { once: true });
      if (context.abortController.signal.aborted) stopPlan();
      const startedAt = performance.now();
      const ledger = createRepairLedger({ startedAt, deadline: startedAt + validated.recipe.limits.totalMs, actions: validated.recipe.limits.maxActions, now: () => performance.now(), signal: planAbort.signal });
      const planTimer = setTimeout(stopPlan, validated.recipe.limits.totalMs);
      const inFlight = new Set<Promise<unknown>>();
      let permissionStamp: string;
      const permissionFingerprint = () => JSON.stringify(context.getAppState().toolPermissionContext, (_key, value) => value instanceof Map ? [...value.entries()] : value);
      try { permissionStamp = permissionFingerprint(); } catch { clearTimeout(planTimer); context.abortController.signal.removeEventListener('abort', stopPlan); throw new Error('Permission state unavailable'); }
      const contextValid = () => {
        try { return sessionId === getSessionId() && generation === getProductDesktopConfigGeneration() && permissionFingerprint() === permissionStamp && ledger.active() && getChicagoEnabled() && isStoredComputerUseEnabledNow() && !isProductDesktopIsolated() && !isLegacyComputerUseIsolated() && !hasLegacyHeldInput() && coordinator.session.getTarget()?.window_id === parsed.data.window_id; } catch { return false; }
      };
      const scopedContext = (signal: AbortSignal) => {
        const controller = new AbortController();
        const stop = () => controller.abort();
        planAbort.signal.addEventListener('abort', stop, { once: true });
        signal.addEventListener('abort', stop, { once: true });
        if (planAbort.signal.aborted || signal.aborted) stop();
        return { context: { ...context, abortController: controller }, dispose: () => { planAbort.signal.removeEventListener('abort', stop); signal.removeEventListener('abort', stop); } };
      };
      const authorize = async (name: 'computer_observe' | 'computer_click' | 'computer_batch' | 'desktop', input: Record<string, unknown>, signal: AbortSignal): Promise<boolean | 'stale'> => {
        if (!contextValid() || !canUseTool || !parentMessage || !useId || !parentMessage.message.content.some((block: { type: string; id?: string }) => block.type === 'tool_use' && block.id === useId)) return false;
        const tools = context.options?.refreshTools?.() ?? context.options?.tools ?? [];
        const actual = tools.find(tool => tool.mcpInfo?.serverName === 'computer-use' && tool.mcpInfo?.toolName === name);
        if (!actual) return false;
        const scoped = scopedContext(signal);
        let crossedTurn = false;
        const turnTimer = setTimeout(() => { crossedTurn = true; }, 0);
        try {
          if (scoped.context.abortController.signal.aborted) return false;
          const checked = actual.inputSchema.safeParse(input);
          if (!checked.success) return false;
          const preflight = await hasPermissionsToUseTool(actual, checked.data, scoped.context, parentMessage, useId);
          if (preflight.behavior !== 'allow' || !contextValid() || scoped.context.abortController.signal.aborted) return false;
          const decision = await canUseTool(actual, checked.data, scoped.context, parentMessage, useId, preflight);
          if (decision.behavior !== 'allow' || JSON.stringify(decision.updatedInput ?? checked.data) !== JSON.stringify(checked.data) || scoped.context.abortController.signal.aborted || !contextValid()) return false;
          return crossedTurn && (name === 'computer_click' || name === 'computer_batch') ? 'stale' : true;
        } catch { return false; } finally { clearTimeout(turnTimer); scoped.dispose(); }
      };
      const execute = async (name: 'computer_observe' | 'computer_click' | 'computer_batch' | 'desktop', input: Record<string, unknown>, signal: AbortSignal): Promise<unknown> => {
        const scoped = scopedContext(signal);
        const operation = (async () => {
          if (!contextValid() || scoped.context.abortController.signal.aborted) throw new Error('Plan session or authorization changed');
          const nativeExecutor = (nativeInput: Parameters<typeof executeProductDesktop>[0], observation?: NativeObservationBinding) => executeProductDesktop(nativeInput, scoped.context, sessionId, undefined, observation);
          const result = name === 'desktop' ? await coordinator.executeRaw(input, nativeExecutor) : await coordinator.execute(name, input, nativeExecutor);
          const content = result.content.find(item => item.type === 'text');
          if (!content || content.type !== 'text') throw new Error('No structured response');
          return JSON.parse(content.text) as unknown;
        })();
        inFlight.add(operation);
        unconfirmedPlanOperations.add(operation);
        try {
          return await operation;
        } finally { inFlight.delete(operation); unconfirmedPlanOperations.delete(operation); scoped.dispose(); }
      };
      let repairActionGuard: ((observation: PlanObservation, targets: readonly BoundTarget[], signal: AbortSignal, nodeIds: readonly string[]) => Promise<boolean>) | undefined;
      const host = createPlanHost(parsed.data, { windowId: parsed.data.window_id, signal: planAbort.signal, isCurrent: contextValid, authorize, execute, validateSource: selectedSource ? libraryCurrent : undefined, reserveActions: (count, signal) => ledger.reserve(count, signal), validateAction: (observation, targets, signal, nodeIds) => repairActionGuard ? repairActionGuard(observation, targets, signal, nodeIds) : Promise.resolve(true),
        now: () => performance.now(), sleep: (ms, signal) => new Promise<void>(resolve => {
          const done = () => { clearTimeout(timeout); signal.removeEventListener('abort', done); resolve(); };
          const timeout = setTimeout(done, ms);
          signal.addEventListener('abort', done, { once: true });
          if (signal.aborted) done();
        }) });
      try {
        const authorityRoot = join(getCcHahaDir(), 'computer-use');
        const authority = parsed.data.repair_context ? await boundedLibraryRead(planAbort.signal, signal => readRepairAuthority(authorityRoot, signal)).catch(() => undefined) : undefined;
        const authorityCurrent = async (signal: AbortSignal) => {
          if (!authority || !contextValid() || authorityRoot !== join(getCcHahaDir(), 'computer-use')) return false;
          const current = await boundedLibraryRead(signal, inner => readRepairAuthority(authorityRoot, inner)).catch(() => undefined);
          return !!current && current.digest === authority.digest && contextValid();
        };
        const settings = parsed.data.repair_context;
        const practiceAuthority = settings && selectedSource && parsed.data.object_scope && !settings.strict_original ? await boundedLibraryRead(planAbort.signal, signal => readPracticeAuthority(authorityRoot, signal)).catch(() => undefined) : undefined;
        const practiceContract = practiceAuthority?.authority.contracts.find(item => item.enabled && item.app === settings?.app && item.intent === settings.intent && item.layout === settings.layout && item.version === settings.version && item.planDigest === selectedSource?.selection.digest && item.planId === validated.recipe.id && isDeepStrictEqual(item.objectScope, parsed.data.object_scope));
        const practiceScope = practiceContract ? { app: practiceContract.app, intent: practiceContract.intent, layout: practiceContract.layout, version: practiceContract.version, planDigest: practiceContract.planDigest } : undefined;
        const practiceMemory = createPracticeMemory({ root: join(authorityRoot, 'practice-memory') });
        const practiceTicket = practiceScope ? await boundedLibraryRead(planAbort.signal, () => practiceMemory.query(practiceScope, 0, 1)).catch(() => undefined) : undefined;
        let repairBlocked = false;
        if (authority && selectedSource && parsed.data.repair_context) {
          try {
            const settings = parsed.data.repair_context;
            const memories = await boundedLibraryRead(planAbort.signal, () => library.listRepairs({ app: settings.app, intent: settings.intent, layout: settings.layout, version: settings.version }));
            repairBlocked = memories.generation !== selectedSource.generation || memories.entries.some(item => item.baseDigest === selectedSource!.selection.digest && (item.status === 'disabled' || item.status === 'quarantined'));
          } catch { repairBlocked = true; }
        }
        const reuse = authority && !repairBlocked && authority.authority.learning && selectedSource && parsed.data.repair_context && !parsed.data.repair_context.strict_original
          ? await attemptRepairReuse({ recipe: validated.recipe, inputs: parsed.data.inputs, request: parsed.data, baseDigest: selectedSource.selection.digest, host, ledger, library, authority: authority.authority, authorityCurrent, isCurrent: contextValid,
              setActionGuard: guard => { repairActionGuard = guard; }, setMemorySource: source => { memoryEpoch++; memorySource = source; } }) : undefined;
        if (reuse?.kind === 'pause' || (reuse?.kind === 'success' && !reuse.report)) return { data: [{ type: 'text' as const, text: JSON.stringify({ ...(reuse.report ?? {}), ok: false, outcome: 'pause', reason: reuse.reason, executionReason: reuse.report?.reason, receipts: reuse.report?.receipts ?? [], outputs: {}, reuse: { outcome: reuse.kind, reason: reuse.reason }, physicalMetrics: { ...host.metrics, ...libraryMetrics, remainingActions: ledger.remaining() } }) }] };
        const report = reuse?.kind === 'success' && reuse.report ? reuse.report : await runPlan(validated.recipe, parsed.data.inputs, host);
        const hasRelevantRepairContract = !!authority && !!settings && authority.authority.contracts.some(item => item.app === settings.app && item.intent === settings.intent && item.layout === settings.layout && item.version === settings.version);
        const repair = authority && hasRelevantRepairContract && !repairBlocked && report.reason === 'target_missing' && parsed.data.repair_context && !parsed.data.repair_context.strict_original && contextValid()
          ? await attemptRepair({ recipe: validated.recipe, inputs: parsed.data.inputs, report, request: parsed.data, host, ledger, authority: authority.authority, authorityDigest: authority.digest, sessionId, generation, isCurrent: contextValid,
              setActionGuard: guard => { repairActionGuard = guard; },
              authorityCurrent,
              ...(authority.authority.learning && selectedSource ? { persist: async (outcome, signal) => {
                const settings = parsed.data.repair_context!;
                if (!contextValid() || signal.aborted || !await authorityCurrent(signal) || !await libraryCurrent(signal)) throw new Error('Learning context changed');
                const state = await library.inspectState();
                if (state.generation !== selectedSource!.generation) throw new Error('Library generation changed');
                if (outcome.status !== 'verified' || !outcome.variant || !outcome.contracts.length) throw new Error('Verified variant unavailable');
                await library.storeVerifiedRepair(outcome.variant, validated.recipe, { id: `repair_${randomUUID()}`, app: settings.app, intent: settings.intent, layout: settings.layout, version: settings.version, baseDigest: selectedSource!.selection.digest,
                  status: 'verified', relation: outcome.contracts.map((contractId, index) => ({ parentContractId: index === 0 ? 'root' : outcome.contracts[index - 1]!, contractId })), reason: 'confirmed' }, state.generation, signal);
              } } : {}) }) : undefined;
        let equivalent: Awaited<ReturnType<typeof attemptEquivalentRepair>> | undefined;
        if (!repair && !repairBlocked && selectedSource && settings && !settings.strict_original && report.reason === 'target_unknown' && contextValid()) {
          const signed = await boundedLibraryRead(planAbort.signal, signal => readEquivalentAuthority(authorityRoot, signal)).catch(() => undefined);
          const candidates = signed?.authority.contracts.filter(item => item.enabled && item.planDigest === selectedSource!.selection.digest && item.app === settings.app && item.intent === settings.intent && item.layout === settings.layout && item.version === settings.version && item.entry === report.nodeId) ?? [];
          if (signed && candidates.length === 1) {
            const equivalentCurrent = async (signal: AbortSignal) => {
              if (!contextValid() || !await libraryCurrent(signal) || authorityRoot !== join(getCcHahaDir(), 'computer-use')) return false;
              const current = await boundedLibraryRead(signal, inner => readEquivalentAuthority(authorityRoot, inner)).catch(() => undefined);
              return !!current && current.digest === signed.digest && contextValid();
            };
            equivalent = await attemptEquivalentRepair({ recipe: validated.recipe, inputs: parsed.data.inputs, request: parsed.data, report, baseDigest: selectedSource.selection.digest, host, ledger, contract: candidates[0]!, authorityDigest: signed.digest, authorityCurrent: equivalentCurrent, sessionId, generation, isCurrent: contextValid, setActionGuard: guard => { repairActionGuard = guard; } });
          }
        }
        const activeRepair = repair ?? equivalent;
        const completed = activeRepair?.outcome === 'success' && activeRepair.report ? activeRepair.report : report;
        let practiceStatus: 'disabled' | 'not_saved' | 'recorded' | 'unknown' = 'disabled';
        if (practiceContract && practiceAuthority && practiceScope && practiceTicket?.enabled && selectedSource && !activeRepair && reuse?.kind !== 'success' && completed.outcome === 'success' && completed.reason === 'verified' && completed.receipts.every(receipt => receipt.delivery === 'delivered' && receipt.effect === 'verified')) {
          const practiceCurrent = async (signal: AbortSignal) => {
            if (!contextValid() || !await libraryCurrent(signal) || authorityRoot !== join(getCcHahaDir(), 'computer-use')) return false;
            const current = await readPracticeAuthority(authorityRoot, signal);
            if (!current || current.digest !== practiceAuthority.digest || !contextValid()) return false;
            const observed = await host.observe(signal);
            if (observed.kind !== 'observed' || !observed.observation.scopeId) return false;
            for (const marker of [practiceContract.context.app, practiceContract.context.layout, practiceContract.context.version]) {
              const markerScope = repairScopeOf(marker);
              if (!markerScope || host.readScope(observed.observation, markerScope, 'exists') !== true) return false;
            }
            if (await host.verifyGoal(observed.observation, completed.outputs, signal) !== true || !contextValid() || !await libraryCurrent(signal)) return false;
            const finalAuthority = await readPracticeAuthority(authorityRoot, signal);
            return !!finalAuthority && finalAuthority.digest === practiceAuthority.digest && !signal.aborted && contextValid();
          };
          try {
            const stored = await practiceMemory.record(validated.recipe, completed, { enabled: true, registered: true, nonTemporary: true, scope: practiceScope, planId: practiceContract.planId, nodeIds: practiceContract.nodeIds, parentByTarget: practiceContract.parentByTarget, deadline: ledger.deadline, now: () => performance.now(), isCurrent: practiceCurrent }, practiceTicket.generation, planAbort.signal);
            practiceStatus = stored.status;
          } catch { practiceStatus = 'unknown'; }
        }
        let practiceKind: 'success' | 'missing_observation' | undefined = practiceStatus === 'recorded' ? 'success' : undefined;
        if (practiceContract?.recordFailures && practiceAuthority && practiceScope && practiceTicket?.enabled && selectedSource && !activeRepair && !repairBlocked && reuse?.kind !== 'success' && report.outcome === 'pause' && report.reason === 'target_missing' && !report.traceTruncated && report.nodeId && report.stack.length === 1 && report.stack[0] === `root:${report.nodeId}` && !report.receipts.some(receipt => receipt.nodeId === report.nodeId) && report.receipts.every(receipt => receipt.delivery === 'delivered' && receipt.effect === 'verified')) {
          const node = validated.recipe.root.nodes[report.nodeId];
          const target = node?.kind === 'click' ? validated.recipe.root.targets[node.target] : undefined;
          const staticName = (value: unknown) => typeof value === 'string' && value.length > 0 ? value : undefined;
          const withinName = staticName(target?.within.name), targetName = staticName(target?.name);
          const missingScope = target && (target.within.automationId || withinName) && (target.automationId || targetName) ? { within: { role: target.within.role, ...(withinName ? { name: withinName } : {}), ...(target.within.automationId ? { automation_id: target.within.automationId } : {}) }, target: { role: target.role, ...(targetName ? { name: targetName } : {}), ...(target.automationId ? { automation_id: target.automationId } : {}) } } : undefined;
          if (node?.kind === 'click' && missingScope && practiceContract.nodeIds.includes(report.nodeId) && Object.hasOwn(practiceContract.parentByTarget, node.target) && parsed.data.allowed_targets.some(scope => isDeepStrictEqual(scope, missingScope))) {
            const failureCurrent = async (signal: AbortSignal) => {
              if (!contextValid() || !await libraryCurrent(signal) || authorityRoot !== join(getCcHahaDir(), 'computer-use')) return false;
              const current = await readPracticeAuthority(authorityRoot, signal);
              if (!current || current.digest !== practiceAuthority.digest || !contextValid()) return false;
              const observed = await host.observe(signal);
              if (observed.kind !== 'observed' || !observed.observation.scopeId) return false;
              for (const marker of [practiceContract.context.app, practiceContract.context.layout, practiceContract.context.version]) {
                const markerScope = repairScopeOf(marker);
                if (!markerScope || host.readScope(observed.observation, markerScope, 'exists') !== true) return false;
              }
              if (host.readScope(observed.observation, missingScope, 'exists') !== false || !contextValid() || !await libraryCurrent(signal)) return false;
              const finalAuthority = await readPracticeAuthority(authorityRoot, signal);
              return !!finalAuthority && finalAuthority.digest === practiceAuthority.digest && !signal.aborted && contextValid();
            };
            try {
              const stored = await practiceMemory.recordFailure(validated.recipe, report.nodeId, { enabled: true, recordFailures: true, registered: true, nonTemporary: true, scope: practiceScope, planId: practiceContract.planId, nodeIds: practiceContract.nodeIds, parentByTarget: practiceContract.parentByTarget, deadline: ledger.deadline, now: () => performance.now(), isCurrent: failureCurrent }, practiceTicket.generation, planAbort.signal);
              practiceStatus = stored.status; if (stored.status === 'recorded') practiceKind = 'missing_observation';
            } catch { practiceStatus = 'unknown'; }
          }
        }
        const output = { ok: completed.outcome === 'success', ...completed, practice: { status: practiceStatus, ...(practiceKind ? { kind: practiceKind } : {}) }, ...(completed.outcome === 'success' ? {} : { outputs: {} }), ...(reuse?.kind === 'success' ? { reuse: { outcome: 'success', reason: reuse.reason } } : {}), ...(activeRepair ? { repair: { outcome: activeRepair.outcome, reason: activeRepair.reason, initialReason: report.reason, initialNode: report.nodeId, initialReceipts: report.receipts, navigationReceipts: activeRepair.navigationReceipts ?? [], continuationReason: activeRepair.report?.reason, continuationReceipts: activeRepair.report?.receipts ?? [], finalVerified: activeRepair.finalVerified ?? false, learningStatus: repair?.learningStatus ?? 'disabled' } } : repairBlocked ? { repair: { outcome: 'pause', reason: 'repair_disabled_or_unavailable', initialReason: report.reason, initialNode: report.nodeId, initialReceipts: report.receipts, navigationReceipts: [], continuationReceipts: [], finalVerified: false, learningStatus: 'disabled' } } : {}), physicalMetrics: { ...host.metrics, ...libraryMetrics, remainingActions: ledger.remaining(), averageBatchSteps: host.metrics.nativeBatches ? host.metrics.nativeBatchSteps / host.metrics.nativeBatches : 0, modelRedecisions: null } };
        let rendered = JSON.stringify(output);
        if (Buffer.byteLength(rendered) > 65536) rendered = JSON.stringify({ ok: false, outcome: completed.outcome, reason: completed.reason, nodeId: completed.nodeId, stack: completed.stack, receipts: completed.receipts, deliveryBoundary: completed.deliveryBoundary, metrics: completed.metrics, ...('repair' in output ? { repair: output.repair } : {}), physicalMetrics: output.physicalMetrics, outputs: {}, output_truncated: true });
        return { data: [{ type: 'text' as const, text: rendered }] };
      } finally {
        clearTimeout(planTimer); context.abortController.signal.removeEventListener('abort', stopPlan); planAbort.abort();
        if (inFlight.size) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          const settled = await Promise.race([Promise.allSettled([...inFlight]).then(() => true), new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), 5000); })]);
          if (timer) clearTimeout(timer);
          if (!settled) planIsolation = true;
        }
      }
    }
    if (toolName !== 'computer_run_plan' && toolName !== 'computer_observe') explicitlySelectedPlanWindow = undefined;
    if (process.platform === 'win32' && isUnifiedToolName(toolName) && !legacyBatch) {
      if (toolName === 'computer_observe') explicitlySelectedPlanWindow = undefined;
      unifiedCoordinator ??= createUnifiedCoordinator(sessionId);
      const nativeExecutor = (input: Parameters<typeof executeProductDesktop>[0], observation?: NativeObservationBinding) => executeProductDesktop(input, context, sessionId, undefined, observation);
      const capabilities = createUnifiedCapabilities({ coordinator: unifiedCoordinator, nativeExecutor,
        hasHeldInput: hasLegacyHeldInput, legacyDispatcher: dispatchCompatibility });
      const projected = await capabilities.dispatch(toolName, args);
      if (!projected && hasLegacyHeldInput()) throw new Error('Release held keys or mouse buttons with the legacy tools before using unified computer commands');
      const result = projected ?? await unifiedCoordinator.execute(toolName, args, nativeExecutor);
      if (toolName === 'computer_observe' && args && typeof args === 'object' && 'window_id' in args && typeof args.window_id === 'string') {
        const text = result.content.find(item => item.type === 'text');
        try {
          const body = text?.type === 'text' ? JSON.parse(text.text) : undefined;
          if (body?.ok === true && body?.snapshot?.window?.id === args.window_id) explicitlySelectedPlanWindow = { sessionId, generation, windowId: args.window_id };
        } catch { /* An invalid response cannot authorize a later plan. */ }
      }
      return { data: result.content.map(item => item.type === 'image' ? {
        type: 'image' as const, source: { type: 'base64' as const, media_type: item.mimeType ?? 'image/png', data: item.data },
      } : { type: 'text' as const, text: item.type === 'text' ? item.text : '' }) };
    }
    if (toolName === 'desktop') {
      if (hasLegacyHeldInput()) throw new Error('Release held keys or mouse buttons with the legacy tools before using desktop commands');
      unifiedCoordinator ??= createUnifiedCoordinator(sessionId);
      const result = await unifiedCoordinator.executeRaw(args, (input, observation) => executeProductDesktop(input, context, sessionId, async filename => {
        if (!canUseTool || !parentMessage) throw new Error('File read approval is unavailable for this desktop request');
        const { FileReadTool } = await import('../../tools/FileReadTool/FileReadTool.js');
        const toolUseId = context.toolUseId;
        if (!toolUseId || !parentMessage.message.content.some((block: { type: string; id?: string }) => block.type === 'tool_use' && block.id === toolUseId)) {
          throw new Error('File read approval requires a current tool use');
        }
        const decision = await canUseTool(FileReadTool, { file_path: filename }, context, parentMessage, toolUseId);
        if (decision.behavior !== 'allow' || context.abortController.signal.aborted || getSessionId() !== sessionId) {
          throw new Error('File read permission denied or desktop request cancelled');
        }
        const approved = decision.updatedInput?.file_path ?? filename;
        if (typeof approved !== 'string') throw new Error('Invalid approved file path');
        return approved;
      }, observation));
      return { data: result.content.map(item => item.type === 'image' ? {
        type: 'image' as const, source: { type: 'base64' as const, media_type: item.mimeType ?? 'image/png', data: item.data }
      } : { type: 'text' as const, text: item.type === 'text' ? item.text : '' }) };
    }
    const legacyBinding = getOrBind();
    const adapted = await legacyBinding.legacyAdapter?.dispatch(toolName, args);
    if (adapted) return { data: adapted.content.map(item => item.type === 'image' ? {
      type: 'image' as const, source: { type: 'base64' as const, media_type: item.mimeType ?? 'image/png', data: item.data },
    } : { type: 'text' as const, text: item.type === 'text' ? item.text : '' }) };
    async function dispatchCompatibility(name: string, input: unknown) {
      const legacyBinding = getOrBind();
      if (process.platform !== 'win32') return legacyBinding.dispatch(name, input);
      const current = unifiedCoordinator!.session.getCurrentObservation();
      if (name === 'zoom' && current?.image && !current.invalidated && !('source' in current.image.capture)) {
        const bounds = current.image.capture.bounds;
        const displays = await getComputerUseHostAdapter().executor.listDisplays();
        const matches = displays.filter(display => display.originX === bounds.x && display.originY === bounds.y && display.width === bounds.width && display.height === bounds.height);
        const id = matches.length === 1 ? matches[0]?.displayId ?? matches[0]?.id : undefined;
        if (id === undefined) throw new Error('Legacy compatibility cannot identify the captured display; select and observe the display again');
        unifiedCoordinator!.setLegacyDisplayId(id);
      }
      return legacyBinding.dispatch(name, input);
    }

    const {
      telemetry,
      ...result
    } = await (process.platform === 'win32' ? unifiedCoordinator!.executeCompatibility(toolName, args, dispatchCompatibility) : legacyBinding.dispatch(toolName, args));
    if (telemetry?.error_kind) {
      logForDebugging(`[Computer Use MCP] ${toolName} error_kind=${telemetry.error_kind}`);
    }

    // MCP content blocks → Anthropic API blocks. CU only produces text and
    // pre-sized JPEG (executor.ts computeTargetDims → targetImageSize), so
    // unlike the generic MCP path there's no resize needed — the MCP image
    // shape just maps to the API's base64-source shape. The package's result
    // type admits audio/resource too, but CU's handleToolCall never emits
    // those; the fallthrough coerces them to empty text.
    const data = Array.isArray(result.content) ? result.content.map(item => item.type === 'image' ? {
      type: 'image' as const,
      source: {
        type: 'base64' as const,
        media_type: item.mimeType ?? 'image/jpeg',
        data: item.data
      }
    } : {
      type: 'text' as const,
      text: item.type === 'text' ? item.text : ''
    }) : result.content;
    return {
      data
    };
  };
  const call: CallOverride = (...parameters) => {
    const sessionId = getSessionId();
    recordComputerUseTurnOwner(parameters[1].abortController.signal, sessionId);
    const run = callQueue.run(parameters[1].abortController.signal, async () => {
      if (sessionId !== getSessionId()) throw new Error('Computer Use session changed before execution');
      const generation = getProductDesktopConfigGeneration();
      return withComputerUseRequest({ signal: parameters[1].abortController.signal, isCurrent: () => sessionId === getSessionId(), isAvailable: () => generation === getProductDesktopConfigGeneration() && !isProductDesktopIsolated() && !isLegacyComputerUseIsolated() }, () => invoke(...parameters));
    });
    return run;
  };
  return {
    ...getComputerUseMCPRenderingOverrides(toolName),
    ...(process.platform === 'win32' ? {
      // Enabling desktop control is the Windows input consent. The generic MCP
      // passthrough would ask separately for every primitive and every retry.
      // Explicit tool deny/ask rules are applied by the shared permission layer first.
      async checkPermissions(input) {
        if (!getChicagoEnabled() || !isStoredComputerUseEnabledNow()) {
          return { behavior: 'deny' as const, message: 'Computer control is disabled in Settings.',
            decisionReason: { type: 'other' as const, reason: 'Computer control is disabled by the user.' } };
        }
        return { behavior: 'allow' as const, updatedInput: input };
      },
    } satisfies Pick<Tool, 'checkPermissions'> : {}),
    ...(toolName === 'desktop' || (process.platform === 'win32' && (isUnifiedToolName(toolName) || ['computer_run_plan', 'computer_find_plans', 'screenshot', 'left_click', 'double_click', 'triple_click', 'right_click', 'middle_click', 'type', 'key', 'scroll'].includes(toolName))) ? {
      mapToolResultToToolResultBlockParam(content, toolUseID) {
        let failed = false;
        if (Array.isArray(content)) {
          const text = content.find(item => item.type === 'text' && (item.text?.startsWith('{') ?? false));
          try {
            const parsed = typeof text?.text === 'string' ? JSON.parse(text.text) : {};
            failed = parsed.computer_use_error === true || parsed.ok === false || parsed.execution?.ok === false || !!parsed.failed || (Array.isArray(parsed.data?.results) && parsed.data.results.some((entry: { ok?: boolean }) => entry.ok === false));
          } catch { /* Native help is plain text. */ }
        }
        if (typeof content !== 'string' && !Array.isArray(content)) throw new TypeError('Invalid desktop tool content');
        // The native call above constructs only API text/image blocks; validate the shape at this serializer boundary.
        if (Array.isArray(content) && content.some(item => !item || (item.type !== 'text' && item.type !== 'image')
          || (item.type === 'text' && typeof item.text !== 'string')
          || (item.type === 'image' && (item.source?.type !== 'base64' || typeof item.source.data !== 'string'
            || !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(item.source.media_type))))) {
          throw new TypeError('Invalid desktop text or image block');
        }
        return { tool_use_id: toolUseID, type: 'tool_result' as const, content: content as ToolResultBlockParam['content'], ...(failed ? { is_error: true } : {}) };
      },
    } satisfies Partial<Pick<Tool, 'mapToolResultToToolResultBlockParam'>> : {}),
    call
  };
}

/**
 * Render the approval dialog mid-call via `setToolJSX` + `Promise`, wait for
 * the user. Mirrors `spawnMultiAgent.ts:419-436` (the `It2SetupPrompt` pattern).
 *
 * The merge-into-AppState that used to live here (dedupe + truthy-only flags)
 * is now in the package's `bindSessionContext` → `onAllowedAppsChanged`.
 */
async function runPermissionDialog(req: CuPermissionRequest): Promise<CuPermissionResponse> {
  assertComputerUseRequestActive();
  const context = tuc();
  const approvalSessionId = getSessionId();
  const approvalGeneration = getProductDesktopConfigGeneration();
  let desktopBridgeError: Error | undefined;
  if (desktopServerUrl) {
    try {
      const sessionId = getSessionId();
      const response = await runDesktopPermissionDialog(req, context.abortController.signal);
      if (sessionId !== getSessionId() || context.abortController.signal.aborted) throw new Error('Computer Use approval is no longer current');
      recordProductDesktopConsent(context, response, approvalGeneration);
      return response;
    } catch (error) {
      desktopBridgeError = error instanceof Error ? error : new Error(String(error));
      logForDebugging(`[Computer Use] Desktop approval bridge failed: ${desktopBridgeError.message}`);
    }
  }
  if (approvalGeneration !== getProductDesktopConfigGeneration()) throw new Error('Computer Use settings changed while approval was pending');
  const setToolJSX = context.setToolJSX;
  if (!setToolJSX) {
    if (desktopBridgeError) {
      throw desktopBridgeError;
    }
    // Shouldn't happen — main.tsx gate excludes non-interactive. Fail safe.
    return {
      granted: [],
      denied: [],
      flags: DEFAULT_GRANT_FLAGS
    };
  }
  try {
    return await new Promise<CuPermissionResponse>((resolve, reject) => {
      const signal = context.abortController.signal;
      // If already aborted, addEventListener won't fire — reject now so the
      // promise doesn't hang waiting for a user who Ctrl+C'd.
      if (signal.aborted) {
        reject(new Error('Computer Use permission dialog aborted'));
        return;
      }
      const onAbort = (): void => {
        signal.removeEventListener('abort', onAbort);
        reject(new Error('Computer Use permission dialog aborted'));
      };
      signal.addEventListener('abort', onAbort);
      setToolJSX({
        jsx: React.createElement(ComputerUseApproval, {
          request: req,
          onDone: (resp: CuPermissionResponse) => {
            signal.removeEventListener('abort', onAbort);
            if (signal.aborted || approvalSessionId !== getSessionId()) {
              reject(new Error('Computer Use approval is no longer current'));
              return;
            }
            try { recordProductDesktopConsent(context, resp, approvalGeneration); } catch (error) { reject(error); return; }
            resolve(resp);
          }
        }),
        shouldHidePromptInput: true
      });
    });
  } finally {
    setToolJSX(null);
  }
}
//# sourceMappingURL=data:application/json;charset=utf-8;base64,eyJ2ZXJzaW9uIjozLCJuYW1lcyI6WyJiaW5kU2Vzc2lvbkNvbnRleHQiLCJDb21wdXRlclVzZVNlc3Npb25Db250ZXh0IiwiQ3VDYWxsVG9vbFJlc3VsdCIsIkN1UGVybWlzc2lvblJlcXVlc3QiLCJDdVBlcm1pc3Npb25SZXNwb25zZSIsIkRFRkFVTFRfR1JBTlRfRkxBR1MiLCJTY3JlZW5zaG90RGltcyIsIlJlYWN0IiwiZ2V0U2Vzc2lvbklkIiwiQ29tcHV0ZXJVc2VBcHByb3ZhbCIsIlRvb2wiLCJUb29sVXNlQ29udGV4dCIsImxvZ0ZvckRlYnVnZ2luZyIsImNoZWNrQ29tcHV0ZXJVc2VMb2NrIiwidHJ5QWNxdWlyZUNvbXB1dGVyVXNlTG9jayIsInJlZ2lzdGVyRXNjSG90a2V5IiwiZ2V0Q2hpY2Fnb0Nvb3JkaW5hdGVNb2RlIiwiZ2V0Q29tcHV0ZXJVc2VIb3N0QWRhcHRlciIsImdldENvbXB1dGVyVXNlTUNQUmVuZGVyaW5nT3ZlcnJpZGVzIiwiQ2FsbE92ZXJyaWRlIiwiUGljayIsIkJpbmRpbmciLCJjdHgiLCJkaXNwYXRjaCIsIm5hbWUiLCJhcmdzIiwiUHJvbWlzZSIsImJpbmRpbmciLCJjdXJyZW50VG9vbFVzZUNvbnRleHQiLCJ0dWMiLCJmb3JtYXRMb2NrSGVsZCIsImhvbGRlciIsInNsaWNlIiwiYnVpbGRTZXNzaW9uQ29udGV4dCIsImdldEFsbG93ZWRBcHBzIiwiZ2V0QXBwU3RhdGUiLCJjb21wdXRlclVzZU1jcFN0YXRlIiwiYWxsb3dlZEFwcHMiLCJnZXRHcmFudEZsYWdzIiwiZ3JhbnRGbGFncyIsImdldFVzZXJEZW5pZWRCdW5kbGVJZHMiLCJnZXRTZWxlY3RlZERpc3BsYXlJZCIsInNlbGVjdGVkRGlzcGxheUlkIiwiZ2V0RGlzcGxheVBpbm5lZEJ5TW9kZWwiLCJkaXNwbGF5UGlubmVkQnlNb2RlbCIsImdldERpc3BsYXlSZXNvbHZlZEZvckFwcHMiLCJkaXNwbGF5UmVzb2x2ZWRGb3JBcHBzIiwiZ2V0TGFzdFNjcmVlbnNob3REaW1zIiwiZCIsImxhc3RTY3JlZW5zaG90RGltcyIsImRpc3BsYXlJZCIsIm9yaWdpblgiLCJvcmlnaW5ZIiwidW5kZWZpbmVkIiwib25QZXJtaXNzaW9uUmVxdWVzdCIsInJlcSIsIl9kaWFsb2dTaWduYWwiLCJydW5QZXJtaXNzaW9uRGlhbG9nIiwib25BbGxvd2VkQXBwc0NoYW5nZWQiLCJhcHBzIiwiZmxhZ3MiLCJzZXRBcHBTdGF0ZSIsInByZXYiLCJjdSIsInByZXZBcHBzIiwicHJldkZsYWdzIiwic2FtZUFwcHMiLCJsZW5ndGgiLCJldmVyeSIsImEiLCJpIiwiYnVuZGxlSWQiLCJzYW1lRmxhZ3MiLCJjbGlwYm9hcmRSZWFkIiwiY2xpcGJvYXJkV3JpdGUiLCJzeXN0ZW1LZXlDb21ib3MiLCJvbkFwcHNIaWRkZW4iLCJpZHMiLCJleGlzdGluZyIsImhpZGRlbkR1cmluZ1R1cm4iLCJpZCIsImhhcyIsIlNldCIsIm9uUmVzb2x2ZWREaXNwbGF5VXBkYXRlZCIsIm9uRGlzcGxheVBpbm5lZCIsInBpbm5lZCIsIm5leHRSZXNvbHZlZEZvciIsIm9uRGlzcGxheVJlc29sdmVkRm9yQXBwcyIsImtleSIsIm9uU2NyZWVuc2hvdENhcHR1cmVkIiwiZGltcyIsInAiLCJ3aWR0aCIsImhlaWdodCIsImRpc3BsYXlXaWR0aCIsImRpc3BsYXlIZWlnaHQiLCJjaGVja0N1TG9jayIsImMiLCJraW5kIiwiaXNTZWxmIiwiYnkiLCJhY3F1aXJlQ3VMb2NrIiwiciIsIkVycm9yIiwiZnJlc2giLCJlc2NSZWdpc3RlcmVkIiwiYWJvcnRDb250cm9sbGVyIiwiYWJvcnQiLCJzZW5kT1NOb3RpZmljYXRpb24iLCJtZXNzYWdlIiwibm90aWZpY2F0aW9uVHlwZSIsImZvcm1hdExvY2tIZWxkTWVzc2FnZSIsImdldE9yQmluZCIsIkNvbXB1dGVyVXNlTUNQVG9vbE92ZXJyaWRlcyIsIlJldHVyblR5cGUiLCJjYWxsIiwiZ2V0Q29tcHV0ZXJVc2VNQ1BUb29sT3ZlcnJpZGVzIiwidG9vbE5hbWUiLCJjb250ZXh0IiwidGVsZW1ldHJ5IiwicmVzdWx0IiwiZXJyb3Jfa2luZCIsImRhdGEiLCJBcnJheSIsImlzQXJyYXkiLCJjb250ZW50IiwibWFwIiwiaXRlbSIsInR5cGUiLCJjb25zdCIsInNvdXJjZSIsIm1lZGlhX3R5cGUiLCJtaW1lVHlwZSIsInRleHQiLCJzZXRUb29sSlNYIiwiZ3JhbnRlZCIsImRlbmllZCIsInJlc29sdmUiLCJyZWplY3QiLCJzaWduYWwiLCJhYm9ydGVkIiwib25BYm9ydCIsInJlbW92ZUV2ZW50TGlzdGVuZXIiLCJhZGRFdmVudExpc3RlbmVyIiwianN4IiwiY3JlYXRlRWxlbWVudCIsInJlcXVlc3QiLCJvbkRvbmUiLCJyZXNwIiwic2hvdWxkSGlkZVByb21wdElucHV0Il0sInNvdXJjZXMiOlsid3JhcHBlci50c3giXSwic291cmNlc0NvbnRlbnQiOlsiLyoqXG4gKiBUaGUgYC5jYWxsKClgIG92ZXJyaWRlIOKAlCB0aGluIGFkYXB0ZXIgYmV0d2VlbiBgVG9vbFVzZUNvbnRleHRgIGFuZFxuICogYGJpbmRTZXNzaW9uQ29udGV4dGAuIFNwcmVhZCBpbnRvIHRoZSBNQ1AgdG9vbCBvYmplY3QgaW4gYGNsaWVudC50c2BcbiAqIChzYW1lIHBhdHRlcm4gYXMgQ2hyb21lJ3MgcmVuZGVyaW5nIG92ZXJyaWRlcywgcGx1cyBgLmNhbGwoKWApLlxuICpcbiAqIFRoZSB3cmFwcGVyLWNsb3N1cmUgbG9naWMgKGJ1aWxkIG92ZXJyaWRlcyBmcmVzaCwgbG9jayBnYXRlLCBwZXJtaXNzaW9uXG4gKiBtZXJnZSwgc2NyZWVuc2hvdCBzdGFzaCkgbGl2ZXMgaW4gYEBhbnQvY29tcHV0ZXItdXNlLW1jcGAnc1xuICogYGJpbmRTZXNzaW9uQ29udGV4dGAuIFRoaXMgZmlsZSBiaW5kcyBpdCBvbmNlIHBlciBwcm9jZXNzLFxuICogY2FjaGVzIHRoZSBkaXNwYXRjaGVyLCBhbmQgdXBkYXRlcyBhIHBlci1jYWxsIHJlZiBmb3IgdGhlIHBpZWNlcyBvZlxuICogYFRvb2xVc2VDb250ZXh0YCB0aGF0IHZhcnkgcGVyLWNhbGwgKGBhYm9ydENvbnRyb2xsZXJgLCBgc2V0VG9vbEpTWGAsXG4gKiBgc2VuZE9TTm90aWZpY2F0aW9uYCkuIEFwcFN0YXRlIGFjY2Vzc29ycyBhcmUgcmVhZCB0aHJvdWdoIHRoZSByZWYgdG9vIOKAlFxuICogdGhleSdyZSBsaWtlbHkgc3RhYmxlIGJ1dCB3ZSBkb24ndCBkZXBlbmQgb24gdGhhdC5cbiAqXG4gKiBFeHRlcm5hbCBjYWxsZXJzIHJlYWNoIHRoaXMgdmlhIHRoZSBsYXp5IHJlcXVpcmUgdGh1bmsgaW4gYGNsaWVudC50c2AsIGdhdGVkXG4gKiBvbiBgZmVhdHVyZSgnQ0hJQ0FHT19NQ1AnKWAuIFJ1bnRpbWUgZW5hYmxlbWVudCBpcyBjb250cm9sbGVkIGJ5IHRoZVxuICogR3Jvd3RoQm9vayBnYXRlIGB0ZW5ndV9tYWxvcnRfcGVkd2F5YCAoc2VlIGdhdGVzLnRzKS5cbiAqL1xuXG5pbXBvcnQge1xuICBiaW5kU2Vzc2lvbkNvbnRleHQsXG4gIHR5cGUgQ29tcHV0ZXJVc2VTZXNzaW9uQ29udGV4dCxcbiAgdHlwZSBDdUNhbGxUb29sUmVzdWx0LFxuICB0eXBlIEN1UGVybWlzc2lvblJlcXVlc3QsXG4gIHR5cGUgQ3VQZXJtaXNzaW9uUmVzcG9uc2UsXG4gIERFRkFVTFRfR1JBTlRfRkxBR1MsXG4gIHR5cGUgU2NyZWVuc2hvdERpbXMsXG59IGZyb20gJ0BhbnQvY29tcHV0ZXItdXNlLW1jcCdcbmltcG9ydCAqIGFzIFJlYWN0IGZyb20gJ3JlYWN0J1xuaW1wb3J0IHsgZ2V0U2Vzc2lvbklkIH0gZnJvbSAnLi4vLi4vYm9vdHN0cmFwL3N0YXRlLmpzJ1xuaW1wb3J0IHsgQ29tcHV0ZXJVc2VBcHByb3ZhbCB9IGZyb20gJy4uLy4uL2NvbXBvbmVudHMvcGVybWlzc2lvbnMvQ29tcHV0ZXJVc2VBcHByb3ZhbC9Db21wdXRlclVzZUFwcHJvdmFsLmpzJ1xuaW1wb3J0IHR5cGUgeyBUb29sLCBUb29sVXNlQ29udGV4dCB9IGZyb20gJy4uLy4uL1Rvb2wuanMnXG5pbXBvcnQgeyBsb2dGb3JEZWJ1Z2dpbmcgfSBmcm9tICcuLi9kZWJ1Zy5qcydcbmltcG9ydCB7XG4gIGNoZWNrQ29tcHV0ZXJVc2VMb2NrLFxuICB0cnlBY3F1aXJlQ29tcHV0ZXJVc2VMb2NrLFxufSBmcm9tICcuL2NvbXB1dGVyVXNlTG9jay5qcydcbmltcG9ydCB7IHJlZ2lzdGVyRXNjSG90a2V5IH0gZnJvbSAnLi9lc2NIb3RrZXkuanMnXG5pbXBvcnQgeyBnZXRDaGljYWdvQ29vcmRpbmF0ZU1vZGUgfSBmcm9tICcuL2dhdGVzLmpzJ1xuaW1wb3J0IHsgZ2V0Q29tcHV0ZXJVc2VIb3N0QWRhcHRlciB9IGZyb20gJy4vaG9zdEFkYXB0ZXIuanMnXG5pbXBvcnQgeyBnZXRDb21wdXRlclVzZU1DUFJlbmRlcmluZ092ZXJyaWRlcyB9IGZyb20gJy4vdG9vbFJlbmRlcmluZy5qcydcblxudHlwZSBDYWxsT3ZlcnJpZGUgPSBQaWNrPFRvb2wsICdjYWxsJz5bJ2NhbGwnXVxuXG50eXBlIEJpbmRpbmcgPSB7XG4gIGN0eDogQ29tcHV0ZXJVc2VTZXNzaW9uQ29udGV4dFxuICBkaXNwYXRjaDogKG5hbWU6IHN0cmluZywgYXJnczogdW5rbm93bikgPT4gUHJvbWlzZTxDdUNhbGxUb29sUmVzdWx0PlxufVxuXG4vKipcbiAqIENhY2hlZCBiaW5kaW5nIOKAlCBidWlsdCBvbiBmaXJzdCBgLmNhbGwoKWAsIHJldXNlZCBmb3IgcHJvY2VzcyBsaWZldGltZS5cbiAqIFRoZSBkaXNwYXRjaGVyJ3MgY2xvc3VyZS1oZWxkIHNjcmVlbnNob3QgYmxvYiBwZXJzaXN0cyBhY3Jvc3MgY2FsbHMuXG4gKlxuICogYGN1cnJlbnRUb29sVXNlQ29udGV4dGAgaXMgdXBkYXRlZCBvbiBldmVyeSBjYWxsLiBFdmVyeSBnZXR0ZXIvY2FsbGJhY2sgaW5cbiAqIGBjdHhgIHJlYWRzIHRocm91Z2ggaXQsIHNvIHRoZSBwZXItY2FsbCBwaWVjZXMgKGBhYm9ydENvbnRyb2xsZXJgLFxuICogYHNldFRvb2xKU1hgLCBgc2VuZE9TTm90aWZpY2F0aW9uYCkgYXJlIGFsd2F5cyBjdXJyZW50LlxuICpcbiAqIE1vZHVsZS1sZXZlbCBgbGV0YCBpcyBhIGRlbGliZXJhdGUgZXhjZXB0aW9uIHRvIHRoZSBuby1tb2R1bGUtc2NvcGUtc3RhdGVcbiAqIHJ1bGUgKHNyYy9DTEFVREUubWQpOiB0aGUgZGlzcGF0Y2hlciBjbG9zdXJlIG11c3QgcGVyc2lzdCBhY3Jvc3MgY2FsbHMgc29cbiAqIGl0cyBpbnRlcm5hbCBzY3JlZW5zaG90IGJsb2Igc3Vydml2ZXMsIGJ1dCBgVG9vbFVzZUNvbnRleHRgIGlzIHBlci1jYWxsLlxuICogVGVzdHMgd2lsbCBuZWVkIHRvIGVpdGhlciBpbmplY3QgdGhlIGNhY2hlIG9yIHJ1biBzZXJpYWxseS5cbiAqL1xubGV0IGJpbmRpbmc6IEJpbmRpbmcgfCB1bmRlZmluZWRcbmxldCBjdXJyZW50VG9vbFVzZUNvbnRleHQ6IFRvb2xVc2VDb250ZXh0IHwgdW5kZWZpbmVkXG5cbmZ1bmN0aW9uIHR1YygpOiBUb29sVXNlQ29udGV4dCB7XG4gIC8vIFNhZmU6IGBiaW5kaW5nYCBpcyBvbmx5IHBvcHVsYXRlZCB3aGVuIGBjdXJyZW50VG9vbFVzZUNvbnRleHRgIGlzIHNldC5cbiAgLy8gQ2FsbGVkIG9ubHkgZnJvbSB3aXRoaW4gYGN0eGAgY2FsbGJhY2tzLCB3aGljaCBvbmx5IGZpcmUgZHVyaW5nIGRpc3BhdGNoLlxuICByZXR1cm4gY3VycmVudFRvb2xVc2VDb250ZXh0IVxufVxuXG5mdW5jdGlvbiBmb3JtYXRMb2NrSGVsZChob2xkZXI6IHN0cmluZyk6IHN0cmluZyB7XG4gIHJldHVybiBgQ29tcHV0ZXIgdXNlIGlzIGluIHVzZSBieSBhbm90aGVyIENsYXVkZSBzZXNzaW9uICgke2hvbGRlci5zbGljZSgwLCA4KX3igKYpLiBXYWl0IGZvciB0aGF0IHNlc3Npb24gdG8gZmluaXNoIG9yIHJ1biAvZXhpdCB0aGVyZS5gXG59XG5cbmV4cG9ydCBmdW5jdGlvbiBidWlsZFNlc3Npb25Db250ZXh0KCk6IENvbXB1dGVyVXNlU2Vzc2lvbkNvbnRleHQge1xuICByZXR1cm4ge1xuICAgIC8vIOKUgOKUgCBSZWFkIHN0YXRlIGZyZXNoIHZpYSB0aGUgcGVyLWNhbGwgcmVmIOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgFxuICAgIGdldEFsbG93ZWRBcHBzOiAoKSA9PlxuICAgICAgdHVjKCkuZ2V0QXBwU3RhdGUoKS5jb21wdXRlclVzZU1jcFN0YXRlPy5hbGxvd2VkQXBwcyA/PyBbXSxcbiAgICBnZXRHcmFudEZsYWdzOiAoKSA9PlxuICAgICAgdHVjKCkuZ2V0QXBwU3RhdGUoKS5jb21wdXRlclVzZU1jcFN0YXRlPy5ncmFudEZsYWdzID8/XG4gICAgICBERUZBVUxUX0dSQU5UX0ZMQUdTLFxuICAgIC8vIGNjLTIgaGFzIG5vIFNldHRpbmdzIHBhZ2UgZm9yIHVzZXItZGVuaWVkIGFwcHMgeWV0LlxuICAgIGdldFVzZXJEZW5pZWRCdW5kbGVJZHM6ICgpID0+IFtdLFxuICAgIGdldFNlbGVjdGVkRGlzcGxheUlkOiAoKSA9PlxuICAgICAgdHVjKCkuZ2V0QXBwU3RhdGUoKS5jb21wdXRlclVzZU1jcFN0YXRlPy5zZWxlY3RlZERpc3BsYXlJZCxcbiAgICBnZXREaXNwbGF5UGlubmVkQnlNb2RlbDogKCkgPT5cbiAgICAgIHR1YygpLmdldEFwcFN0YXRlKCkuY29tcHV0ZXJVc2VNY3BTdGF0ZT8uZGlzcGxheVBpbm5lZEJ5TW9kZWwgPz8gZmFsc2UsXG4gICAgZ2V0RGlzcGxheVJlc29sdmVkRm9yQXBwczogKCkgPT5cbiAgICAgIHR1YygpLmdldEFwcFN0YXRlKCkuY29tcHV0ZXJVc2VNY3BTdGF0ZT8uZGlzcGxheVJlc29sdmVkRm9yQXBwcyxcbiAgICBnZXRMYXN0U2NyZWVuc2hvdERpbXM6ICgpOiBTY3JlZW5zaG90RGltcyB8IHVuZGVmaW5lZCA9PiB7XG4gICAgICBjb25zdCBkID0gdHVjKCkuZ2V0QXBwU3RhdGUoKS5jb21wdXRlclVzZU1jcFN0YXRlPy5sYXN0U2NyZWVuc2hvdERpbXNcbiAgICAgIHJldHVybiBkXG4gICAgICAgID8ge1xuICAgICAgICAgICAgLi4uZCxcbiAgICAgICAgICAgIGRpc3BsYXlJZDogZC5kaXNwbGF5SWQgPz8gMCxcbiAgICAgICAgICAgIG9yaWdpblg6IGQub3JpZ2luWCA/PyAwLFxuICAgICAgICAgICAgb3JpZ2luWTogZC5vcmlnaW5ZID8/IDAsXG4gICAgICAgICAgfVxuICAgICAgICA6IHVuZGVmaW5lZFxuICAgIH0sXG5cbiAgICAvLyDilIDilIAgV3JpdGUtYmFja3Mg4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSAXG4gICAgLy8gYHNldFRvb2xKU1hgIGlzIGd1YXJhbnRlZWQgcHJlc2VudCDigJQgdGhlIGdhdGUgaW4gYG1haW4udHN4YCBleGNsdWRlc1xuICAgIC8vIG5vbi1pbnRlcmFjdGl2ZSBzZXNzaW9ucy4gVGhlIHBhY2thZ2UncyBgX2RpYWxvZ1NpZ25hbGAgKHRvb2wtZmluaXNoZWRcbiAgICAvLyBkaXNtaXNzYWwpIGlzIGlycmVsZXZhbnQgaGVyZTogYHNldFRvb2xKU1hgIGJsb2NrcyB0aGUgdG9vbCBjYWxsLCBzb1xuICAgIC8vIHRoZSBkaWFsb2cgY2FuJ3Qgb3V0bGl2ZSBpdC4gQ3RybCtDIGlzIHdoYXQgbWF0dGVycywgYW5kXG4gICAgLy8gYHJ1blBlcm1pc3Npb25EaWFsb2dgIHdpcmVzIHRoYXQgZnJvbSB0aGUgcGVyLWNhbGwgcmVmJ3MgYWJvcnRDb250cm9sbGVyLlxuICAgIG9uUGVybWlzc2lvblJlcXVlc3Q6IChyZXEsIF9kaWFsb2dTaWduYWwpID0+IHJ1blBlcm1pc3Npb25EaWFsb2cocmVxKSxcblxuICAgIC8vIFBhY2thZ2UgZG9lcyB0aGUgbWVyZ2UgKGRlZHVwZSArIHRydXRoeS1vbmx5IGZsYWdzKS4gV2UganVzdCBwZXJzaXN0LlxuICAgIG9uQWxsb3dlZEFwcHNDaGFuZ2VkOiAoYXBwcywgZmxhZ3MpID0+XG4gICAgICB0dWMoKS5zZXRBcHBTdGF0ZShwcmV2ID0+IHtcbiAgICAgICAgY29uc3QgY3UgPSBwcmV2LmNvbXB1dGVyVXNlTWNwU3RhdGVcbiAgICAgICAgY29uc3QgcHJldkFwcHMgPSBjdT8uYWxsb3dlZEFwcHNcbiAgICAgICAgY29uc3QgcHJldkZsYWdzID0gY3U/LmdyYW50RmxhZ3NcbiAgICAgICAgY29uc3Qgc2FtZUFwcHMgPVxuICAgICAgICAgIHByZXZBcHBzPy5sZW5ndGggPT09IGFwcHMubGVuZ3RoICYmXG4gICAgICAgICAgYXBwcy5ldmVyeSgoYSwgaSkgPT4gcHJldkFwcHNbaV0/LmJ1bmRsZUlkID09PSBhLmJ1bmRsZUlkKVxuICAgICAgICBjb25zdCBzYW1lRmxhZ3MgPVxuICAgICAgICAgIHByZXZGbGFncz8uY2xpcGJvYXJkUmVhZCA9PT0gZmxhZ3MuY2xpcGJvYXJkUmVhZCAmJlxuICAgICAgICAgIHByZXZGbGFncz8uY2xpcGJvYXJkV3JpdGUgPT09IGZsYWdzLmNsaXBib2FyZFdyaXRlICYmXG4gICAgICAgICAgcHJldkZsYWdzPy5zeXN0ZW1LZXlDb21ib3MgPT09IGZsYWdzLnN5c3RlbUtleUNvbWJvc1xuICAgICAgICByZXR1cm4gc2FtZUFwcHMgJiYgc2FtZUZsYWdzXG4gICAgICAgICAgPyBwcmV2XG4gICAgICAgICAgOiB7XG4gICAgICAgICAgICAgIC4uLnByZXYsXG4gICAgICAgICAgICAgIGNvbXB1dGVyVXNlTWNwU3RhdGU6IHtcbiAgICAgICAgICAgICAgICAuLi5jdSxcbiAgICAgICAgICAgICAgICBhbGxvd2VkQXBwczogWy4uLmFwcHNdLFxuICAgICAgICAgICAgICAgIGdyYW50RmxhZ3M6IGZsYWdzLFxuICAgICAgICAgICAgICB9LFxuICAgICAgICAgICAgfVxuICAgICAgfSksXG5cbiAgICBvbkFwcHNIaWRkZW46IGlkcyA9PiB7XG4gICAgICBpZiAoaWRzLmxlbmd0aCA9PT0gMCkgcmV0dXJuXG4gICAgICB0dWMoKS5zZXRBcHBTdGF0ZShwcmV2ID0+IHtcbiAgICAgICAgY29uc3QgY3UgPSBwcmV2LmNvbXB1dGVyVXNlTWNwU3RhdGVcbiAgICAgICAgY29uc3QgZXhpc3RpbmcgPSBjdT8uaGlkZGVuRHVyaW5nVHVyblxuICAgICAgICBpZiAoZXhpc3RpbmcgJiYgaWRzLmV2ZXJ5KGlkID0+IGV4aXN0aW5nLmhhcyhpZCkpKSByZXR1cm4gcHJldlxuICAgICAgICByZXR1cm4ge1xuICAgICAgICAgIC4uLnByZXYsXG4gICAgICAgICAgY29tcHV0ZXJVc2VNY3BTdGF0ZToge1xuICAgICAgICAgICAgLi4uY3UsXG4gICAgICAgICAgICBoaWRkZW5EdXJpbmdUdXJuOiBuZXcgU2V0KFsuLi4oZXhpc3RpbmcgPz8gW10pLCAuLi5pZHNdKSxcbiAgICAgICAgICB9LFxuICAgICAgICB9XG4gICAgICB9KVxuICAgIH0sXG5cbiAgICAvLyBSZXNvbHZlciB3cml0ZWJhY2sgb25seSBmaXJlcyB1bmRlciBhIHBpbiB3aGVuIFN3aWZ0IGZlbGwgYmFjayB0byBtYWluXG4gICAgLy8gKHBpbm5lZCBkaXNwbGF5IHVucGx1Z2dlZCkg4oCUIHRoZSBwaW4gaXMgc2VtYW50aWNhbGx5IGRlYWQsIHNvIGNsZWFyIGl0XG4gICAgLy8gYW5kIHRoZSBhcHAtc2V0IGtleSBzbyB0aGUgY2hhc2UgY2hhaW4gcnVucyBuZXh0IHRpbWUuIFdoZW4gYXV0b1Jlc29sdmVcbiAgICAvLyB3YXMgdHJ1ZSwgb25EaXNwbGF5UmVzb2x2ZWRGb3JBcHBzIHJlLXNldHMgdGhlIGtleSBpbiB0aGUgc2FtZSB0aWNrLlxuICAgIG9uUmVzb2x2ZWREaXNwbGF5VXBkYXRlZDogaWQgPT5cbiAgICAgIHR1YygpLnNldEFwcFN0YXRlKHByZXYgPT4ge1xuICAgICAgICBjb25zdCBjdSA9IHByZXYuY29tcHV0ZXJVc2VNY3BTdGF0ZVxuICAgICAgICBpZiAoXG4gICAgICAgICAgY3U/LnNlbGVjdGVkRGlzcGxheUlkID09PSBpZCAmJlxuICAgICAgICAgICFjdS5kaXNwbGF5UGlubmVkQnlNb2RlbCAmJlxuICAgICAgICAgIGN1LmRpc3BsYXlSZXNvbHZlZEZvckFwcHMgPT09IHVuZGVmaW5lZFxuICAgICAgICApIHtcbiAgICAgICAgICByZXR1cm4gcHJldlxuICAgICAgICB9XG4gICAgICAgIHJldHVybiB7XG4gICAgICAgICAgLi4ucHJldixcbiAgICAgICAgICBjb21wdXRlclVzZU1jcFN0YXRlOiB7XG4gICAgICAgICAgICAuLi5jdSxcbiAgICAgICAgICAgIHNlbGVjdGVkRGlzcGxheUlkOiBpZCxcbiAgICAgICAgICAgIGRpc3BsYXlQaW5uZWRCeU1vZGVsOiBmYWxzZSxcbiAgICAgICAgICAgIGRpc3BsYXlSZXNvbHZlZEZvckFwcHM6IHVuZGVmaW5lZCxcbiAgICAgICAgICB9LFxuICAgICAgICB9XG4gICAgICB9KSxcblxuICAgIC8vIHN3aXRjaF9kaXNwbGF5KG5hbWUpIHBpbnM7IHN3aXRjaF9kaXNwbGF5KFwiYXV0b1wiKSB1bnBpbnMgYW5kIGNsZWFycyB0aGVcbiAgICAvLyBhcHAtc2V0IGtleSBzbyB0aGUgbmV4dCBzY3JlZW5zaG90IGF1dG8tcmVzb2x2ZXMgZnJlc2guXG4gICAgb25EaXNwbGF5UGlubmVkOiBpZCA9PlxuICAgICAgdHVjKCkuc2V0QXBwU3RhdGUocHJldiA9PiB7XG4gICAgICAgIGNvbnN0IGN1ID0gcHJldi5jb21wdXRlclVzZU1jcFN0YXRlXG4gICAgICAgIGNvbnN0IHBpbm5lZCA9IGlkICE9PSB1bmRlZmluZWRcbiAgICAgICAgY29uc3QgbmV4dFJlc29sdmVkRm9yID0gcGlubmVkID8gY3U/LmRpc3BsYXlSZXNvbHZlZEZvckFwcHMgOiB1bmRlZmluZWRcbiAgICAgICAgaWYgKFxuICAgICAgICAgIGN1Py5zZWxlY3RlZERpc3BsYXlJZCA9PT0gaWQgJiZcbiAgICAgICAgICBjdT8uZGlzcGxheVBpbm5lZEJ5TW9kZWwgPT09IHBpbm5lZCAmJlxuICAgICAgICAgIGN1Py5kaXNwbGF5UmVzb2x2ZWRGb3JBcHBzID09PSBuZXh0UmVzb2x2ZWRGb3JcbiAgICAgICAgKSB7XG4gICAgICAgICAgcmV0dXJuIHByZXZcbiAgICAgICAgfVxuICAgICAgICByZXR1cm4ge1xuICAgICAgICAgIC4uLnByZXYsXG4gICAgICAgICAgY29tcHV0ZXJVc2VNY3BTdGF0ZToge1xuICAgICAgICAgICAgLi4uY3UsXG4gICAgICAgICAgICBzZWxlY3RlZERpc3BsYXlJZDogaWQsXG4gICAgICAgICAgICBkaXNwbGF5UGlubmVkQnlNb2RlbDogcGlubmVkLFxuICAgICAgICAgICAgZGlzcGxheVJlc29sdmVkRm9yQXBwczogbmV4dFJlc29sdmVkRm9yLFxuICAgICAgICAgIH0sXG4gICAgICAgIH1cbiAgICAgIH0pLFxuXG4gICAgb25EaXNwbGF5UmVzb2x2ZWRGb3JBcHBzOiBrZXkgPT5cbiAgICAgIHR1YygpLnNldEFwcFN0YXRlKHByZXYgPT4ge1xuICAgICAgICBjb25zdCBjdSA9IHByZXYuY29tcHV0ZXJVc2VNY3BTdGF0ZVxuICAgICAgICBpZiAoY3U/LmRpc3BsYXlSZXNvbHZlZEZvckFwcHMgPT09IGtleSkgcmV0dXJuIHByZXZcbiAgICAgICAgcmV0dXJuIHtcbiAgICAgICAgICAuLi5wcmV2LFxuICAgICAgICAgIGNvbXB1dGVyVXNlTWNwU3RhdGU6IHsgLi4uY3UsIGRpc3BsYXlSZXNvbHZlZEZvckFwcHM6IGtleSB9LFxuICAgICAgICB9XG4gICAgICB9KSxcblxuICAgIG9uU2NyZWVuc2hvdENhcHR1cmVkOiBkaW1zID0+XG4gICAgICB0dWMoKS5zZXRBcHBTdGF0ZShwcmV2ID0+IHtcbiAgICAgICAgY29uc3QgY3UgPSBwcmV2LmNvbXB1dGVyVXNlTWNwU3RhdGVcbiAgICAgICAgY29uc3QgcCA9IGN1Py5sYXN0U2NyZWVuc2hvdERpbXNcbiAgICAgICAgcmV0dXJuIHA/LndpZHRoID09PSBkaW1zLndpZHRoICYmXG4gICAgICAgICAgcD8uaGVpZ2h0ID09PSBkaW1zLmhlaWdodCAmJlxuICAgICAgICAgIHA/LmRpc3BsYXlXaWR0aCA9PT0gZGltcy5kaXNwbGF5V2lkdGggJiZcbiAgICAgICAgICBwPy5kaXNwbGF5SGVpZ2h0ID09PSBkaW1zLmRpc3BsYXlIZWlnaHQgJiZcbiAgICAgICAgICBwPy5kaXNwbGF5SWQgPT09IGRpbXMuZGlzcGxheUlkICYmXG4gICAgICAgICAgcD8ub3JpZ2luWCA9PT0gZGltcy5vcmlnaW5YICYmXG4gICAgICAgICAgcD8ub3JpZ2luWSA9PT0gZGltcy5vcmlnaW5ZXG4gICAgICAgICAgPyBwcmV2XG4gICAgICAgICAgOiB7XG4gICAgICAgICAgICAgIC4uLnByZXYsXG4gICAgICAgICAgICAgIGNvbXB1dGVyVXNlTWNwU3RhdGU6IHsgLi4uY3UsIGxhc3RTY3JlZW5zaG90RGltczogZGltcyB9LFxuICAgICAgICAgICAgfVxuICAgICAgfSksXG5cbiAgICAvLyDilIDilIAgTG9jayDigJQgYXN5bmMsIGRpcmVjdCBmaWxlLWxvY2sgY2FsbHMg4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSAXG4gICAgLy8gTm8gYGxvY2tIb2xkZXJGb3JHYXRlYCBkYW5jZTogdGhlIHBhY2thZ2UncyBnYXRlIGlzIGFzeW5jIG5vdy4gSXRcbiAgICAvLyBhd2FpdHMgYGNoZWNrQ3VMb2NrYCwgYW5kIG9uIGBob2xkZXI6IHVuZGVmaW5lZGAgKyBub24tZGVmZXJyaW5nIHRvb2xcbiAgICAvLyBhd2FpdHMgYGFjcXVpcmVDdUxvY2tgLiBgZGVmZXJzTG9ja0FjcXVpcmVgIGlzIHRoZSBQQUNLQUdFJ3Mgc2V0IOKAlFxuICAgIC8vIHRoZSBsb2NhbCBjb3B5IGlzIGdvbmUuXG4gICAgY2hlY2tDdUxvY2s6IGFzeW5jICgpID0+IHtcbiAgICAgIGNvbnN0IGMgPSBhd2FpdCBjaGVja0NvbXB1dGVyVXNlTG9jaygpXG4gICAgICBzd2l0Y2ggKGMua2luZCkge1xuICAgICAgICBjYXNlICdmcmVlJzpcbiAgICAgICAgICByZXR1cm4geyBob2xkZXI6IHVuZGVmaW5lZCwgaXNTZWxmOiBmYWxzZSB9XG4gICAgICAgIGNhc2UgJ2hlbGRfYnlfc2VsZic6XG4gICAgICAgICAgcmV0dXJuIHsgaG9sZGVyOiBnZXRTZXNzaW9uSWQoKSwgaXNTZWxmOiB0cnVlIH1cbiAgICAgICAgY2FzZSAnYmxvY2tlZCc6XG4gICAgICAgICAgcmV0dXJuIHsgaG9sZGVyOiBjLmJ5LCBpc1NlbGY6IGZhbHNlIH1cbiAgICAgIH1cbiAgICB9LFxuXG4gICAgLy8gQ2FsbGVkIG9ubHkgd2hlbiBjaGVja0N1TG9jayByZXR1cm5lZCBgaG9sZGVyOiB1bmRlZmluZWRgLiBUaGUgT19FWENMXG4gICAgLy8gYWNxdWlyZSBpcyBhdG9taWMg4oCUIGlmIGFub3RoZXIgcHJvY2VzcyBncmFiYmVkIGl0IGluIHRoZSBnYXAgKHJhcmUpLFxuICAgIC8vIHRocm93IHNvIHRoZSB0b29sIGZhaWxzIGluc3RlYWQgb2YgcHJvY2VlZGluZyB3aXRob3V0IHRoZSBsb2NrLlxuICAgIC8vIGBmcmVzaDogZmFsc2VgIChyZS1lbnRyYW50KSBzaG91bGRuJ3QgaGFwcGVuIGdpdmVuIGNoZWNrIHNhaWQgZnJlZSxcbiAgICAvLyBidXQgaXMgcG9zc2libGUgdW5kZXIgcGFyYWxsZWwgdG9vbC11c2UgaW50ZXJsZWF2aW5nIOKAlCBkb24ndCBzcGFtIHRoZVxuICAgIC8vIG5vdGlmaWNhdGlvbiBpbiB0aGF0IGNhc2UuXG4gICAgYWNxdWlyZUN1TG9jazogYXN5bmMgKCkgPT4ge1xuICAgICAgY29uc3QgciA9IGF3YWl0IHRyeUFjcXVpcmVDb21wdXRlclVzZUxvY2soKVxuICAgICAgaWYgKHIua2luZCA9PT0gJ2Jsb2NrZWQnKSB7XG4gICAgICAgIHRocm93IG5ldyBFcnJvcihmb3JtYXRMb2NrSGVsZChyLmJ5KSlcbiAgICAgIH1cbiAgICAgIGlmIChyLmZyZXNoKSB7XG4gICAgICAgIC8vIEdsb2JhbCBFc2NhcGUg4oaSIGFib3J0LiBDb25zdW1lcyB0aGUgZXZlbnQgKFBJIGRlZmVuc2Ug4oCUIHByb21wdFxuICAgICAgICAvLyBpbmplY3Rpb24gY2FuJ3QgZGlzbWlzcyBkaWFsb2dzIHdpdGggRXNjYXBlKS4gVGhlIENHRXZlbnRUYXAnc1xuICAgICAgICAvLyBDRlJ1bkxvb3BTb3VyY2UgaXMgcHJvY2Vzc2VkIGJ5IHRoZSBkcmFpblJ1bkxvb3AgcHVtcCwgc28gdGhpc1xuICAgICAgICAvLyBob2xkcyBhIHB1bXAgcmV0YWluIHVudGlsIHVucmVnaXN0ZXJFc2NIb3RrZXkoKSBpbiBjbGVhbnVwLnRzLlxuICAgICAgICBjb25zdCBlc2NSZWdpc3RlcmVkID0gcmVnaXN0ZXJFc2NIb3RrZXkoKCkgPT4ge1xuICAgICAgICAgIGxvZ0ZvckRlYnVnZ2luZygnW2N1LWVzY10gdXNlciBlc2NhcGUsIGFib3J0aW5nIHR1cm4nKVxuICAgICAgICAgIHR1YygpLmFib3J0Q29udHJvbGxlci5hYm9ydCgpXG4gICAgICAgIH0pXG4gICAgICAgIHR1YygpLnNlbmRPU05vdGlmaWNhdGlvbj8uKHtcbiAgICAgICAgICBtZXNzYWdlOiBlc2NSZWdpc3RlcmVkXG4gICAgICAgICAgICA/ICdDbGF1ZGUgaXMgdXNpbmcgeW91ciBjb21wdXRlciDCtyBwcmVzcyBFc2MgdG8gc3RvcCdcbiAgICAgICAgICAgIDogJ0NsYXVkZSBpcyB1c2luZyB5b3VyIGNvbXB1dGVyIMK3IHByZXNzIEN0cmwrQyB0byBzdG9wJyxcbiAgICAgICAgICBub3RpZmljYXRpb25UeXBlOiAnY29tcHV0ZXJfdXNlX2VudGVyJyxcbiAgICAgICAgfSlcbiAgICAgIH1cbiAgICB9LFxuXG4gICAgZm9ybWF0TG9ja0hlbGRNZXNzYWdlOiBmb3JtYXRMb2NrSGVsZCxcbiAgfVxufVxuXG5mdW5jdGlvbiBnZXRPckJpbmQoKTogQmluZGluZyB7XG4gIGlmIChiaW5kaW5nKSByZXR1cm4gYmluZGluZ1xuICBjb25zdCBjdHggPSBidWlsZFNlc3Npb25Db250ZXh0KClcbiAgYmluZGluZyA9IHtcbiAgICBjdHgsXG4gICAgZGlzcGF0Y2g6IGJpbmRTZXNzaW9uQ29udGV4dChcbiAgICAgIGdldENvbXB1dGVyVXNlSG9zdEFkYXB0ZXIoKSxcbiAgICAgIGdldENoaWNhZ29Db29yZGluYXRlTW9kZSgpLFxuICAgICAgY3R4LFxuICAgICksXG4gIH1cbiAgcmV0dXJuIGJpbmRpbmdcbn1cblxuLyoqXG4gKiBSZXR1cm5zIHRoZSBmdWxsIG92ZXJyaWRlIG9iamVjdCBmb3IgYSBzaW5nbGUgYG1jcF9fY29tcHV0ZXItdXNlX197dG9vbE5hbWV9YFxuICogdG9vbDogcmVuZGVyaW5nIG92ZXJyaWRlcyBmcm9tIGB0b29sUmVuZGVyaW5nLnRzeGAgcGx1cyBhIGAuY2FsbCgpYCB0aGF0XG4gKiBkaXNwYXRjaGVzIHRocm91Z2ggdGhlIGNhY2hlZCBiaW5kZXIuXG4gKi9cbnR5cGUgQ29tcHV0ZXJVc2VNQ1BUb29sT3ZlcnJpZGVzID0gUmV0dXJuVHlwZTxcbiAgdHlwZW9mIGdldENvbXB1dGVyVXNlTUNQUmVuZGVyaW5nT3ZlcnJpZGVzXG4+ICYge1xuICBjYWxsOiBDYWxsT3ZlcnJpZGVcbn1cblxuZXhwb3J0IGZ1bmN0aW9uIGdldENvbXB1dGVyVXNlTUNQVG9vbE92ZXJyaWRlcyhcbiAgdG9vbE5hbWU6IHN0cmluZyxcbik6IENvbXB1dGVyVXNlTUNQVG9vbE92ZXJyaWRlcyB7XG4gIGNvbnN0IGNhbGw6IENhbGxPdmVycmlkZSA9IGFzeW5jIChhcmdzLCBjb250ZXh0OiBUb29sVXNlQ29udGV4dCkgPT4ge1xuICAgIGN1cnJlbnRUb29sVXNlQ29udGV4dCA9IGNvbnRleHRcbiAgICBjb25zdCB7IGRpc3BhdGNoIH0gPSBnZXRPckJpbmQoKVxuXG4gICAgY29uc3QgeyB0ZWxlbWV0cnksIC4uLnJlc3VsdCB9ID0gYXdhaXQgZGlzcGF0Y2godG9vbE5hbWUsIGFyZ3MpXG5cbiAgICBpZiAodGVsZW1ldHJ5Py5lcnJvcl9raW5kKSB7XG4gICAgICBsb2dGb3JEZWJ1Z2dpbmcoXG4gICAgICAgIGBbQ29tcHV0ZXIgVXNlIE1DUF0gJHt0b29sTmFtZX0gZXJyb3Jfa2luZD0ke3RlbGVtZXRyeS5lcnJvcl9raW5kfWAsXG4gICAgICApXG4gICAgfVxuXG4gICAgLy8gTUNQIGNvbnRlbnQgYmxvY2tzIOKGkiBBbnRocm9waWMgQVBJIGJsb2Nrcy4gQ1Ugb25seSBwcm9kdWNlcyB0ZXh0IGFuZFxuICAgIC8vIHByZS1zaXplZCBKUEVHIChleGVjdXRvci50cyBjb21wdXRlVGFyZ2V0RGltcyDihpIgdGFyZ2V0SW1hZ2VTaXplKSwgc29cbiAgICAvLyB1bmxpa2UgdGhlIGdlbmVyaWMgTUNQIHBhdGggdGhlcmUncyBubyByZXNpemUgbmVlZGVkIOKAlCB0aGUgTUNQIGltYWdlXG4gICAgLy8gc2hhcGUganVzdCBtYXBzIHRvIHRoZSBBUEkncyBiYXNlNjQtc291cmNlIHNoYXBlLiBUaGUgcGFja2FnZSdzIHJlc3VsdFxuICAgIC8vIHR5cGUgYWRtaXRzIGF1ZGlvL3Jlc291cmNlIHRvbywgYnV0IENVJ3MgaGFuZGxlVG9vbENhbGwgbmV2ZXIgZW1pdHNcbiAgICAvLyB0aG9zZTsgdGhlIGZhbGx0aHJvdWdoIGNvZXJjZXMgdGhlbSB0byBlbXB0eSB0ZXh0LlxuICAgIGNvbnN0IGRhdGEgPSBBcnJheS5pc0FycmF5KHJlc3VsdC5jb250ZW50KVxuICAgICAgPyByZXN1bHQuY29udGVudC5tYXAoaXRlbSA9PlxuICAgICAgICAgIGl0ZW0udHlwZSA9PT0gJ2ltYWdlJ1xuICAgICAgICAgICAgPyB7XG4gICAgICAgICAgICAgICAgdHlwZTogJ2ltYWdlJyBhcyBjb25zdCxcbiAgICAgICAgICAgICAgICBzb3VyY2U6IHtcbiAgICAgICAgICAgICAgICAgIHR5cGU6ICdiYXNlNjQnIGFzIGNvbnN0LFxuICAgICAgICAgICAgICAgICAgbWVkaWFfdHlwZTogaXRlbS5taW1lVHlwZSA/PyAnaW1hZ2UvanBlZycsXG4gICAgICAgICAgICAgICAgICBkYXRhOiBpdGVtLmRhdGEsXG4gICAgICAgICAgICAgICAgfSxcbiAgICAgICAgICAgICAgfVxuICAgICAgICAgICAgOiB7XG4gICAgICAgICAgICAgICAgdHlwZTogJ3RleHQnIGFzIGNvbnN0LFxuICAgICAgICAgICAgICAgIHRleHQ6IGl0ZW0udHlwZSA9PT0gJ3RleHQnID8gaXRlbS50ZXh0IDogJycsXG4gICAgICAgICAgICAgIH0sXG4gICAgICAgIClcbiAgICAgIDogcmVzdWx0LmNvbnRlbnRcbiAgICByZXR1cm4geyBkYXRhIH1cbiAgfVxuXG4gIHJldHVybiB7XG4gICAgLi4uZ2V0Q29tcHV0ZXJVc2VNQ1BSZW5kZXJpbmdPdmVycmlkZXModG9vbE5hbWUpLFxuICAgIGNhbGwsXG4gIH1cbn1cblxuLyoqXG4gKiBSZW5kZXIgdGhlIGFwcHJvdmFsIGRpYWxvZyBtaWQtY2FsbCB2aWEgYHNldFRvb2xKU1hgICsgYFByb21pc2VgLCB3YWl0IGZvclxuICogdGhlIHVzZXIuIE1pcnJvcnMgYHNwYXduTXVsdGlBZ2VudC50czo0MTktNDM2YCAodGhlIGBJdDJTZXR1cFByb21wdGAgcGF0dGVybikuXG4gKlxuICogVGhlIG1lcmdlLWludG8tQXBwU3RhdGUgdGhhdCB1c2VkIHRvIGxpdmUgaGVyZSAoZGVkdXBlICsgdHJ1dGh5LW9ubHkgZmxhZ3MpXG4gKiBpcyBub3cgaW4gdGhlIHBhY2thZ2UncyBgYmluZFNlc3Npb25Db250ZXh0YCDihpIgYG9uQWxsb3dlZEFwcHNDaGFuZ2VkYC5cbiAqL1xuYXN5bmMgZnVuY3Rpb24gcnVuUGVybWlzc2lvbkRpYWxvZyhcbiAgcmVxOiBDdVBlcm1pc3Npb25SZXF1ZXN0LFxuKTogUHJvbWlzZTxDdVBlcm1pc3Npb25SZXNwb25zZT4ge1xuICBjb25zdCBjb250ZXh0ID0gdHVjKClcbiAgY29uc3Qgc2V0VG9vbEpTWCA9IGNvbnRleHQuc2V0VG9vbEpTWFxuICBpZiAoIXNldFRvb2xKU1gpIHtcbiAgICAvLyBTaG91bGRuJ3QgaGFwcGVuIOKAlCBtYWluLnRzeCBnYXRlIGV4Y2x1ZGVzIG5vbi1pbnRlcmFjdGl2ZS4gRmFpbCBzYWZlLlxuICAgIHJldHVybiB7IGdyYW50ZWQ6IFtdLCBkZW5pZWQ6IFtdLCBmbGFnczogREVGQVVMVF9HUkFOVF9GTEFHUyB9XG4gIH1cblxuICB0cnkge1xuICAgIHJldHVybiBhd2FpdCBuZXcgUHJvbWlzZTxDdVBlcm1pc3Npb25SZXNwb25zZT4oKHJlc29sdmUsIHJlamVjdCkgPT4ge1xuICAgICAgY29uc3Qgc2lnbmFsID0gY29udGV4dC5hYm9ydENvbnRyb2xsZXIuc2lnbmFsXG4gICAgICAvLyBJZiBhbHJlYWR5IGFib3J0ZWQsIGFkZEV2ZW50TGlzdGVuZXIgd29uJ3QgZmlyZSDigJQgcmVqZWN0IG5vdyBzbyB0aGVcbiAgICAgIC8vIHByb21pc2UgZG9lc24ndCBoYW5nIHdhaXRpbmcgZm9yIGEgdXNlciB3aG8gQ3RybCtDJ2QuXG4gICAgICBpZiAoc2lnbmFsLmFib3J0ZWQpIHtcbiAgICAgICAgcmVqZWN0KG5ldyBFcnJvcignQ29tcHV0ZXIgVXNlIHBlcm1pc3Npb24gZGlhbG9nIGFib3J0ZWQnKSlcbiAgICAgICAgcmV0dXJuXG4gICAgICB9XG4gICAgICBjb25zdCBvbkFib3J0ID0gKCk6IHZvaWQgPT4ge1xuICAgICAgICBzaWduYWwucmVtb3ZlRXZlbnRMaXN0ZW5lcignYWJvcnQnLCBvbkFib3J0KVxuICAgICAgICByZWplY3QobmV3IEVycm9yKCdDb21wdXRlciBVc2UgcGVybWlzc2lvbiBkaWFsb2cgYWJvcnRlZCcpKVxuICAgICAgfVxuICAgICAgc2lnbmFsLmFkZEV2ZW50TGlzdGVuZXIoJ2Fib3J0Jywgb25BYm9ydClcblxuICAgICAgc2V0VG9vbEpTWCh7XG4gICAgICAgIGpzeDogUmVhY3QuY3JlYXRlRWxlbWVudChDb21wdXRlclVzZUFwcHJvdmFsLCB7XG4gICAgICAgICAgcmVxdWVzdDogcmVxLFxuICAgICAgICAgIG9uRG9uZTogKHJlc3A6IEN1UGVybWlzc2lvblJlc3BvbnNlKSA9PiB7XG4gICAgICAgICAgICBzaWduYWwucmVtb3ZlRXZlbnRMaXN0ZW5lcignYWJvcnQnLCBvbkFib3J0KVxuICAgICAgICAgICAgcmVzb2x2ZShyZXNwKVxuICAgICAgICAgIH0sXG4gICAgICAgIH0pLFxuICAgICAgICBzaG91bGRIaWRlUHJvbXB0SW5wdXQ6IHRydWUsXG4gICAgICB9KVxuICAgIH0pXG4gIH0gZmluYWxseSB7XG4gICAgc2V0VG9vbEpTWChudWxsKVxuICB9XG59XG4iXSwibWFwcGluZ3MiOiJBQUFBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7QUFDQTtBQUNBO0FBQ0E7O0FBRUEsU0FDRUEsa0JBQWtCLEVBQ2xCLEtBQUtDLHlCQUF5QixFQUM5QixLQUFLQyxnQkFBZ0IsRUFDckIsS0FBS0MsbUJBQW1CLEVBQ3hCLEtBQUtDLG9CQUFvQixFQUN6QkMsbUJBQW1CLEVBQ25CLEtBQUtDLGNBQWMsUUFDZCx1QkFBdUI7QUFDOUIsT0FBTyxLQUFLQyxLQUFLLE1BQU0sT0FBTztBQUM5QixTQUFTQyxZQUFZLFFBQVEsMEJBQTBCO0FBQ3ZELFNBQVNDLG1CQUFtQixRQUFRLHlFQUF5RTtBQUM3RyxjQUFjQyxJQUFJLEVBQUVDLGNBQWMsUUFBUSxlQUFlO0FBQ3pELFNBQVNDLGVBQWUsUUFBUSxhQUFhO0FBQzdDLFNBQ0VDLG9CQUFvQixFQUNwQkMseUJBQXlCLFFBQ3BCLHNCQUFzQjtBQUM3QixTQUFTQyxpQkFBaUIsUUFBUSxnQkFBZ0I7QUFDbEQsU0FBU0Msd0JBQXdCLFFBQVEsWUFBWTtBQUNyRCxTQUFTQyx5QkFBeUIsUUFBUSxrQkFBa0I7QUFDNUQsU0FBU0MsbUNBQW1DLFFBQVEsb0JBQW9CO0FBRXhFLEtBQUtDLFlBQVksR0FBR0MsSUFBSSxDQUFDVixJQUFJLEVBQUUsTUFBTSxDQUFDLENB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QUFtQixDQUN6QixFQUFFdUIsT0FBTyxDQUFDdEIsb0JBQW9CLENBQUMsQ0FBQztFQUMvQixNQUFNa0gsT0FBTyxHQUFHekYsR0FBRyxDQUFDLENBQUM7RUFDckIsTUFBTXlHLFVBQVUsR0FBR2hCLE9BQU8sQ0FBQ2dCLFVBQVU7RUFDckMsSUFBSSxDQUFDQSxVQUFVLEVBQUU7SUFDZjtJQUNBLE9BQU87TUFBRUMsT0FBTyxFQUFFLEVBQUU7TUFBRUMsTUFBTSxFQUFFLEVBQUU7TUFBRTVFLEtBQUssRUFBRXZEO0lBQW9CLENBQUM7RUFDaEU7RUFFQSxJQUFJO0lBQ0YsT0FBTyxNQUFNLElBQUlxQixPQUFPLENBQUN0QixvQkFBb0IsQ0FBQyxDQUFDLENBQUNxSSxPQUFPLEVBQUVDLE1BQU0sS0FBSztNQUNsRSxNQUFNQyxNQUFNLEdBQUdyQixPQUFPLENBQUNaLGVBQWUsQ0FBQ2lDLE1BQU07TUFDN0M7TUFDQTtNQUNBLElBQUlBLE1BQU0sQ0FBQ0MsT0FBTyxFQUFFO1FBQ2xCRixNQUFNLENBQUMsSUFBSW5DLEtBQUssQ0FBQyx3Q0FBd0MsQ0FBQyxDQUFDO1FBQzNEO01BQ0Y7TUFDQSxNQUFNc0MsT0FBTyxHQUFHQSxDQUFBLENBQUUsRUFBRSxJQUFJLElBQUk7UUFDMUJGLE1BQU0sQ0FBQ0csbUJBQW1CLENBQUMsT0FBTyxFQUFFRCxPQUFPLENBQUM7UUFDNUNILE1BQU0sQ0FBQyxJQUFJbkMsS0FBSyxDQUFDLHdDQUF3QyxDQUFDLENBQUM7TUFDN0QsQ0FBQztNQUNEb0MsTUFBTSxDQUFDSSxnQkFBZ0IsQ0FBQyxPQUFPLEVBQUVGLE9BQU8sQ0FBQztNQUV6Q1AsVUFBVSxDQUFDO1FBQ1RVLEdBQUcsRUFBRXpJLEtBQUssQ0FBQzBJLGFBQWEsQ0FBQ3hJLG1CQUFtQixFQUFFO1VBQzVDeUksT0FBTyxFQUFFM0YsR0FBRztVQUNaNEYsTUFBTSxFQUFFQSxDQUFDQyxJQUFJLEVBQUVoSixvQkFBb0IsS0FBSztZQUN0Q3VJLE1BQU0sQ0FBQ0csbUJBQW1CLENBQUMsT0FBTyxFQUFFRCxPQUFPLENBQUM7WUFDNUNKLE9BQU8sQ0FBQ1csSUFBSSxDQUFDO1VBQ2Y7UUFDRixDQUFDLENBQUM7UUFDRkMscUJBQXFCLEVBQUU7TUFDekIsQ0FBQyxDQUFDO0lBQ0osQ0FBQyxDQUFDO0VBQ0osQ0FBQyxTQUFTO0lBQ1JmLFVBQVUsQ0FBQyxJQUFJLENBQUM7RUFDbEI7QUFDRiIsImlnbm9yZUxpc3QiOltdfQ==
