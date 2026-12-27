import { http } from "./request";

export type CreativeKind = "persona" | "performance" | "remake" | "template";

export type CreativeRecord<T> = {
    id: string;
    kind: CreativeKind;
    name: string;
    version: number;
    data: T;
    createdAt: string;
    updatedAt: string;
};

type CreativeInput<T> = Pick<CreativeRecord<T>, "kind" | "name" | "data"> & Partial<Pick<CreativeRecord<T>, "id" | "version">>;

const library = "/creative-library";

export function listCreativeRecords<T>(kind: CreativeKind, signal?: AbortSignal) {
    return http.get<CreativeRecord<T>[]>(library, { params: { kind }, signal });
}

export function listCreativeVersions<T>(id: string, signal?: AbortSignal) {
    return http.get<CreativeRecord<T>[]>(`${library}/${encodeURIComponent(id)}/versions`, { signal });
}

export async function getCreativeRecord<T>(id: string, signal?: AbortSignal) {
    if (!/^[\w-]{1,64}$/.test(id)) throw new Error("创作记录编号无效");
    // 版本接口按版本倒序返回，复刻方案和制作进度只保留最新一版。
    const [latest] = await listCreativeVersions<T>(id, signal);
    if (latest?.id !== id || !Number.isSafeInteger(latest.version) || latest.version < 1) throw new Error("无法读取该创作记录");
    return latest;
}

export function saveCreativeRecord<T>({ id, version, kind, name, data }: CreativeInput<T>) {
    if (!id && !version) return http.post<CreativeRecord<T>>(library, { kind, name, data });
    if (!id || !version) throw new Error("缺少记录编号或版本，请重新打开后再保存");
    return http.put<CreativeRecord<T>>(`${library}/${encodeURIComponent(id)}`, { kind, name, data, version });
}

export function deleteCreativeRecord(id: string, version: number) {
    return http.delete<void>(`${library}/${encodeURIComponent(id)}`, { params: { version } });
}
