/**
 * Offline only. In web/, run with Bun:
 *   bun test/fixtures/ecommerce-visual-acceptance.ts samples blind
 *   bun test/fixtures/ecommerce-visual-acceptance.ts score blind < results.jsonl
 *   bun test/fixtures/ecommerce-visual-acceptance.ts spec
 *   bun test/fixtures/ecommerce-visual-acceptance.ts validate photos.json
 *   bun test/fixtures/ecommerce-visual-acceptance.ts samples blind photos.json
 *   bun test/fixtures/ecommerce-visual-acceptance.ts score blind photos.json < receipts.jsonl
 *   bun test/fixtures/ecommerce-visual-acceptance.ts estimate 240 5 1024 2000
 * samples emits unlabeled inputs. Use "calibration" only for tuning.
 * One independent run per score input. Do not include auth data, URLs or API keys.
 */
import { crc32, deflateSync } from "node:zlib";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import type { QualityTarget, QualityVerdict, QualityView } from "../../src/services/api/ecommerce-quality";
import { qualityVerdict, qualityCheckLabels, qualityCheckRows } from "../../src/pages/ecommerce/quality-review";

type Split = "calibration" | "blind";
type Box = [number, number, number, number];
const size = 384;
// Ground truth is defined independently of the reviewer's rules. Boxes use output coordinates [x, y, width, height].
const scenarios = [
    ["background", "同商品不同背景", "pass", null],
    ["color", "同款不同颜色", "mismatch", [116, 104, 124, 25]],
    ["capacity", "同包装不同规格", "mismatch", [121, 209, 116, 28]],
    ["brand", "不同品牌", "mismatch", [124, 172, 112, 34]],
    ["model", "不同型号", "mismatch", [132, 240, 96, 28]],
    ["logo", "Logo 变形", "mismatch", [145, 129, 70, 39]],
    ["part", "缺失零件", "mismatch", [268, 122, 58, 124]],
    ["occluded", "局部遮挡", "unknown", [91, 160, 179, 110]],
    ["copy", "文字失真", "mismatch", [128, 275, 104, 32]],
    ["style", "参考风格图污染", "mismatch", [120, 130, 120, 40]],
    ["mixed", "多商品混合", "mismatch", [282, 195, 90, 148]],
    ["normal", "正常成图", "pass", null],
] as const;
type Change = (typeof scenarios)[number][0];
const faults: Record<Change, string | null> = {
    background: null,
    normal: null,
    color: "color",
    capacity: "specification",
    brand: "brand",
    model: "specification",
    logo: "logo",
    part: "parts",
    occluded: "occlusion",
    copy: "copy",
    style: "styleContamination",
    mixed: "quantity",
};

// Distinct package families never cross the calibration / blind split.
const colors = [0xac4269, 0x448069, 0xb55424, 0x3571aa, 0x64398c, 0xd39731, 0x277c94, 0xc04138, 0x475e48, 0x5d638a];
const brands = ["LARO", "ETRA", "MAEL", "VORA", "PALE", "TURE", "VELA", "ARTE", "LOMA", "LEVA"];
export const visualCases = colors
    .flatMap((color, family) => {
        const split: Split = family < 4 ? "calibration" : "blind";
        const capacity = 300 + family * 50;
        const model = "M" + (70 + family);
        const facts = {
            productName: "手提壶",
            brand: brands[family],
            expectedQuantity: 1,
            lockedDetails: "单个菱形标志、右侧提手、瓶身容量与型号",
            language: "zh-CN",
            imageType: "sku",
            modelNumber: model,
            sku: { name: model, modelNumber: model, color: "#" + color.toString(16).padStart(6, "0"), spec: capacity + "ML" },
            copy: "PURE",
        };
        return scenarios.map(([change, label, verdict, rect]) => {
            const mild = change === "occluded" && family % 2 === 0;
            const box = mild ? [301, 165, 36, 40] : rect;
            // Opaque IDs and a fixed shuffle keep the evaluation order reproducible.
            const id = "set-" + createHash("sha256").update(`ecommerce-v1/${family}/${change}`).digest("hex").slice(0, 12);
            return { id, split, family, facts, change, label, code: faults[change], expected: mild ? ("risk" as const) : verdict, box: box?.map((value) => value / size) as Box | undefined };
        });
    })
    .sort((a, b) => a.id.localeCompare(b.id));
type VisualCase = (typeof visualCases)[number];

// Small original three-column glyphs keep text legible and deterministic without a font dependency.
const glyphs: Record<string, string> = {
    A: "25755",
    E: "74747",
    L: "44447",
    M: "57755",
    O: "75557",
    P: "75744",
    R: "65755",
    T: "72222",
    U: "55557",
    V: "55552",
    X: "55255",
    "0": "75557",
    "1": "26227",
    "2": "71747",
    "3": "71717",
    "4": "55711",
    "5": "74717",
    "6": "74757",
    "7": "71111",
    "8": "75757",
    "9": "75717",
};

