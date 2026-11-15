import { useId, useState } from "react";
import { Button, Collapse, Input, Space } from "antd";
import { BookOpen, Plus, Trash2, User } from "lucide-react";
import type { NovelCharacter, NovelWorldBible } from "@/services/api/novel";

const { TextArea } = Input;

type NovelWorldBibleEditorProps = {
    worldBible: NovelWorldBible;
    characters: NovelCharacter[];
    onWorldBibleChange: (worldBible: NovelWorldBible) => void;
    onCharactersChange: (characters: NovelCharacter[]) => void;
};

export function NovelWorldBibleEditor({ worldBible, characters, onWorldBibleChange, onCharactersChange }: NovelWorldBibleEditorProps) {
    const fieldId = useId();
    const [expandedCharacters, setExpandedCharacters] = useState<string[]>([]);

    const addCharacter = () => {
        const newChar: NovelCharacter = {
            id: `char_${Date.now()}`,
            name: "",
            personality: "",
            goal: "",
            relationships: "",
        };
        onCharactersChange([...characters, newChar]);
        setExpandedCharacters([...expandedCharacters, newChar.id]);
    };

    const updateCharacter = (id: string, field: keyof NovelCharacter, value: string) => {
        onCharactersChange(characters.map((char) => (char.id === id ? { ...char, [field]: value } : char)));
    };

    const removeCharacter = (id: string) => {
        onCharactersChange(characters.filter((char) => char.id !== id));
        setExpandedCharacters(expandedCharacters.filter((cid) => cid !== id));
    };

    return (
        <div className="space-y-4">
            <div className="space-y-3">
                <div>
                    <label htmlFor={`${fieldId}-core-worldview`} className="block text-sm font-medium mb-1.5">
                        <BookOpen className="inline size-3.5 mr-1" aria-hidden="true" />
                        核心世界观
                    </label>
                    <TextArea
                        id={`${fieldId}-core-worldview`}
                        value={worldBible.coreWorldview}
                        onChange={(e) => onWorldBibleChange({ ...worldBible, coreWorldview: e.target.value })}
                        placeholder="描述这个世界的基本设定、背景故事、时代背景等..."
                        autoSize={{ minRows: 3, maxRows: 8 }}
                        maxLength={2000}
                        showCount
                    />
                </div>

                <div>
                    <label htmlFor={`${fieldId}-power-system`} className="block text-sm font-medium mb-1.5">
                        力量体系 / 核心规则
                    </label>
                    <TextArea
                        id={`${fieldId}-power-system`}
                        value={worldBible.powerSystem}
                        onChange={(e) => onWorldBibleChange({ ...worldBible, powerSystem: e.target.value })}
                        placeholder="修仙等级、魔法体系、科技树、社会阶层等..."
                        autoSize={{ minRows: 2, maxRows: 6 }}
                        maxLength={1500}
                        showCount
                    />
                </div>

                <div>
                    <label htmlFor={`${fieldId}-locations`} className="block text-sm font-medium mb-1.5">
                        主要地点
                    </label>
                    <TextArea
                        id={`${fieldId}-locations`}
                        value={worldBible.locations}
                        onChange={(e) => onWorldBibleChange({ ...worldBible, locations: e.target.value })}
                        placeholder="故事发生的主要场景、城市、国家等..."
                        autoSize={{ minRows: 2, maxRows: 6 }}
                        maxLength={1500}
                        showCount
                    />
                </div>

                <div>
                    <label htmlFor={`${fieldId}-timeline`} className="block text-sm font-medium mb-1.5">
                        时间线 / 历史背景
                    </label>
                    <TextArea
                        id={`${fieldId}-timeline`}
                        value={worldBible.timeline}
                        onChange={(e) => onWorldBibleChange({ ...worldBible, timeline: e.target.value })}
                        placeholder="重要历史事件、时代变迁等..."
                        autoSize={{ minRows: 2, maxRows: 6 }}
                        maxLength={1500}
                        showCount
                    />
                </div>
            </div>

            <div className="border-t pt-4">
                <div className="flex items-center justify-between mb-3">
                    <h3 className="text-sm font-medium">
                        <User className="inline size-3.5 mr-1" aria-hidden="true" />
                        主要角色
                    </h3>
                    <Button size="small" icon={<Plus className="size-3.5" aria-hidden="true" />} onClick={addCharacter}>
                        添加角色
                    </Button>
                </div>

                {characters.length === 0 ? (
                    <div className="text-center py-6 text-[var(--text-secondary)] border border-dashed rounded">点击上方按钮添加角色</div>
                ) : (
                    <Collapse
                        activeKey={expandedCharacters}
                        onChange={(keys) => setExpandedCharacters(keys as string[])}
                        items={characters.map((char) => ({
                            key: char.id,
                            label: char.name || "未命名角色",
                            extra: (
                                <Button
                                    size="small"
                                    type="text"
                                    danger
                                    aria-label={`删除角色：${char.name || "未命名角色"}`}
                                    icon={<Trash2 className="size-3.5" aria-hidden="true" />}
                                    onClick={(e) => {
                                        e.stopPropagation();
                                        removeCharacter(char.id);
                                    }}
                                />
                            ),
                            children: (
                                <Space direction="vertical" className="w-full" size="middle">
                                    <div>
                                        <label htmlFor={`${fieldId}-${char.id}-name`} className="block text-xs text-[var(--text-secondary)] mb-1">
                                            姓名
                                        </label>
                                        <Input id={`${fieldId}-${char.id}-name`} value={char.name} onChange={(e) => updateCharacter(char.id, "name", e.target.value)} placeholder="角色姓名" maxLength={50} />
                                    </div>
                                    <div>
                                        <label htmlFor={`${fieldId}-${char.id}-personality`} className="block text-xs text-[var(--text-secondary)] mb-1">
                                            性格特点
                                        </label>
                                        <TextArea
                                            id={`${fieldId}-${char.id}-personality`}
                                            value={char.personality}
                                            onChange={(e) => updateCharacter(char.id, "personality", e.target.value)}
                                            placeholder="性格、外貌、特征等..."
                                            autoSize={{ minRows: 2, maxRows: 4 }}
                                            maxLength={500}
                                        />
                                    </div>
                                    <div>
                                        <label htmlFor={`${fieldId}-${char.id}-goal`} className="block text-xs text-[var(--text-secondary)] mb-1">
                                            目标动机
                                        </label>
                                        <TextArea
                                            id={`${fieldId}-${char.id}-goal`}
                                            value={char.goal}
                                            onChange={(e) => updateCharacter(char.id, "goal", e.target.value)}
                                            placeholder="角色的目标、动机、追求等..."
                                            autoSize={{ minRows: 2, maxRows: 4 }}
                                            maxLength={500}
                                        />
                                    </div>
                                    <div>
                                        <label htmlFor={`${fieldId}-${char.id}-relationships`} className="block text-xs text-[var(--text-secondary)] mb-1">
                                            人物关系
                                        </label>
                                        <TextArea
                                            id={`${fieldId}-${char.id}-relationships`}
                                            value={char.relationships}
                                            onChange={(e) => updateCharacter(char.id, "relationships", e.target.value)}
                                            placeholder="与其他角色的关系..."
                                            autoSize={{ minRows: 2, maxRows: 4 }}
                                            maxLength={500}
                                        />
                                    </div>
                                </Space>
                            ),
                        }))}
                    />
                )}
            </div>
        </div>
    );
}
