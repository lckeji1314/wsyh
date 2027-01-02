import { useFrame } from "@react-three/fiber";
import { App, Button, InputNumber } from "antd";
import { useState } from "react";
import type { Object3D } from "three";
import { Select } from "@/components/ui/base/select";
import { snapPrevisTime } from "@/lib/canvas/previs/previs-animation-semantics";
import { arrangePrevisDialogue, bindPrevisProps, duplicatePrevisGroup, evaluatePrevisBindings, isPrevisBindingActor, isPrevisBindingProp, previsVisibleAt, unbindPrevisProps } from "@/lib/canvas/previs/previs-object-bindings";
import { previsBoneLabel } from "@/lib/canvas/previs/previs-scene";
import type { PrevisHumanoidBone, PrevisObject, PrevisScene } from "@/types/previs";
import { InspectorGroup } from "./previs-inspectors";

type BindingPanelProps = {
    object: PrevisObject | null;
    scene: PrevisScene;
    playhead: number;
    readScene: () => Object3D | null;
    onApply: (next: PrevisScene) => void;
};

/** 插在所有模型及姿态控制器之后，不请求额外渲染帧。 */
export function PrevisBindings({ scene, playhead }: Pick<BindingPanelProps, "scene" | "playhead">) {
    useFrame(({ scene: world }) => evaluatePrevisBindings(world, scene.objects, playhead));
    return null;
}

export function PrevisBindingPanel(props: BindingPanelProps) {
    return props.object ? <BindingControls key={props.scene.id + "/" + props.object.id} {...props} object={props.object} /> : null;
}

function option(item: PrevisObject) {
    return { label: item.name, value: item.id };
}

