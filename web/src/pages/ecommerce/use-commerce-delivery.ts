import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getActiveUserScope } from "@/lib/user-scope";
import { adoptEcommerceDeliverable, listEcommerceDeliverables, verifyEcommerceDeliverySelection, type EcommerceDeliverable } from "@/services/api/ecommerce-delivery";
import type { EcommercePlanImage } from "@/services/api/ecommerce";
import type { GenerationTask } from "@/services/api/task-center";
import { parseBackendGenerationResult } from "@/services/api/generation-task";
import { resourceIdFromStorageKey } from "@/services/api/resources";
import type { EcommerceExportItem } from "./export";
import { commerceSlotKey } from "./continuation";

type Catalogue = { key: string; records: EcommerceDeliverable[]; error?: string };

function recordKey(row: EcommerceDeliverable) {
    return commerceSlotKey({ roundId: row.roundId, id: row.imageId || "", taskId: row.taskId }, "", row.outputIndex ?? 0);
}

export function useCommerceDelivery(scope: string, projectId: string | undefined, tasks: Record<string, GenerationTask>, activeRoundId?: string, projectRevision?: number) {
    const key = JSON.stringify([scope, projectId, activeRoundId]);
    const [refresh, setRefresh] = useState(0);
    const [catalogue, setCatalogue] = useState<Catalogue>();
    const [switching, setSwitching] = useState(false);
    const sequence = useRef(0);
    const lock = useRef(false);
    const reload = useCallback(() => {
        setCatalogue(undefined);
        setRefresh((n) => n + 1);
    }, []);
    useEffect(() => {
        const run = ++sequence.current;
        const controller = new AbortController();
        if (!projectId || scope !== getActiveUserScope()) return;
        const live = () => run === sequence.current && !controller.signal.aborted && scope === getActiveUserScope();
        void listEcommerceDeliverables(projectId, controller.signal)
            .then((records) => {
                if (!live()) return;
                if (
                    !Array.isArray(records) ||
                    records.some(
                        (row) =>
                            row.projectId !== projectId ||
                            !row.imageId ||
                            !row.taskId ||
                            !row.assetId ||
                            !row.resourceId ||
                            !row.sourceResourceId ||
                            !row.id ||
                            !row.layout?.copy ||
                            !Number.isSafeInteger(row.version) ||
                            row.version < 1 ||
                            !Number.isSafeInteger(row.outputIndex ?? 0) ||
                            (row.outputIndex ?? 0) < 0 ||
                            !Number.isSafeInteger(row.selectionRevision ?? 0) ||
                            (row.selectionRevision ?? 0) < 0,
                    )
                )
                    throw new Error("成品清单与当前商品不符");
                setCatalogue({ key, records });
            })
            .catch((cause) => {
                if (live()) setCatalogue({ key, records: [], error: cause instanceof Error ? cause.message : "成品版本读取失败" });
            });
        return () => {
            controller.abort();
            sequence.current++;
        };
    }, [scope, key, projectId, refresh]);
    const current = catalogue?.key === key ? catalogue : undefined;
    const bySlot = useMemo(() => {
        const groups = new Map<string, EcommerceDeliverable[]>();
        for (const row of current?.records || []) {
            const id = recordKey(row);
            const items = groups.get(id) || [];
            items.push(row);
            groups.set(id, items);
        }
        return groups;
    }, [current]);
    const error = useMemo(() => {
        if (current?.error) return current.error;
        for (const rows of bySlot.values()) {
            const selected = rows.filter((v) => v.adopted);
            if (selected.length > 1 || rows.some((v) => v.selectionRevision !== rows[0].selectionRevision)) return "成品版本已变化，请重新读取后再交付";
            const task = tasks[rows[0].taskId];
            if (!selected.length || !task || task.status !== "succeeded") continue;
            try {
                const source = resourceIdFromStorageKey(parseBackendGenerationResult(task).images?.[selected[0].outputIndex ?? 0]?.storageKey);
                if (source && source !== selected[0].sourceResourceId) return "成品对应的原图已变化，请重新核对";
            } catch {
                return "无法核验成品对应的原图";
            }
        }
    }, [current, bySlot, tasks]);
    const target = useCallback(
        (image: EcommercePlanImage) => ({
            roundId: image.roundId || activeRoundId || "",
            imageId: image.id,
            taskId: image.taskId || "",
            outputIndex: image.taskId ? (tasks[image.taskId]?.outputs?.find((v) => v.materializedAssetId)?.outputIndex ?? 0) : 0,
        }),
        [activeRoundId, tasks],
    );
    const slotKey = useCallback((image: EcommercePlanImage) => commerceSlotKey(image, activeRoundId, target(image).outputIndex), [target, activeRoundId]);
    const versions = useCallback((image: EcommercePlanImage) => bySlot.get(slotKey(image)) ?? [], [bySlot, slotKey]);
    const adopted = useCallback((image: EcommercePlanImage) => versions(image).find((row) => row.adopted), [versions]);
    const revision = useCallback((image: EcommercePlanImage) => versions(image)[0]?.selectionRevision ?? 0, [versions]);
    const resolve = useCallback(
        (source: EcommerceExportItem): EcommerceExportItem => {
            const { image } = source;
            const result = adopted(image);
            return {
                ...source,
                outputIndex: target(image).outputIndex,
                selectionKey: slotKey(image),
                selectionRevision: revision(image),
                sourceResourceId: source.resourceId,
                ...(result ? { resourceId: result.resourceId, assetId: result.assetId, deliverableId: result.id, deliveryCopy: result.layout.copy } : {}),
            };
        },
        [target, slotKey, revision, adopted],
    );
    const saved = useCallback(
        (row: EcommerceDeliverable) => {
            if (!projectId || row.projectId !== projectId || getActiveUserScope() !== scope) return;
            ++sequence.current;
            setCatalogue((old) => {
                if (!old || old.key !== key) return old;
                return { key, records: [row, ...old.records.filter((v) => v.id !== row.id).map((v) => (recordKey(v) === recordKey(row) ? { ...v, adopted: false, selectionRevision: row.selectionRevision } : v))] };
            });
        },
        [key, scope, projectId],
    );
    const ready = !!projectId && !!current && !error && !switching;
    const adopt = async (image: EcommercePlanImage, deliverableId: string) => {
        if (!ready || !projectId || lock.current || getActiveUserScope() !== scope) return;
        const history = versions(image);
        if (!history.length || (deliverableId && !history.some((v) => v.id === deliverableId))) throw new Error("成品版本已变化，请刷新");
        const previousDeliverableId = adopted(image)?.id || "";
        if (previousDeliverableId === deliverableId) return;
        const run = sequence.current;
        lock.current = true;
        setSwitching(true);
        try {
            await adoptEcommerceDeliverable(projectId, {
                ...target(image),
                deliverableId,
                projectRevision,
                sourceResourceId: history[0].sourceResourceId,
                expectedSelectionRevision: revision(image),
                expectedVersion: Math.max(...history.map((v) => v.version)),
                previousDeliverableId,
            });
        } finally {
            lock.current = false;
            setSwitching(false);
            if (sequence.current === run && getActiveUserScope() === scope) reload();
        }
    };
    // The server checks the exact versions the user saw. A stale tab must not
    // silently transfer a newly adopted layout or an obsolete original.
    const verify = async (items: readonly EcommerceExportItem[]) => {
        if (!ready || !projectId || lock.current || scope !== getActiveUserScope() || !items.length) throw new Error("请等成品清单载入后重新选择");
        const checks = items.map((item) => {
            const selected = adopted(item.image);
            const source = target(item.image);
            if (
                !source.imageId ||
                !source.taskId ||
                item.selectionKey !== slotKey(item.image) ||
                item.selectionRevision !== revision(item.image) ||
                item.deliverableId !== selected?.id ||
                item.outputIndex !== source.outputIndex ||
                (selected && (selected.assetId !== item.assetId || selected.resourceId !== item.resourceId))
            )
                throw new Error("作品已变化，请重新选择交付版本");
            return { ...source, expectedSelectionRevision: item.selectionRevision, deliverableId: item.deliverableId ?? "", sourceResourceId: item.sourceResourceId ?? "" };
        });
        const run = sequence.current;
        try {
            await verifyEcommerceDeliverySelection(projectId, checks);
        } catch (cause) {
            if (run === sequence.current && getActiveUserScope() === scope) reload();
            throw cause;
        }
        if (run !== sequence.current || lock.current || getActiveUserScope() !== scope) throw new Error("作品或账号已变化，请重新核对成品");
    };
    return { key, ready, error, slotKey, versions, adopted, revision, resolve, saved, adopt, verify, reload, records: current?.records };
}
export type CommerceDeliveryState = ReturnType<typeof useCommerceDelivery>;
