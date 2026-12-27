import { useQuery } from "@tanstack/react-query";
import { Select } from "antd";
import { type DigitalHumanProfile, type PersonaData, personaIssue, personaFromRecord } from "@/lib/digital-human/profile";
import { getActiveUserScope } from "@/lib/user-scope";
import { listCreativeRecords } from "@/services/api/creative-library";

export function usePersonas() {
    return useQuery({
        queryKey: ["creative-library", getActiveUserScope(), "persona"],
        queryFn: ({ signal }) => listCreativeRecords<PersonaData>("persona", signal),
        select: (records) => records.map(personaFromRecord),
    });
}

export function DigitalHumanPicker({ value, onChange, requireImage = false, disabled = false, emptyText }: { value?: string; onChange: (profile: DigitalHumanProfile | undefined) => void; requireImage?: boolean; disabled?: boolean; emptyText?: string }) {
    const people = usePersonas();
    const rows = people.data ?? [];
    let notFoundContent = "先在数字人页面保存一份档案";
    if (people.isError) notFoundContent = "读取失败，请重新展开";
    else if (emptyText) {
        if (people.isPending) notFoundContent = "正在读取数字人…";
        else notFoundContent = rows.length ? "未找到匹配的数字人" : emptyText;
    }
    return (
        <Select
            aria-label="选择数字人"
            style={{ width: "100%" }}
            allowClear
            showSearch={{ optionFilterProp: "label" }}
            placeholder={people.isError ? "档案加载失败，展开重试" : "选择数字人"}
            disabled={disabled}
            loading={people.isFetching}
            value={value || undefined}
            onOpenChange={(open) => {
                if (open) void people.refetch();
            }}
            onChange={(id) => onChange(rows.find((item) => item.id === id))}
            notFoundContent={notFoundContent}
            options={rows.map((person) => {
                const reason = personaIssue(person, requireImage);
                return { value: person.id, label: person.name + " · v" + person.version + (reason ? " · " + reason : ""), disabled: !!reason };
            })}
        />
    );
}
