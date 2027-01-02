import { useEffect, useId } from "react";
import { useTranslation } from "react-i18next";
import { useQuery } from "@tanstack/react-query";
import { Alert, Button, Input, InputNumber } from "antd";
import { SegmentedControl } from "@/components/ui/base/segmented-control";
import { Select } from "@/components/ui/base/select";
import { Switch } from "@/components/ui/base/switch";
import { translate } from "@/i18n";
import { modelOptionName, resolveModelChannel, type AiConfig } from "@/stores/use-config-store";
import { useUserStore } from "@/stores/use-user-store";
import { fetchPluginProviderCatalog, USER_CUSTOM_CHANNEL_SCOPE } from "@/services/api/plugin-catalog";
import { MODEL_GENERATION_OPERATIONS, MODEL_REFERENCE_VIEWS, modelParameterLabel, modelParameterValueLabel, modelParameterValues, type ModelReferenceView } from "@/lib/model-generation";
import "./image-size-picker.css";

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
    } catch {
        error = translate("create.modelSettings.invalid");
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
    const { t } = useTranslation();
    const { operations, fields, parameters, error, catalog } = useModelGenerationSettings(config);
    const operation = config.modelOperation || "text_to_model";
    const operationValues = operations.map((item) => item.value).join(",");
    useEffect(() => {
        if (operations.length && !operations.some((item) => item.value === operation)) onChange({ modelOperation: operations[0].value });
    }, [operation, operationValues]);
    const updateParameter = (name: string, value: unknown) => onChange({ modelParameters: JSON.stringify({ ...parameters, [name]: value }) });
    const methodLabel = t("create.modelSettings.method");
    const changeOperation = (modelOperation: typeof operation) => onChange({ modelOperation });
    return (
        <div className="flex min-w-0 flex-col gap-2" data-canvas-no-zoom>
            <div className="image-param-section">
                <div className="image-param-header">
                    <span className="image-param-title">{methodLabel}</span>
                </div>
                {operations.length > 0 && operations.length <= 4 ? (
                    <SegmentedControl
                        className="model-settings-operations"
                        ariaLabel={methodLabel}
                        size="sm"
                        block
                        value={operation}
                        options={operations.map(({ value, label }) => ({ value, title: label, label: <span className="truncate">{label}</span> }))}
                        disabled={disabled}
                        onChange={changeOperation}
                    />
                ) : (
                    <Select className="w-full" ariaLabel={methodLabel} value={operation} options={operations} disabled={disabled || !operations.length} onChange={changeOperation} />
                )}
            </div>
            {operation === "multiview_to_model" && onReferenceRoleChange
                ? references.map((reference, index) => (
                      <div className="image-param-section" key={reference.id}>
                          <div className="image-param-header">
                              <span className="image-param-title truncate" title={reference.name}>
                                  {reference.name}
                              </span>
                          </div>
                          <Select
                              className="w-full"
                              ariaLabel={t("create.modelSettings.viewFor", { name: reference.name })}
                              value={MODEL_REFERENCE_VIEWS.find((view) => view.value === reference.role)?.value || MODEL_REFERENCE_VIEWS[index]?.value}
                              options={[...MODEL_REFERENCE_VIEWS]}
                              disabled={disabled}
                              onChange={(role) => onReferenceRoleChange(reference.id, role)}
                          />
                      </div>
                  ))
                : null}
            {fields.map(({ name, type, values, description, required }) => {
                const label = modelParameterLabel(name);
                const hint = t(`create.modelSettings.hints.${name}`, { defaultValue: "" }) || description;
                const inputId = `${id}-${name}`;
                const control = { id: inputId, disabled, "aria-describedby": hint ? `${inputId}-hint` : undefined };
                const placeholder = required ? undefined : t("create.modelSettings.defaultValue");
                const isSwitch = type === "boolean";
                const numeric = type === "number" || type === "integer";
                const value = parameters[name];
                return (
                    <div key={name} className="image-param-section">
                        <div className={isSwitch ? "image-param-header media-switch-row" : "image-param-header"}>
                            <label htmlFor={inputId} className={isSwitch ? "media-switch-row-label break-words" : "image-param-title break-words"}>
                                {label}
                                {required ? <span className="ml-1 text-xs">{t("create.modelSettings.required")}</span> : null}
                            </label>
                            {isSwitch ? <Switch {...control} size="sm" checked={value === true || value === "true"} onChange={(checked) => updateParameter(name, checked)} /> : null}
                        </div>
                        {isSwitch ? null : values?.length ? (
                            <Select
                                {...control}
                                placeholder={placeholder}
                                className="w-full"
                                allowClear
                                value={value === undefined ? undefined : String(value)}
                                options={values.map((choice) => ({ label: modelParameterValueLabel(name, choice), value: choice }))}
                                onChange={(next) => updateParameter(name, numeric && next !== undefined ? Number(next) : next)}
                            />
                        ) : numeric ? (
                            <InputNumber
                                {...control}
                                placeholder={placeholder}
                                style={{ width: "100%" }}
                                precision={type === "integer" ? 0 : undefined}
                                step={name === "mesh_simplify" ? 0.01 : 1}
                                value={value as number | undefined}
                                onChange={(next) => updateParameter(name, next ?? undefined)}
                            />
                        ) : (
                            <Input {...control} placeholder={placeholder} value={String(value ?? "")} onChange={(event) => updateParameter(name, event.target.value || undefined)} />
                        )}
                        {hint ? (
                            <span id={`${inputId}-hint`} className="text-xs leading-5 text-muted-foreground break-words">
                                {hint}
                            </span>
                        ) : null}
                    </div>
                );
            })}
            {error ? <Alert type="error" title={error} /> : null}
            {catalog.isError ? (
                <Alert
                    type="warning"
                    title={t("create.modelSettings.loadFailed")}
                    action={
                        <Button size="small" onClick={() => void catalog.refetch()}>
                            {t("common.retry")}
                        </Button>
                    }
                />
            ) : null}
        </div>
    );
}
