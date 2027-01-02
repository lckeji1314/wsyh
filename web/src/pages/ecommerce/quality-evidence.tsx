import { useRef, useState } from "react";
import { Select } from "antd";
import { Focus } from "lucide-react";
import { EvidenceImage, EvidenceZoom, fit, locateRegion } from "@/components/remake/evidence-image";
import type { QualityEvidenceItem, QualityInput } from "@/services/api/ecommerce-quality";
import "./quality-evidence.css";

type EvidenceProps = { inputs: QualityInput[]; evidence: QualityEvidenceItem[] };
const roleLabels: Record<string, string> = { primary: "商品原图", detail: "细节图", sku: "SKU 专照", package: "包装图", logo: "标志特写", style: "风格参考", competitor: "竞品参考", sample: "样稿", result: "成图" };
const titleOf = (input: QualityInput, index: number) => {
    const role = roleLabels[input.role] || "参考图";
    return [`图 ${index + 1}`, role, input.label !== role && input.label].filter(Boolean).join(" · ");
};

function regionOf(item: QualityEvidenceItem) {
    const box = item.box;
    if (!Array.isArray(box) || box.length !== 4 || !box.every(Number.isFinite)) return;
    const [x, y, w, h] = box;
    if (x >= 0 && y >= 0 && w > 0 && h > 0 && x + w <= 1.000001 && y + h <= 1.000001) return { x, y, w, h };
}

export function QualityEvidence({ inputs, evidence }: EvidenceProps) {
    const [view, setView] = useState(fit);
    const [choice, setChoice] = useState<number>();
    const [focus, setFocus] = useState<QualityEvidenceItem>();
    const stage = useRef<HTMLDivElement>(null);
    const result = inputs.findIndex((input) => input.role === "result");
    const primary = inputs.findIndex((input) => input.role === "primary");
    const original = primary >= 0 ? primary : inputs.findIndex((input) => ["sku", "package", "logo", "detail"].includes(input.role));
    const others = inputs.map((_, i) => i).filter((i) => i !== result && i !== original);
    const cited = evidence.map((item) => item.input - 1).find((i) => others.includes(i));
    const selected = choice !== undefined && others.includes(choice) ? choice : (cited ?? others[0]);
    const frames = [original, result, selected].filter((i) => i !== undefined && i >= 0);

    const locate = (item: QualityEvidenceItem) => {
        const ref = item.input - 1;
        if (others.includes(ref)) setChoice(ref);
        const box = regionOf(item);
        setFocus(item);
        setView(locateRegion(box));
        stage.current?.scrollIntoView?.({ block: "nearest" });
    };
    if (!inputs.length) return <div role="status">暂无可查看的图片证据</div>;
    return (
        <section className="ecs-evidence" aria-label="商品与成图对照">
            <div className="ecs-evidence-tools">
                <span>同步缩放{view.native || view.zoom > 1 ? " · 拖动或用方向键平移" : ""}</span>
                <EvidenceZoom view={view} move={setView} label="对照图" />
            </div>
            <div ref={stage} className="ecs-evidence-images">
                {frames.map((index) => {
                    const source = inputs[index];
                    const label = titleOf(source, index);
                    return (
                        <figure key={index + ":" + source.resourceId}>
                            <figcaption>
                                {index === selected && others.length > 1 ? (
                                    <Select
                                        size="small"
                                        aria-label="切换对照参考图"
                                        value={selected}
                                        options={others.map((i) => ({ value: i, label: titleOf(inputs[i], i) }))}
                                        onChange={(value) => {
                                            setChoice(value);
                                            setFocus(undefined);
                                        }}
                                    />
                                ) : (
                                    <span title={label}>{label}</span>
                                )}
                            </figcaption>
                            <EvidenceImage resourceId={source.resourceId} title={label} view={view} move={setView} className="ecs-evidence-frame">
                                {evidence.map((item, i) => {
                                    const box = regionOf(item);
                                    if (item.input !== index + 1 || !box) return null;
                                    return <span aria-hidden key={i} data-active={focus === item} style={{ left: `${box.x * 100}%`, top: `${box.y * 100}%`, width: `${box.w * 100}%`, height: `${box.h * 100}%` }} />;
                                })}
                            </EvidenceImage>
                        </figure>
                    );
                })}
            </div>
            {evidence.length > 0 && (
                <div className="ecs-evidence-links">
                    {evidence.map((item, i) => {
                        const source = inputs[item.input - 1];
                        const region = regionOf(item);
                        return (
                            <button type="button" key={i} disabled={!source?.resourceId} aria-pressed={focus === item} onClick={() => locate(item)}>
                                <Focus size={14} aria-hidden />
                                <strong>{source ? `图 ${item.input} · ${region ? "定位" : "全图"}` : "无对应图片"}</strong>
                                <span>{item.description}</span>
                            </button>
                        );
                    })}
                </div>
            )}
        </section>
    );
}
