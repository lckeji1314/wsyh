import { WorkbenchPage } from "./image-workbench-page";
import { lazy, Suspense } from "react";
import { useSearchParams } from "react-router";
const WorkbenchRunPage = lazy(() => import("./workbench-run-page"));

export default function VideoWorkbenchPage() {
    const [params] = useSearchParams();
    if (params.has("flowTool") || params.has("run") || params.has("runs"))
        return (
            <Suspense fallback={<p role="status">正在加载制作流程…</p>}>
                <WorkbenchRunPage />
            </Suspense>
        );
    return <WorkbenchPage kind="video" />;
}
