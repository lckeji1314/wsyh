import { useState } from "react";
import { AutoComplete, Button, Input, InputNumber, Select } from "antd";
import { AppModal } from "@/components/ui/product/app-modal";
import type { DramaCast, DramaEpisodeDetail, DramaEpisodeRow } from "@/services/api/drama";
import type { DramaFact, DramaFactDraft, DramaFactPredicate } from "@/services/api/drama-story";
import { factNeedsTopic, factPredicateLabels, factSubjectKind, reviseFact, timelineAtSource, validateFact } from "@/lib/drama/story-facts";

type Board = Pick<DramaEpisodeDetail, "episode" | "shots" | "segments">;
export type StorySources = {
    episodes: DramaEpisodeRow[];
    current: DramaEpisodeDetail;
    cast: DramaCast[];
    others: Record<string, Board | null>;
};

type EditorProps = StorySources & {
    entry?: DramaFact;
    selectedEpisode: DramaEpisodeRow;
    topics: string[];
    facts: DramaFact[];
    timelineConflict: boolean;
    refreshing: boolean;
    onRefresh: () => void;
    saving: boolean;
    failure?: string;
    onClose: () => void;
    onSave: (draft: DramaFactDraft) => void;
};

const predicates = Object.entries(factPredicateLabels).map(([value, label]) => ({ value, label }));
const valueHints: Partial<Record<DramaFactPredicate, string>> = {
    knowledge: "记录角色知道的内容、误信或遗忘",
    audience: "记录此时观众已看到的线索",
    thread: "例如，戒指内圈有一行刻字",
    payoff: "例如，刻字揭示了戒指的原主人",
    owner: "填写持有人的姓名",
    timeline: "例如，回忆、倒叙或三年后",
    look: "填写本镜的造型名称",
    relationship: "例如，师徒、兄妹",
};

