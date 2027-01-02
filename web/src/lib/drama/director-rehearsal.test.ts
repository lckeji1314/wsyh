import assert from "node:assert/strict";
import { test } from "node:test";
import type { DramaShot, DramaSegment } from "@/services/api/drama";
import type { PrevisScene } from "@/types/previs";
import { buildRehearsal, cueAt, staticCameraSides } from "./director-rehearsal";
import { DEFAULT_STORYBOARD } from "./storyboard";

function shot(position: number, changes: Partial<DramaShot> = {}): DramaShot {
    return {
        id: "shot" + position,
        updatedAt: "2026-01-01T00:00:00Z",
        projectId: "p",
        episodeId: "e",
        position,
        segmentIndex: 0,
        segmentTitle: "见面",
        scene: "书房",
        castIdsJson: "[]",
        lookCastIdsJson: "[]",
        propIdsJson: "[]",
        speaker: "",
        dialogue: "",
        action: "",
        shotSize: "近景",
        camera: "固定",
        transition: "cut",
        durationMs: 2000,
        imagePrompt: "",
        videoPrompt: "",
        sourceQuote: "",
        ...changes,
    };
}

test("rehearsal follows stable shot IDs, exact cut boundaries and actual dialogue settings", () => {
    const slow = { ...DEFAULT_STORYBOARD, dialogue: "custom" as const, speechRate: 2, linePauseMs: 500 };
    const shots = [shot(2, { durationMs: 0 }), shot(0, { dialogue: "你在哪儿" }), shot(1)];
    const { cues, durationMs, targetMs } = buildRehearsal(shots, [], slow);
    assert.deepEqual(
        cues.map((c) => c.shot.id),
        ["shot0", "shot1", "shot2"],
    );
    assert.equal(cues[0].lineMs, 2500);
    assert.ok(cues[0].notes.some((message) => message.includes("超出")));
    assert.equal(cues[1].lineMs, 0);
    assert.ok(cues[2].estimated);
    assert.ok(cues[2].notes.some((message) => message.includes("连续三镜")));
    assert.equal(durationMs, 4000 + targetMs);
    assert.equal(cueAt(cues, 1999), 0);
    assert.equal(cueAt(cues, 2000), 1);
    assert.equal(cueAt(cues, durationMs), 2);
    assert.equal(shots[0].position, 2);
});

test("rehearsal resets scene suggestions on a flashback and shows reaction cuts for long lines", () => {
    const scenes = [
        shot(0, { speaker: "阿意", dialogue: "你来了", action: "望向画面右侧", camera: "前推" }),
        shot(1, { speaker: "小东", dialogue: "我已经等了很久，可惜你还是没有告诉我真相。", action: "望向画面右侧", camera: "拉远" }),
        shot(2, { scene: "书房", action: "闪回到去年" }),
    ];
    const { cues } = buildRehearsal(scenes, [], DEFAULT_STORYBOARD);
    assert.ok(cues[1].notes.some((n) => n.includes("视线")));
    assert.ok(cues[1].notes.some((n) => n.includes("反应")));
    assert.ok(cues[1].notes.some((n) => n.includes("推拉")));
    assert.equal(cues[2].prior, undefined);
    assert.ok(!cues[2].notes.some((n) => n.includes("连续三镜")));
});

test("only submitted references and ready previous tails count as inter-shot guidance", () => {
    const shots = [shot(0), shot(1, { segmentIndex: 1 })];
    const segments = [
        { index: 0, videoStatus: "ready", tailFrameResourceId: "tail", request: { references: [] } },
        {
            index: 1,
            request: {
                references: [
                    { resourceId: "tail", kind: "image", sent: false },
                    { resourceId: "scene", kind: "scene", sent: true },
                ],
            },
        },
    ] as unknown as DramaSegment[];
    const cue = () => buildRehearsal(shots, segments, DEFAULT_STORYBOARD).cues[1];
    assert.equal(cue().frame, "scene");
    assert.equal(cue().tail, "tail");
    assert.equal(cue().usedTail, false);
    segments[1].request.firstFrameResourceId = "tail";
    assert.equal(cue().usedTail, true);
    segments[0].videoStatus = "stale";
    assert.equal(cue().tail, undefined);
    shots[1].transition = "fadeblack";
    assert.equal(cue().prior, undefined);
});

test("axis needs synchronized, adjacent, same-scene static two-person camera geometry", () => {
    const scene = {
        objects: [0, 2].map((x) => ({ kind: "actor", visible: true, transform: { position: [x, 0, 0] }, keyframes: [] })),
        cameras: [1, -1].map((z, i) => ({ id: "cam" + i, transform: { position: [1, 1, z] }, keyframes: [] })),
        shots: [0, 1].map((i) => ({ id: "prev" + i, sourceDramaShotId: "shot" + i, cameraMove: "static", cameraId: "cam" + i })),
        dramaSource: { shots: [0, 1].map((i) => ({ id: "prev" + i })) },
    } as unknown as PrevisScene;
    const shots = [shot(0), shot(1)];
    const segments = [{ index: 0, request: { references: [] } }] as unknown as DramaSegment[];
    const plan = () => buildRehearsal(shots, segments, DEFAULT_STORYBOARD, staticCameraSides(scene));
    assert.equal(plan().axisPairs, 1);
    assert.ok(plan().cues[1].notes.some((n) => n.includes("越轴")));
    scene.cameras[1].transform.position[2] = -0.05;
    assert.equal(plan().axisPairs, 0);
    scene.cameras[1].transform.position[2] = -1;
    shots[1].segmentIndex = 1;
    assert.equal(plan().axisPairs, 0);
    shots[1].segmentIndex = 0;
    scene.objects.push(scene.objects[0]);
    assert.equal(plan().axisPairs, 0);
    scene.objects.pop();
    scene.shots[1].cameraMove = "pan_left";
    assert.equal(plan().axisPairs, 0);
});
