import { useState } from "react";
import { Button, Checkbox, Input, Popconfirm, Select } from "antd";
import { ArrowLeft, ArrowRight, Plus, X } from "lucide-react";
import { CachedResourceImage } from "@/components/cached-resource-image";
import { resourceStorageKey } from "@/services/api/resources";
import type { TranslationBatch, TranslationImage, TranslationLine, TranslationTarget } from "@/services/api/ecommerce-translation";
import { numberMismatch, replaceImage, replaceTarget, reuseApprovedTexts, targetFor, translationLanguage } from "./translation-draft";

export type Cursor = { index: number; language: string };
type Props = {
    batch: TranslationBatch;
    disabled: boolean;
    edit: (batch: TranslationBatch) => void;
    cursor: Cursor;
    select: (cursor: Cursor) => void;
};

function editedTarget(image: TranslationImage, target: TranslationTarget, texts: string[]) {
    return replaceTarget(image, { language: target.language, texts, useModel: target.useModel });
}

function changeSource(image: TranslationImage, lines: TranslationLine[]) {
    return { ...image, recognized: true, lines, targets: [], detect: undefined };
}

function summary(image: TranslationImage) {
    if (image.detect?.state === "failed") return "识别失败";
    if (!image.recognized) return "待识别";
    if (!image.lines?.some((l) => !l.locked)) return "已跳过";
    if (image.targets?.some((t) => t.translate?.state === "failed" || t.render?.state === "failed")) return "需核对";
    const completed = image.targets?.filter((t) => t.resultResourceId).length;
    return completed ? completed + " 张译图" : image.targets?.some((t) => t.texts?.length) ? "已有译稿" : "待翻译";
}

