import { getAdminSkillFile, listAdminSkillFiles, listAdminSkills } from "@/services/api/admin-skills";
import { listEcommerceManagedSkills } from "@/services/api/ecommerce-skills";
import { http } from "@/services/api/request";
import { addSkill, getSkillFile, listAddedSkills, listSkillFiles, listSkills, type SkillPackageFile, type SkillPackageFileContent } from "@/services/api/skills";

export type SkillSource = "ecommerce" | "library";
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

export async function listSkillSources(source: SkillSource, options: { admin?: boolean; installedOnly?: boolean; query?: string; page?: number } = {}): Promise<SkillSourceDirectory> {
    const query = options.query?.trim().toLocaleLowerCase() || "";
    if (source === "ecommerce") {
        const skills: SkillSourceItem[] = options.admin
            ? (await listEcommerceManagedSkills()).skills.map((skill) => ({ skillId: skill.id, skillName: skill.name, description: skill.description, version: skill.version, contentHash: skill.contentHash, isAdded: true, enabled: skill.enabled }))
            : (await http.get<{ skills: SkillSourceItem[] }>("/ecommerce/skills")).skills;
        return { skills: skills.filter((skill) => skill.enabled && (!options.installedOnly || skill.isAdded) && (!query || `${skill.skillName} ${skill.description}`.toLocaleLowerCase().includes(query))), hasMore: false };
    }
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

function sourcePath(source: SkillSource, id: string, admin = false) {
    return `${admin ? "/admin" : ""}/${source === "ecommerce" ? "ecommerce/skills" : "skills"}/${encodeURIComponent(id)}`;
}

export function listSkillSourceFiles(source: SkillSource, id: string, admin = false) {
    if (source === "library") return admin ? listAdminSkillFiles(id) : listSkillFiles(id);
    return http.get<{ files: SkillPackageFile[] }>(`${sourcePath(source, id, admin)}/files`);
}

export function getSkillSourceFile(source: SkillSource, id: string, path: string, admin = false) {
    if (source === "library") return admin ? getAdminSkillFile(id, path) : getSkillFile(id, path);
    return http.get<{ file: SkillPackageFileContent }>(`${sourcePath(source, id, admin)}/file`, { params: { path } });
}

export async function installSkillSource(source: SkillSource, id: string) {
    if (source === "library") await addSkill(id);
    else await http.post(`${sourcePath(source, id)}/add`);
}
