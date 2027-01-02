// 站点外观设置的素材选择、Logo 主题预览、骨架屏与草稿校验。

import { type AdminAppearance, type AppearanceAssetSlot } from "@/services/api/appearance";
import { type ReactNode, type RefObject, useEffect, useMemo } from "react";
import { Image as ImageIcon, Upload } from "lucide-react";
import { Button, Skeleton } from "antd";
import { DEFAULT_PUBLIC_APPEARANCE } from "@/stores/use-appearance-store";
import { cn } from "@/lib/utils";

export type LogoSlot = Extract<AppearanceAssetSlot, "logo" | "logo-dark">;

export type DraftFiles = Record<LogoSlot, File | null>;

export type ResetState = Record<LogoSlot, boolean>;

export const FILE_RULES: Record<LogoSlot, { accept: string; maxBytes: number; label: string }> = {
    logo: { accept: "image/png,image/jpeg,image/webp", maxBytes: 5 << 20, label: "浅色模式 Logo" },
    "logo-dark": { accept: "image/png,image/jpeg,image/webp", maxBytes: 5 << 20, label: "深色模式 Logo" },
};

export function AssetPicker({
    slot,
    title,
    description,
    configured,
    file,
    inputRef,
    onSelect,
    onReset,
    disabled,
    emptyLabel,
}: {
    slot: LogoSlot;
    title: string;
    description: string;
    configured: boolean;
    file: File | null;
    inputRef: RefObject<HTMLInputElement | null>;
    onSelect: (slot: LogoSlot, file?: File) => void;
    onReset: (slot: LogoSlot) => void;
    disabled: boolean;
    emptyLabel?: string;
}) {
    const rule = FILE_RULES[slot];
    return (
        <div className="admin-appearance-asset-row">
            <span className="admin-appearance-asset-icon">
                <ImageIcon />
            </span>
            <span className="admin-appearance-asset-copy">
                <strong>{title}</strong>
                <small>{description}</small>
                <em>{file ? `${file.name} · ${formatBytes(file.size)}` : configured ? "已配置自定义文件" : emptyLabel || "使用项目原始文件"}</em>
            </span>
            <span className="admin-appearance-asset-actions">
                <input ref={inputRef} type="file" accept={rule.accept} onChange={(event) => onSelect(slot, event.target.files?.[0])} />
                <Button icon={<Upload className="size-3.5" />} disabled={disabled} onClick={() => inputRef.current?.click()}>
                    选择文件
                </Button>
                <Button type="text" danger={configured || Boolean(file)} disabled={disabled || (!configured && !file)} onClick={() => onReset(slot)}>
                    恢复原始
                </Button>
            </span>
        </div>
    );
}

export function useAppearancePreviews(setting: AdminAppearance | null, files: DraftFiles, resets: ResetState) {
    const logoObjectURL = useObjectURL(files.logo);
    const darkLogoObjectURL = useObjectURL(files["logo-dark"]);
    return useMemo(() => {
        if (!setting) return { logoLight: DEFAULT_PUBLIC_APPEARANCE.logoUrl, logoDark: DEFAULT_PUBLIC_APPEARANCE.darkLogoUrl };
        const lightLogo = logoObjectURL || (!resets.logo && setting.logoResourceId ? setting.public.logoUrl : "");
        const darkLogo = darkLogoObjectURL || (!resets["logo-dark"] && setting.darkLogoResourceId ? setting.public.darkLogoUrl : "");
        return {
            logoLight: lightLogo || darkLogo || DEFAULT_PUBLIC_APPEARANCE.logoUrl,
            logoDark: darkLogo || lightLogo || DEFAULT_PUBLIC_APPEARANCE.darkLogoUrl,
        };
    }, [darkLogoObjectURL, logoObjectURL, resets, setting]);
}

export function LogoThemePreview({ label, icon, src, dark, frameEnabled }: { label: string; icon: ReactNode; src: string; dark: boolean; frameEnabled: boolean }) {
    return (
        <div className={cn("admin-appearance-logo-preview", dark ? "is-dark" : "is-light")}>
            <span className={cn("admin-appearance-logo-preview-mark", !frameEnabled && "is-unframed")}>
                <img src={src} alt="" />
            </span>
            <span className="admin-appearance-logo-preview-label">
                {icon}
                {label}
            </span>
        </div>
    );
}

export function useObjectURL(file: File | null) {
    const url = useMemo(() => (file ? URL.createObjectURL(file) : ""), [file]);
    useEffect(
        () => () => {
            if (url) URL.revokeObjectURL(url);
        },
        [url],
    );
    return url;
}

export function AppearanceSkeleton() {
    return (
        <div className="admin-settings-stack admin-appearance-settings" aria-label="正在读取外观配置" role="status">
            <div className="admin-appearance-command-bar">
                <Skeleton active title={{ width: 190 }} paragraph={false} />
            </div>
            <div className="admin-appearance-loading-card">
                <Skeleton active paragraph={{ rows: 8 }} />
            </div>
            <div className="admin-appearance-loading-card">
                <Skeleton active paragraph={{ rows: 10 }} />
            </div>
        </div>
    );
}

export function normalizeDraftCopy(value: string) {
    return value.replace(/\r\n?/g, "\n").trim();
}

export function normalizeSingleLine(value: string) {
    return value.replace(/\r\n?/g, " ").trim();
}

export function hasUnsupportedControlCharacter(value: string) {
    return Array.from(value).some((character) => character !== "\n" && /[\u0000-\u001f\u007f]/.test(character));
}

export function formatBytes(bytes: number) {
    if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))}KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}
