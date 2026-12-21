import { App, Button } from "antd";
import { LockKeyhole, RefreshCw, RotateCcw, Save, ShieldCheck, Smartphone, UsersRound } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { Switch } from "@/pages/admin/ui/controls";
import { saveTOTPPolicy, type TOTPPolicy } from "@/services/api/totp";
import { AdminStatusBadge, SettingsSectionCard } from "./admin-ui";

type Props = {
    setting: TOTPPolicy;
    refreshing: boolean;
    onSaved: (value: TOTPPolicy) => void;
    onDirtyChange: (value: boolean) => void;
    onSavingChange: (value: boolean) => void;
    onRefresh: () => void;
};

const options = [
    { key: "enabled", title: "开放两步验证", icon: Smartphone, hint: "允许在个人设置中绑定验证器。关闭后不再接受新绑定，已绑定的账号仍需验证，也可以更换验证器。" },
    { key: "requireAdmin", title: "管理员必须开启", icon: ShieldCheck, hint: "所有管理员都需在登录时验证身份。尚未绑定的管理员须先绑定验证器。" },
    { key: "requireUser", title: "普通用户必须开启", icon: UsersRound, hint: "关闭时，普通用户可自行决定是否开启两步验证。" },
    { key: "allowUserDisable", title: "允许普通用户自行关闭", icon: LockKeyhole, hint: "普通用户通过身份核验后可以解除绑定。强制开启期间无法解除绑定。" },
] as const;

export function TOTPSettingsSection({ setting, refreshing, onSaved, onDirtyChange, onSavingChange, onRefresh }: Props) {
    const { message } = App.useApp();
    const [draft, setDraft] = useState(setting);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState("");
    const savingRef = useRef(false);
    const dirty = options.some(({ key }) => draft[key] !== setting[key]);

    useEffect(() => {
        setDraft(setting);
        setError("");
        onDirtyChange(false);
    }, [setting, onDirtyChange]);

    const update = (next: TOTPPolicy) => {
        setDraft(next);
        setError("");
        onDirtyChange(options.some(({ key }) => next[key] !== setting[key]));
    };

    const save = async () => {
        if (!dirty || savingRef.current || refreshing) return;
        savingRef.current = true;
        setSaving(true);
        onSavingChange(true);
        setError("");
        try {
            const result = await saveTOTPPolicy(draft);
            onSaved(result);
            message.success("两步验证策略已保存");
        } catch (err) {
            setError(err instanceof Error ? err.message : "保存两步验证策略失败，请重新读取配置后再试。");
        } finally {
            savingRef.current = false;
            setSaving(false);
            onSavingChange(false);
        }
    };

    return (
        <div id="admin-access-totp" className="admin-settings-anchor">
            <SettingsSectionCard
                className="admin-access-section"
                icon={<ShieldCheck className="size-4" aria-hidden="true" />}
                title="7. 两步验证"
                description="使用验证器生成的 6 位动态码，适用于密码、验证码及第三方登录。"
                status={<AdminStatusBadge label={dirty ? "待保存" : setting.enabled ? "已开放" : "已暂停新绑定"} tone={dirty ? "warning" : setting.enabled ? "success" : "neutral"} />}
                footer={
                    <>
                        <span className="admin-access-footer-note">保存后生效。新纳入强制验证的账号须重新登录并完成验证。</span>
                        <div className="flex flex-wrap items-center gap-2">
                            <Button icon={<RefreshCw className="size-4" />} disabled={saving || refreshing} onClick={onRefresh}>
                                重新读取
                            </Button>
                            {dirty ? (
                                <Button icon={<RotateCcw className="size-4" />} disabled={saving || refreshing} onClick={() => update(setting)}>
                                    撤销
                                </Button>
                            ) : null}
                            <Button type="primary" icon={<Save className="size-4" />} loading={saving} disabled={!dirty || refreshing} onClick={() => void save()}>
                                保存两步验证
                            </Button>
                        </div>
                    </>
                }
            >
                {error ? (
                    <div className="admin-access-inline-alert" role="alert">
                        {error}
                    </div>
                ) : null}
                {options.map(({ key, title, icon: Icon, hint }) => {
                    const required = key === "requireAdmin" || key === "requireUser";
                    const locked = key === "allowUserDisable" && draft.requireUser;
                    return (
                        <div key={key} className="admin-access-registration-policy">
                            <span className="admin-access-policy-icon">
                                <Icon className="size-5" aria-hidden="true" />
                            </span>
                            <div className="admin-access-policy-copy">
                                <strong>{title}</strong>
                                <p>{hint}</p>
                            </div>
                            <Switch
                                checked={!locked && draft[key]}
                                disabled={saving || refreshing || (required && !draft.enabled) || locked}
                                aria-label={title}
                                onChange={(value) => update(key === "enabled" && !value ? { ...draft, enabled: false, requireAdmin: false, requireUser: false } : { ...draft, [key]: value })}
                            />
                        </div>
                    );
                })}
            </SettingsSectionCard>
        </div>
    );
}