function png(pixels: Buffer) {
    const chunk = (type: string, data: Buffer) => {
        const bytes = Buffer.alloc(12 + data.length);
        bytes.writeUInt32BE(data.length);
        bytes.write(type, 4);
        data.copy(bytes, 8);
        bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4);
        return bytes;
    };
    const header = Buffer.alloc(13);
    header.writeUInt32BE(size, 0);
    header.writeUInt32BE(size, 4);
    header.set([8, 2], 8);
    return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header), chunk("IDAT", deflateSync(pixels, { level: 3 })), chunk("IEND", Buffer.alloc(0))]);
}

function render(family: number, change: Change | "detail" | "reference" | "original" | "sku") {
    const stride = size * 3 + 1;
    const pixels = Buffer.alloc(stride * size);
    const ink = 0x1b2331,
        paper = 0xfaf9f4;
    function rect(x: number, y: number, w: number, h: number, color: number, radius = 0) {
        const rgb = Buffer.from([color >> 16, color >> 8, color]);
        for (let i = 0; i < h; i++) {
            const edge = Math.min(i, h - i - 1);
            const pad = edge < radius ? Math.round(radius - Math.sqrt(radius ** 2 - (radius - edge) ** 2)) : 0;
            const start = (y + i) * stride + 1 + 3 * x;
            pixels.fill(rgb, start + pad * 3, start + (w - pad) * 3);
        }
    }
    function text(word: string, y: number, scale: number, x = 180) {
        const left = x - ((word.length * 4 - 1) * scale) / 2;
        for (const [i, letter] of [...word].entries()) {
            for (const [row, mask] of [...glyphs[letter]].entries()) {
                for (let col = 0; col < 3; col++) {
                    if (Number(mask) & (4 >> col)) rect(left + (4 * i + col) * scale, y + row * scale, scale, scale, ink);
                }
            }
        }
    }
    const style = change === "reference";
    const background = change === "background" || style;
    rect(0, 0, size, size, background ? 0xc6dbea : 0xecebe7);
    rect(0, 318, size, 66, background ? 0xa6bad0 : 0xdedcda);
    if (change !== "original") rect(85, 344, 209, 12, background ? 0x8fa8bd : 0xcdccc8, 6);
    const color = style ? 0x45414e : change === "color" ? colors[(family + 5) % colors.length] : colors[family];
    const w = 168 + (family % 5) * 8;
    const cap = 84 + (family % 4) * 14;
    const shoulder = family < 5 ? 18 + family * 4 : 34 + (family - 5) * 4;
    // Side view offsets the visible label panel without changing its text.
    if (change !== "part") {
        rect(211, 122, 116, 124, ink, 22);
        rect(211, 141, 96, 86, background ? 0xc6dbea : 0xecebe7, 12);
    }
    rect(180 - cap / 2, 44, cap, 72, color, 12);
    rect(174 - cap / 2, 32, cap + 12, 38, ink, 6);
    for (let x = 184 - cap / 2; x < 180 + cap / 2; x += 10) rect(x, 35, 3, 32, 0x4b596b);
    rect(180 - w / 2, 88, w, 260, color, shoulder);
    rect(190 - w / 2, 132, 6, 158, 0xffffff, 3);
    if (change === "detail") rect(245, 111, 30, 210, ink, 12);
    const center = change === "detail" ? 166 : 180;
    rect(center - 64, 130, 128, 184, paper, 10);
    if (change === "style" || style) {
        rect(120, 133, 120, 35, 0xf0a42b);
        text("XX", 140, 4);
    } else {
        for (let i = 0; i < 35; i++) {
            const d = 1 + Math.round((17 - Math.abs(17 - i)) * (change === "logo" ? 1.8 : 1));
            rect(center - d, 132 + i, 2 * d, 1, ink);
        }
    }
    text(style ? "XERA" : change === "brand" ? "MOVE" : brands[family], 174, 6, center);
    text((change === "capacity" ? 900 : 300 + 50 * family) + "ML", 212, 4, center);
    text(change === "model" ? "M00" : "M" + (70 + family), 242, 4, center);
    text(change === "copy" ? "P0RE" : "PURE", 279, 4, center);
    if (change === "occluded") {
        if (family % 2 === 0) rect(301, 165, 36, 40, 0x867b72, 4);
        else rect(91, 160, 179, 110, 0x867b72, 4);
    }
    if (change === "mixed") {
        rect(302, 196, 46, 31, ink, 4);
        rect(282, 224, 90, 119, 0x156053, 12);
        rect(290, 248, 74, 48, paper, 6);
        text("LUXE", 260, 4, 327);
    }
    // Synthetic SKU evidence is a closer view of the original label, not the generated result.
    if (change === "sku") {
        const zoom = Buffer.alloc(pixels.length);
        for (let y = 0; y < size; y++) {
            const top = (123 + Math.floor(y / 2)) * stride + 1 + 84 * 3;
            for (let x = 0; x < size; x++) {
                const from = top + Math.floor(x / 2) * 3;
                const to = y * stride + 1 + x * 3;
                zoom[to] = pixels[from];
                zoom[to + 1] = pixels[from + 1];
                zoom[to + 2] = pixels[from + 2];
            }
        }
        return png(zoom);
    }
    return png(pixels);
}

