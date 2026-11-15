import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { App, Button, Card, Input, InputNumber, Select, Space, Divider } from "antd";
import { ArrowLeft, BookOpenText, Cpu, Save } from "lucide-react";
import { Link, useNavigate, useSearchParams } from "react-router";

const { TextArea } = Input;

import { WorkspacePage, PageHeader } from "@/components/layout/workspace-page";
import { WorkspaceErrorState, WorkspaceLoadingState } from "@/components/layout/workspace-state";
import { ModelPicker } from "@/components/model-picker";
import { SegmentedControl } from "@/components/ui/base/segmented-control";
import {
    createNovel,
    estimateNovel,
    getNovelProject,
    saveNovelDraft,
    updateNovelSettings,
    type CreateNovelInput,
    type NovelCharacter,
    type NovelLanguage,
    type NovelModelChoice,
    type NovelProject,
    type NovelStyleConfig,
    type NovelWorldBible,
} from "@/services/api/novel";
import { ApiError } from "@/services/api/request";
import { invalidateAddedSkillsCache, listAddedSkills } from "@/services/api/skills";
import { logicalModelIDForConfig, modelOptionName, modelSelectionLabel, resolveModelChannel, selectableModelsByCapability, useEffectiveConfig } from "@/stores/use-config-store";
import { useUserStore } from "@/stores/use-user-store";
import { NovelWorldBibleEditor } from "./novel-world-bible";
import { NovelStylePicker } from "./novel-style-picker";
import "./novel-pages.css";

const DEFAULT_WORLD_BIBLE: NovelWorldBible = {
    coreWorldview: "",
    powerSystem: "",
    locations: "",
    timeline: "",
};

const DEFAULT_STYLE: NovelStyleConfig = {
    languageStyle: "modern",
    perspective: "third_limited",
    pacing: "balanced",
    dialogueDensity: "medium",
};

const NOVEL_LANGUAGES: { value: NovelLanguage; label: string }[] = [
    { value: "zh-CN", label: "中文" },
    { value: "en-US", label: "英语 · English" },
    { value: "ja-JP", label: "日语 · 日本語" },
    { value: "ko-KR", label: "韩语 · 한국어" },
    { value: "fr-FR", label: "法语 · Français" },
    { value: "de-DE", label: "德语 · Deutsch" },
];

type NovelStartMode = "blank" | "import" | "inspiration";
const START_DESCRIPTIONS: Record<NovelStartMode, string> = {
    blank: "创建作品后直接进入正文工作台，也可以随时打开大纲与设定。",
    import: "创建作品后选择 TXT 或 Markdown 文件，预览拆章结果，再导入需要的章节。",
    inspiration: "先写下故事种子，再进入大纲与设定推敲方向、人物和大纲。每一步都可以手写，或自行选择生成候选。",
};

export default function NovelCreatePage() {
    const navigate = useNavigate();
    const [searchParams] = useSearchParams();
    const settingsId = searchParams.get("settings") || "";
    const draftId = settingsId ? "" : searchParams.get("draft") || "";
    const projectId = settingsId || draftId;
    const userId = useUserStore((state) => state.user?.id);
    const draftQuery = useQuery({
        queryKey: ["novel-draft", userId, projectId],
        queryFn: ({ signal }) => getNovelProject(projectId, signal),
        enabled: Boolean(userId && projectId),
        retry: false,
    });
    const draft = draftQuery.data;
    if (projectId && (!draft || (!settingsId && (draft.project.status !== "draft" || draft.chapters.length > 0)))) {
        return (
            <WorkspacePage className="novel-page novel-create-page">
                <PageHeader
                    title={settingsId ? "作品设置" : "编辑小说草稿"}
                    actions={
                        <Button icon={<ArrowLeft className="size-4" />} onClick={() => navigate(settingsId ? `/novels/${encodeURIComponent(settingsId)}` : "/novels")}>
                            返回
                        </Button>
                    }
                />
                {!draft && !draftQuery.isError ? (
                    <WorkspaceLoadingState label={settingsId ? "正在加载作品设置" : "正在打开小说草稿"} />
                ) : (
                    <WorkspaceErrorState
                        title={settingsId ? "作品设置加载失败" : "草稿无法编辑"}
                        description={draftQuery.error?.message || (draft?.project.status === "draft" ? "该草稿已包含章节记录，暂时无法通过草稿表单修改。" : "这部小说已开始创作，不能再作为草稿修改。")}
                        onRetry={!draft ? () => void draftQuery.refetch() : undefined}
                    />
                )}
            </WorkspacePage>
        );
    }
    return <NovelCreateForm key={`${userId || ""}:${settingsId}:${draftId}`} draftId={draftId} settingsId={settingsId} initialProject={draft?.project} draftError={draftQuery.error} onRetryDraft={() => void draftQuery.refetch()} />;
}

