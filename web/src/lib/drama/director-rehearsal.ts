import type { DramaSegment, DramaShot, DramaStoryboardSettings } from "@/services/api/drama";
import type { PrevisScene } from "@/types/previs";
import { averageShotSeconds, dialogueRule, normalizeStoryboard } from "./storyboard";

/*!
 * 台词分词与轴线距离算法改编自 Toonflow packages/nodes/trumanMap/src/shotCoverage.ts。
 * 修改包括使用本剧语速、逐镜停顿和预演静态机位校验。
 * MIT License
 * Copyright (c) 2026 HBAI-Ltd
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
function lineTiming(text: string, rule: ReturnType<typeof dialogueRule>) {
    const line = text.trim();
    const words = line.match(/[a-zA-Z]+|[\p{L}\p{N}]/gu)?.length || 0;
    if (!words) return { ms: 0, words, split: "" };
    let pause = rule.linePauseMs;
    let cut = 0;
    for (const match of line.matchAll(/[，、,；;。！？.!?…—]+[”’」』"]?/gu)) {
        const end = match.index + match[0].length;
        if (end === line.length) break;
        pause += /[。！？.!?…—]/.test(match[0]) ? rule.linePauseMs : Math.round(rule.linePauseMs / 2);
        if (end >= line.length * 0.3 && end <= line.length * 0.75 && Math.abs(end - line.length * 0.55) < Math.abs(cut - line.length * 0.55)) cut = end;
    }
    return { ms: Math.round((words * 1000) / rule.speechRate) + pause, words, split: cut ? line.slice(Math.max(0, cut - 10), cut) : "" };
}

// 只计算两位静止演员和静态机位的平面轴线。草图、群戏、动线、补拍和近轴机位需人工核对。
export function staticCameraSides(scene: PrevisScene) {
    const sides = new Map<string, number>();
    const actors = scene.objects.filter((o) => o.visible && (o.kind === "actor" || o.primitive === "character" || o.characterBinding));
    if (actors.length !== 2 || actors.some((o) => o.motionPath || o.keyframes.length || o.travels?.length || o.activeMotionClipId)) return sides;
    const [a, b] = actors.map((o) => o.transform.position);
    const dx = b[0] - a[0],
        dz = b[2] - a[2],
        length = Math.hypot(dx, dz);
    if (!Number.isFinite(length) || length < 0.2) return sides;
    const inputs = new Set(scene.dramaSource?.shots.map((s) => s.id));
    const cameras = new Map(scene.cameras.map((c) => [c.id, c]));
    for (const shot of scene.shots) {
        if (!shot.sourceDramaShotId || !inputs.has(shot.id) || shot.cameraMove !== "static") continue;
        const camera = cameras.get(shot.cameraId);
        if (!camera || camera.motionPath || camera.moves?.length || camera.keyframes.length) continue;
        const p = camera.transform.position;
        const distance = (dx * (p[2] - a[2]) - dz * (p[0] - a[0])) / length;
        if (Number.isFinite(distance) && Math.abs(distance) >= 0.3) sides.set(shot.sourceDramaShotId, Math.sign(distance));
    }
    return sides;
}

function sameScene(a: DramaShot, b: DramaShot) {
    if (a.episodeId !== b.episodeId || b.position !== a.position + 1 || (b.transition && b.transition !== "cut")) return false;
    if (/回忆|闪回|次日|翌日|转场|时间跳跃|[天年日时]后/.test(b.scene + b.action)) return false;
    if (a.sceneCastId && b.sceneCastId) return a.sceneCastId === b.sceneCastId;
    return Boolean(a.scene.trim() && a.scene.trim() === b.scene.trim());
}

function lookDirection(shot: DramaShot) {
    const direction = shot.action.match(/(?:望向|看向|望着|看着|目光投向|目光朝|视线朝)(?:画面|银幕|镜头)(左|右)/);
    return direction?.[1];
}

const staticMove = /固定|静止|静态|锁定|^static$/i;
const reverseMotion = (a: string, b: string) => (/推近|推进|前推/.test(a) && /拉远|后拉/.test(b)) || (/拉远|后拉/.test(a) && /推近|推进|前推/.test(b));

export function buildRehearsal(shots: DramaShot[], segments: DramaSegment[], storyboard: DramaStoryboardSettings, cameraSides: ReadonlyMap<string, number> = new Map()) {
    const settings = normalizeStoryboard(storyboard);
    const rule = dialogueRule(settings);
    const targetMs = averageShotSeconds(settings) * 1000;
    const byIndex = new Map(segments.map((segment) => [segment.index, segment]));
    const sizes = new Map<string, number>();
    let durationMs = 0,
        sizeRun = 0,
        moveRun = 0,
        axisPairs = 0;
    let previous: DramaShot | undefined;
    const cues = [...shots]
        .sort((a, b) => a.position - b.position)
        .map((shot) => {
            const segment = byIndex.get(shot.segmentIndex);
            const start = durationMs;
            const estimated = !(Number.isFinite(shot.durationMs) && shot.durationMs > 0);
            durationMs += estimated ? targetMs : shot.durationMs;
            const length = durationMs - start;
            const timing = lineTiming(shot.dialogue, rule);
            const notes: string[] = [];
            const prior: DramaShot | undefined = previous && sameScene(previous, shot) ? previous : undefined;
            if (estimated) notes.push("缺少有效时长，预演暂用本剧平均镜长。");
            if (length < targetMs * 0.4) notes.push("切换较快，核对观众能否看清动作落点。");
            if (length > targetMs * 2 && !shot.dialogue && staticMove.test(shot.camera)) notes.push("静态无词镜头较长，核对停顿和情绪留白。");
            if (timing.ms > length) notes.push("按当前语速，台词和气口超出镜长 " + ((timing.ms - length) / 1000).toFixed(1) + " 秒。请延长镜头或让对白跨镜。");
            if (timing.words > rule.lineMaxRunes || timing.ms > targetMs * 1.6) notes.push(timing.split ? "可在「" + timing.split + "」后切到听者反应，再回到说话人。" : "长句可配听者反应镜，保留说话人的声音。");
            if (shot.shotSize) sizes.set(shot.shotSize, (sizes.get(shot.shotSize) ?? 0) + 1);
            sizeRun = shot.shotSize && prior?.shotSize === shot.shotSize ? sizeRun + 1 : 1;
            moveRun = shot.camera && prior?.camera === shot.camera ? moveRun + 1 : 1;
            if (sizeRun === 3) notes.push("同场连续三镜为" + shot.shotSize + "，可插入环境或细节镜。");
            if (moveRun === 3 && !staticMove.test(shot.camera)) notes.push("连续三镜使用相同运镜，可用固定镜稳定视线。");
            if (prior) {
                if (reverseMotion(prior.camera, shot.camera)) notes.push("推拉方向反转，核对上镜停稳位置和本镜起幅。");
                const gaze = lookDirection(shot);
                if (gaze && gaze === lookDirection(prior) && prior.speaker && shot.speaker && prior.speaker !== shot.speaker && prior.dialogue && shot.dialogue) notes.push("两位说话人都看向画面" + gaze + "侧。如在对视，请核对正反打的视线。");
                if (prior.speaker && prior.speaker === shot.speaker && /哭|泪|哽咽/.test(prior.action) && /大笑|欢笑|狂笑/.test(shot.action)) notes.push("同一说话人从哭泣转为大笑，核对表演转折和呼吸。");
                if (/伸手|抬手|举起|起身|转身|推门|迈步/.test(prior.action) && !shot.action.trim()) notes.push("上镜动作尚需核对，本镜缺少动作说明，请确认动作落点。");
                if (segment && prior.segmentIndex === segment.index) {
                    const a = cameraSides.get(prior.id),
                        b = cameraSides.get(shot.id);
                    if (a && b) {
                        axisPairs++;
                        if (a !== b) notes.push("两机位位于双人轴线两侧，请在 3D 预演中确认越轴意图或增加过渡镜。");
                    }
                }
            }
            previous = shot;
            const firstFrame = segment?.request.firstFrameResourceId;
            const sent = segment?.request.references.filter((r) => r.sent && r.resourceId) ?? [];
            const frame = firstFrame || sent.find((r) => r.kind === "scene")?.resourceId || sent[0]?.resourceId;
            const previousSegment = prior && prior.segmentIndex !== shot.segmentIndex ? byIndex.get(prior.segmentIndex) : undefined;
            const tail = previousSegment?.videoStatus === "ready" ? previousSegment.tailFrameResourceId : undefined;
            return { shot, segment, start, end: durationMs, estimated, lineMs: timing.ms, notes, frame, prior, tail, usedTail: !!tail && (firstFrame === tail || sent.some((r) => r.resourceId === tail)) };
        });
    return { cues, durationMs, targetMs, rule, sizes, axisPairs };
}

export type RehearsalCue = ReturnType<typeof buildRehearsal>["cues"][number];

export function cueAt(cues: RehearsalCue[], ms: number) {
    let low = 0,
        high = cues.length - 1;
    while (low < high) {
        const mid = Math.floor((low + high) / 2);
        if (ms < cues[mid].end) high = mid;
        else low = mid + 1;
    }
    return low;
}
