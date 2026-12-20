import { CreditStar } from "@/components/ui/credit-star";
import { cn } from "@/lib/utils";

export function WorkspaceCreditGiftMark({ className }: { className?: string }) {
    return (
        <span className={cn("app-workspace-credit-gift", className)} aria-hidden="true">
            <CreditStar />
        </span>
    );
}