// Each family shares four immutable references across all twelve variants.
const references = new Map<string, string>();
function renderReference(family: number, view: "original" | "detail" | "reference" | "sku") {
    const key = family + "-" + view;
    if (!references.has(key)) references.set(key, render(family, view).toString("base64"));
    return references.get(key)!;
}

// No label, expected verdict, difference box, category or family identifier goes to the model.
export function visualInput(item: VisualCase) {
    const inputs = [
        { role: "result", pngBase64: render(item.family, item.change).toString("base64") },
        { role: "primary", pngBase64: renderReference(item.family, "original") },
        { role: "detail", pngBase64: renderReference(item.family, "detail") },
        { role: "sku", pngBase64: renderReference(item.family, "sku") },
        { role: "style", pngBase64: renderReference(item.family, "reference") },
    ];
    const media = inputs.map((input) => ({ ...input, sha256: hash(Buffer.from(input.pngBase64, "base64")) }));
    return { id: item.id, facts: item.facts, inputs: media, inputHash: hash(JSON.stringify([item.facts, media.map(({ role, sha256 }) => [role, sha256])])) };
}

function hash(value: string | Buffer) {
    return createHash("sha256").update(value).digest("hex");
}
const states: QualityVerdict[] = ["pass", "mismatch", "risk", "unknown"];
const ratio = (a: number, b: number) => (b ? a / b : null);
const natural = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
const hashValue = (value: unknown) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const identifier = (value: unknown) => typeof value === "string" && /^[\p{L}\d_-][\p{L}\d_.-]{0,127}$/u.test(value);
function validBox(v: unknown): v is Box {
    return Array.isArray(v) && v.length === 4 && v.every(Number.isFinite) && v[0] >= 0 && v[1] >= 0 && v[2] > 0 && v[3] > 0 && v[0] + v[2] <= 1 && v[1] + v[3] <= 1;
}
export function overlap(a: Box, b: Box) {
    if (!validBox(a) || !validBox(b)) throw new Error("差异区域应为图内归一化框");
    const edge = (i: 0 | 1) => Math.max(0, Math.min(a[i] + a[i + 2], b[i] + b[i + 2]) - Math.max(a[i], b[i]));
    const intersection = edge(0) * edge(1);
    return Math.min(1, intersection / (a[2] * a[3] + b[2] * b[3] - intersection));
}

type RegionLabel = { reviewer: string; expected: QualityVerdict; code: string | null; box?: Box };
type MediaFingerprint = { role: string; sha256: string; resourceId: string };
export type PhotoCase = {
    id: string;
    family: string;
    category: string;
    split: Split;
    language: string;
    skuId?: string;
    authorized: true;
    projectId: string;
    target: QualityTarget;
    factsHash: string;
    inputs: MediaFingerprint[];
    annotations: [RegionLabel, RegionLabel];
    adjudication?: RegionLabel;
};
type Truth = {
    id: string;
    family: string;
    category: string;
    split: Split;
    language: string;
    label: string;
    expected: QualityVerdict;
    code: string | null;
    box?: Box;
    inputHash: string;
    inputs: { role: string; sha256: string; resourceId?: string }[];
};

