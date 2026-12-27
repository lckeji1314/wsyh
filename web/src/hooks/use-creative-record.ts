import { useQuery } from "@tanstack/react-query";
import { getActiveUserScope } from "@/lib/user-scope";
import { getCreativeRecord, type CreativeRecord } from "@/services/api/creative-library";
import { getMCPWork } from "@/services/api/mcp-work";

// 只读当前记录。回到页面时核对版本，仅在等待结果时轮询，不触发任务提交或续做。
export function useCreativeRecord<T>(id: string | undefined, waiting: (record: CreativeRecord<T>) => boolean) {
    return useQuery({
        queryKey: ["creative-library", getActiveUserScope(), "record", id],
        enabled: !!id,
        queryFn: ({ signal }) => getCreativeRecord<T>(id!, signal),
        staleTime: 0,
        gcTime: 0,
        refetchOnWindowFocus: true,
        refetchInterval: ({ state }) => (state.status === "success" && state.data && waiting(state.data) ? 5_000 : false),
    });
}

type CreativeTask = { state: string; taskId?: string; operationId?: string; mcpWorkId?: string };

// 返回可由网页手动核对的行。工作单托管期间，只有服务端能更新创作记录的版本。
export async function manualSyncRows<T extends CreativeTask>(record: CreativeRecord<unknown>, rows: T[], refetch: (options: { throwOnError: true }) => Promise<{ data?: CreativeRecord<unknown> }>, signal: AbortSignal): Promise<T[] | undefined> {
    const managed = rows.filter((row) => row.state === "pending" && row.mcpWorkId !== undefined);
    if (!managed.length) return rows;
    const workId = managed[0].mcpWorkId;
    if (!workId || managed.some((row) => row.mcpWorkId !== workId || !row.taskId || row.taskId !== row.operationId)) throw new Error("工作单与待同步任务不匹配，请在任务中心核对");
    const work = await getMCPWork(workId, signal);
    signal.throwIfAborted();
    const { data: latest } = await refetch({ throwOnError: true });
    signal.throwIfAborted();
    if (latest?.id !== record.id || latest.version !== record.version || (work.status !== "failed" && work.status !== "completed")) return;
    // 写回冲突时，原记录可能仍带有工作单标记。仅在同一批任务已结束并且写回失败时接管。
    const receipt = work.result as { recordId?: string; taskIds?: unknown; writebackStatus?: string } | undefined;
    const taskIds = receipt?.taskIds;
    const tool = record.kind === "performance" ? "persona_generate" : "remake_produce";
    if (work.id !== workId || work.sourceType !== "mcp" || work.toolName !== tool || receipt?.recordId !== record.id || !Array.isArray(taskIds) || managed.some((row) => !taskIds.includes(row.taskId))) {
        throw new Error("工作单回执与当前记录不匹配，请在任务中心核对");
    }
    if (receipt.writebackStatus !== "failed") return;
    return rows.map((row) => (row.mcpWorkId === workId ? { ...row, mcpWorkId: undefined } : row));
}