export function StoryFactEditor({ entry, selectedEpisode, topics, facts, timelineConflict, refreshing, onRefresh, current, episodes, others, cast, saving, failure, onClose, onSave }: EditorProps) {
    const [draft, setDraft] = useState<DramaFactDraft>(() =>
        entry
            ? reviseFact(entry)
            : {
                  episodeId: selectedEpisode.id,
                  predicate: "identity",
                  value: "",
                  storyOrder: selectedEpisode.number,
                  expectedEpisodeRevision: selectedEpisode.revision,
                  status: "confirmed",
              },
    );
    const update = (patch: Partial<DramaFactDraft>) => setDraft((row) => ({ ...row, ...patch }));
    const kind = factSubjectKind(draft.predicate);
    const subjects = cast.filter((row) => !row.parentId && (!kind || row.kind === kind));
    const board = current.episode.id === draft.episodeId ? current : others[draft.episodeId];
    const shotOptions = (board?.shots || [])
        .filter((shot) => !shot.deleteAfter)
        .map((shot) => ({
            value: shot.id,
            label: "镜 " + (shot.position + 1) + " · " + (shot.scene || shot.action || shot.dialogue || "未标场景").slice(0, 48),
        }));
    const selectSource = (episodeId: string, shotId?: string) => {
        const episode = episodes.find((row) => row.id === episodeId);
        const sameSource = entry && entry.episodeId === episodeId && (entry.shotId || "") === (shotId || "");
        const sourceHash = sameSource ? (entry.sourceStale ? entry.currentSourceHash : entry.sourceHash) : undefined;
        update({ episodeId, shotId, sourceHash, expectedEpisodeRevision: sourceHash ? undefined : episode?.revision });
    };
    const subjectMissing = !!draft.subjectId && !subjects.some((row) => row.id === draft.subjectId);
    const sourceMissing = !episodes.some((row) => row.id === draft.episodeId) || (!!draft.shotId && !draft.sourceHash && !shotOptions.some((row) => row.value === draft.shotId));
    const issue = sourceMissing ? "原来源不可用，请选择当前有效的集或镜头" : subjectMissing ? "关联主体已变化，请重新选择" : validateFact(draft);
    const links = factNeedsTopic(draft.predicate);
    const timeline = draft.predicate === "timeline";
    const peers = timelineAtSource(facts, draft, entry?.id);
    const submit = (status: "confirmed" | "candidate") => {
        if (issue || saving) return;
        onSave({ ...draft, status, value: draft.value.trim(), reason: draft.reason?.trim(), topic: draft.topic?.trim(), untilOrder: timeline ? undefined : draft.untilOrder });
    };
    return (
        <AppModal
            open
            centered
            rootClassName="drama-root"
            width="min(640px, calc(100vw - 24px))"
            title={entry?.id ? "修正事实" : entry ? "确认候选事实" : "新增事实"}
            onCancel={saving ? undefined : onClose}
            closable={!saving}
            keyboard={!saving}
            footer={
                <div className="story-fact-save">
                    <small role="status">{failure || issue || "保留原始证据和修订记录"}</small>
                    <Button onClick={onClose} disabled={saving}>
                        取消
                    </Button>
                    {timeline && (timelineConflict || peers.length > 0) && (
                        <Button disabled={!!issue || saving} onClick={() => submit("candidate")}>
                            另存为候选
                        </Button>
                    )}
                    <Button type="primary" disabled={!!issue} loading={saving} onClick={() => submit("confirmed")}>
                        {entry?.sourceStale ? "更新来源并确认" : "保存并确认"}
                    </Button>
                </div>
            }
        >
            <div className="story-fact-fields">
                <label>
                    来源集
                    <Select
                        aria-label="来源集"
                        value={draft.episodeId}
                        onChange={(value) => selectSource(value)}
                        showSearch={{ optionFilterProp: "label" }}
                        options={episodes.map((row) => ({ value: row.id, label: "第 " + row.number + " 集 · " + row.title }))}
                    />
                </label>
                <label>
                    来源镜头
                    <Select aria-label="来源镜头" value={draft.shotId || ""} onChange={(value) => selectSource(draft.episodeId, value || undefined)} showSearch={{ optionFilterProp: "label" }} options={[{ value: "", label: "引用整集" }, ...shotOptions]} />
                </label>
                {entry?.sourceStale && (
                    <p className="story-fact-span" role="alert">
                        来源已变化，确认前请核对当前内容。{entry.currentSourceText || "请重新选择有效来源。"}
                    </p>
                )}
                <label>
                    事实类型
                    <Select
                        aria-label="事实类型"
                        value={draft.predicate}
                        options={predicates}
                        onChange={(predicate: DramaFactPredicate) => {
                            const required = factSubjectKind(predicate);
                            const keep = (!required || cast.some((c) => c.id === draft.subjectId && c.kind === required)) && predicate !== "audience";
                            update({ predicate, subjectId: keep ? draft.subjectId : undefined, untilOrder: predicate === "timeline" ? undefined : draft.untilOrder });
                        }}
                    />
                </label>
                <label>
                    主体{!kind && "（可选）"}
                    <Select
                        aria-label="主体"
                        value={draft.subjectId}
                        options={subjects.map((subject) => ({ value: subject.id, label: subject.name }))}
                        allowClear={!kind}
                        showSearch={{ optionFilterProp: "label" }}
                        placeholder={kind === "prop" ? "选择道具" : kind === "character" ? "选择人物" : "关联资产"}
                        onChange={(subjectId) => update({ subjectId })}
                    />
                </label>
                <label className="story-fact-span">
                    主题{!links && "（可选）"}
                    <AutoComplete aria-label="主题" options={topics.map((value) => ({ value }))} value={draft.topic || ""} onChange={(topic) => update({ topic: topic.slice(0, 100) })} placeholder="相同信息或伏笔请使用同一主题" />
                </label>
                <label className="story-fact-span">
                    事实内容
                    <Input.TextArea aria-label="事实内容" value={draft.value} maxLength={300} autoSize={{ minRows: 2, maxRows: 5 }} placeholder={valueHints[draft.predicate] || "描述这一刻的剧情事实"} onChange={(e) => update({ value: e.target.value })} />
                </label>
                <label>
                    故事序
                    <InputNumber aria-label="故事序" min={1} max={1000000} precision={0} value={draft.storyOrder || null} onChange={(value) => update({ storyOrder: value ?? 0 })} />
                </label>
                {timeline ? (
                    <p>{draft.shotId ? "从本镜开始生效" : "设为本集的开场时序"}，后续镜头沿用至下一条有效标注。回到现实时，请在对应镜头另加时序标注。</p>
                ) : (
                    <>
                        <label>
                            {draft.predicate === "thread" ? "最迟回收序" : "有效至（含）"}
                            <InputNumber aria-label="结束序" min={1} max={1000000} precision={0} value={draft.untilOrder ?? null} onChange={(value) => update({ untilOrder: value ?? undefined })} placeholder="可留空" />
                        </label>
                        <p className="story-fact-span">故事序默认对应集号。倒叙时可调早，观众仍按播出镜序获知信息。</p>
                    </>
                )}
                {timeline && (timelineConflict || peers.length > 0) && (
                    <section className="story-fact-warning story-fact-span" data-level={timelineConflict ? "block" : "warning"} role="status">
                        <div className="story-fact-tools">
                            <strong>{timelineConflict ? "确认未生效，请核对同一位置的标注" : "此处已有确认标注"}</strong>
                            <Button size="small" onClick={onRefresh} loading={refreshing} disabled={saving}>
                                重新核对
                            </Button>
                        </div>
                        {peers.map((item) => (
                            <p key={item.id}>
                                故事序 {item.storyOrder} · V{item.revision} · {item.value}
                            </p>
                        ))}
                        <p>另存为候选会保留现有标注，不改变当前时序。</p>
                    </section>
                )}
                <label className="story-fact-span">
                    记录原因（可选）
                    <Input aria-label="记录原因" maxLength={200} value={draft.reason || ""} onChange={(e) => update({ reason: e.target.value })} />
                </label>
            </div>
        </AppModal>
    );
}
