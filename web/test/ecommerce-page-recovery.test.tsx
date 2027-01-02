import { expect, test } from "bun:test";
import { resolve } from "node:path";

// Install the DOM before React initializes, as in the existing canvas harnesses.
// Keep the viewport module mock and DOM globals inside this child process.
// Full modal, upload and restore flows need a bounded DOM budget of their own.
const slowDOM = process.env.WSYH_ECOMMERCE_SLOW_DOM === "1";
const timeout = slowDOM ? 600000 : 180000;
test(
    "电商页面完整生命周期在独立 DOM 中通过全部用例",
    () => {
        const result = Bun.spawnSync([process.execPath, "test", "--timeout", slowDOM ? "30000" : "10000", "./test/fixtures/ecommerce-page-recovery.harness.tsx"], { cwd: resolve(import.meta.dir, ".."), timeout });
        const output = new TextDecoder().decode(result.stdout) + new TextDecoder().decode(result.stderr);
        expect(result.exitCode, output).toBe(0);
        expect(output).toContain("80 pass");
        expect(output).toContain("0 fail");
    },
    timeout,
);
