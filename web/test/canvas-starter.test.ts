import { describe, expect, test } from "bun:test";

import { resolveCanvasEmptyStateKind } from "../src/lib/canvas/canvas-starter";
import { CANVAS_ONBOARDING_STEPS, canvasOnboardingStepDone, initialCanvasOnboardingProgress, parseCanvasOnboardingProgress } from "../src/lib/canvas/canvas-onboarding";
import { joinOnboardingRects, mergeOnboardingHoles, positionOnboardingCard } from "../src/lib/canvas/canvas-onboarding-layout";
import { CanvasNodeType, type CanvasNodeData } from "../src/types/canvas";

describe("canvas starter", () => {
    test("offers the guided entry for a new short-drama canvas", () => {
        expect(resolveCanvasEmptyStateKind({ nodeCount: 0, shortDramaEnabled: true, isProjectLinked: false })).toBe("guided");
    });

    test("persists the freeform choice while the canvas remains empty", () => {
        expect(resolveCanvasEmptyStateKind({ nodeCount: 0, shortDramaEnabled: true, isProjectLinked: false, starterMode: "freeform" })).toBe("freeform");
    });

    test("keeps linked projects on their project-specific empty state", () => {
        expect(resolveCanvasEmptyStateKind({ nodeCount: 0, shortDramaEnabled: true, isProjectLinked: true, starterMode: "freeform" })).toBe("linked");
    });

    test("hides every starter after the first node is created", () => {
        expect(resolveCanvasEmptyStateKind({ nodeCount: 1, shortDramaEnabled: true, isProjectLinked: false, starterMode: "freeform" })).toBe("none");
    });
});

describe("interactive canvas onboarding", () => {
    test("keeps twelve distinct steps and resets old progress without changing the practice canvas", () => {
        expect(CANVAS_ONBOARDING_STEPS).toHaveLength(12);
        expect(new Set(CANVAS_ONBOARDING_STEPS.map((step) => step.id)).size).toBe(12);
        expect(parseCanvasOnboardingProgress(JSON.stringify({ version: 1, canvasId: "practice", stepId: "view", status: "active" }), "practice")).toEqual(initialCanvasOnboardingProgress("practice"));
        const current = { ...initialCanvasOnboardingProgress("practice"), stepId: "model" as const };
        expect(parseCanvasOnboardingProgress(JSON.stringify(current), "practice")).toEqual(current);
        expect(parseCanvasOnboardingProgress(JSON.stringify(current), "another").canvasId).toBe("another");
    });

    test("checks real edits and directed text-to-image connections without requiring generation", () => {
        const observed = { panned: false, zoomed: false, nodeMoved: false, modelChanged: false, assistantOpen: false };
        const nodes: CanvasNodeData[] = [
            { id: "text", type: CanvasNodeType.Text, title: "想法", position: { x: 0, y: 0 }, width: 200, height: 100, metadata: { content: "一只猫坐在窗边" } },
            { id: "image", type: CanvasNodeType.Image, title: "图片", position: { x: 300, y: 0 }, width: 200, height: 100, metadata: { prompt: "柔和晨光" } },
        ];
        expect(canvasOnboardingStepDone("pan", nodes, [], observed)).toBe(false);
        expect(canvasOnboardingStepDone("pan", nodes, [], { ...observed, panned: true })).toBe(true);
        expect(canvasOnboardingStepDone("zoom", nodes, [], { ...observed, panned: true })).toBe(false);
        expect(canvasOnboardingStepDone("write", nodes, [], observed)).toBe(true);
        expect(canvasOnboardingStepDone("connect", nodes, [{ id: "reverse", fromNodeId: "image", toNodeId: "text" }], observed)).toBe(false);
        expect(canvasOnboardingStepDone("connect", nodes, [{ id: "reference", fromNodeId: "text", toNodeId: "image" }], observed)).toBe(true);
        expect(canvasOnboardingStepDone("prompt", nodes, [], observed)).toBe(true);
        expect(canvasOnboardingStepDone("cost", nodes, [], observed)).toBe(true);
        expect(nodes[1].metadata?.status).toBeUndefined();
    });

    test("joins overlapping menu holes so their intersection cannot block a submenu", () => {
        const holes = mergeOnboardingHoles(
            [
                { left: 10, top: 20, width: 100, height: 100 },
                { left: 90, top: 40, width: 100, height: 100 },
                { left: 185, top: 50, width: 80, height: 40 },
            ],
            240,
            180,
        );
        expect(holes).toEqual([{ left: 10, top: 20, width: 230, height: 120 }]);
        expect(mergeOnboardingHoles([{ left: -100, top: 10, width: 50, height: 20 }], 390, 720)).toEqual([]);
    });

    test("keeps both ends and the drag path of a connection inside one interactive area", () => {
        expect(
            joinOnboardingRects([
                { left: 100, top: 100, width: 200, height: 100 },
                { left: 500, top: 180, width: 200, height: 160 },
            ]),
        ).toEqual({ left: 100, top: 100, width: 600, height: 240 });
    });

    test("positions the card outside a toolbar target and clamps it on a phone", () => {
        const toolbar = { left: 400, top: 700, width: 200, height: 50 };
        const desktop = positionOnboardingCard(toolbar, [toolbar], { width: 1024, height: 800 }, { width: 340, height: 240 });
        expect(desktop.top + 240 <= toolbar.top || desktop.left >= toolbar.left + toolbar.width || desktop.left + 340 <= toolbar.left).toBe(true);
        const phone = positionOnboardingCard({ left: 300, top: 600, width: 70, height: 50 }, [], { width: 390, height: 720 }, { width: 340, height: 280 });
        expect(phone.left).toBeGreaterThanOrEqual(12);
        expect(phone.left + 340).toBeLessThanOrEqual(378);
        expect(phone.top + 280).toBeLessThanOrEqual(708);
    });
});