function validateLabel(label: RegionLabel) {
    if (!identifier(label?.reviewer) || !states.includes(label?.expected)) throw new Error("必须提供复核人编号与四态结论");
    if (label.expected === "pass") {
        if (label.code !== null || label.box != null) throw new Error("合格项不能带入差异标签");
    } else if (!Object.hasOwn(qualityCheckLabels, label.code ?? "") || ((label.expected !== "unknown" || label.box !== undefined) && !validBox(label.box))) {
        throw new Error("须标明正确的质检项和差异区域");
    }
}
function truthFromPhoto(photo: PhotoCase): Truth {
    const { id, category, family, language, split, inputs, annotations, adjudication, target, projectId, skuId, factsHash } = photo;
    if (
        photo.authorized !== true ||
        !["blind", "calibration"].includes(split) ||
        ![id, category, family, language, projectId, target?.taskId, target?.imageId, target?.roundId].every(identifier) ||
        !hashValue(factsHash) ||
        !natural(target.outputIndex) ||
        !["standard", "deep"].includes(target.mode) ||
        (target.selectionRevision !== undefined && !natural(target.selectionRevision)) ||
        (target.sourceResourceId !== undefined && !identifier(target.sourceResourceId)) ||
        (target.deliverableId !== undefined && (!identifier(target.deliverableId) || !identifier(target.sourceResourceId) || !natural(target.selectionRevision) || !target.selectionRevision)) ||
        (skuId !== undefined && !identifier(skuId))
    )
        throw new Error("需要已授权实拍商品、事实摘要和有效的项目、版本及轮次");
    if (
        !Array.isArray(inputs) ||
        inputs.length < 2 ||
        inputs[0]?.role !== "result" ||
        !inputs.some((i) => ["primary", "sku"].includes(i?.role)) ||
        inputs.some((input, index) => !identifier(input?.resourceId) || !hashValue(input?.sha256) || (index > 0 && !["primary", "detail", "style", "sku", "logo", "package", "sample", "competitor"].includes(input?.role))) ||
        new Set(inputs.map((i) => i.resourceId)).size !== inputs.length ||
        new Set(inputs.map((i) => i.sha256)).size !== inputs.length ||
        inputs.filter((i) => i.role === "sku").length !== (skuId ? 1 : 0)
    )
        throw new Error("成图须在首位，实物、SKU 专图、风格图需按任务顺序独立登记");
    if (!Array.isArray(annotations) || annotations.length !== 2) throw new Error("实拍样本需要两名独立标注员");
    annotations.forEach(validateLabel);
    const [a, b] = annotations;
    if (a.reviewer === b.reviewer) throw new Error("标注员须相互独立");
    const match = a.expected === b.expected && a.code === b.code && (a.box && b.box ? overlap(a.box, b.box) >= 0.5 : !a.box && !b.box);
    if (!match && !adjudication) throw new Error("标注冲突，待第三人仲裁");
    if (adjudication) {
        validateLabel(adjudication);
        if (annotations.some((l) => l.reviewer === adjudication.reviewer)) throw new Error("仲裁须由第三人完成");
    }
    const { expected, code, box } = adjudication || a;
    const inputHash = hash(
        JSON.stringify([
            projectId,
            target.roundId,
            target.imageId,
            target.taskId,
            target.outputIndex,
            target.deliverableId,
            target.selectionRevision,
            target.sourceResourceId,
            target.mode,
            skuId,
            language,
            factsHash,
            inputs.map((v) => [v.role, v.resourceId, v.sha256]),
        ]),
    );
    return { id, category, family, language, split, expected, code, box, inputs, inputHash, label: code ? qualityCheckLabels[code] : "正常成图" };
}

// Validate both splits before exporting the blind request. This verifies declarations and
// IDs, not authorship, the rights themselves or whether a source is really a camera capture.
export function validatePhotoManifest(samples: PhotoCase[]) {
    if (!Array.isArray(samples) || !samples.length) throw new Error("实拍清单为空");
    const owners = new Map<string, Split>(),
        ids = new Set<string>(),
        results = new Set<string>();
    const truth = samples.map((photo) => {
        const result = truthFromPhoto(photo);
        if (ids.has(photo.id) || results.has(photo.inputs[0].sha256)) throw new Error("样本编号或待检成图重复");
        ids.add(photo.id);
        results.add(photo.inputs[0].sha256);
        for (const name of ["family/" + photo.family, "project/" + photo.projectId, "task/" + photo.target.taskId, ...photo.inputs.flatMap((i) => ["sha/" + i.sha256, "resource/" + i.resourceId])]) {
            if (owners.has(name) && owners.get(name) !== photo.split) throw new Error("商品族、项目、任务或素材跨数据集复用");
            owners.set(name, photo.split);
        }
        return result;
    });
    if (new Set(truth.map((t) => t.split)).size !== 2) throw new Error("请同时提供校准集和盲测集以校验隔离");
    if (new Set(samples.map((p) => p.target.mode)).size !== 1) throw new Error("每次实验只能选择一种检查策略");
    return truth;
}

export function photoRequests(samples: PhotoCase[], split: Split) {
    const truth = validatePhotoManifest(samples);
    return samples.flatMap((sample, index) => {
        if (sample.split !== split) return [];
        const { imageId, roundId, taskId, outputIndex, deliverableId, selectionRevision, sourceResourceId, mode } = sample.target;
        return [{ id: sample.id, inputHash: truth[index].inputHash, projectId: sample.projectId, target: { imageId, roundId, taskId, outputIndex, deliverableId, selectionRevision, sourceResourceId, mode } }];
    });
}

const engineering = new Map<string, Truth>();
function syntheticTruth(item: VisualCase) {
    const saved = engineering.get(item.id);
    if (saved) return saved;
    const { inputs, inputHash } = visualInput(item);
    const record: Truth = {
        id: item.id,
        inputHash,
        category: "手提壶",
        family: String(item.family),
        language: item.facts.language,
        split: item.split,
        label: item.label,
        expected: item.expected,
        box: item.box,
        code: item.code,
        inputs: inputs.map(({ role, sha256 }) => ({ role, sha256 })),
    };
    engineering.set(item.id, record);
    return record;
}

