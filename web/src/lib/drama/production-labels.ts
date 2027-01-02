import { translate } from "@/i18n";
import { zhCN } from "@/i18n/messages/areas/drama/zh-CN";

export function productionLabel(key: keyof typeof zhCN.production) {
    return translate(`drama.production.${key}`, { defaultValue: zhCN.production[key] }) || zhCN.production[key];
}
