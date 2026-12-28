import { Boxes, Check, Clapperboard, Megaphone, Palette, Puzzle, ShoppingBag, type LucideIcon } from "lucide-react";

const skillCategoryIcons: Record<string, LucideIcon> = {
    drama: Clapperboard,
    ecommerce: ShoppingBag,
    creative: Palette,
    social: Megaphone,
    others: Puzzle,
};

export function SkillCategoryIcon({ tag, size }: { tag: string; size?: number }) {
    const Icon = Object.hasOwn(skillCategoryIcons, tag) ? skillCategoryIcons[tag] : Boxes;
    return <Icon aria-hidden="true" size={size} />;
}

export function CreationSkillLabel({ name, tag, selected }: { name: string; tag: string; selected: boolean }) {
    return (
        <>
            <span className="creation-skill-check-slot" aria-hidden="true">
                {selected ? <Check aria-hidden="true" size={15} /> : <SkillCategoryIcon tag={tag} size={15} />}
            </span>
            <span>{name}</span>
        </>
    );
}
