import { useEffect, useRef, useState } from "react";
import { Button, Checkbox, Input, InputNumber, Select, Slider } from "antd";
import { ArrowDown, ArrowUp, Copy, ListVideo, Plus, Trash2 } from "lucide-react";
import { usePersonas } from "@/components/digital-human/picker";
import { SegmentedControl } from "@/components/ui/base/segmented-control/segmented-control";
import { AppDrawer } from "@/components/ui/product/app-drawer";
import { createClientUUID } from "@/lib/client-id";
import { confirmedPersonaImages, type DigitalHumanProfile, personaIssue, splitSpokenText } from "@/lib/digital-human/profile";
import { dialogueLine } from "@/lib/digital-human/production-recommendation";
import { modelCapabilityConfigFor, videoProfileForOperation } from "@/lib/model-capabilities";
import { assertCurrentUserSession, captureUserSession, getActiveUserScope } from "@/lib/user-scope";
import { ttsModels } from "@/services/voice-generation";
import { modelSelectionLabel, resolveModelRequestConfig, useEffectiveConfig } from "@/stores/use-config-store";
import { MediaInput } from "./media";
import { PersonaModelSelect } from "./profile-editor";
import { usePersonaVoice } from "./voice";
import "./professional-studio.css";

export type ProfessionalRow = {
    text: string;
    person: DigitalHumanProfile;
    pauseMs?: number;
    direction?: string;
    productResourceId?: string;
    productConsent?: boolean;
};

type Format = "audio" | "speak" | "act";
type StudioProps = {
    person: DigitalHumanProfile;
    disabled?: boolean;
    videoModel?: string;
    initialRows?: ProfessionalRow[];
    initialFormat?: Format;
    initialText?: string;
    suggestRoles?: boolean;
    onApply: (rows: ProfessionalRow[], format: Format) => void;
};
type Line = ProfessionalRow & { key: string };

function newLine(person: DigitalHumanProfile, text = ""): Line {
    return { key: createClientUUID(), person, text };
}

function paragraphs(text: string) {
    return text
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
}

function assignRoles(text: string, person: DigitalHumanProfile, saved: DigitalHumanProfile[]) {
    const candidates = [person, ...saved.filter((item) => item.id !== person.id)];
    const rows: Line[] = [];
    for (const line of paragraphs(text)) {
        const spoken = dialogueLine(line);
        const cast = candidates.filter((item) => item.name.trim() === spoken?.name);
        if (!spoken || cast.length !== 1) return { error: "导入第 " + (rows.length + 1) + " 行需填写唯一的档案名和台词，请检查同名角色或关闭按角色分配。" };
        rows.push(newLine(cast[0], spoken.text));
    }
    return { rows };
}

function initialLines({ person, initialRows, initialText, suggestRoles }: StudioProps, saved: DigitalHumanProfile[]): { rows: Line[]; batch?: string; error?: string } {
    if (initialRows?.length) {
        // 历史镜头只复用创作内容，重新编排需要重新确认商品图授权。
        return { rows: initialRows.map((row) => ({ ...row, key: createClientUUID(), productConsent: undefined })) };
    }
    if (suggestRoles && initialText) {
        const assigned = assignRoles(initialText, person, saved);
        if (assigned.rows) return { rows: assigned.rows };
        return { rows: [newLine(person)], batch: initialText, error: assigned.error };
    }
    const lines = paragraphs(initialText ?? "");
    return { rows: (lines.length ? lines : [""]).map((line) => newLine(person, line)) };
}

export function ProfessionalStudio(props: StudioProps) {
    const [open, setOpen] = useState(false);
    return (
        <>
            <Button size="small" type="text" icon={<ListVideo size={15} />} disabled={props.disabled} onClick={() => setOpen(true)}>
                {props.initialRows?.length ? "重新编排" : props.suggestRoles ? "按角色编排台词" : "多角色与批量编排"}
            </Button>
            {open && <ScriptDrawer key={getActiveUserScope()} {...props} close={() => setOpen(false)} />}
        </>
    );
}

