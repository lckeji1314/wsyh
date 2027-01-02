import { remakeRules } from "@/lib/remake/prompt-rules";

type RemakeImageReference = { label: string; role?: "character" | "environment" | "prop" | "style" };

export function buildVideoRemakePrompt(images: readonly RemakeImageReference[], analysis: string) {
    const lead = images.findIndex((image) => image.role === "character");
    const defaultSubject = lead < 0 ? images.findIndex((image) => !image.role) : -1;
    const bindings = images.map(({ label, role }, index) => {
        let direction: string;
        if (role === "environment") direction = "只替换布景和空间材质。把原片的行进路线、出入口和前后景遮挡落实到新场景，人物沿原路线行动。";
        else if (role === "prop") direction = "替换对应的道具或展示产品。各镜保持轮廓、部件比例和可见标识的位置。握持或转动时，让手指贴合新外形，接触阴影跟随移动。";
        else if (role === "style") direction = "只取画风、色彩和表面质感，人物、姿势与取景按各自素材分工。";
        else if (index === lead) direction = "替换承担主要动作的角色。每次出镜都保留此图的脸部特征、发型、服饰和身形，承接原角色的站位、视线和表演，其余人物保留各自身份。";
        else if (role === "character") direction = "只约束对应出镜角色的外观。若是同一人的另一视角，用它补足侧面或背面，维持原片的出镜人数。";
        else if (index === defaultSubject) direction = "替换原片的主要展示对象，贯穿其每次出镜。人物认五官、发型与服饰，动物认体态、毛色与花纹，产品认轮廓、部件与材质。换角度只改变可见面，颜色和标识始终属于同一个对象。背景与姿势取自原片。";
        else direction = "同一主体的另一视角用于补足可见细节。若图中是另一元素，只在原片拍到它的镜头中使用。";
        return `${label} ${direction}`;
    });
    if (!analysis.trim()) throw new Error("请先分析原片并确认采用");
    return ["按 @视频1 的原片时间轴复刻，镜头与动作以逐镜记录为准。", ...bindings, analysis.trim(), remakeRules("videoRefs", "videoGuard")].join("\n");
}
