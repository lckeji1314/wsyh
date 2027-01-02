import { describe, expect, test } from "bun:test";
import { creationToolGroups, resolveCreationTool } from "../src/lib/creation/tool-destination";

const enabled = { ecommerceEnabled: true, imageWorkbenchEnabled: true, videoWorkbenchEnabled: true };
const disabled = { ecommerceEnabled: false, imageWorkbenchEnabled: false, videoWorkbenchEnabled: false };

describe("创作工具路由", () => {
    test("仅展示可直接使用的工具，跨区域入口按同一标题去重", () => {
        const titles = creationToolGroups(enabled, true).flatMap((group) => group.titles);
        expect(new Set(titles).size).toBe(titles.length);
        expect(titles.every((title) => ["page", "canvas"].includes(resolveCreationTool(title, enabled, true).kind))).toBe(true);
        expect(titles).toContain("素材解析");
        expect(titles).toContain("视频复刻");
        expect(titles).toContain("电商详情页");
        expect(titles).toContain("商品展示");
        expect(titles).toContain("角色设定");
        expect(resolveCreationTool("短剧脚本", enabled, true).kind).toBe("prompt");
        expect(resolveCreationTool("对话生图", enabled, true).kind).toBe("composer");
        expect(resolveCreationTool("视频创作", disabled, true).kind).toBe("composer");
        expect(resolveCreationTool("视频创作", enabled, true)).toMatchObject({ kind: "page", to: "/toolbox/video" });
    });
    test("电商场景优先，关闭后只走启用的工作台或模板", () => {
        expect(creationToolGroups(enabled, false).flatMap((group) => group.titles)).toContain("商品作图");
        expect(resolveCreationTool("商品作图", enabled, true)).toMatchObject({ kind: "page", to: "/ecommerce" });
        expect(resolveCreationTool("商品作图", { ...enabled, ecommerceEnabled: false }, true)).toMatchObject({ kind: "page", to: "/toolbox/image" });
        expect(resolveCreationTool("商品档案", enabled, true)).toMatchObject({ kind: "page", to: "/ecommerce?scene=product" });
        expect(resolveCreationTool("营销中心", enabled, true)).toMatchObject({ kind: "page", to: "/ecommerce?scene=marketing" });
        for (const title of ["电商详情页", "详情图"]) {
            expect(resolveCreationTool(title, enabled, true)).toMatchObject({ kind: "page", to: "/ecommerce?scene=detail" });
            expect(resolveCreationTool(title, { ...enabled, ecommerceEnabled: false }, true)).toMatchObject({ kind: "page", to: expect.stringContaining("/toolbox/image?tool=") });
        }
        expect(creationToolGroups(disabled, false).map((group) => group.label)).toEqual(["画布工具"]);
        expect(resolveCreationTool("素材解析", enabled, false).kind).toBe("prompt");
        expect(resolveCreationTool("素材解析", disabled, true)).toMatchObject({ kind: "page", to: "/toolbox/media-parse" });
    });
    test("工作台换装优先，关闭后交给画布换装表，复刻入口共享同一动作", () => {
        expect(resolveCreationTool("换装", enabled, true)).toMatchObject({ kind: "page", to: expect.stringContaining("/toolbox/image?tool=") });
        expect(resolveCreationTool("换装", disabled, false)).toMatchObject({ kind: "canvas", action: "try-on" });
        expect(resolveCreationTool("视频复刻", enabled, true)).toEqual(resolveCreationTool("深度复刻", disabled, false));
    });
});
