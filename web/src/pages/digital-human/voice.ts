import { queryOptions, useQuery } from "@tanstack/react-query";
import { audioCapabilityForConfig } from "@/lib/audio-generation";
import type { DigitalHumanProfile } from "@/lib/digital-human/profile";
import { appQueryClient } from "@/lib/query-client";
import { getActiveUserScope } from "@/lib/user-scope";
import { workspaceTeamId } from "@/lib/workspace-routes";
import { getVoiceLibrary, type VoiceLibrary, type VoiceSelection } from "@/services/api/voice-library";
import { ttsVoiceOptions } from "@/services/voice-generation";
import { type AiConfig, logicalModelIDForConfig, resolveModelRequestConfig } from "@/stores/use-config-store";

function voiceSelection(config: AiConfig, model: string): VoiceSelection | undefined {
    if (!model || workspaceTeamId || audioCapabilityForConfig(config, model)) return;
    const request = resolveModelRequestConfig(config, model);
    if (!request.channelId) return;
    const logicalModelId = logicalModelIDForConfig({ ...config, model });
    return logicalModelId ? { logicalModelId } : { channelId: request.channelId, model: request.model };
}

function voiceQuery(selection?: VoiceSelection, operation?: AbortSignal) {
    return queryOptions({
        queryKey: ["voice-profiles", getActiveUserScope(), selection],
        queryFn: ({ signal }) => getVoiceLibrary(selection!, operation ? AbortSignal.any([operation, signal]) : signal),
        enabled: !!selection,
        retry: false,
        staleTime: 0,
        refetchOnWindowFocus: true,
    });
}

function voiceChoices(config: AiConfig, model: string, person: DigitalHumanProfile, view?: VoiceLibrary) {
    const managed = !!view?.targetId;
    const presets = model ? ttsVoiceOptions(config, model) : [];
    const system = managed ? Object.entries(view?.system || {}).map(([value, label]) => ({ value, label })) : presets.map(({ value, label }) => ({ value, label }));
    const profiles = managed ? view.profiles.map((row) => ({ value: "profile:" + row.id, label: row.name + (row.expired ? "（已过期）" : ""), disabled: row.expired })) : [];
    // 只在档案没有指定音色时沿用原有预设。不能把失效的 ID 替换成列表中的第一个音色。
    const value = person.voiceId || person.presetVoice || (person.voiceLocked ? undefined : presets[0]?.value);
    const profile = profiles.find((row) => row.value === value);
    const preset = system.find((row) => row.value === value);
    const manual = !managed && person.voiceId && !person.voiceId.startsWith("profile:") ? person.voiceId : "";
    const label = value?.startsWith("profile:") ? (person.voiceId === value && !profile?.disabled ? profile?.label : undefined) : preset?.label || manual;
    const issue =
        person.voiceLocked && (!person.voiceModel || person.voiceModel !== model)
            ? "锁定的配音模型已不可用，请在「声线」中解锁并重新选择。"
            : label
              ? ""
              : profile?.disabled
                ? "音色已过期，请在「声线」中重新选择。"
                : "当前音色不可用，请在「声线」中重新选择。";
    return { managed, system, profiles, manual, value, label, issue };
}

export function usePersonaVoice(config: AiConfig, model: string, person: DigitalHumanProfile) {
    const selection = voiceSelection(config, model);
    const library = useQuery(voiceQuery(selection));
    const loading = !!selection && (library.isPending || library.isFetching);
    const error = !!selection && library.isError;
    const view = selection ? library.data : undefined;
    const choices = voiceChoices(config, model, person, view);
    const manager = selection && view?.targetId && !error ? { selection, targetId: view.targetId, view } : undefined;
    return { ...choices, manager, loading, error, retry: library.refetch };
}

// 历史作品重试也走这里。按整批重新读取一次，避免沿用过期的档案或已切换渠道的缓存。
export async function checkedPersonaVoice(config: AiConfig, model: string, person: DigitalHumanProfile, signal: AbortSignal) {
    const selection = voiceSelection(config, model);
    const view = selection ? await appQueryClient.fetchQuery(voiceQuery(selection, signal)) : undefined;
    signal.throwIfAborted();
    const voice = voiceChoices(config, model, person, view);
    if (voice.issue) throw new Error(voice.issue);
    return voice.value;
}