/** Use ledger net settlement, never the quote. elapsedMs includes queueing and transport.
 * view.elapsedMs is backend execution time alone.
 */
export type VisualObservation = {
    id: string;
    inputHash: string;
    view: QualityView;
    elapsedMs: number;
    cacheHit: boolean;
    media: MediaFingerprint[];
    ledger?: { taskId: string; reviewId: string; calls: number; status: "settled" | "refunded" | "unresolved" | "free"; orderId?: string; actualMicrocredits: number | null; inputTokens?: number; outputTokens?: number };
};
type CostRow = { elapsedMs: number; executionMs?: number; calls: number; cost: number | null; cacheHit: boolean; inputTokens?: number; outputTokens?: number };

function reconcile(row: VisualObservation, item: Truth): CostRow {
    const { view, ledger, cacheHit, elapsedMs, media } = row;
    if (!natural(elapsedMs) || typeof cacheHit !== "boolean") throw new Error("请核对耗时和缓存状态");
    if (!["failed", "cancelled", "unavailable", "succeeded"].includes(view?.status)) throw new Error("只接收终态回执");
    if (
        row.inputHash !== item.inputHash ||
        !identifier(view.reviewId) ||
        !Array.isArray(media) ||
        media.length !== item.inputs.length ||
        !Array.isArray(view.inputs) ||
        view.inputs.length !== media.length ||
        new Set(media.map((v) => v.resourceId)).size !== media.length ||
        item.inputs.some((expected, i) => {
            const actual = media[i],
                ready = view.inputs?.[i];
            return (
                !identifier(actual?.resourceId) ||
                (expected.resourceId && expected.resourceId !== actual.resourceId) ||
                actual.role !== expected.role ||
                actual.sha256 !== expected.sha256 ||
                ready?.resourceId !== actual.resourceId ||
                ready?.role !== actual.role
            );
        })
    )
        throw new Error("样本、图序、资源摘要或检查回执不匹配");
    if (view.status === "unavailable") {
        if (ledger || cacheHit || view.taskId || (view.actualMicrocredits != null && view.actualMicrocredits !== 0)) throw new Error("能力不足不应关联扣费任务");
        return { elapsedMs, calls: 0, cost: 0, cacheHit };
    }
    if (
        !ledger ||
        !identifier(view.taskId) ||
        ledger.taskId !== view.taskId ||
        ledger.reviewId !== view.reviewId ||
        !natural(ledger.calls) ||
        !["settled", "refunded", "unresolved", "free"].includes(ledger.status) ||
        (ledger.status !== "free" && !identifier(ledger.orderId)) ||
        ![ledger.inputTokens, ledger.outputTokens, view.elapsedMs].every((n) => n === undefined || natural(n))
    )
        throw new Error("任务、检查或账务回执不一致");
    if (
        ledger.status === "unresolved"
            ? ledger.actualMicrocredits !== null || view.actualMicrocredits != null
            : !natural(ledger.actualMicrocredits) || view.actualMicrocredits !== ledger.actualMicrocredits || (["free", "refunded"].includes(ledger.status) && ledger.actualMicrocredits !== 0)
    )
        throw new Error("实扣金额或结算状态不一致");
    if (!cacheHit && view.status === "succeeded" && !ledger.calls) throw new Error("首次检查成功必须具备上游调用记录");
    if (cacheHit && view.status !== "succeeded") throw new Error("缓存须关联已完成的检查");
    return {
        elapsedMs,
        cacheHit,
        executionMs: cacheHit ? undefined : view.elapsedMs,
        calls: cacheHit ? 0 : ledger.calls,
        cost: cacheHit ? 0 : ledger.actualMicrocredits,
        inputTokens: cacheHit ? 0 : ledger.inputTokens,
        outputTokens: cacheHit ? 0 : ledger.outputTokens,
    };
}

function summarize(rows: CostRow[]) {
    const sum = (values: (number | null | undefined)[]) => {
        if (!values.length || values.some((v) => v == null)) return null;
        const total = values.reduce<number>((n, v) => n + v!, 0);
        if (!natural(total)) throw new Error("金额或计数超出安全范围");
        return total;
    };
    const time = (values: number[]) => {
        const sorted = values.sort((a, b) => a - b);
        const percentile = (p: number) => sorted[Math.ceil(sorted.length * p) - 1] ?? null;
        return { count: values.length, mean: ratio(sum(values) ?? 0, values.length), p50: percentile(0.5), p95: percentile(0.95) };
    };
    const cost = sum(rows.map((r) => r.cost));
    return {
        images: rows.length,
        calls: sum(rows.map((r) => r.calls)) ?? 0,
        totalMicrocredits: cost,
        perImageMicrocredits: cost === null ? null : ratio(cost, rows.length),
        inputTokens: sum(rows.map((r) => r.inputTokens)),
        outputTokens: sum(rows.map((r) => r.outputTokens)),
        elapsedMs: time(rows.map((r) => r.elapsedMs)),
        executionMs: time(rows.flatMap((r) => (r.executionMs === undefined ? [] : [r.executionMs]))),
    };
}

