import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button, Select } from "antd";
import { CachedResourceImage } from "@/components/cached-resource-image";
import { WorkspacePage } from "@/components/layout/workspace-page";
import { WorkspaceErrorState, WorkspaceLoadingState } from "@/components/layout/workspace-state";
import { createClientUUID } from "@/lib/client-id";
import { getEcommerceVideoContext, type EcommerceVideoContext } from "@/services/api/ecommerce";
import { resourceStorageKey } from "@/services/api/resources";
import type { WorkbenchReferenceRole } from "@/services/api/workbench";
import { useUserStore } from "@/stores/use-user-store";
import { WorkbenchPage } from "../workbench/image-workbench-page";
import { labelOf, platforms } from "./catalog";
import "./product-video-workbench.css";

type Props = {
    ecommerceProjectId: string;
    revision: number;
    activeRoundId: string;
    firstFrameRequest?: { id: string; resourceId: string };
    active: boolean;
    onProductImages: () => void;
};

export default function ProductVideoWorkbench({ ecommerceProjectId, revision, activeRoundId, firstFrameRequest, active, onProductImages }: Props) {
    const userId = useUserStore((state) => state.user?.id || "");
    const [skuId, setSkuId] = useState("");
    const [referenceRequest, setReferenceRequest] = useState<{ id: string; resourceId: string; kind: "image"; role: WorkbenchReferenceRole }>();
    const [settingsRequest, setSettingsRequest] = useState<{ id: string; prompt?: string; ratio?: string }>();
    const [lastContext, setLastContext] = useState<EcommerceVideoContext>();
    const context = useQuery({ queryKey: ["ecommerce-video-context", userId, ecommerceProjectId, revision, activeRoundId], queryFn: ({ signal }) => getEcommerceVideoContext(ecommerceProjectId, signal), enabled: active && Boolean(userId) });
    useEffect(() => {
        if (context.data?.projectId === ecommerceProjectId && context.data.revision === revision && context.data.activeRoundId === activeRoundId) setLastContext(context.data);
    }, [context.data, ecommerceProjectId, revision, activeRoundId]);
    const value = context.data || lastContext;
    const stale = context.data && (context.data.revision !== revision || context.data.activeRoundId !== activeRoundId);
    const ready = Boolean(context.data && !stale && !context.error);
    const status = context.isPending ? (
        <WorkspacePage>
            <WorkspaceLoadingState label="正在读取当前商品素材" rows={3} />
        </WorkspacePage>
    ) : !ready ? (
        <WorkspacePage>
            <WorkspaceErrorState
                title={stale ? "商品内容已更新" : "商品视频资料读取失败"}
                description={stale ? "请返回商品图片页重新保存，再进入视频创作。" : context.error instanceof Error ? context.error.message : "请返回商品图片页重试。"}
                actionLabel={stale ? "返回商品图片" : "重试"}
                onRetry={stale ? onProductImages : () => void context.refetch()}
            />
        </WorkspacePage>
    ) : null;
    if (!value) return status;
    const sku = value.skus.find((item) => item.id === skuId);
    const claims = [value.claims.trim(), sku?.claims.trim()].filter(Boolean).join("\n");
    const ratio = ["douyin", "kuaishou", "tiktok", "video-shop", "wechat-shop", "xiaohongshu"].includes(value.platform) ? "9:16" : "16:9";
    const media = value.media.filter((item) => !item.skuId || !sku || item.skuId === sku.id);
    const panel = (
        <section className="commerce-video-context" aria-label="当前商品资料">
            <header>
                <strong>{value.productName || "当前商品"}</strong>
                <span>{labelOf(platforms, value.platform)}</span>
            </header>
            {value.skus.length > 0 ? (
                <Select className="w-full" aria-label="商品视频 SKU" value={sku?.id || ""} options={[{ value: "", label: "商品通用资料" }, ...value.skus.map((item) => ({ value: item.id, label: item.name || item.id }))]} onChange={setSkuId} />
            ) : null}
            <details open>
                <summary>
                    商品原图与本轮作品 <span>{media.length}</span>
                </summary>
                {media.length ? (
                    <div className="commerce-video-media-list">
                        {media.map((item) => (
                            <div className="commerce-video-media-item" key={item.resourceId}>
                                <CachedResourceImage storageKey={resourceStorageKey(item.resourceId)} variant="thumbnail" alt={item.name} loading="lazy" />
                                <div>
                                    <span className="commerce-video-media-name" title={item.name}>
                                        {item.name}
                                    </span>
                                    <small>{item.source === "generated" ? "本轮作品" : "商品原图"}</small>
                                    <div className="commerce-video-media-actions">
                                        {(
                                            [
                                                ["first_frame", "首帧"],
                                                ["last_frame", "尾帧"],
                                                ["reference", "参考"],
                                            ] as const
                                        ).map(([role, label]) => (
                                            <Button size="small" key={role} onClick={() => setReferenceRequest({ id: createClientUUID(), resourceId: item.resourceId, kind: "image", role })}>
                                                {label}
                                            </Button>
                                        ))}
                                    </div>
                                </div>
                            </div>
                        ))}
                    </div>
                ) : (
                    <p>当前没有可用图片。返回商品图片页上传素材或完成生成后再选取。</p>
                )}
            </details>
            <details>
                <summary>用户填写的卖点</summary>
                <p className="commerce-video-claims">{claims || "还没有填写商品卖点。AI 分析中的推断不会自动加入。"}</p>
                <Button
                    size="small"
                    disabled={!claims}
                    onClick={() =>
                        setSettingsRequest({
                            id: createClientUUID(),
                            prompt: [
                                `为${value.productName || "当前商品"}${sku ? `（${sku.name}）` : ""}制作商品展示视频。`,
                                "仅使用用户已填写的以下信息，不补充未经确认的性能、认证或优惠承诺：",
                                claims,
                                "保持参考图中的商品外形、包装和品牌标识一致。",
                            ].join("\n"),
                        })
                    }
                >
                    将卖点用于视频描述
                </Button>
                <p>此操作会替换当前视频描述；应用后可继续编辑。</p>
            </details>
            <div className="commerce-video-recommendation">
                <span>推荐画幅 {ratio}</span>
                <Button size="small" onClick={() => setSettingsRequest({ id: createClientUUID(), ratio })}>
                    应用画幅
                </Button>
            </div>
            <p>仅作创作建议，应用后仍可按模型与投放需求调整。</p>
        </section>
    );
    return (
        <>
            {status}
            <div className="commerce-video-workspace" hidden={!ready} inert={!ready}>
                <WorkbenchPage
                    kind="video"
                    ecommerceProjectId={ecommerceProjectId}
                    commerceContext={{ projectId: value.projectId, revision: value.revision, activeRoundId: value.activeRoundId }}
                    firstFrameRequest={firstFrameRequest}
                    referenceRequest={referenceRequest}
                    settingsRequest={settingsRequest}
                    commercePanel={panel}
                    active={active && ready}
                    onProductImages={onProductImages}
                />
            </div>
        </>
    );
}
