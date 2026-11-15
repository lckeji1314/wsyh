import { getAdminSkillFile, listAdminSkillFiles, listAdminSkills } from "@/services/api/admin-skills";
import { addSkill, getSkillFile, listAddedSkills, listSkillFiles, listSkills } from "@/services/api/skills";

export type SkillSource = "library";
export type SkillSourceRef = { source: SkillSource; skillId: string; skillName?: string; path: string; excerpt?: string; fileSha256: string };
export type SkillSourceItem = { skillId: string; skillName: string; description: string; version: string; contentHash: string; isAdded: boolean; enabled: boolean };
export type SkillSourceDirectory = { skills: SkillSourceItem[]; hasMore: boolean };
export const SKILL_SOURCE_MAX_REFS = 8;
export const SKILL_SOURCE_MAX_BYTES = 32000;

export function skillSourceRefKey(ref: SkillSourceRef) {
    return JSON.stringify([ref.source, ref.skillId, ref.path, ref.excerpt ?? null]);
}

export function mergeSkillSourceRefs(...groups: ReadonlyArray<readonly SkillSourceRef[] | undefined>): SkillSourceRef[] {
    const refs = new Map<string, SkillSourceRef>();
    for (const group of groups) for (const ref of group || []) refs.set(skillSourceRefKey(ref), ref);
    return [...refs.values()];
}

export async function listSkillSources(_source: SkillSource, options: { admin?: boolean; installedOnly?: boolean; query?: string; page?: number } = {}): Promise<SkillSourceDirectory> {
    const query = options.query?.trim().toLocaleLowerCase() || "";
    if (options.admin) {
        const result = await listAdminSkills({ status: "enabled", keyword: query, page: options.page || 1, pageSize: 40 });
        return { skills: result.skills.filter((skill) => !skill.isPrivate).map((skill) => ({ ...skill, enabled: skill.enabled, isAdded: true })), hasMore: result.page * result.pageSize < result.total };
    }
    const installed = (await listAddedSkills()).skills.filter((skill) => skill.isAdded && (!query || `${skill.skillName} ${skill.description}`.toLocaleLowerCase().includes(query)));
    if (options.installedOnly) return { skills: installed.map((skill) => ({ ...skill, enabled: true })), hasMore: false };
    const market = await listSkills({ scope: "public", search: query, page: options.page || 1, pageSize: 40 });
    const installedIds = new Set(installed.map((skill) => skill.skillId));
    const byId = new Map([...((options.page || 1) === 1 ? installed : []), ...market.skills.filter((skill) => skill.status === 1)].map((skill) => [skill.skillId, { ...skill, isAdded: skill.isAdded || installedIds.has(skill.skillId), enabled: true }]));
    return { skills: [...byId.values()], hasMore: market.hasMore };
}

export function listSkillSourceFiles(_source: SkillSource, id: string, admin = false) {
    return admin ? listAdminSkillFiles(id) : listSkillFiles(id);
}

export function getSkillSourceFile(_source: SkillSource, id: string, path: string, admin = false) {
    return admin ? getAdminSkillFile(id, path) : getSkillFile(id, path);
}

export async function installSkillSource(_source: SkillSource, id: string) {
    await addSkill(id);
}
