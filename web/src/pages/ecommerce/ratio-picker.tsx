import { imageSizeLabel } from "./catalog";

function ratioPreview(value: string) {
    const parts = value.split(/[:x×]/).map(Number);
    const ratio = parts.length === 2 && parts.every((part) => Number.isFinite(part) && part > 0) ? parts[0] / parts[1] : 1;
    return { width: Math.max(9, Math.round(ratio >= 1 ? 22 : 22 * ratio)), height: Math.max(9, Math.round(ratio >= 1 ? 22 / ratio : 22)) };
}

type RatioPickerProps = {
    label: string;
    options: { label: string; value: string; title?: string }[];
    value: string;
    onChange: (value: string) => void;
    disabled?: boolean;
};

export function RatioPicker({ label, options, value, onChange, disabled }: RatioPickerProps) {
    // 相同比例可能对应多个模型尺寸，选中状态按显示比例，提交值仍用模型规格。
    const selected = options.find((option) => option.value === value) ?? options.find((option) => option.label === imageSizeLabel(value));
    return (
        <div className="ecs-ratio-grid" role="group" aria-label={label}>
            {options.map((option) => (
                <button
                    key={option.value}
                    type="button"
                    className="ecs-choice"
                    aria-pressed={selected === option}
                    title={option.title ?? (option.label !== option.value ? option.value : undefined)}
                    disabled={disabled}
                    onClick={() => onChange(option.value)}
                >
                    <span className="ecs-ratio-icon" style={ratioPreview(option.value)} aria-hidden="true" />
                    {option.label}
                </button>
            ))}
        </div>
    );
}