function NovelCreateForm({ draftId, settingsId, initialProject, draftError, onRetryDraft }: { draftId: string; settingsId: string; initialProject?: NovelProject; draftError: Error | null; onRetryDraft: () => void }) {
    const { message } = App.useApp();
    const navigate = useNavigate();
    const config = useEffectiveConfig();
    const userId = useUserStore((state) => state.user?.id);
    const skillsQuery = useQuery({ queryKey: ["novel-writing-skills", userId], queryFn: listAddedSkills, enabled: Boolean(userId), retry: false });
    const queryClient = useQueryClient();
    const [savedSettings] = useState(initialProject?.settings);
    const [expectedUpdatedAt] = useState(initialProject?.updatedAt);
    const [operationError, setOperationError] = useState<string | null>(null);
    const [startMode, setStartMode] = useState<NovelStartMode>("blank");
    const handleMutationError = (error: Error) => {
        setOperationError(!draftId && !settingsId && error instanceof ApiError && error.status === 404 ? "小说服务尚未接入，当前无法保存或生成。请保留填写内容，联系管理员确认服务状态。" : error.message);
    };

    // 基础信息
    const [name, setName] = useState(initialProject?.name || "");
    const [genre, setGenre] = useState(initialProject?.genre || "");
    const [synopsis, setSynopsis] = useState(initialProject?.synopsis || "");

    // Living Bible
    const [worldBible, setWorldBible] = useState<NovelWorldBible>(savedSettings?.worldBible || DEFAULT_WORLD_BIBLE);
    const [characters, setCharacters] = useState<NovelCharacter[]>(savedSettings?.characters || []);

    // 章节规划
    const [chapterCount, setChapterCount] = useState(savedSettings?.chapterCount || 20);
    const [wordsPerChapter, setWordsPerChapter] = useState(savedSettings?.wordsPerChapter || 5000);

    // 写作配置
    const [styleConfig, setStyleConfig] = useState<NovelStyleConfig>(savedSettings?.styleConfig || DEFAULT_STYLE);
    const [language, setLanguage] = useState<NovelLanguage>(savedSettings?.language || "zh-CN");
    const [writingSkillId, setWritingSkillId] = useState<string | undefined>(savedSettings?.writingSkill?.skillId);
    const installedSkills = (skillsQuery.data?.skills || []).filter((skill) => skill.isAdded && skill.status === 1).sort((a, b) => Number(b.tag === "novel") - Number(a.tag === "novel"));
    const selectedSkill = installedSkills.find((skill) => skill.skillId === writingSkillId);
    const writingSkill = selectedSkill ? { skillId: selectedSkill.skillId, skillName: selectedSkill.skillName, path: savedSettings?.writingSkill?.skillId === selectedSkill.skillId ? savedSettings.writingSkill.path : "SKILL.md" } : undefined;

    // 模型选择
    const [model, setModel] = useState<string>();
    const [budgetCredits, setBudgetCredits] = useState<number | null>(null);

    const textModels = selectableModelsByCapability(config, "text");
    const savedModel = savedSettings?.model;
    const hasSavedModel = Boolean(savedModel?.logicalModelId || savedModel?.channelId || savedModel?.modelKey);
    const restoredModel = hasSavedModel
        ? textModels.find((value) =>
              savedModel?.logicalModelId ? logicalModelIDForConfig({ ...config, model: value }) === savedModel.logicalModelId : resolveModelChannel(config, value).id === savedModel?.channelId && modelOptionName(value) === savedModel?.modelKey,
          ) || ""
        : textModels.includes(config.textModel)
          ? config.textModel
          : textModels[0] || "";
    const selectedModel = model === undefined ? restoredModel : textModels.includes(model) ? model : "";
    const modelUnavailable = !selectedModel && (model !== undefined || hasSavedModel);
    useEffect(() => setBudgetCredits(null), [selectedModel]);
    const logicalModelId = selectedModel ? logicalModelIDForConfig({ ...config, model: selectedModel }) : "";
    const modelChoice: NovelModelChoice = selectedModel
        ? {
              ...(logicalModelId ? { logicalModelId } : { channelId: resolveModelChannel(config, selectedModel).id, modelKey: modelOptionName(selectedModel) }),
              label: modelSelectionLabel(config, selectedModel),
          }
        : model === undefined && savedModel
          ? savedModel
          : {};

    // 预估成本
    const estimateMutation = useMutation({
        mutationFn: estimateNovel,
        onMutate: () => setOperationError(null),
        onError: handleMutationError,
        onSuccess: (data, input) => {
            if (
                input.chapterCount !== chapterCount ||
                input.wordsPerChapter !== wordsPerChapter ||
                input.model.logicalModelId !== modelChoice.logicalModelId ||
                input.model.channelId !== modelChoice.channelId ||
                input.model.modelKey !== modelChoice.modelKey
            )
                return;
            if (data.maxMicrocredits > 0) {
                setBudgetCredits(Math.ceil(data.maxMicrocredits / 1_000_000));
            }
        },
    });

    const handleEstimate = () => {
        if (!selectedModel) {
            message.warning("请选择文本生成模型");
            return;
        }
        estimateMutation.mutate({
            chapterCount,
            wordsPerChapter,
            model: modelChoice,
        });
    };

    // 作品设置单独保存，不能经过草稿的开始生成路径。
    const saveMutation = useMutation({
        mutationFn: (input: CreateNovelInput) => {
            if (settingsId) {
                if (!expectedUpdatedAt) throw new Error("作品版本缺失，请重新打开设置后保存");
                return updateNovelSettings(settingsId, { name: input.name, genre: input.genre, synopsis: input.synopsis, settings: input.settings, expectedUpdatedAt });
            }
            return draftId ? saveNovelDraft(draftId, input) : createNovel(input);
        },
        onMutate: () => setOperationError(null),
        onError: handleMutationError,
        onSuccess: (project) => {
            message.success(settingsId ? "作品设置已保存" : "草稿已保存");
            void queryClient.invalidateQueries({ queryKey: ["novels"] });
            void queryClient.invalidateQueries({ queryKey: ["novel-draft", userId, project.id] });
            void queryClient.invalidateQueries({ queryKey: ["novel-workbench", userId, project.id] });
            navigate(settingsId ? `/novels/${encodeURIComponent(project.id)}` : "/novels");
        },
    });

    const handleSave = () => {
        if (draftError) return;
        if (!name.trim()) {
            message.warning("请填写小说名称");
            return;
        }
        if (writingSkillId && !writingSkill) {
            message.warning("所选写作技能已不可用，请重新选择或清除");
            return;
        }
        saveMutation.mutate({
            name: name.trim(),
            genre: genre.trim(),
            synopsis: synopsis.trim(),
            settings: {
                ...savedSettings,
                language,
                writingSkill,
                worldBible,
                characters,
                styleConfig,
                chapterCount,
                wordsPerChapter,
                generationMode: savedSettings?.generationMode || "sequential",
                model: modelChoice,
            },
            budgetMicrocredits: (budgetCredits || 0) * 1_000_000,
            start: false,
        });
    };

    // 创建项目
    const createMutation = useMutation({
        mutationFn: (input: CreateNovelInput) => (draftId ? saveNovelDraft(draftId, input) : createNovel(input)),
        onMutate: () => setOperationError(null),
        onError: handleMutationError,
        onSuccess: (project) => {
            void queryClient.invalidateQueries({ queryKey: ["novels"] });
            void queryClient.invalidateQueries({ queryKey: ["novel-draft", userId, draftId] });
            const next = startMode === "import" ? "?import=1" : startMode === "inspiration" ? "?view=planning&start=inspiration" : "";
            navigate(`/novels/${encodeURIComponent(project.id)}${next}`);
        },
    });

    const handleCreate = () => {
        if (draftError) return;
        if (!name.trim()) {
            message.warning("请填写小说名称");
            return;
        }
        if (writingSkillId && !writingSkill) {
            message.warning("所选写作技能已不可用，请重新选择或清除");
            return;
        }

        createMutation.mutate({
            name: name.trim(),
            genre: genre.trim(),
            synopsis: synopsis.trim(),
            settings: {
                ...savedSettings,
                language,
                writingSkill,
                worldBible,
                characters,
                styleConfig,
                chapterCount,
                wordsPerChapter,
                generationMode: "sequential",
                model: modelChoice,
            },
            budgetMicrocredits: (budgetCredits || 0) * 1_000_000,
            start: false,
        });
    };

    const isCreating = createMutation.isPending;
    const isSaving = saveMutation.isPending;

    return (
        <WorkspacePage className="novel-page novel-create-page">
            <PageHeader
                title={settingsId ? "作品设置" : draftId ? "编辑小说草稿" : "创建小说"}
                actions={
                    <Space wrap>
                        <Button icon={<ArrowLeft className="size-4" />} onClick={() => navigate(settingsId ? `/novels/${encodeURIComponent(settingsId)}` : "/novels")} disabled={isSaving || isCreating}>
                            {settingsId ? "返回作品" : "返回"}
                        </Button>
                        <Button type={settingsId ? "primary" : "default"} icon={<Save className="size-4" />} onClick={handleSave} loading={isSaving} disabled={isCreating || Boolean(draftError)}>
                            {settingsId ? "保存设置" : "保存草稿"}
                        </Button>
                        {!settingsId ? (
                            <Button type="primary" icon={<BookOpenText className="size-4" />} onClick={handleCreate} loading={isCreating} disabled={isSaving || Boolean(draftError)}>
                                {startMode === "import" ? "创建并导入" : startMode === "inspiration" ? "开始规划" : "进入工作台"}
                            </Button>
                        ) : null}
                    </Space>
                }
            />
            {draftError ? (
                <div role="alert" className="my-3 text-sm text-[var(--status-error)]">
                    {settingsId ? "作品设置" : "草稿状态"}加载失败：{draftError.message}。请重试后保存。
                    <Button size="small" onClick={onRetryDraft}>
                        重试
                    </Button>
                </div>
            ) : null}
            {operationError ? (
                <p role="alert" className="my-3 text-sm text-[var(--status-error)]">
                    {operationError}
                </p>
            ) : null}
            {!settingsId ? (
                <section className="novel-start-section" aria-labelledby="novel-start-mode">
                    <h2 id="novel-start-mode" className="text-body font-medium">
                        从哪里开始
                    </h2>
                    <SegmentedControl
                        ariaLabel="创作起步方式"
                        className="w-full sm:w-fit"
                        value={startMode}
                        onChange={setStartMode}
                        disabled={isSaving || isCreating}
                        options={[
                            { value: "blank", label: "空白作品" },
                            { value: "import", label: "导入已有文本" },
                            { value: "inspiration", label: "灵感引导" },
                        ]}
                    />
                    <p className="novel-start-description">{START_DESCRIPTIONS[startMode]}</p>
                </section>
            ) : null}
            <div className="novel-create-layout">
                {/* 左侧：基础信息与世界观 */}
                <div className="novel-create-main">
                    <Card className="novel-form-card" title="基础信息" size="small">
                        <Space direction="vertical" className="w-full" size="middle">
                            <div>
                                <label htmlFor="novel-name" className="block text-sm font-medium mb-1.5">
                                    小说名称
                                </label>
                                <Input id="novel-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="为你的小说起个名字" maxLength={100} />
                            </div>
                            <div>
                                <label htmlFor="novel-genre" className="block text-sm font-medium mb-1.5">
                                    类型标签
                                </label>
                                <Input id="novel-genre" value={genre} onChange={(e) => setGenre(e.target.value)} placeholder="玄幻、都市、科幻等" maxLength={50} />
                            </div>
                            <div>
                                <label htmlFor="novel-synopsis" className="block text-sm font-medium mb-1.5">
                                    {startMode === "inspiration" ? "故事种子" : "故事简介"}
                                </label>
                                <TextArea
                                    id="novel-synopsis"
                                    value={synopsis}
                                    onChange={(e) => setSynopsis(e.target.value)}
                                    placeholder={startMode === "inspiration" ? "谁想达成什么？遇到什么阻力？也可以先记下一幕场景或一个设想。" : "简要概括故事梗概、核心冲突..."}
                                    autoSize={{ minRows: 6, maxRows: 12 }}
                                    maxLength={500}
                                    showCount
                                />
                            </div>
                        </Space>
                    </Card>

                    <Card className="novel-form-card novel-world-card" title="初始设定（可选）" size="small">
                        <NovelWorldBibleEditor worldBible={worldBible} characters={characters} onWorldBibleChange={setWorldBible} onCharactersChange={setCharacters} />
                    </Card>
                </div>

                {/* 右侧：章节规划与配置 */}
                <div className="novel-create-config">
                    <Card className="novel-form-card" title="章节规划" size="small">
                        <Space direction="vertical" className="w-full" size="middle">
                            <div className="grid grid-cols-2 gap-3">
                                <div>
                                    <label htmlFor="novel-chapter-count" className="block text-sm font-medium mb-1.5">
                                        章节数
                                    </label>
                                    <InputNumber
                                        id="novel-chapter-count"
                                        value={chapterCount}
                                        onChange={(val) => {
                                            setChapterCount(val || 1);
                                            setBudgetCredits(null);
                                        }}
                                        min={1}
                                        max={200}
                                        className="w-full"
                                    />
                                </div>
                                <div>
                                    <label htmlFor="novel-words-per-chapter" className="block text-sm font-medium mb-1.5">
                                        每章字数
                                    </label>
                                    <InputNumber
                                        id="novel-words-per-chapter"
                                        value={wordsPerChapter}
                                        onChange={(val) => {
                                            setWordsPerChapter(val || 1000);
                                            setBudgetCredits(null);
                                        }}
                                        min={1000}
                                        max={20000}
                                        step={1000}
                                        className="w-full"
                                    />
                                </div>
                            </div>
                        </Space>
                    </Card>

                    <Card className="novel-form-card" title="写作风格" size="small">
                        <div className="mb-6">
                            <label htmlFor="novel-language" className="block text-sm font-medium mb-1.5">
                                输出语言
                            </label>
                            <Select id="novel-language" value={language} onChange={setLanguage} options={NOVEL_LANGUAGES} className="w-full" />
                        </div>
                        <NovelStylePicker value={styleConfig} onChange={setStyleConfig} language={language} />
                    </Card>

                    <Card className="novel-form-card" title="写作技能（可选）" size="small">
                        <label htmlFor="novel-writing-skill" className="block text-sm font-medium mb-1.5">
                            已安装技能
                        </label>
                        <Select
                            id="novel-writing-skill"
                            className="w-full"
                            value={writingSkillId}
                            onChange={setWritingSkillId}
                            allowClear
                            showSearch={{ optionFilterProp: "label" }}
                            loading={skillsQuery.isFetching}
                            placeholder="选择写作技能，也可不使用"
                            options={installedSkills.map((skill) => ({ value: skill.skillId, label: skill.skillName }))}
                            notFoundContent={skillsQuery.isFetching ? "正在加载技能…" : skillsQuery.isError ? "技能加载失败，请重试" : "还没有已安装技能"}
                        />
                        {selectedSkill?.description ? <p className="mt-2 text-sm text-[var(--text-secondary)]">{selectedSkill.description}</p> : null}
                        {writingSkillId && !selectedSkill && !skillsQuery.isFetching && !skillsQuery.isError ? (
                            <p role="alert" className="mt-2 text-sm text-[var(--status-error)]">
                                所选技能已不可用，请重新选择或清除。
                            </p>
                        ) : null}
                        {skillsQuery.isError ? (
                            <p role="alert" className="mt-2 text-sm text-[var(--status-error)]">
                                技能加载失败：{skillsQuery.error.message}
                            </p>
                        ) : null}
                        <div className="mt-2 flex items-center justify-between gap-3 text-sm">
                            <Link to="/skills" target="_blank" rel="noopener noreferrer" className="underline underline-offset-4">
                                去技能库安装
                            </Link>
                            <Button
                                size="small"
                                onClick={() => {
                                    invalidateAddedSkillsCache();
                                    void skillsQuery.refetch();
                                }}
                                loading={skillsQuery.isFetching}
                            >
                                {skillsQuery.isError ? "重试" : "刷新技能"}
                            </Button>
                        </div>
                    </Card>

                    <Card className="novel-form-card" title="模型选择" size="small">
                        <Space direction="vertical" className="w-full" size="middle">
                            <div role="group" aria-labelledby="novel-model-label">
                                <div id="novel-model-label" className="block text-sm font-medium mb-1.5">
                                    <Cpu aria-hidden="true" className="inline size-3.5 mr-1" />
                                    文本生成模型
                                </div>
                                <ModelPicker
                                    config={config}
                                    value={selectedModel}
                                    onChange={(value) => {
                                        setModel(value);
                                        setBudgetCredits(null);
                                    }}
                                    capability="text"
                                    fullWidth
                                    placeholder="选择文本生成模型"
                                    showSelectedPrice={false}
                                    showOptionPrices
                                    variant="creation"
                                />
                                {modelUnavailable ? (
                                    <p role="alert" className="mt-2 text-sm text-[var(--status-error)]">
                                        {model === undefined && savedModel?.label ? `作品使用的文本模型“${savedModel.label}”当前不可用。` : "所选文本模型当前不可用。"}请确认模型已加载，或重新选择。
                                    </p>
                                ) : null}
                            </div>
                            <Divider style={{ margin: "8px 0" }} />
                            <div>
                                <div className="flex items-center justify-between mb-2">
                                    <span className="text-sm font-medium">预算设置</span>
                                    <Button size="small" onClick={handleEstimate} loading={estimateMutation.isPending} disabled={isSaving || isCreating}>
                                        预估成本
                                    </Button>
                                </div>
                                {budgetCredits !== null && (
                                    <div className="text-sm text-[var(--text-secondary)]">
                                        预估总字数：<span className="font-medium">{(chapterCount * wordsPerChapter).toLocaleString()}</span> 字<br />
                                        预估消耗：<span className="font-medium">{budgetCredits.toLocaleString()}</span> 积分
                                    </div>
                                )}
                            </div>
                        </Space>
                    </Card>
                </div>
            </div>
        </WorkspacePage>
    );
}