function BindingControls({ object, scene, readScene, playhead, onApply }: BindingPanelProps & { object: PrevisObject }) {
    const { message } = App.useApp();
    const [parentId, setParentId] = useState<string>();
    const [bone, setBone] = useState<PrevisHumanoidBone | "">("");
    const [selection, setSelection] = useState<string[]>([]);
    const [participants, setParticipants] = useState<string[]>([]);
    const [spacing, setSpacing] = useState(1.5);
    const shot = scene.shots.find((item) => item.id === scene.activeShotId) ?? scene.shots[0];
    if (!shot) return null;
    const actor = isPrevisBindingActor(object);
    const prop = isPrevisBindingProp(object);
    const { binding, visibleRange } = object;
    const children = scene.objects.filter((item) => item.binding?.parentId === object.id);
    const others = scene.objects.filter((item) => item.id !== object.id && !item.binding && previsVisibleAt(item, playhead));
    const parents = others.filter((item) => isPrevisBindingActor(item) || isPrevisBindingProp(item));
    const childIds = new Set(scene.objects.map((item) => item.binding?.parentId));
    const props = others.filter((item) => isPrevisBindingProp(item) && !childIds.has(item.id));
    const actors = others.filter(isPrevisBindingActor);
    const linkedParent = scene.objects.find((item) => item.id === binding?.parentId);
    const parent = parents.find((item) => item.id === parentId);
    const actorParent = parent && isPrevisBindingActor(parent);
    const bones = actorParent ? Object.keys(parent.rig?.boneMap ?? {}).map((id) => ({ label: previsBoneLabel(id), value: id })) : [];
    const count = children.length;
    const t = Math.min(shot.duration, snapPrevisTime(playhead, shot.fps));
    const apply = (edit: () => PrevisScene) => {
        try {
            onApply(edit());
        } catch (error) {
            message.warning(error instanceof Error ? error.message : "场景已经变化，请重新选择");
        }
    };
    const range = (next?: PrevisObject["visibleRange"]) => {
        if (next && next.end <= next.start) {
            message.warning("出画时间需晚于入画时间");
            return;
        }
        onApply({ ...scene, objects: scene.objects.map((item) => (item.id === object.id ? { ...item, visibleRange: next } : item)) });
    };
    const attach = (snap: boolean) => {
        if (parent) apply(() => bindPrevisProps(scene, readScene(), parent.id, [object.id], playhead, actorParent && bone ? bone : undefined, snap));
    };
    return (
        <details className="previs-inspector-advanced" data-canvas-no-zoom>
            <summary>
                {actor ? "对话站位与随身道具" : prop ? "组合与绑定" : "出入画时间"}
                {binding ? " · " + (linkedParent?.name ?? "原对象已移除") : count ? " · " + count + " 件" : ""}
                {visibleRange ? " · 定时" : ""}
            </summary>
            <div className="previs-inspector-advanced__body">
                {actor && actors.length > 0 ? (
                    <InspectorGroup title="对话站位" hint="以当前演员为起点">
                        <Select<string[]> size="small" className="w-full" mode="multiple" ariaLabel="选择对话演员" placeholder="选择对话演员" options={actors.map(option)} value={participants} onChange={setParticipants} />
                        <div className="flex flex-wrap items-center gap-2">
                            <InputNumber aria-label="相邻演员间距（米）" size="small" min={0.5} max={20} step={0.1} value={spacing} onChange={(n) => n !== null && setSpacing(n)} />
                            <span className="text-[var(--fs-tiny)]">米</span>
                            <Button size="small" disabled={!participants.length} onClick={() => apply(() => arrangePrevisDialogue(scene, [object.id, ...participants], playhead, spacing))}>
                                按间距排位
                            </Button>
                            <Button size="small" disabled={!participants.length} onClick={() => apply(() => arrangePrevisDialogue(scene, [object.id, ...participants], playhead))}>
                                只调朝向
                            </Button>
                        </div>
                        <span className="text-[var(--fs-tiny)] opacity-70">两人相对，多人围合。已有走位的演员仅在播放头处写入一帧。</span>
                    </InspectorGroup>
                ) : null}
                {binding ? (
                    <InspectorGroup title={linkedParent?.name ?? "挂点不可用"} hint={binding.bone ? previsBoneLabel(binding.bone) : "跟随主对象"}>
                        <span className="text-[var(--fs-tiny)] opacity-70">变换面板使用绑定时的参考坐标，可直接拖动道具调整偏移。</span>
                        <Button size="small" block onClick={() => apply(() => unbindPrevisProps(scene, readScene(), [object.id], playhead))}>
                            解除绑定并保留当前位置
                        </Button>
                    </InspectorGroup>
                ) : null}
                {prop && !binding && !count && parents.length > 0 ? (
                    <InspectorGroup title="跟随对象">
                        <Select<string>
                            size="small"
                            className="w-full"
                            ariaLabel="绑定目标"
                            placeholder="选择演员或主道具"
                            options={parents.map(option)}
                            value={parent?.id}
                            onChange={(id) => {
                                setParentId(id);
                                setBone("");
                            }}
                        />
                        {actorParent ? <Select<PrevisHumanoidBone | ""> size="small" className="w-full" ariaLabel="演员挂点" options={[{ value: "", label: "演员原点" }, ...bones]} value={bone} onChange={setBone} /> : null}
                        <div className="flex flex-wrap gap-2">
                            <Button size="small" disabled={!parent} onClick={() => attach(false)}>
                                原位绑定
                            </Button>
                            <Button size="small" disabled={!parent} onClick={() => attach(true)}>
                                移至挂点并绑定
                            </Button>
                        </div>
                    </InspectorGroup>
                ) : null}
                {(actor || prop) && !binding && (props.length > 0 || count > 0) ? (
                    <InspectorGroup title={actor ? "随身道具" : "道具组合"} hint="随当前对象移动">
                        {count ? (
                            <>
                                <span className="text-[var(--fs-tiny)] break-words">{children.map((child) => child.name).join("、")}</span>
                                <div className="grid grid-cols-2 gap-2">
                                    <Button size="small" onClick={() => apply(() => duplicatePrevisGroup(scene, object.id))}>
                                        复制整组
                                    </Button>
                                    <Button
                                        size="small"
                                        onClick={() =>
                                            apply(() =>
                                                unbindPrevisProps(
                                                    scene,
                                                    readScene(),
                                                    children.map((item) => item.id),
                                                    playhead,
                                                ),
                                            )
                                        }
                                    >
                                        全部解组
                                    </Button>
                                </div>
                            </>
                        ) : null}
                        {props.length ? (
                            <>
                                <Select<string[]> size="small" mode="multiple" className="w-full" ariaLabel="组合道具" placeholder="可多选独立道具" options={props.map(option)} value={selection} onChange={setSelection} />
                                <Button
                                    size="small"
                                    block
                                    disabled={!selection.length}
                                    onClick={() =>
                                        apply(() => {
                                            const next = bindPrevisProps(scene, readScene(), object.id, selection, playhead);
                                            setSelection([]);
                                            return next;
                                        })
                                    }
                                >
                                    保持位置并加入组合
                                </Button>
                            </>
                        ) : null}
                    </InspectorGroup>
                ) : null}
                <InspectorGroup title="出入画时间" hint={visibleRange ? visibleRange.start.toFixed(2) + " – " + visibleRange.end.toFixed(2) + " 秒" : "全程"}>
                    <div className="grid grid-cols-2 gap-2">
                        <Button size="small" disabled={t >= shot.duration} onClick={() => range({ start: t, end: visibleRange?.end ?? shot.duration })}>
                            从此帧显示
                        </Button>
                        <Button size="small" disabled={t <= 0} onClick={() => range({ start: visibleRange?.start ?? 0, end: t })}>
                            从此帧隐藏
                        </Button>
                    </div>
                    {visibleRange ? (
                        <Button block size="small" onClick={() => range()}>
                            清除出入画时间
                        </Button>
                    ) : null}
                    <span className="text-[var(--fs-tiny)] opacity-70">按各镜头的本地时间生效。关闭对象可见性时始终隐藏。</span>
                </InspectorGroup>
            </div>
        </details>
    );
}
