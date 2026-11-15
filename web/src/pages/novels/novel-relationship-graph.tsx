import { useEffect, useRef, useState } from "react";
import { Button } from "antd";
import { List, Maximize, Minus, Plus } from "lucide-react";
import type { Core, ElementDefinition, StylesheetStyle } from "cytoscape";
import { Callout } from "@/components/ui/product/callout";
import type { NovelRelationshipProjection } from "./novel-relationship-data";

type Props = { data: NovelRelationshipProjection; onOpenNode: (id: string) => void; onShowList: () => void };

function graphStyles(container: HTMLElement): StylesheetStyle[] {
    const tokens = getComputedStyle(container);
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const context = canvas.getContext("2d");
    // Cytoscape ignores color alpha; composite tokens onto the workspace surface first.
    const color = (name: string) => {
        const value = tokens.getPropertyValue(name).trim();
        if (!context) return value;
        context.clearRect(0, 0, 1, 1);
        context.fillStyle = tokens.getPropertyValue("--background").trim();
        context.fillRect(0, 0, 1, 1);
        context.fillStyle = tokens.getPropertyValue("--workspace-surface").trim();
        context.fillRect(0, 0, 1, 1);
        context.fillStyle = value;
        context.fillRect(0, 0, 1, 1);
        const [r, g, b] = context.getImageData(0, 0, 1, 1).data;
        return `rgb(${r},${g},${b})`;
    };
    return [
        {
            selector: "node",
            style: {
                label: "data(label)",
                "background-color": color("--workspace-surface-strong"),
                color: color("--foreground"),
                "border-color": color("--muted-foreground"),
                "border-width": 1,
                "font-family": tokens.fontFamily,
                "font-size": parseFloat(tokens.fontSize),
                "text-valign": "center",
                "text-halign": "center",
                "text-wrap": "wrap",
                "text-max-width": "100px",
                width: 126,
                height: 72,
            },
        },
        { selector: 'node[kind="relationship"]', style: { shape: "round-rectangle", "background-color": color("--surface-active") } },
        { selector: "node[?needsReview]", style: { "border-style": "dashed", "border-width": 2 } },
        { selector: "edge", style: { width: 1.5, "line-color": color("--muted-foreground"), "curve-style": "bezier" } },
    ];
}

export function NovelRelationshipGraph({ data, onOpenNode, onShowList }: Props) {
    const container = useRef<HTMLDivElement>(null);
    const graph = useRef<Core | null>(null);
    const openNode = useRef(onOpenNode);
    openNode.current = onOpenNode;
    const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
    const [attempt, setAttempt] = useState(0);

    useEffect(() => {
        const target = container.current;
        if (!target) return;
        let disposed = false;
        let instance: Core | undefined;
        let resize: ResizeObserver | undefined;
        let theme: MutationObserver | undefined;
        setStatus("loading");
        void import("cytoscape")
            .then(({ default: cytoscape }) => {
                if (disposed) return;
                const elements: ElementDefinition[] = [
                    ...[...data.characters, ...data.relationships].map((node) => ({
                        data: {
                            id: node.id,
                            kind: node.kind,
                            label: `${Array.from(node.title).slice(0, 22).join("")}${Array.from(node.title).length > 22 ? "…" : ""}\n${node.kind === "character" ? "人物" : "关系"}`,
                            needsReview: node.issues.length > 0 || node.confirmation !== "confirmed",
                        },
                    })),
                    ...data.links.map((link, index) => ({ data: { id: `relationship-edge-${index}`, source: link.relationshipId, target: link.characterId } })),
                ];
                instance = cytoscape({
                    container: target,
                    elements,
                    style: graphStyles(target),
                    layout: { name: "cose", animate: false, randomize: false, fit: true, padding: 36, nodeRepulsion: () => 12000, idealEdgeLength: () => 140, numIter: 500 },
                    minZoom: 0.15,
                    maxZoom: 2.5,
                    userZoomingEnabled: false,
                    boxSelectionEnabled: false,
                    autounselectify: true,
                });
                graph.current = instance;
                instance.on("tap", "node", (event) => openNode.current(event.target.id()));
                resize = new ResizeObserver(() => {
                    instance?.resize();
                });
                resize.observe(target);
                theme = new MutationObserver(() => {
                    if (instance && !disposed) instance.style(graphStyles(target));
                });
                theme.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "style", "data-theme"] });
                setStatus("ready");
            })
            .catch(() => {
                if (!disposed) setStatus("error");
            });
        return () => {
            disposed = true;
            resize?.disconnect();
            theme?.disconnect();
            instance?.destroy();
            if (graph.current === instance) graph.current = null;
        };
    }, [data, attempt]);

    const zoom = (factor: number) => {
        const instance = graph.current;
        if (!instance) return;
        instance.zoom({ level: Math.min(instance.maxZoom(), Math.max(instance.minZoom(), instance.zoom() * factor)), renderedPosition: { x: instance.width() / 2, y: instance.height() / 2 } });
    };

    return (
        <div className="novel-relationship-graph">
            <div className="novel-relationship-graph-toolbar" aria-label="关系图操作">
                <Button icon={<Plus className="size-4" />} disabled={status !== "ready"} onClick={() => zoom(1.25)}>
                    放大
                </Button>
                <Button icon={<Minus className="size-4" />} disabled={status !== "ready"} onClick={() => zoom(0.8)}>
                    缩小
                </Button>
                <Button icon={<Maximize className="size-4" />} disabled={status !== "ready"} onClick={() => graph.current?.fit(undefined, 36)}>
                    适应画布
                </Button>
                <Button icon={<List className="size-4" />} onClick={onShowList}>
                    切换列表
                </Button>
            </div>
            <p className="novel-relationship-note">椭圆是人物，方框是关系；虚线边框表示有待确认或核对的内容。点击节点打开档案，列表中可查看完整内容。</p>
            {status === "loading" ? (
                <p className="novel-relationship-graph-status" role="status">
                    正在加载关系图…
                </p>
            ) : null}
            {status === "error" ? (
                <Callout tone="error" title="关系图暂时无法加载" action={<Button onClick={() => setAttempt((value) => value + 1)}>重试</Button>}>
                    可切换列表继续查看人物和关系。
                </Callout>
            ) : null}
            <div ref={container} className="novel-relationship-graph-canvas" role="img" aria-label={`人物关系图：${data.characters.length} 个人物，${data.relationships.length} 项关系。完整信息和键盘操作请使用列表。`} aria-busy={status === "loading"} />
        </div>
    );
}