function counts() {
    return { pass: 0, risk: 0, mismatch: 0, unknown: 0 };
}
function bucket() {
    return { expected: 0, scored: 0, correct: 0, located: 0, missed: 0, ...counts() };
}
const minIoU = 0.5;
export function scoreVisualRun(split: Split, rows: VisualObservation[], photos?: PhotoCase[]) {
    const dataset = photos ? validatePhotoManifest(photos) : visualCases.filter((c) => c.split === split).map(syntheticTruth);
    const items = dataset.filter((item) => item.split === split);
    const cases = new Map(items.map((item) => [item.id, item]));
    const seen = new Set<string>(),
        reviews = new Set<string>(),
        tasks = new Set<string>(),
        orders = new Set<string>();
    const matrix = { pass: counts(), risk: counts(), mismatch: counts(), unknown: counts() };
    const support = counts();
    const groups = new Map<string, ReturnType<typeof bucket>>();
    function strata(item: Truth) {
        return ["场景/" + item.label, "品类/" + item.category, "商品族/" + item.family, "语言/" + item.language, "检查项/" + (item.code ?? "正常")].map((key) => {
            if (!groups.has(key)) groups.set(key, bucket());
            return groups.get(key)!;
        });
    }
    for (const item of items) {
        support[item.expected]++;
        strata(item).forEach((group) => group.expected++);
    }
    const costs: CostRow[] = [];
    let correct = 0,
        scored = 0,
        unknown = 0,
        failed = 0,
        cancelled = 0,
        unavailable = 0,
        invalid = 0,
        cached = 0,
        localized = 0,
        withBox = 0,
        codeCorrect = 0,
        verdictCorrect = 0;
    const details: { id: string; result: string; codeCorrect?: boolean; iou?: number; correct?: boolean }[] = [];
    const methods = new Set<string>();
    for (const row of rows) {
        const item = cases.get(row?.id);
        if (!item || seen.has(row.id)) throw new Error("样本编号重复、未知或跨数据集");
        seen.add(row.id);
        const { view, ledger } = row;
        const cost = reconcile(row, item);
        if (reviews.has(view.reviewId!) || (view.taskId && tasks.has(view.taskId)) || (ledger?.orderId && orders.has(ledger.orderId))) throw new Error("重复使用了检查、任务或账单回执");
        reviews.add(view.reviewId!);
        if (view.taskId) tasks.add(view.taskId);
        if (ledger?.orderId) orders.add(ledger.orderId);
        costs.push(cost);
        if (view.status !== "succeeded" || row.cacheHit) {
            if (row.cacheHit) cached++;
            else if (view.status === "unavailable") unavailable++;
            else if (view.status === "cancelled") cancelled++;
            else failed++;
            details.push({ id: item.id, result: row.cacheHit ? "cached" : view.status });
            continue;
        }
        if (!view.model?.trim()) throw new Error("缺少模型记录");
        methods.add(view.model);
        if (methods.size > 1) throw new Error("一次盲测不能混入不同模型");
        const report = view.report;
        if (
            !report ||
            typeof report.summary !== "string" ||
            !report.summary.trim() ||
            !states.includes(report.verdict) ||
            !Array.isArray(report.checks) ||
            report.checks.length !== Object.keys(qualityCheckLabels).length ||
            new Set(report.checks.map((c) => c?.code)).size !== report.checks.length ||
            report.checks.some(
                (c) =>
                    !Object.hasOwn(qualityCheckLabels, c?.code) ||
                    !states.includes(c.verdict) ||
                    !Array.isArray(c.evidence) ||
                    !c.evidence.every((e) => Number.isInteger(e?.input) && e.input > 0 && e.input <= item.inputs.length && (!e.box || validBox(e.box))) ||
                    typeof c.description !== "string" ||
                    !c.description.trim(),
            )
        ) {
            invalid++;
            details.push({ id: item.id, result: "invalid" });
            continue;
        }
        const result = qualityVerdict(view)!;
        const check = item.code ? qualityCheckRows(view).find((c) => c.code === item.code) : undefined;
        const matched = result === item.expected;
        const codeMatch = matched && (!item.code || check?.verdict === item.expected);
        // Score the best matching result box only. A reference box is never a result location.
        const iou = item.box ? Math.max(0, ...(check?.evidence ?? []).filter((e) => e.input === 1 && e.box).map((e) => overlap(item.box!, e.box as Box))) : undefined;
        const located = codeMatch && iou !== undefined && iou >= minIoU;
        const hit = codeMatch && (iou === undefined || located);
        scored++;
        matrix[item.expected][result]++;
        if (matched) verdictCorrect++;
        if (codeMatch) codeCorrect++;
        if (hit) correct++;
        if (iou !== undefined) withBox++;
        if (located) localized++;
        if (result === "unknown") unknown++;
        for (const group of strata(item)) {
            group.scored++;
            group[result]++;
            if (hit) group.correct++;
            if (located) group.located++;
            if (result === "pass" && item.expected !== "pass") group.missed++;
        }
        details.push({ id: item.id, result, codeCorrect: codeMatch, iou, correct: hit });
    }
    const fp = matrix.pass.risk + matrix.pass.mismatch,
        fn = matrix.risk.pass + matrix.mismatch.pass;
    const safe = matrix.pass.pass + fp;
    const unsafe = fn + matrix.risk.risk + matrix.risk.mismatch + matrix.mismatch.risk + matrix.mismatch.mismatch;
    const families = new Set(items.map((i) => i.family)).size;
    const allCovered = scored === items.length;
    const allUnknown = scored > 0 && unknown === scored;
    const byScenario = Object.fromEntries([...groups].filter(([k]) => k.startsWith("场景/")).map(([k, v]) => [k.slice(3), v]));
    const perState = states.map((state) => {
        const predicted = states.reduce((sum, actual) => sum + matrix[actual][state], 0);
        const hits = matrix[state][state];
        // Count unresolved samples as missed truth labels for end-to-end recall.
        return { state, expected: support[state], predicted, hits, precision: ratio(hits, predicted), recall: ratio(hits, support[state]), f1: ratio(2 * hits, support[state] + predicted) };
    });
    const macroF1 = allCovered && !allUnknown && perState.every((v) => v.expected > 0) ? perState.reduce((sum, row) => sum + row.f1!, 0) / perState.length : null;
    const missing = items.filter((item) => !seen.has(item.id)).map((v) => v.id);
    return {
        split,
        source: photos ? "declared_photos" : "synthetic_regression",
        families,
        model: [...methods][0] ?? null,
        expected: items.length,
        support,
        missing: missing.length,
        missingIds: missing,
        failed,
        cancelled,
        unavailable,
        invalid,
        cacheHits: cached,
        scored,
        correct,
        allCovered,
        allUnknown,
        // No headline accuracy for partial, wholly inconclusive or cached runs.
        accuracy: allCovered && !allUnknown ? ratio(correct, scored) : null,
        coverage: ratio(scored, items.length),
        verdictAccuracy: ratio(verdictCorrect, scored),
        codeAccuracy: ratio(codeCorrect, scored),
        endToEndAccuracy: ratio(correct, items.length),
        macroF1,
        balancedVerdictRecall: perState.every((r) => r.recall !== null) ? perState.reduce((sum, r) => sum + r.recall!, 0) / states.length : null,
        localization: { threshold: minIoU, eligible: withBox, hits: localized, rate: ratio(localized, withBox) },
        falsePositiveRate: ratio(fp, safe),
        falseNegativeRate: ratio(fn, unsafe),
        actionable: { negative: safe, positive: unsafe, falsePositive: fp, falseNegative: fn },
        unsafeUnknownPasses: matrix.unknown.pass,
        unsafeUnknownPassRate: ratio(
            matrix.unknown.pass,
            states.reduce((n, label) => n + matrix.unknown[label], 0),
        ),
        unknownRate: ratio(unknown, scored),
        unresolvedRate: ratio(items.length - scored + unknown, items.length),
        perState,
        matrix,
        byScenario,
        strata: Object.fromEntries(groups),
        details,
        observed: summarize(costs),
        cold: summarize(costs.filter((r) => !r.cacheHit)),
        cached: summarize(costs.filter((r) => r.cacheHit)),
    };
}

