import copy from "copy-to-clipboard";
import { App } from "antd";
import { useTranslation } from "react-i18next";

export function useCopyText() {
    const { t } = useTranslation();
    const feedback = App.useApp().message;
    return async (value: string, successText?: string): Promise<boolean> => {
        let copied = false;
        try {
            copied = await copy(String(value));
        } catch {
            copied = false;
        }
        if (copied) feedback.success(successText ?? t("library.tasks.detail.copied"));
        else feedback.error(t("library.tasks.detail.copyFailed"));
        return copied;
    };
}
