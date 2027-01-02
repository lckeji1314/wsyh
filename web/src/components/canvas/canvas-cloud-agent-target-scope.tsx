import { Button } from "antd";
import { Scan, ScanEye, SquarePen } from "lucide-react";
import type { AgentTargetScope } from "@/services/api/agent";
import { AGENT_TARGET_LIMIT } from "@/lib/canvas/agent-target-scope";

type Props = {
    count: number;
    locked?: AgentTargetScope;
    disabled: boolean;
    locking: boolean;
    readOnly: boolean;
    hasContext: boolean;
    onLock: (mode: AgentTargetScope["mode"]) => void;
    onClear: () => void;
};

export function AgentTargetScopeBar({ count, locked, disabled, locking, readOnly, hasContext, onLock, onClear }: Props) {
    if (locked)
        return (
            <div role="status" className="flex flex-wrap items-center gap-1 text-xs">
                <Scan className="size-4 shrink-0" aria-hidden="true" />
                <span>
                    已锁定 {locked.nodeIds.length} 个节点 · {locked.mode === "analyze" ? "仅分析" : "限定修改"}
                    {locked.kind === "region" ? " · 框选区域" : ""} · 版本 {locked.canvasRevision}
                    {locked.mode === "edit" ? (locked.kind === "region" ? " · 新节点需完整放在区域内" : " · 仅可修改指定节点") : ""}
                </span>
                <Button size="small" type="link" onClick={onClear} disabled={disabled}>
                    解除范围
                </Button>
            </div>
        );
    if (count === 0) return null;
    if (!hasContext || count > AGENT_TARGET_LIMIT)
        return (
            <div role="status" className="text-xs" style={{ color: "var(--status-warning)" }}>
                {!hasContext ? "启用画布上下文后可锁定选区" : "精确操作限 100 个节点，请缩小选区"}
            </div>
        );
    return (
        <div className="flex flex-wrap items-center gap-1" role="group" aria-label="精确操作">
            <Button aria-label="锁定选区分析" size="small" disabled={disabled || locking} icon={<ScanEye className="size-3.5" aria-hidden="true" />} onClick={() => onLock("analyze")}>
                仅分析选区
            </Button>
            <Button
                aria-label="锁定选区修改"
                size="small"
                disabled={disabled || locking || readOnly}
                title={readOnly ? "请先切换为请求审批权限" : "仅修改锁定的节点和关联范围"}
                icon={<SquarePen className="size-3.5" aria-hidden="true" />}
                onClick={() => onLock("edit")}
            >
                限定修改
            </Button>
            {locking && (
                <span role="status" className="text-xs">
                    正在核对画布…
                </span>
            )}
        </div>
    );
}
