import { useEffect, useId } from "react";
import { useQuery } from "@tanstack/react-query";
import { Alert, Button, Input, InputNumber, Select } from "antd";
import { modelOptionName, resolveModelChannel, type AiConfig } from "@/stores/use-config-store";
import { useUserStore } from "@/stores/use-user-store";
import { fetchPluginProviderCatalog, USER_CUSTOM_CHANNEL_SCOPE } from "@/services/api/plugin-catalog";
import { MODEL_GENERATION_OPERATIONS, MODEL_REFERENCE_VIEWS, modelParameterValues, type ModelReferenceView } from "@/lib/model-generation";

const INPUT_PARAMETERS = new Set(["model", "prompt", "operation", "image", "images", "referenceImages"]);

export function useModelGenerationSettings(config: AiConfig, enabled = true) {
    const userId = useUserStore((state) => state.user?.id || "");
    const channel = resolveModelChannel(config, config.model);
    const cost = channel.modelCosts?.find((item) => item.model === modelOptionName(config.model));
    const protocolId = cost?.protocol || channel.interfaceType || "";
    const catalog = useQuery({ queryKey: ["model-generation-protocols", userId], queryFn: () => fetchPluginProviderCatalog(USER_CUSTOM_CHANNEL_SCOPE, "model"), enabled: enabled && Boolean(userId), staleTime: 300_000 });
    const protocol = catalog.data?.find((item) => item.value === protocolId);
    const values = protocol?.parameters?.find((item) => item.name === "operation")?.values;
    const operations = MODEL_GENERATION_OPERATIONS.filter((item) => (!values?.length || values.includes(item.value)) && (!cost?.logicalCapabilitySpec?.operations?.length || cost.logicalCapabilitySpec.operations.includes(item.value)));
    const fields =
        protocol?.parameters?.filter((item) => !INPUT_PARAMETERS.has(item.name) && ["string", "integer", "number", "boolean"].includes(item.type)) ||
        Object.entries(cost?.logicalCapabilitySpec?.options || {})
            .filter(([name]) => !INPUT_PARAMETERS.has(name))
            .map(([name, option]) => ({
                name,
                type:
                    option.values?.length && option.values.every((value) => typeof value === "boolean")
                        ? "boolean"
                        : option.min !== undefined || option.max !== undefined || (option.values?.length && option.values.every((value) => typeof value === "number"))
                          ? "number"
                          : "string",
                values: option.values?.map(String),
                description: "",
                required: false,
            }));
    let parameters: Record<string, unknown> = { ...cost?.defaultOptions };
    let error = "";
    try {
        parameters = { ...parameters, ...modelParameterValues(config) };
    } catch (cause) {
        error = cause instanceof Error ? cause.message : "模型参数无效";
    }
    return { operations, fields, parameters, error, catalog };
}

export function ModelSettingsPanel({
    config,
    onChange,
    disabled,
    references = [],
    onReferenceRoleChange,
}: {
    config: AiConfig;
    onChange: (patch: Partial<AiConfig>) => void;
    disabled?: boolean;
    references?: Array<{ id: string; name: string; role?: string }>;
    onReferenceRoleChange?: (id: string, role: ModelReferenceView) => void;
}) {
    const id = useId();
    const { operations, fields, parameters, error, catalog } = useModelGenerationSettings(config);
    const operation = config.modelOperation || "text_to_model";
    const operationValues = operations.map((item) => item.value).join(",");
    useEffect(() => {
        if (operations.length && !operations.some((item) => item.value === operation)) onChange({ modelOperation: operations[0].value });
    }, [operation, operationValues]);
    const updateParameter = (name: string, value: unknown) => onChange({ modelParameters: JSON.stringify({ ...parameters, [name]: value }) });
    return (
        <div className="space-y-3" data-canvas-no-zoom>
            <label className="block space-y-1">
                <span className="text-sm">生成方式</span>
                <Select className="w-full" aria-label="3D 模型生成方式" value={operation} options={operations} disabled={disabled} onChange={(modelOperation) => onChange({ modelOperation })} />
            </label>
            {operation === "multiview_to_model" && onReferenceRoleChange
                ? references.map((reference, index) => (
                      <label className="block space-y-1" key={reference.id}>
                          <span className="block truncate text-sm" title={reference.name}>
                              {reference.name}
                          </span>
                          <Select
                              className="w-full"
                              aria-label={`${reference.name}的视角`}
                              value={MODEL_REFERENCE_VIEWS.find((view) => view.value === reference.role)?.value || MODEL_REFERENCE_VIEWS[index]?.value}
                              options={[...MODEL_REFERENCE_VIEWS]}
                              disabled={disabled}
                              onChange={(role) => onReferenceRoleChange(reference.id, role)}
                          />
                      </label>
                  ))
                : null}
            {fields.map((field) => (
                <label className="block space-y-1" key={field.name} htmlFor={`${id}-${field.name}`}>
                    <span className="text-sm" title={field.description}>
                        {field.name}
                        {field.required ? "（必填）" : ""}
                    </span>
                    {field.type === "boolean" ? (
                        <Select
                            id={`${id}-${field.name}`}
                            className="w-full"
                            allowClear
                            disabled={disabled}
                            placeholder="使用模型默认值"
                            value={typeof parameters[field.name] === "boolean" ? String(parameters[field.name]) : undefined}
                            options={[
                                { label: "开启", value: "true" },
                                { label: "关闭", value: "false" },
                            ]}
                            onChange={(value) => updateParameter(field.name, value === undefined ? undefined : value === "true")}
                        />
                    ) : field.values?.length ? (
                        <Select
                            id={`${id}-${field.name}`}
                            className="w-full"
                            allowClear
                            disabled={disabled}
                            placeholder="使用模型默认值"
                            value={parameters[field.name] === undefined ? undefined : String(parameters[field.name])}
                            options={field.values.map((value) => ({ label: value, value }))}
                            onChange={(value) => updateParameter(field.name, value === undefined ? undefined : field.type === "number" || field.type === "integer" ? Number(value) : value)}
                        />
                    ) : field.type === "number" || field.type === "integer" ? (
                        <InputNumber
                            id={`${id}-${field.name}`}
                            className="w-full"
                            disabled={disabled}
                            precision={field.type === "integer" ? 0 : undefined}
                            value={parameters[field.name] as number | undefined}
                            onChange={(value) => updateParameter(field.name, value ?? undefined)}
                        />
                    ) : (
                        <Input id={`${id}-${field.name}`} disabled={disabled} value={String(parameters[field.name] ?? "")} onChange={(event) => updateParameter(field.name, event.target.value || undefined)} />
                    )}
                </label>
            ))}
            {error ? <Alert type="error" title={error} /> : null}
            {catalog.isError ? (
                <Alert
                    type="warning"
                    title="模型参数加载失败"
                    action={
                        <Button size="small" onClick={() => void catalog.refetch()}>
                            重试
                        </Button>
                    }
                />
            ) : null}
        </div>
    );
}
