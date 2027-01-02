import { expect, test } from "bun:test";
import { resolve } from "node:path";

// 外观与公告轮播测试在独立子进程中安装浏览器全局，避免污染后续套件。
test("effective canvas appearance follows the site character role and announcements rotate cleanly", () => {
    const result = Bun.spawnSync([process.execPath, "test", "./test/fixtures/personal-appearance.harness.tsx"], { cwd: resolve(import.meta.dir, ".."), timeout: 30000 });
    const output = new TextDecoder().decode(result.stdout) + new TextDecoder().decode(result.stderr);
    expect(result.exitCode, output).toBe(0);
    expect(output).toContain("4 pass");
    expect(output).toContain("0 fail");
}, 30000);