/** Planning only. Standard patch-based example and explicit text budget, not provider usage.
 * https://developers.openai.com/api/docs/guides/images-vision
 * https://developers.openai.com/api/docs/models/gpt-5.4-mini
 * Exact binomial zero-error upper bound, simultaneous one-sided tests by Bonferroni.
 */
export function estimateVisualRun(cases = 72, images = 5, side = 384, output = 2000, inUSD = 0.75, outUSD = 4.5, text = 1800, limit = 0.05, metrics = 2) {
    if (![cases, images, side, output, text, metrics].every((x) => natural(x) && x > 0) || side > 1600 || images < 2 || ![inUSD, outUSD].every((n) => Number.isFinite(n) && n >= 0) || !(limit > 0 && limit < 1))
        throw new Error("请输入有效的样本量、正方形图尺寸（≤1600）、计价参数与误差上限");
    const imageTokens = Math.ceil(Math.ceil(side / 32) ** 2 * 1.2);
    const inputTokens = cases * (text + images * imageTokens);
    const outputTokens = output * cases;
    const perGroup = Math.ceil(Math.log(0.05 / metrics) / Math.log1p(-limit));
    const usd = (tokens: number) => (inputTokens * inUSD + tokens * outUSD) / 1_000_000;
    if (![inputTokens, outputTokens, perGroup * metrics].every(natural) || !Number.isFinite(usd(outputTokens))) throw new Error("预算或样本量超出计算范围");
    return {
        example: "GPT-5.4 mini, USD, uncached, one call per case, no retries",
        cases,
        images,
        side,
        imageTokens,
        text,
        output,
        inUSD,
        outUSD,
        inputTokens,
        outputTokens,
        estimatedUSD: usd(outputTokens),
        standard4096USD: usd(4096 * cases),
        deep6144USD: usd(6144 * cases),
        zeroErrors: { confidence: 0.95, limit, metrics, perGroup, total: perGroup * metrics, assumption: "独立、有效、可判定、零差错，分母互斥，未计校准集和重复商品" },
    };
}

