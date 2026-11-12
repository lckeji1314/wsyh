import { Clapperboard, History, Image, Lightbulb, Plus, Save, SlidersHorizontal } from "lucide-react";
import { useLayoutEffect, useRef, type RefObject } from "react";
import { SegmentedControl } from "@/components/ui/base/segmented-control/segmented-control";
import { AntTooltip } from "@/components/ui/base/tooltip/ant-tooltip";

export function EcommerceComposerHeader({
    kind = "image",
    onShowImages,
    mode,
    onModeChange,
    onShowVideos,
    onSave,
    onHistory,
    onNew,
    saveDisabled,
    newDisabled,
    historyOpen,
    restoreFocus,
}: {
    kind?: "image" | "video";
    onShowImages?: () => void;
    mode: "agent" | "precision";
    onModeChange: (mode: "agent" | "precision") => void;
    onShowVideos?: () => void;
    onSave: () => void;
    onHistory: () => void;
    onNew: () => void;
    saveDisabled: boolean;
    newDisabled: boolean;
    historyOpen: boolean;
    restoreFocus: RefObject<boolean>;
}) {
    const modeRef = useRef<HTMLDivElement>(null);
    useLayoutEffect(() => {
        if (!restoreFocus.current) return;
        modeRef.current?.querySelector<HTMLButtonElement>('[role="radio"][aria-checked="true"]')?.focus({ preventScroll: true });
        restoreFocus.current = false;
    }, [mode, restoreFocus]);
    return (
        <>
            <header className="ecs-composer-head">
                <nav className="ecs-kind-switch" aria-label="创作类型">
                    <button type="button" className={kind === "image" ? "is-active" : ""} aria-pressed={kind === "image"} onClick={onShowImages}>
                        <Image size={15} aria-hidden="true" />
                        商品图片
                    </button>
                    {onShowVideos ? (
                        <AntTooltip title="切换到商品视频；也可从作品中选择图片作为首帧">
                            <button type="button" className={kind === "video" ? "is-active" : ""} aria-pressed={kind === "video"} onClick={onShowVideos}>
                                <Clapperboard size={15} aria-hidden="true" />
                                商品视频
                            </button>
                        </AntTooltip>
                    ) : null}
                </nav>
                <div className="ecs-head-actions">
                    <AntTooltip title="保存草稿">
                        <button type="button" className="ecs-icon-button" aria-label="保存草稿" disabled={saveDisabled} onClick={onSave}>
                            <Save size={16} aria-hidden="true" />
                        </button>
                    </AntTooltip>
                    <AntTooltip title="历史项目">
                        <button type="button" className="ecs-icon-button" aria-label="历史项目" aria-haspopup="dialog" aria-expanded={historyOpen} onClick={onHistory}>
                            <History size={16} aria-hidden="true" />
                        </button>
                    </AntTooltip>
                    <AntTooltip title="新建项目">
                        <button type="button" className="ecs-icon-button" aria-label="新建项目" disabled={newDisabled} onClick={onNew}>
                            <Plus size={16} aria-hidden="true" />
                        </button>
                    </AntTooltip>
                </div>
            </header>
            {kind === "image" ? (
                <div className="ecs-creation-mode" ref={modeRef}>
                    <SegmentedControl<"agent" | "precision">
                        block
                        ariaLabel="商品图片创作方式"
                        value={mode}
                        onChange={(value) => {
                            restoreFocus.current = true;
                            onModeChange(value);
                        }}
                        options={[
                            { value: "agent", label: "方案创作", icon: <Lightbulb size={15} strokeWidth={1.75} aria-hidden="true" />, title: "先选创意方向，再生成商品图" },
                            { value: "precision", label: "工具创作", icon: <SlidersHorizontal size={15} strokeWidth={1.75} aria-hidden="true" />, title: "选工具与预设，逐张优化出图" },
                        ]}
                    />
                    <p>{mode === "agent" ? "先选创意方向，再生成商品图" : "选工具与预设，逐张优化出图"}</p>
                </div>
            ) : null}
        </>
    );
}
