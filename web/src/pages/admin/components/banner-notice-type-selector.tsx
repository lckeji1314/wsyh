import { Radio } from "antd";

import { BANNER_NOTICE_TYPES, normalizeBannerNoticeType, type BannerNoticeType } from "@/lib/announcements/banner-notice";

/** 内容分类独立于配色，使用原生 Radio 的键盘切换。 */
export function BannerNoticeTypeSelector({ value, onChange }: { value: string; onChange: (type: BannerNoticeType) => void }) {
    const active = normalizeBannerNoticeType(value);

    return (
        <Radio.Group value={active} onChange={(event) => onChange(event.target.value)} aria-label="通知类型">
            {BANNER_NOTICE_TYPES.map((type) => (
                <Radio key={type.key} value={type.key} title={type.hint}>
                    {type.label}
                </Radio>
            ))}
        </Radio.Group>
    );
}
