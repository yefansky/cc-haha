/** Pure pixel candidate finder. Results never authorize or dispatch input. */
export type Pixels = {
    width: number;
    height: number;
    data: Uint8Array | Uint8ClampedArray;
};
export type Rect = {
    x: number;
    y: number;
    width: number;
    height: number;
};
export type Candidate = {
    anchor: Rect;
    target: Rect;
    point: {
        x: number;
        y: number;
    };
    scale: number;
};
export type CandidateResult = {
    kind: 'unique';
    candidate: Candidate;
} | {
    kind: 'unknown';
    reason: string;
    count?: number;
};
function valid(image: Pixels): boolean {
    return Number.isSafeInteger(image.width) && Number.isSafeInteger(image.height) && image.width > 0 && image.height > 0 && image.width * image.height <= 4000000 && image.data.length === image.width * image.height * 4;
}
function scan(image: Pixels, pattern: Pixels, scale: number, limit: number): Rect[] | undefined {
    const w = Math.round(pattern.width * scale), h = Math.round(pattern.height * scale);
    if (w < 1 || h < 1 || w > image.width || h > image.height || image.width * image.height * w * h > 80000000)
        return undefined;
    const out: Rect[] = [];
    for (let y = 0; y <= image.height - h; y++)
        for (let x = 0; x <= image.width - w; x++) {
            let ok = true;
            for (let py = 0; py < h && ok; py++)
                for (let px = 0; px < w && ok; px++) {
                    const a = ((y + py) * image.width + x + px) * 4, b = (Math.floor(py / scale) * pattern.width + Math.floor(px / scale)) * 4;
                    for (let c = 0; c < 4; c++)
                        if (image.data[a + c] !== pattern.data[b + c]) {
                            ok = false;
                            break;
                        }
                }
            if (ok) {
                out.push({ x, y, width: w, height: h });
                if (out.length > limit)
                    return undefined;
            }
        }
    return out;
}
/** Offset ranges are measured from the anchor top-left in original template pixels. */
export function findAnchoredCandidates(image: Pixels, anchor: Pixels, target: Pixels, scales: readonly number[], offset: Rect, origin: {
    x: number;
    y: number;
}): CandidateResult {
    if (![image, anchor, target].every(valid) || scales.length === 0 || scales.length > 8 || scales.some(s => ![1, 1.25, 1.5, 2].includes(s)) || ![offset.x, offset.y, offset.width, offset.height, origin.x, origin.y].every(Number.isFinite) || offset.width < 0 || offset.height < 0)
        return { kind: 'unknown', reason: 'invalid_input' };
    const candidates: Candidate[] = [];
    for (const scale of new Set(scales)) {
        const anchors = scan(image, anchor, scale, 64), targets = scan(image, target, scale, 64);
        if (!anchors || !targets)
            return { kind: 'unknown', reason: 'search_limit' };
        for (const a of anchors)
            for (const t of targets) {
                if (a.x < t.x + t.width && t.x < a.x + a.width && a.y < t.y + t.height && t.y < a.y + a.height)
                    continue;
                const dx = (t.x - a.x) / scale, dy = (t.y - a.y) / scale;
                if (dx < offset.x || dx > offset.x + offset.width || dy < offset.y || dy > offset.y + offset.height)
                    continue;
                const global = (r: Rect): Rect => ({ ...r, x: r.x + origin.x, y: r.y + origin.y });
                const targetRect = global(t);
                candidates.push({ anchor: global(a), target: targetRect, point: { x: targetRect.x + (t.width - 1) / 2, y: targetRect.y + (t.height - 1) / 2 }, scale });
                if (candidates.length > 1)
                    return { kind: 'unknown', reason: 'ambiguous', count: candidates.length };
            }
    }
    return candidates.length === 1 ? { kind: 'unique', candidate: candidates[0]! } : { kind: 'unknown', reason: 'not_found', count: 0 };
}
