import { Button, Checkbox, Select, Table } from "antd";
import { Download } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { fidelityColumns, productColumns, skuColumns, type LocalPicture, type SheetPreview } from "./batch-import-sheet";

export function LocalPreview({ file }: { file: File }) {
    const [url, setUrl] = useState("");
    useEffect(() => {
        const local = URL.createObjectURL(file);
        setUrl(local);
        return () => URL.revokeObjectURL(local);
    }, [file]);
    return url ? <img src={url} alt={file.name} loading="lazy" decoding="async" /> : null;
}

type Props = {
    rows: SheetPreview;
    pictures: LocalPicture[];
    failures: Record<string, string>;
    disabled: boolean;
    onSelect: (id: string, selection?: string) => void;
    onError: (error: unknown) => void;
};

export function SheetReview({ rows, pictures, failures, disabled, onSelect, onError }: Props) {
    const [problemsOnly, setProblemsOnly] = useState(false);
    const [unmatchedOnly, setUnmatchedOnly] = useState(false);
    const options = useMemo(() => pictures.filter((picture) => !picture.issue).map(({ id, path }) => ({ value: id, label: path })), [pictures]);
    const errorCount = rows.filter(({ issues, group }) => issues.length || failures[group.id]).length;
    const photos = rows.reduce((n, item) => n + item.group.photos.length, 0);
    const variants = rows.reduce((n, item) => n + item.product.skus.length, 0);
    const filtered = rows.filter(({ issues, group, matches }) => (!problemsOnly || issues.length || failures[group.id]) && (!unmatchedOnly || matches.some(({ problem }) => problem)));
    return (
        <>
            <div className="ecs-batch-import-actions">
                <strong role="status">
                    {rows.length} 个商品 · {variants} 个 SKU · 已匹配 {photos} 张图 · 异常 {errorCount} 个商品
                </strong>
                <Checkbox checked={problemsOnly} onChange={({ target }) => setProblemsOnly(target.checked)}>
                    仅看异常
                </Checkbox>
                <Checkbox checked={unmatchedOnly} onChange={({ target }) => setUnmatchedOnly(target.checked)}>
                    图片待匹配
                </Checkbox>
                {errorCount > 0 && (
                    <Button size="small" disabled={disabled} icon={<Download size={14} />} onClick={() => void import("./batch-import-template").then(({ downloadSheetErrors }) => downloadSheetErrors(rows, failures)).catch(onError)}>
                        下载异常清单
                    </Button>
                )}
            </div>
            <Table<SheetPreview[number]>
                size="small"
                rowKey={({ group }) => group.id}
                dataSource={filtered}
                scroll={{ x: 560 }}
                pagination={{ hideOnSinglePage: true, pageSize: 8, showSizeChanger: false }}
                locale={{ emptyText: "当前筛选下没有商品" }}
                columns={[
                    { title: "行", width: 56, render: (_, entry) => entry.product.row },
                    {
                        title: "商品货号 / 名称",
                        width: 180,
                        render: (_, entry) => (
                            <>
                                {entry.product.fields.productCode || "待填"} · {entry.group.name || "未命名"}
                            </>
                        ),
                    },
                    { title: "SKU", width: 58, render: (_, entry) => entry.product.skus.length },
                    { title: "图片", width: 64, render: (_, entry) => entry.group.photos.length + "/" + entry.matches.length },
                    {
                        title: "核对结果",
                        render: (_, entry) => {
                            const issue = entry.issues[0];
                            return issue ? "第 " + issue.row + " 行 " + issue.field + " · " + issue.reason + (entry.issues.length > 1 ? " 等 " + entry.issues.length + " 项" : "") : failures[entry.group.id] || "可导入";
                        },
                    },
                ]}
                expandable={{
                    expandRowByClick: true,
                    expandedRowRender: ({ product, group, matches, issues }) => (
                        <div className="ecs-batch-sheet-details">
                            {issues.length > 0 && (
                                <div role="alert">
                                    {issues.map((item, i) => (
                                        <div key={i}>
                                            第 {item.row} 行 · {item.field} · {item.reason}
                                        </div>
                                    ))}
                                </div>
                            )}
                            {failures[group.id] && <div role="alert">{failures[group.id]}</div>}
                            <div>
                                {[...productColumns, ...fidelityColumns]
                                    .filter(([, key]) => product.fields[key])
                                    .map(([title, key]) => title + " " + product.fields[key])
                                    .join(" · ")}
                                {product.fields.expectedQuantity && " · 画面件数 " + product.fields.expectedQuantity}
                            </div>
                            {product.skus.map((sku) => (
                                <div key={sku.id}>
                                    {skuColumns
                                        .filter(([, key]) => sku[key])
                                        .map(([title, key]) => title + " " + sku[key])
                                        .join(" · ")}
                                    {sku.expectedQuantity && " · 画面件数 " + sku.expectedQuantity}
                                </div>
                            ))}
                            {matches.map(({ request, image, problem }) => {
                                const label = request.title + (request.sku ? " · " + request.sku.name : "") + " · " + request.path;
                                return (
                                    <div key={request.id} className="ecs-batch-import-photo">
                                        {image && !image.issue ? <LocalPreview file={image.file} /> : <span>待匹配</span>}
                                        <div>
                                            <span title={label}>{label}</span>
                                            <Select
                                                aria-label={"指定 " + label}
                                                showSearch={{ optionFilterProp: "label" }}
                                                allowClear
                                                status={problem ? "error" : undefined}
                                                placeholder="选择对应图片"
                                                options={options}
                                                value={image && !image.issue ? image.id : undefined}
                                                disabled={disabled || !options.length}
                                                onChange={(id?: string) => onSelect(request.id, id)}
                                            />
                                        </div>
                                    </div>
                                );
                            })}
                        </div>
                    ),
                }}
            />
        </>
    );
}
