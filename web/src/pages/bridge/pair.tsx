import { Navigate, useLocation } from "react-router";

import { mcpDevicesPath } from "@/lib/workspace-routes";

// 桌面客户端和 CLI 仍可使用原来的 /bridge/pair 深链。
export default function BridgePairPage() {
    const { search, hash } = useLocation();
    const params = new URLSearchParams(search);
    const code = params.get("code")?.trim() || params.get("pair")?.trim();
    params.delete("code");
    params.set("pair", code || "1");
    return <Navigate to={mcpDevicesPath({ search: params.toString(), hash })} replace />;
}