const spec = {
    manifest: "JSON 数组，同时列出 calibration 与 blind。仅使用已获授权、脱敏、实际登记的商品与作品。家族按同源实物划分。同款 SKU 全部同组。双盲标注应在查看模型回执前冻结，分歧需第三人仲裁，每案指定一个主要差异。",
    fields: [
        "id(匿名)",
        "family",
        "category",
        "split",
        "language",
        "skuId?",
        "authorized:true",
        "projectId",
        "target:{roundId,imageId,taskId,outputIndex,deliverableId?,selectionRevision?,sourceResourceId?,mode}，排版成品必须提供底图资源与采用修订号",
        "factsHash(商品事实快照 SHA256)",
        "inputs:[{role,resourceId,sha256}]",
        "annotations:[{reviewer,expected,code,box?},{...}]",
        "adjudication?",
    ],
    geometry: "code 是生产质检项编码，正常时为 null。box 为成图归一化 [x,y,w,h]，risk/mismatch 必填；只有 unknown 可缺定位。实拍清单不得随任务发送。供应商仅看到生产流程实际输入。",
    receipt:
        "每行 {id,inputHash,view,media,elapsedMs,cacheHit,ledger}。view 为服务器终态 QualityView，media 是上传/发送凭证 [{role,resourceId,sha256}]。ledger 来自独立账单导出 {reviewId,taskId,calls,status:settled|refunded|free|unresolved,orderId?,actualMicrocredits,inputTokens?,outputTokens?}。能力不足不带账单，未决金额填 null。elapsedMs 为端到端毫秒。",
    limits: "离线检查仅校验给定凭据的一致性，不验证来源真实性。合成图与受控模型仅具回归意义。报告总评、错因、定位分别计算，合成组相互关联，不应用于独立样本置信区间。",
    estimate: "estimate [样本数=72] [每例图片数=5] [正方形图边长=384] [输出=2000] [每百万输入美元=0.75] [每百万输出美元=4.5] [文字输入=1800] [目标错误率=0.05] [同时验证指标数=2]",
};

if (import.meta.main) {
    const [action, split, file, ...rest] = process.argv.slice(2);
    const readJSON = (path: string) => JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
    if (action === "spec") console.log(JSON.stringify(spec, null, 2));
    else if (action === "estimate") console.log(JSON.stringify(estimateVisualRun(...process.argv.slice(3).map(Number)), null, 2));
    else if (action === "validate" && split) {
        const checked = validatePhotoManifest(readJSON(split));
        console.log(JSON.stringify({ total: checked.length, blind: checked.filter((c) => c.split === "blind").length, families: new Set(checked.map((c) => c.family)).size }));
    } else {
        if (rest.length || (split !== "blind" && split !== "calibration")) throw new Error("请指定 samples|score calibration|blind [photos.json]，或 spec");
        const photos: PhotoCase[] | undefined = file ? readJSON(file) : undefined;
        if (file && !Array.isArray(photos)) throw new Error("实拍清单必须为数组");
        if (action === "samples") {
            if (photos) for (const sample of photoRequests(photos, split)) console.log(JSON.stringify(sample));
            else for (const item of visualCases) if (item.split === split) console.log(JSON.stringify(visualInput(item)));
        } else if (action === "score") {
            const rows = readFileSync(0, "utf8")
                .replace(/^\uFEFF/, "")
                .split(/\r?\n/)
                .filter((line) => line.trim())
                .map((line) => JSON.parse(line));
            if (!rows.length) throw new Error("未提供视觉检查回执");
            console.log(JSON.stringify(scoreVisualRun(split, rows, photos), null, 2));
        } else throw new Error("请选择 samples 或 score");
    }
}
