import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
test("工作台提交规格一致，电商内嵌视频保留交接，精准创作逐张提交且恢复不重复", () => {
    const result = spawnSync(process.execPath, [fileURLToPath(new URL("./fixtures/workbench-video-submission.fixture.tsx", import.meta.url))], { cwd: fileURLToPath(new URL("..", import.meta.url)), encoding: "utf8", timeout: 30000 });
    expect({ status: result.status, output: result.stdout + result.stderr }).toEqual({ status: 0, output: expect.stringContaining("workbench video submission: passed") });
    expect(result.stdout).toContain("workbench precision submission and recovery: passed");
}, 35000);
