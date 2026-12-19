import type { Pixels, Rect } from './candidates.js';
export type Shape = {
    id: number;
    rect: Rect;
    center: {
        x: number;
        y: number;
    };
    aspect: number;
    signature: string;
    neighbors: number[];
    uncertainty: string[];
};
export type ShapeResult = {
    kind: 'observed';
    candidates: Shape[];
} | {
    kind: 'unknown';
    reason: string;
};
/** Only accepts a caller-authorized toolbar crop; no persistence, semantics or input. */
export function inspectToolbar(image: Pixels): ShapeResult {
    const { width: w, height: h, data: d } = image;
    if (!Number.isSafeInteger(w) || !Number.isSafeInteger(h) || w < 3 || h < 3 || w * h > 1000000 || d.length !== w * h * 4)
        return { kind: 'unknown', reason: 'invalid_or_large' };
    const bg = [d[0]!, d[1]!, d[2]!, d[3]!];
    const corner = [(w - 1) * 4, ((h - 1) * w) * 4, (w * h - 1) * 4];
    if (corner.some(i => [0, 1, 2, 3].some(c => Math.abs(d[i + c]! - bg[c]!) > 20)))
        return { kind: 'unknown', reason: 'background_uncertain' };
    const mask = new Uint8Array(w * h), seen = new Uint8Array(w * h);
    for (let i = 0; i < w * h; i++) {
        const k = i * 4;
        mask[i] = (Math.abs(d[k]! - bg[0]!) + Math.abs(d[k + 1]! - bg[1]!) + Math.abs(d[k + 2]! - bg[2]!) > 90 && d[k + 3]! > 128) ? 1 : 0;
    }
    const components: {
        rect: Rect;
        pixels: number[];
    }[] = [];
    for (let i = 0; i < mask.length; i++)
        if (mask[i] && !seen[i]) {
            const todo = [i], pixels: number[] = [];
            seen[i] = 1;
            let minX = w, maxX = 0, minY = h, maxY = 0;
            while (todo.length) {
                const q = todo.pop()!, x = q % w, y = Math.floor(q / w);
                pixels.push(q);
                minX = Math.min(minX, x);
                maxX = Math.max(maxX, x);
                minY = Math.min(minY, y);
                maxY = Math.max(maxY, y);
                for (const n of [x > 0 ? q - 1 : -1, x + 1 < w ? q + 1 : -1, y > 0 ? q - w : -1, y + 1 < h ? q + w : -1])
                    if (n >= 0 && mask[n] && !seen[n]) {
                        seen[n] = 1;
                        todo.push(n);
                    }
            }
            if (pixels.length >= 2)
                components.push({ rect: { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 }, pixels });
            if (components.length > 128)
                return { kind: 'unknown', reason: 'too_many_components' };
        }
    const shapes: Shape[] = components.map(({ rect, pixels }, index) => {
        const grid = new Uint8Array(16);
        for (let gy = 0; gy < 4; gy++)
            for (let gx = 0; gx < 4; gx++) {
                const x = rect.x + Math.min(rect.width - 1, Math.floor((gx + .5) * rect.width / 4)), y = rect.y + Math.min(rect.height - 1, Math.floor((gy + .5) * rect.height / 4));
                grid[gy * 4 + gx] = mask[y * w + x]!;
            }
        return { id: index + 1, rect, center: { x: (rect.x + rect.width / 2) / w, y: (rect.y + rect.height / 2) / h }, aspect: rect.width / rect.height, signature: Array.from(grid).join(''), neighbors: [], uncertainty: ['shape_only', 'semantics_unverified', 'occlusion_unknown'] };
    });
    for (const s of shapes) {
        s.neighbors = shapes.filter(t => t.id !== s.id && Math.abs(t.center.y - s.center.y) < Math.max(s.rect.height, t.rect.height) / h).sort((a, b) => Math.abs(a.center.x - s.center.x) - Math.abs(b.center.x - s.center.x)).slice(0, 2).map(t => t.id);
    }
    return { kind: 'observed', candidates: shapes };
}
/** Portable geometry/shape hint; contains no pixels, labels, application data or permissions. */
export type RelativeDescriptor = {
    version: 1;
    signature: string;
    aspect: number;
    position: {
        x: number;
        y: number;
    };
    anchor?: {
        signature: string;
        relation: 'left' | 'right' | 'above' | 'below';
    };
};
export function describeShape(shapes: readonly Shape[], id: number, anchorId?: number): RelativeDescriptor | undefined {
    const s = shapes.find(x => x.id === id), a = anchorId === undefined ? undefined : shapes.find(x => x.id === anchorId);
    if (!s || (anchorId !== undefined && (!a || a.id === id)))
        return undefined;
    const dx = a ? s.center.x - a.center.x : 0, dy = a ? s.center.y - a.center.y : 0;
    const relation: 'left' | 'right' | 'above' | 'below' = Math.abs(dx) >= Math.abs(dy) ? (dx < 0 ? 'left' : 'right') : (dy < 0 ? 'above' : 'below');
    return { version: 1, signature: s.signature, aspect: s.aspect, position: s.center, ...(a ? { anchor: { signature: a.signature, relation } } : {}) };
}
/** Requires caller-owned scope and fresh independent occlusion evidence. Returns a hint, never action authority. */
export function relocateRelative(shapes: readonly Shape[], desc: RelativeDescriptor, options: {
    visible: 'confirmed' | 'unknown';
    maxPositionDelta: number;
    allowWrap: boolean;
}): {
    kind: 'candidate';
    candidate: Shape;
} | {
    kind: 'unknown';
    reason: string;
} {
    if (options.visible !== 'confirmed')
        return { kind: 'unknown', reason: 'visibility_unknown' };
    if (options.allowWrap && !desc.anchor)
        return { kind: 'unknown', reason: 'wrap_requires_anchor' };
    if (desc.version !== 1 || !/^[01]{16}$/.test(desc.signature) || !Number.isFinite(desc.aspect) || desc.aspect <= 0 || !Number.isFinite(options.maxPositionDelta) || options.maxPositionDelta < 0 || options.maxPositionDelta > 1 || ![desc.position.x, desc.position.y].every(v => Number.isFinite(v) && v >= 0 && v <= 1))
        return { kind: 'unknown', reason: 'invalid_descriptor' };
    const anchors = desc.anchor ? shapes.filter(s => s.signature === desc.anchor!.signature) : [];
    if (desc.anchor && anchors.length !== 1)
        return { kind: 'unknown', reason: 'anchor_unknown' };
    const candidates = shapes.filter(s => {
        if (s.signature !== desc.signature || Math.abs(Math.log(s.aspect / desc.aspect)) > .25)
            return false;
        if (!options.allowWrap && Math.hypot(s.center.x - desc.position.x, s.center.y - desc.position.y) > options.maxPositionDelta)
            return false;
        if (desc.anchor) {
            const a = anchors[0]!;
            if (s.id === a.id)
                return false;
            const dx = s.center.x - a.center.x, dy = s.center.y - a.center.y;
            if (!options.allowWrap) {
                const r = Math.abs(dx) >= Math.abs(dy) ? (dx < 0 ? 'left' : 'right') : (dy < 0 ? 'above' : 'below');
                if (r !== desc.anchor.relation)
                    return false;
            }
        }
        return true;
    });
    return candidates.length === 1 ? { kind: 'candidate', candidate: candidates[0]! } : { kind: 'unknown', reason: candidates.length ? 'ambiguous' : 'not_found' };
}
