import { useEffect, useRef, type ReactNode } from "react";
import { Bubble, Sender, type BubbleItemType } from "@ant-design/x";
import { PenLine } from "lucide-react";
import type { PromptOptimizationResult } from "@/lib/plugins/plugin-types";

type OptimizerChatProps = {
    open: boolean;
    submittedPrompt: string;
    working: boolean;
    result: PromptOptimizationResult | null;
    error: string;
    bubbleItems: BubbleItemType[];
    draftPrompt: string;
    onChange: (value: string) => void;
    onSubmit: (value: string) => void;
    footer: ReactNode;
};

export function CanvasPromptOptimizerChat({ open, submittedPrompt, working, result, error, bubbleItems, draftPrompt, onChange, onSubmit, footer }: OptimizerChatProps) {
    const chatRef = useRef<HTMLDivElement | null>(null);
    useEffect(() => {
        if (!open) return;
        const frame = requestAnimationFrame(() => {
            const scrollBox = chatRef.current?.querySelector<HTMLElement>(".ant-bubble-list-scroll-box");
            if (scrollBox) scrollBox.scrollTop = scrollBox.scrollHeight;
        });
        return () => cancelAnimationFrame(frame);
    }, [open, submittedPrompt, working, result, error]);
    return (
        <>
            <div ref={chatRef} className="canvas-prompt-optimizer-chat-shell">
                <Bubble.List
                    className="canvas-prompt-optimizer-chat thin-scrollbar"
                    items={bubbleItems}
                    autoScroll={false}
                    aria-live="polite"
                    role={{
                        ai: {
                            placement: "start",
                            variant: "borderless",
                            avatar: (
                                <span className="canvas-prompt-optimizer-message-avatar">
                                    <PenLine className="size-3.5" aria-hidden="true" />
                                </span>
                            ),
                        },
                        user: { placement: "end", variant: "borderless" },
                        system: { placement: "start", variant: "borderless" },
                    }}
                />
            </div>

            <div className="canvas-prompt-optimizer-composer">
                <Sender
                    className="canvas-prompt-optimizer-sender"
                    value={draftPrompt}
                    onChange={onChange}
                    onSubmit={onSubmit}
                    placeholder="继续描述你的画面想法，Enter 发送"
                    autoSize={{ minRows: 2, maxRows: 6 }}
                    disabled={working}
                    suffix={false}
                    submitType="enter"
                    footer={footer}
                    aria-label="输入提示词优化请求"
                />
            </div>
        </>
    );
}
