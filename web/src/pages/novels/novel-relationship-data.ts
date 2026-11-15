import type { NovelPlanDraft, NovelPlanNode, NovelPlanReference } from "@/services/api/novel";

export type NovelRelationshipSource = "draft" | "confirmed";
export type NovelRelationshipIssue = {
    code: "missing" | "unconfirmed" | "changed" | "stale";
    nodeId: string;
    title: string;
    referenceRevision?: number;
    referenceSource?: NovelRelationshipSource;
    currentRevision?: number;
};
type NovelRelationshipEntity = {
    id: string;
    title: string;
    fields: Record<string, string>;
    revision: number;
    confirmation: "unconfirmed" | "changed" | "confirmed";
    referenceIds: string[];
    issues: NovelRelationshipIssue[];
};
export type NovelRelationshipCharacter = NovelRelationshipEntity & { kind: "character" };
export type NovelRelationshipRecord = NovelRelationshipEntity & { kind: "relationship"; characterIds: string[] };
export type NovelRelationshipLink = { relationshipId: string; characterId: string };
export type NovelRelationshipProjection = {
    source: NovelRelationshipSource;
    characters: NovelRelationshipCharacter[];
    relationships: NovelRelationshipRecord[];
    links: NovelRelationshipLink[];
    omittedUnconfirmed: { characters: number; relationships: number };
};

const confirmed = (node: NovelPlanNode) => node.confirmed !== null && node.confirmedRevision > 0;
const sourceDraft = (node: NovelPlanNode, source: NovelRelationshipSource): NovelPlanDraft | null => (source === "draft" ? node.draft : confirmed(node) ? node.confirmed : null);
const sourceReferences = (node: NovelPlanNode, source: NovelRelationshipSource): NovelPlanReference[] => (source === "draft" ? node.upstreamRefs : node.confirmedUpstreamRefs);

export function projectNovelRelationships(nodes: readonly NovelPlanNode[], source: NovelRelationshipSource): NovelRelationshipProjection {
    const byId = new Map(nodes.map((node) => [node.id, node]));
    const stale = new Set<string>();
    const dependents = new Map<string, Set<string>>();
    for (const node of byId.values()) {
        if (!sourceDraft(node, source)) continue;
        for (const reference of sourceReferences(node, source)) {
            const target = byId.get(reference.nodeId);
            if (!target || target.revision !== reference.revision) stale.add(node.id);
            const owners = dependents.get(reference.nodeId) ?? new Set<string>();
            owners.add(node.id);
            dependents.set(reference.nodeId, owners);
        }
    }
    // Propagate invalidated inputs without recursion; imported historical references can form cycles.
    const queue = [...stale];
    for (let index = 0; index < queue.length; index += 1) {
        for (const id of dependents.get(queue[index]) ?? []) {
            if (stale.has(id)) continue;
            stale.add(id);
            queue.push(id);
        }
    }

    const issuesFor = (node: NovelPlanNode, draft: NovelPlanDraft): NovelRelationshipIssue[] => {
        const references = new Map(sourceReferences(node, source).map((reference) => [reference.nodeId, reference]));
        const ids = new Set([...draft.referenceIds, ...(draft.parentId ? [draft.parentId] : []), ...references.keys()]);
        const issues: NovelRelationshipIssue[] = [];
        for (const id of ids) {
            const target = byId.get(id);
            const reference = references.get(id);
            const targetDraft = target ? sourceDraft(target, source) : null;
            const issue = {
                nodeId: id,
                title: targetDraft?.title || reference?.title || (target ? "未确认档案" : "缺失档案"),
                referenceRevision: reference?.revision,
                referenceSource: reference?.source,
                currentRevision: target?.revision,
            };
            if (!target) {
                issues.push({ ...issue, code: "missing" });
                continue;
            }
            if (!confirmed(target) || target.confirmedRevision !== target.revision || reference?.source === "draft") issues.push({ ...issue, code: "unconfirmed" });
            if (reference && reference.revision !== target.revision) issues.push({ ...issue, code: "changed" });
            if (stale.has(id)) issues.push({ ...issue, code: "stale" });
        }
        return issues;
    };

    const characters: NovelRelationshipCharacter[] = [];
    const relationships: NovelRelationshipRecord[] = [];
    const omittedUnconfirmed = { characters: 0, relationships: 0 };
    for (const node of byId.values()) {
        if (node.kind !== "character" && node.kind !== "relationship") continue;
        const draft = sourceDraft(node, source);
        if (!draft) {
            omittedUnconfirmed[node.kind === "character" ? "characters" : "relationships"] += 1;
            continue;
        }
        const entity: NovelRelationshipEntity = {
            id: node.id,
            title: draft.title,
            fields: { ...draft.fields },
            revision: source === "draft" ? node.revision : node.confirmedRevision,
            confirmation: !confirmed(node) ? "unconfirmed" : node.revision !== node.confirmedRevision ? "changed" : "confirmed",
            referenceIds: [...new Set(draft.referenceIds)],
            issues: issuesFor(node, draft),
        };
        if (node.kind === "character") characters.push({ ...entity, kind: "character" });
        else relationships.push({ ...entity, kind: "relationship", characterIds: [] });
    }
    const characterIds = new Set(characters.map((character) => character.id));
    const links: NovelRelationshipLink[] = [];
    for (const relationship of relationships) {
        relationship.characterIds = relationship.referenceIds.filter((id) => characterIds.has(id));
        for (const characterId of relationship.characterIds) links.push({ relationshipId: relationship.id, characterId });
    }
    return { source, characters, relationships, links, omittedUnconfirmed };
}

export function filterNovelRelationships(projection: NovelRelationshipProjection, filters: { query?: string; characterId?: string } = {}): NovelRelationshipProjection {
    const query = filters.query?.trim().toLocaleLowerCase() ?? "";
    const characterId = filters.characterId ?? "";
    if (!query && !characterId) return projection;
    const matches = (entity: NovelRelationshipEntity) => !query || [entity.title, ...Object.values(entity.fields)].some((value) => value.toLocaleLowerCase().includes(query));
    const matchingCharacters = new Set(projection.characters.filter(matches).map((character) => character.id));
    const focusedRelationships = projection.relationships.filter((relationship) => !characterId || relationship.characterIds.includes(characterId));
    const relationships = focusedRelationships.filter((relationship) => matches(relationship) || relationship.characterIds.some((id) => matchingCharacters.has(id)));
    const characterIds = new Set(relationships.flatMap((relationship) => relationship.characterIds));
    const focusNeighborhood = new Set([characterId, ...focusedRelationships.flatMap((relationship) => relationship.characterIds)]);
    for (const id of matchingCharacters) {
        if (!characterId || focusNeighborhood.has(id)) characterIds.add(id);
    }
    const relationshipIds = new Set(relationships.map((relationship) => relationship.id));
    return {
        ...projection,
        characters: projection.characters.filter((character) => characterIds.has(character.id)),
        relationships,
        links: projection.links.filter((link) => relationshipIds.has(link.relationshipId) && characterIds.has(link.characterId)),
    };
}
