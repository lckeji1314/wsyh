// 测试断言按简体中文源文案编写；happy-dom 的 navigator 默认是英文，首次访问会按浏览器语言选成 en-US。
// 先固定语言，再等待文案初始化，保证测试模块中的同步 translate 可用。
import { useLocaleStore } from "@/stores/use-locale-store";

useLocaleStore.setState({ locale: "zh-CN" });

const { i18nReady } = await import("@/i18n");
await i18nReady;
