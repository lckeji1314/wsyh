import { useState } from "react";
import { Checkbox, Input } from "antd";
import { SegmentedControl } from "@/components/ui/base/segmented-control/segmented-control";
import type { WorkbenchShot } from "@/services/api/workbench-runs";

import { shotDirectionFields as groups } from "./workbench-run-progress";

type Group = keyof typeof groups;
type Props = {
    shot: WorkbenchShot;
    previous?: WorkbenchShot;
    disabled: boolean;
    onChange: (patch: Partial<WorkbenchShot>) => void;
};

export function WorkbenchRunDirection({ shot, previous, disabled, onChange }: Props) {
    const [group, setGroup] = useState<Group>("frame");
    const linked = Boolean(shot.continuityFromShotId);
    const misplaced = linked && shot.continuityFromShotId !== previous?.id;
    const summary = [shot.shotSize?.trim(), shot.camera?.trim(), linked && !misplaced && "承接上一镜", shot.sourceObservation?.trim() && "原片观察"].filter(Boolean).join(" · ");
    return (
        <details className="wb-run-details wb-shot-direction">
            <summary>
                分镜细节<span>{summary || "静帧、动作与衔接"}</span>
            </summary>
            <div className="wb-shot-direction-body">
                {shot.sourceObservation?.trim() && <p className="wb-muted-note">原片观察（仅供对照）：{shot.sourceObservation}</p>}
                <div className="wb-run-actions">
                    <SegmentedControl<Group>
                        ariaLabel="分镜细节分组"
                        value={group}
                        onChange={setGroup}
                        options={[
                            { value: "frame", label: "画面" },
                            { value: "motion", label: "动作" },
                            { value: "continuity", label: "衔接" },
                        ]}
                    />
                    <span className="wb-muted-note">{group === "frame" ? "静帧描述只用于出图，其余项也用于视频。" : group === "motion" ? "视频会结合画面描述和这里的动作。" : "镜尾状态可供下一镜承接。"}</span>
                </div>
                {group === "continuity" && previous && !misplaced && (
                    <div className="wb-run-actions">
                        <Checkbox checked={linked} disabled={disabled} onChange={(event) => onChange({ continuityFromShotId: event.target.checked ? previous.id : undefined })}>
                            视频承接上一镜
                        </Checkbox>
                        {linked && <span className="wb-muted-note">{previous.continuityOut?.trim() ? "上镜镜尾：" + previous.continuityOut : "沿用上镜画面：" + previous.visualPrompt}</span>}
                    </div>
                )}
                <div className="wb-run-script">
                    {groups[group].map(([key, label, placeholder]) => {
                        const long = key === "imageGenerationPrompt" || key === "videoMotionPrompt";
                        return (
                            <label key={key} className="wb-run-field">
                                <span>{label}</span>
                                <Input.TextArea
                                    name={key}
                                    autoSize={{ minRows: 1, maxRows: long ? 6 : 3 }}
                                    maxLength={long ? 8000 : 2000}
                                    value={shot[key] ?? ""}
                                    placeholder={placeholder}
                                    disabled={disabled}
                                    onChange={(event) => onChange({ [key]: event.target.value })}
                                />
                            </label>
                        );
                    })}
                </div>
            </div>
        </details>
    );
}
