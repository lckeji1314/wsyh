import { expect, test } from "bun:test";
import { resolve } from "node:path";

test("分享链接 /register?ref= 打开注册弹窗并预填推广码，登录请求不携带推广码", () => {
    const result = Bun.spawnSync([process.execPath, "test", "./test/fixtures/auth-referral-link.harness.tsx"], { cwd: resolve(import.meta.dir, ".."), timeout: 45000 });
    const output = new TextDecoder().decode(result.stdout) + new TextDecoder().decode(result.stderr);
    expect(result.exitCode, output).toBe(0);
    expect(output).toContain("0 fail");
}, 50000);
