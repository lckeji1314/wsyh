/** 只读流式 JSON 对象中顶层字符串的完整字符，最终结果仍须单独解析和校验。 */
export function jsonStringPreview(text: string, key: string): string {
    const source = text.trimStart().replace(/^```(?:json)?\s*/i, "");
    if (!source.startsWith("{")) return "";

    const name = JSON.stringify(key);
    for (let index = source.indexOf(name); index !== -1; index = source.indexOf(name, index + name.length)) {
        const offset = index + name.length;
        // 不消费截断的反斜杠或 Unicode 转义，让下一次累计快照补齐。
        const prefix = /^\s*:\s*"(?:[^"\\]|\\(?:["\\/bfnrt]|u[\da-fA-F]{4}))*/.exec(source.slice(offset));
        if (!prefix) continue;
        try {
            // 只补一个对象结束符，嵌套字段、其他字符串内的伪键和非法前缀均无法通过解析。
            const object = JSON.parse(source.slice(0, offset + prefix[0].length) + '"}') as Record<string, unknown>;
            const value = object[key];
            if (typeof value === "string") return value.replace(/[\uD800-\uDBFF]$/, "");
        } catch {
            // 同名键可能先出现在嵌套对象中。
        }
    }
    return "";
}
