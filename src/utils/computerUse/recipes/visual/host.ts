import { findAnchoredCandidates, type Pixels, type Rect } from './candidates.js';
import { inspectToolbar, relocateRelative, type RelativeDescriptor } from './toolbar.js';
export type VisualFrame = {
    generation: string;
    scope: string;
    image: Pixels;
    origin: {
        x: number;
        y: number;
    };
    visible: 'confirmed' | 'unknown';
};
export type VisualHost = {
    read: () => VisualFrame;
    authorized: (scope: string, semantic: string) => boolean;
    isActive: () => boolean;
    hitTest: (scope: string, semantic: string, point: {
        x: number;
        y: number;
    }) => boolean;
    dispatch: (scope: string, point: {
        x: number;
        y: number;
    }) => 'delivered' | 'unknown';
};
export type VisualBinding = {
    generation: string;
    scope: string;
    semantic: string;
    rect: Rect;
    point: {
        x: number;
        y: number;
    };
};
export type VisualSpec = {
    scope: string;
    semantic: string;
} & ({
    mode?: 'template';
    anchor: Pixels;
    target: Pixels;
    scales: readonly number[];
    offset: Rect;
} | {
    mode: 'shape';
    descriptor: RelativeDescriptor;
    maxPositionDelta: number;
    allowWrap: boolean;
});
function locate(host: VisualHost, spec: VisualSpec): VisualBinding | undefined {
    if (!host.isActive() || !host.authorized(spec.scope, spec.semantic))
        return;
    const frame = host.read();
    if (!Number.isFinite(frame.origin.x) || !Number.isFinite(frame.origin.y) || !frame.generation || frame.scope !== spec.scope || frame.visible !== 'confirmed' || !host.isActive() || !host.authorized(spec.scope, spec.semantic))
        return;
    let rect: Rect, point: {
        x: number;
        y: number;
    };
    if (spec.mode === 'shape') {
        const observed = inspectToolbar(frame.image);
        if (observed.kind !== 'observed')
            return;
        const result = relocateRelative(observed.candidates, spec.descriptor, { visible: frame.visible, maxPositionDelta: spec.maxPositionDelta, allowWrap: spec.allowWrap });
        if (result.kind !== 'candidate')
            return;
        rect = { ...result.candidate.rect, x: result.candidate.rect.x + frame.origin.x, y: result.candidate.rect.y + frame.origin.y };
        point = { x: rect.x + (rect.width - 1) / 2, y: rect.y + (rect.height - 1) / 2 };
    }
    else {
        const result = findAnchoredCandidates(frame.image, spec.anchor, spec.target, spec.scales, spec.offset, frame.origin);
        if (result.kind !== 'unique')
            return;
        rect = result.candidate.target;
        point = result.candidate.point;
    }
    if (!Number.isFinite(point.x) || !Number.isFinite(point.y) || !host.hitTest(spec.scope, spec.semantic, point))
        return;
    return { generation: frame.generation, scope: frame.scope, semantic: spec.semantic, rect, point };
}
function fingerprint(spec: VisualSpec): string | undefined {
    if (spec.mode === 'shape')
        return JSON.stringify([spec.scope, spec.semantic, spec.mode, spec.descriptor, spec.maxPositionDelta, spec.allowWrap]);
    if (![spec.anchor, spec.target].every(p => Number.isSafeInteger(p.width) && Number.isSafeInteger(p.height) && p.width > 0 && p.height > 0 && p.width * p.height <= 4096 && (p.data instanceof Uint8Array || p.data instanceof Uint8ClampedArray) && p.data.length === p.width * p.height * 4))
        return;
    return JSON.stringify([spec.scope, spec.semantic, spec.scales, spec.offset, spec.anchor.width, spec.anchor.height, Array.from(spec.anchor.data), spec.target.width, spec.target.height, Array.from(spec.target.data)]);
}
const issued = new WeakMap<VisualBinding, {
    host: VisualHost;
    spec: VisualSpec;
    fingerprint: string;
}>();
const quarantined = new WeakSet<VisualHost>();
/** Trust the caller-provided host for scope, intent, hit test and synchronous dispatch; visual evidence alone grants nothing. */
export function bindVisual(host: VisualHost, spec: VisualSpec): VisualBinding | undefined { try {
    if (quarantined.has(host) || !host.isActive() || !host.authorized(spec.scope, spec.semantic))
        return;
    const mark = fingerprint(spec);
    if (!mark)
        return;
    const b = locate(host, spec);
    if (b) {
        Object.freeze(b.point);
        Object.freeze(b.rect);
        Object.freeze(b);
        issued.set(b, { host, spec, fingerprint: mark });
    }
    return b;
}
catch {
    return undefined;
} }
/** Rechecks live state immediately before synchronous dispatch; unknown delivery must not be replayed. */
export function dispatchVisual(host: VisualHost, spec: VisualSpec, binding: VisualBinding): 'delivered' | 'not_sent' | 'unknown' {
    const issuedTo = issued.get(binding);
    issued.delete(binding);
    if (quarantined.has(host) || !issuedTo || issuedTo.host !== host || issuedTo.spec !== spec)
        return 'not_sent';
    try {
        if (!host.isActive() || !host.authorized(spec.scope, spec.semantic) || fingerprint(spec) !== issuedTo.fingerprint)
            return 'not_sent';
    }
    catch {
        return 'not_sent';
    }
    let fresh: VisualBinding | undefined;
    try {
        fresh = locate(host, spec);
    }
    catch {
        return 'not_sent';
    }
    if (!fresh || fresh.generation !== binding.generation || fresh.scope !== binding.scope || fresh.semantic !== binding.semantic || fresh.point.x !== binding.point.x || fresh.point.y !== binding.point.y || fresh.rect.width !== binding.rect.width || fresh.rect.height !== binding.rect.height)
        return 'not_sent';
    try {
        if (!host.isActive() || !host.authorized(spec.scope, spec.semantic) || !host.hitTest(spec.scope, spec.semantic, fresh.point))
            return 'not_sent';
        const result = host.dispatch(spec.scope, fresh.point);
        if (result !== 'delivered') {
            quarantined.add(host);
            return 'unknown';
        }
        return result;
    }
    catch {
        quarantined.add(host);
        return 'unknown';
    }
}