function ScriptDrawer(props: StudioProps & { close: () => void }) {
    const { person, videoModel, disabled, close, onApply } = props;
    const config = useEffectiveConfig();
    const people = usePersonas();
    const [session] = useState(() => captureUserSession());
    const [initial] = useState(() => initialLines(props, people.data ?? []));
    const [lines, setLines] = useState<Line[]>(initial.rows);
    const [index, setIndex] = useState(0);
    const [format, setFormat] = useState<Format>(props.initialFormat ?? "speak");
    const [batch, setBatch] = useState(initial.batch ?? "");
    const [parseRoles, setParseRoles] = useState(!!props.suggestRoles);
    const [template, setTemplate] = useState("今天介绍的是{商品}。{卖点}");
    const [products, setProducts] = useState("");
    const [error, setError] = useState(initial.error ?? "");
    const list = useRef<HTMLElement>(null);
    const selected = lines[index];
    const actor = selected.person;
    const audio = format === "audio";
    const voices = ttsModels(config);
    const voiceModel = audio && actor.voiceModel && voices.includes(actor.voiceModel) ? actor.voiceModel : "";
    const voice = usePersonaVoice(config, voiceModel, actor);
    const protocol = voiceModel ? resolveModelRequestConfig(config, voiceModel).interfaceType : "";
    const supportsStyle = protocol === "openai-audio" || protocol === "evolink-qwen-audio-tts";
    const spec = videoModel ? modelCapabilityConfigFor(config, videoModel).video : undefined;
    const productLimit = spec?.operations.includes("reference_to_video") ? videoProfileForOperation(spec, "reference_to_video").references.maxImages : 0;
    const saved = people.data ?? [];
    const versionLabel = (profile: DigitalHumanProfile) => (profile.name.trim() || "未命名角色") + (profile.id ? " · v" + profile.version : " · 草稿");

    useEffect(() => {
        const node = list.current?.querySelector<HTMLElement>('[aria-current="true"]');
        node?.scrollIntoView({ block: "nearest", inline: "nearest" });
    }, [index, selected.key]);

    function update(changes: Partial<ProfessionalRow>) {
        setError("");
        setLines((prev) => prev.map((line) => (line.key === selected.key ? { ...line, ...changes } : line)));
    }
    function editActor(values: Partial<DigitalHumanProfile>) {
        update({ person: { ...actor, ...values } });
    }
    function replace(start: number, count: number, additions: Line[], next: number) {
        const changed = lines.slice();
        changed.splice(start, count, ...additions);
        setError("");
        setLines(changed);
        setIndex(Math.min(next, changed.length - 1));
    }
    function move(to: number) {
        const next = lines.slice();
        next.splice(index, 1);
        next.splice(to, 0, selected);
        setLines(next);
        setIndex(to);
        setError("");
    }
    function appendBatch() {
        const assigned = parseRoles ? assignRoles(batch, person, saved) : { rows: paragraphs(batch).map((text) => newLine(actor, text)) };
        if (!assigned.rows) return setError(assigned.error);
        const additions = assigned.rows;
        if (!additions.length) return;
        const empty = lines.length === 1 && !selected.text.trim() && !selected.direction && !selected.productResourceId;
        replace(empty ? 0 : lines.length, empty ? 1 : 0, additions, empty ? 0 : lines.length);
        setBatch("");
    }
    function splitLine() {
        const parts = splitSpokenText(selected.text);
        if (parts.length < 2) return;
        replace(
            index,
            1,
            parts.map((text, i) => ({ ...selected, text, key: createClientUUID(), pauseMs: i === parts.length - 1 ? selected.pauseMs : 0 })),
            index,
        );
    }
    function issue(line: Line) {
        const role = line.person;
        if (!line.text.trim()) return "请填写内容";
        const warning = personaIssue(role);
        if (warning) return warning;
        if (role.id && (!Number.isSafeInteger(role.version) || role.version < 1)) return "档案版本无效，请重新选择";
        if (role.id && !saved.some((item) => item.id === role.id && item.version === role.version)) return "档案已变化或暂不可用，请刷新后重新选择角色";
        if (audio && (!role.voiceModel || !voices.includes(role.voiceModel))) return role.voiceId || role.voiceLocked ? "请在角色档案中核对绑定的配音模型" : "请为本段选择可用的配音模型";
        if (audio && line.key === selected.key && (voice.loading || voice.error || voice.issue)) return voice.loading ? "请等待读取音色" : voice.error ? "音色加载失败，请重新读取" : voice.issue;
        if (line.pauseMs !== undefined && (!Number.isSafeInteger(line.pauseMs) || line.pauseMs < 0 || line.pauseMs > 10000)) return "句后停顿需要在 0 到 10000 毫秒之间";
        if (line.productResourceId) {
            if (!line.productConsent) return "请确认商品图使用授权";
            const images = confirmedPersonaImages(role);
            if (!images.length) return "请先为角色选择造型图";
            if (images.includes(line.productResourceId)) return "请为商品选择与人物不同的图片";
            if (!audio && (!videoModel || !spec || spec.processing || productLimit < images.length + 1)) return "所选视频模型无法同时接收这些人物图与商品图，请更换模型或减少参考图";
        }
        return "";
    }
    function apply() {
        if (disabled) return;
        if (batch.trim() || products.trim()) return setError("请先追加批量文案，或清空尚未导入的内容。");
        const rows: ProfessionalRow[] = [];
        for (const [i, line] of lines.entries()) {
            const reason = issue(line);
            if (reason) {
                setIndex(i);
                setError("第 " + (i + 1) + " 段 · " + reason);
                return;
            }
            rows.push({
                person: line.person,
                text: line.text.trim(),
                pauseMs: line.pauseMs || undefined,
                direction: line.direction?.trim() || undefined,
                ...(line.productResourceId ? { productResourceId: line.productResourceId, productConsent: line.productConsent } : {}),
            });
        }
        try {
            assertCurrentUserSession(session);
            onApply(rows, format);
            close();
        } catch (err) {
            setError(err instanceof Error ? err.message : "无法应用编排，请重新打开");
        }
    }

    return (
        <AppDrawer
            open
            title="多角色与批量编排"
            size="min(830px, 100vw)"
            onClose={close}
            footer={
                <div className="dh-pro-footer">
                    <span>共 {lines.length} 段 · 应用后在导演台核价</span>
                    <Button onClick={close}>取消</Button>
                    <Button type="primary" disabled={disabled || people.isFetching} onClick={apply}>
                        应用编排
                    </Button>
                </div>
            }
        >
            <div className="dh-pro">
                <SegmentedControl<Format>
                    value={format}
                    onChange={(value) => {
                        if ((value === "audio") !== audio) setLines((prev) => prev.map((row) => (row.productResourceId ? { ...row, productConsent: undefined } : row)));
                        setFormat(value);
                        setError("");
                    }}
                    options={[
                        { value: "speak", label: "台词视频" },
                        { value: "act", label: "分镜表演" },
                        { value: "audio", label: "分角色配音" },
                    ]}
                    ariaLabel="编排方式"
                    block
                />
                <details className="dh-pro-import" open={!!initial.batch}>
                    <summary>批量文案与商品讲解{batch.trim() ? " · 待追加 " + paragraphs(batch).length + " 段" : ""}</summary>
                    <details>
                        <summary>用同一模板生成多份讲解稿</summary>
                        <label className="dh-pro-field">
                            讲解模板
                            <Input value={template} onChange={(e) => setTemplate(e.target.value)} maxLength={500} />
                        </label>
                        <label className="dh-pro-field">
                            每行填写商品名和已核实的卖点，用竖线或制表符分隔
                            <Input.TextArea autoSize={{ minRows: 2, maxRows: 6 }} value={products} onChange={(e) => setProducts(e.target.value)} placeholder={"保温杯 | 杯盖可以单手打开。\n旅行包 | 内部有独立鞋仓。"} />
                        </label>
                        <Button
                            size="small"
                            disabled={!products.trim()}
                            onClick={() => {
                                if (!template.includes("{商品}") || !template.includes("{卖点}")) return setError("请在模板中保留「{商品}」和「{卖点}」。");
                                if (parseRoles && batch.trim()) return setError("请先追加按角色分配的文案，再生成商品讲解稿。");
                                const drafts: string[] = [];
                                for (const line of paragraphs(products)) {
                                    const [product, feature, ...more] = line.split(/[|｜\t]/u).map((part) => part.trim());
                                    if (!product || !feature || more.length) return setError("第 " + (drafts.length + 1) + " 行需要一项商品和一条卖点。");
                                    drafts.push(template.replace(/\{(商品|卖点)\}/gu, (_, key: string) => (key === "商品" ? product : feature)));
                                }
                                setParseRoles(false);
                                setBatch([...paragraphs(batch), ...drafts].join("\n"));
                                setProducts("");
                                setError("");
                            }}
                        >
                            生成到下方文案框
                        </Button>
                    </details>
                    <Input.TextArea
                        aria-label="批量文案"
                        autoSize={{ minRows: 3, maxRows: 8 }}
                        placeholder={parseRoles ? "主持人：请给我们介绍一下。\n嘉宾：好，先从它的外观说起。" : "每行一个镜头。未指定角色时使用当前选中的人物。"}
                        value={batch}
                        onChange={(e) => setBatch(e.target.value)}
                    />
                    <div className="dh-pro-actions">
                        <Checkbox checked={parseRoles} onChange={(e) => setParseRoles(e.target.checked)}>
                            按「档案名：台词」分配角色
                        </Checkbox>
                        <Button size="small" disabled={!batch.trim() || (parseRoles && people.isFetching)} onClick={appendBatch}>
                            追加到列表
                        </Button>
                    </div>
                </details>
                {people.isError && (
                    <div role="alert">
                        档案加载失败{" "}
                        <Button size="small" onClick={() => void people.refetch()}>
                            重新读取
                        </Button>
                    </div>
                )}
                <div className="dh-pro-desk">
                    <nav ref={list} aria-label="镜头顺序">
                        {lines.map((line, i) => (
                            <button
                                type="button"
                                key={line.key}
                                aria-current={i === index}
                                onClick={() => {
                                    setIndex(i);
                                    setError("");
                                }}
                            >
                                <span>
                                    {String(i + 1).padStart(2, "0")}　{line.person.name || "未命名"}
                                    {line.person.language ? " · " + line.person.language : ""}
                                    {line.productResourceId && " · 商品"}
                                </span>
                                <strong>{line.text.trim() || "待填写"}</strong>
                            </button>
                        ))}
                    </nav>
                    <section className="dh-pro-edit" aria-label={"编辑第 " + (index + 1) + " 段"}>
                        <div className="dh-pro-actions">
                            <span>第 {index + 1} 段</span>
                            <Button size="small" icon={<Plus size={14} />} onClick={() => replace(index + 1, 0, [newLine(actor)], index + 1)}>
                                新增
                            </Button>
                            <Button size="small" icon={<Copy size={14} />} onClick={() => replace(index + 1, 0, [{ ...selected, key: createClientUUID(), productConsent: undefined }], index + 1)}>
                                复制
                            </Button>
                            <Button type="text" size="small" aria-label="上移镜头" icon={<ArrowUp size={15} />} disabled={!index} onClick={() => move(index - 1)} />
                            <Button type="text" size="small" aria-label="下移镜头" icon={<ArrowDown size={15} />} disabled={index === lines.length - 1} onClick={() => move(index + 1)} />
                            <Button type="text" size="small" danger aria-label="移除镜头" icon={<Trash2 size={15} />} disabled={lines.length === 1} onClick={() => replace(index, 1, [], index)} />
                        </div>
                        <div className="dh-pro-field">
                            <span>出演角色 · {versionLabel(actor)}</span>
                            <Select<string>
                                aria-label="本段角色"
                                showSearch={{ optionFilterProp: "label" }}
                                loading={people.isFetching}
                                placeholder="更换角色"
                                value={undefined}
                                options={[{ value: "current", label: "当前档案 · " + versionLabel(person) }, ...saved.map((item) => ({ value: "saved-" + item.id, label: versionLabel(item), disabled: !!personaIssue(item) }))]}
                                onChange={(id) => {
                                    const next = id === "current" ? person : saved.find((item) => "saved-" + item.id === id);
                                    if (next) update({ person: next, productConsent: undefined });
                                }}
                            />
                        </div>
                        <div className="dh-pro-field">
                            <div className="dh-pro-actions">
                                <span>{format === "act" ? "表演内容" : "台词"}</span>
                                {format !== "act" && (
                                    <Button type="text" size="small" disabled={splitSpokenText(selected.text).length < 2} onClick={splitLine}>
                                        分成多段
                                    </Button>
                                )}
                            </div>
                            <Input.TextArea
                                key={selected.key}
                                aria-label="本段内容"
                                autoSize={{ minRows: 3, maxRows: 8 }}
                                value={selected.text}
                                onChange={(e) => update({ text: e.target.value.replace(/[\r\n]+/g, " ") })}
                                placeholder="填写本段内容，多段请用批量导入"
                            />
                        </div>
                        {format !== "act" && (
                            <>
                                <div className="dh-pro-pair">
                                    <label>
                                        语言与口音
                                        <Input value={actor.language || ""} onChange={(e) => editActor({ language: e.target.value })} placeholder="如普通话、英语" />
                                    </label>
                                    <label>
                                        句后停顿（毫秒）
                                        <InputNumber min={0} max={10000} step={100} precision={0} value={selected.pauseMs ?? 0} onChange={(ms) => update({ pauseMs: ms ?? 0 })} />
                                    </label>
                                </div>
                                <label className="dh-pro-field">
                                    语气与情绪
                                    <Input value={actor.voiceInstructions} onChange={(e) => editActor({ voiceInstructions: e.target.value })} placeholder="轻声，结尾加重" />
                                </label>
                                <div className="dh-pro-actions">
                                    <span className="dh-pro-note">多语言版本请填入译文</span>
                                    <Button size="small" onClick={() => replace(index + 1, 0, [{ ...selected, key: createClientUUID(), person: { ...actor, language: "" }, text: "", productConsent: undefined }], index + 1)}>
                                        新增语言版本
                                    </Button>
                                </div>
                            </>
                        )}
                        {audio ? (
                            <>
                                {!actor.voiceLocked && !actor.voiceId && (
                                    <div className="dh-pro-field">
                                        <span>本段配音模型和系统音色</span>
                                        <PersonaModelSelect
                                            config={config}
                                            capability="audio"
                                            label="本段配音模型"
                                            models={voices}
                                            value={voiceModel || undefined}
                                            placeholder={voices.length ? "选择配音模型" : "暂无可用配音模型"}
                                            onChange={(voiceModel) => editActor({ voiceModel })}
                                        />
                                        {voiceModel && voice.system.length > 0 && (
                                            <Select<string>
                                                aria-label="本段系统音色"
                                                value={voice.issue ? undefined : voice.value}
                                                options={voice.system}
                                                disabled={voice.loading || voice.error}
                                                placeholder="选择系统音色"
                                                onChange={(presetVoice) => editActor({ presetVoice })}
                                            />
                                        )}
                                    </div>
                                )}
                                <div className="dh-pro-field">
                                    <span>朗读语速 · {actor.speed} 倍</span>
                                    <Slider aria-label="本段朗读语速" min={0.5} max={2} step={0.05} value={Number(actor.speed)} onChange={(speed) => editActor({ speed: String(speed) })} />
                                </div>
                                <div role="status" className="dh-pro-note">
                                    {!voiceModel ? (
                                        actor.voiceId || actor.voiceLocked ? (
                                            "请在角色档案中核对绑定的配音模型"
                                        ) : (
                                            "请为本段选择配音模型"
                                        )
                                    ) : voice.loading ? (
                                        "正在读取音色…"
                                    ) : voice.error ? (
                                        <Button size="small" onClick={() => void voice.retry()}>
                                            重新读取音色
                                        </Button>
                                    ) : (
                                        voice.issue || modelSelectionLabel(config, voiceModel) + " · " + voice.label
                                    )}
                                    {voiceModel && !supportsStyle && <p>当前渠道仅发送正文、音色和语速，语言与语气标注留作编排参考。</p>}
                                </div>
                            </>
                        ) : (
                            <>
                                <label className="dh-pro-field">
                                    镜头与表演指导
                                    <Input.TextArea autoSize={{ minRows: 2, maxRows: 5 }} value={selected.direction || ""} onChange={(e) => update({ direction: e.target.value })} placeholder="中景，转向镜头，右手拿起商品" />
                                </label>
                                {format === "speak" && <p className="dh-pro-note">视频中的语气和停顿为表演指导。需要使用绑定音色时请选择分角色配音。</p>}
                            </>
                        )}
                        {(!audio || selected.productResourceId) && (
                            <>
                                <MediaInput
                                    key={selected.key}
                                    kind="image"
                                    label="本镜商品图"
                                    value={selected.productResourceId}
                                    description="为不同镜头分别选择商品"
                                    onChange={(id) => update({ productResourceId: id || undefined, productConsent: undefined })}
                                />
                                {audio && <span className="dh-pro-note">商品图随镜头保存，配音时不发送给声音模型。</span>}
                                {selected.productResourceId && (
                                    <Checkbox checked={selected.productConsent === true} onChange={(e) => update({ productConsent: e.target.checked })}>
                                        {audio ? "我有权随本段配音记录保存商品图" : "我有权将此商品图用于本段并提交给选定的视频模型"}
                                    </Checkbox>
                                )}
                            </>
                        )}
                    </section>
                </div>
                {error && (
                    <div className="dh-error" role="alert">
                        {error}
                    </div>
                )}
            </div>
        </AppDrawer>
    );
}