export function TranslationEditor({ batch, disabled, edit, cursor, select }: Props) {
    const { index, language } = cursor;
    const image = batch.images[index];
    const lines = image.lines ?? [];
    const target = targetFor(image, language);
    const texts = target.texts ?? [];
    const [term, setTerm] = useState("");
    const [onlyIssues, setOnlyIssues] = useState(false);
    const [repeat, setRepeat] = useState(false);
    const editableOriginal = !image.deliverableId;
    const hasDraft = image.targets?.some((t) => t.texts?.length);
    function update(next: TranslationImage) {
        edit(replaceImage(batch, index, next));
    }
    function updateLines(next: TranslationLine[]) {
        update(changeSource(image, next));
    }
    function updateLine(i: number, patch: Partial<TranslationLine>) {
        updateLines(lines.map((row, n) => (n === i ? { ...row, ...patch } : row)));
    }
    function changeText(i: number, value: string) {
        edit({
            ...batch,
            images: batch.images.map((photo, slot) => {
                if (!photo.lines?.length) return photo;
                const trans = targetFor(photo, language);
                if (slot !== index && (!repeat || trans.resultResourceId || !trans.texts?.length)) return photo;
                let changed = false;
                const translated = photo.lines.map((line, position) => {
                    if (line.locked) return line.original;
                    if ((slot === index && position === i) || (repeat && line.original === lines[i].original)) {
                        changed = true;
                        return value;
                    }
                    return trans.texts?.[position] ?? "";
                });
                return changed ? editedTarget(photo, trans, translated) : photo;
            }),
        });
    }
    const lockMatches = (photo: TranslationImage) => photo.lines?.some((line) => !line.locked && line.original.includes(term.trim()));
    function lock() {
        edit({
            ...batch,
            images: batch.images.map((photo) => {
                if (!lockMatches(photo) || photo.targets?.some((t) => !!t.texts?.length)) return photo;
                return changeSource(
                    photo,
                    photo.lines!.map((line) => (line.original.includes(term.trim()) ? { ...line, locked: true } : line)),
                );
            }),
        });
        setTerm("");
    }
    const issue = (i: number) => !lines[i].locked && (!texts[i]?.trim() || numberMismatch(lines[i].original, texts[i]));
    const visible = lines.map((_, i) => i).filter((i) => !onlyIssues || issue(i));
    const sourceLocked = disabled || !!hasDraft;
    const reuse = reuseApprovedTexts(batch, language);
    const canLock = term.trim() && batch.images.some((photo) => lockMatches(photo) && !photo.targets?.some((t) => !!t.texts?.length));
    const status = target.render?.error || target.translate?.error || image.detect?.error;
    return (
        <div className="ec-trans-grid">
            <div className="ec-trans-actions">
                <Button icon={<ArrowLeft size={15} />} aria-label="上一张原图" disabled={!index} onClick={() => select({ index: index - 1, language })} />
                <Select
                    className="ec-trans-wide"
                    aria-label="待翻译原图"
                    value={index}
                    onChange={(value) => select({ index: value, language })}
                    options={batch.images.map((photo, i) => ({ value: i, label: i + 1 + ". " + photo.name + " · " + summary(photo) }))}
                />
                <Button icon={<ArrowRight size={15} />} aria-label="下一张原图" disabled={index === batch.images.length - 1} onClick={() => select({ index: index + 1, language })} />
                <Select className="ec-trans-language" aria-label="校对语言" value={language} onChange={(value) => select({ index, language: value })} options={batch.languages.map((value) => ({ value, label: translationLanguage(value) }))} />
            </div>
            {status && <p role="alert">{status}</p>}
            <div className="ec-trans-review">
                <figure data-canvas-wheel-scroll>
                    <CachedResourceImage key={image.resourceId} storageKey={resourceStorageKey(image.resourceId)} alt={image.name} fallback={<span>原图读取失败</span>} />
                </figure>
                <section className="ec-trans-grid" aria-label="逐行校对">
                    {!!lines.length && (
                        <div className="ec-trans-actions">
                            <Checkbox checked={onlyIssues} onChange={(e) => setOnlyIssues(e.target.checked)}>
                                只看缺译或数值差异
                            </Checkbox>
                            <Checkbox checked={repeat} disabled={disabled} onChange={(e) => setRepeat(e.target.checked)}>
                                同步本语言相同原文的未出图译稿
                            </Checkbox>
                        </div>
                    )}
                    <div className="ec-trans-lines" data-canvas-wheel-scroll>
                        {!lines.length && <p>{image.recognized ? "无待译文字，生成时跳过此图。" : "先读取原文，或手动录入需要翻译的内容。"}</p>}
                        {!!lines.length && !visible.length && <p>当前没有待核对项</p>}
                        {visible.map((i) => {
                            const line = lines[i];
                            return (
                                <div key={i} className="ec-trans-line">
                                    <div className="ec-trans-actions">
                                        <small>{i + 1}.</small>
                                        <Input
                                            className="ec-trans-wide"
                                            aria-label={"第 " + (i + 1) + " 行位置"}
                                            value={line.location}
                                            disabled={sourceLocked || !editableOriginal}
                                            maxLength={200}
                                            onChange={(e) => updateLine(i, { location: e.target.value })}
                                        />
                                        <Checkbox checked={line.locked} disabled={sourceLocked} onChange={(e) => updateLine(i, { locked: e.target.checked })}>
                                            保留原文
                                        </Checkbox>
                                        {editableOriginal && <Button disabled={sourceLocked} size="small" aria-label={"移除第 " + (i + 1) + " 行"} type="text" icon={<X size={14} />} onClick={() => updateLines(lines.filter((_, n) => i !== n))} />}
                                    </div>
                                    <Input.TextArea
                                        autoSize={{ minRows: 1, maxRows: 4 }}
                                        aria-label={"第 " + (i + 1) + " 行原文"}
                                        placeholder="原文"
                                        maxLength={2000}
                                        disabled={sourceLocked || !editableOriginal}
                                        value={line.original}
                                        onChange={(e) => updateLine(i, { original: e.target.value })}
                                    />
                                    {!line.locked && (
                                        <Input.TextArea
                                            autoSize={{ minRows: 1, maxRows: 4 }}
                                            aria-label={"第 " + (i + 1) + " 行译文"}
                                            maxLength={2000}
                                            disabled={disabled}
                                            placeholder={translationLanguage(language) + "译文"}
                                            value={texts[i] ?? ""}
                                            onChange={(e) => changeText(i, e.target.value)}
                                        />
                                    )}
                                    {!line.locked && !!texts[i] && numberMismatch(line.original, texts[i]) && <small role="alert">数值、币种或单位有变化，请核对。</small>}
                                </div>
                            );
                        })}
                    </div>
                    <div className="ec-trans-actions">
                        {editableOriginal && (
                            <Button
                                size="small"
                                icon={<Plus size={14} />}
                                disabled={sourceLocked || lines.length >= 100}
                                onClick={() => {
                                    setOnlyIssues(false);
                                    updateLines([...lines, { original: "", location: "画面中", locked: false }]);
                                }}
                            >
                                手动添行
                            </Button>
                        )}
                        {!image.recognized && (
                            <Button disabled={disabled} onClick={() => updateLines([])}>
                                无需翻译，跳过
                            </Button>
                        )}
                        {image.recognized && !lines.length && (
                            <Button size="small" disabled={disabled} onClick={() => update({ ...image, recognized: false, detect: undefined, lines: [], targets: [] })}>
                                重新识别本图
                            </Button>
                        )}
                        {hasDraft && (
                            <Popconfirm title="清除该图的所有语言译稿并重新核对原文？" description="已有译图仍保留在素材库，重新调用模型需重新核价。" onConfirm={() => updateLines(lines)}>
                                <Button size="small" disabled={disabled}>
                                    重新校对原文
                                </Button>
                            </Popconfirm>
                        )}
                        {texts.length > 0 && (
                            <Popconfirm title="清除当前语言译稿？" description="可以重新填写或核价翻译。已有图片仍保留在素材库。" onConfirm={() => update(editedTarget(image, target, []))}>
                                <Button disabled={disabled} size="small">
                                    重填本语言
                                </Button>
                            </Popconfirm>
                        )}
                        {target.resultResourceId && (
                            <Popconfirm title="按相同译稿重新制作？" description="原译图仍留在素材库。再次制作需要重新核价。" onConfirm={() => update(editedTarget(image, target, texts))}>
                                <Button disabled={disabled} size="small">
                                    重做本张
                                </Button>
                            </Popconfirm>
                        )}
                    </div>
                    {target.resultResourceId && <small>修改译文会撤下该语言的当前译图，原文件仍留在素材库。</small>}
                    {image.deliverableId && !!lines.length && (
                        <Checkbox disabled={disabled || !!target.resultResourceId} checked={!!target.useModel} onChange={(e) => update(replaceTarget(image, { ...target, useModel: e.target.checked, render: undefined }))}>
                            本图改用模型编辑（默认复用底图免费排版）
                        </Checkbox>
                    )}
                </section>
            </div>
            <div className="ec-trans-actions">
                <Input className="ec-trans-wide" aria-label="批量保护词" placeholder="品牌或型号，按完整片段匹配" value={term} disabled={disabled} onChange={(e) => setTerm(e.target.value)} />
                <Button disabled={disabled || !canLock} onClick={lock}>
                    锁定含该词的整行
                </Button>
                <small>只处理尚无译稿的图片</small>
            </div>
            {!!reuse.count && (
                <div className="ec-trans-actions">
                    <Button disabled={disabled} onClick={() => edit(reuse.batch)}>
                        复用已确认{translationLanguage(language)}译文 · {reuse.count} 张
                    </Button>
                    <small>仅填充本批中原文全部匹配且译法唯一的空白译稿，保存前请校对。</small>
                </div>
            )}
        </div>
    );
}
