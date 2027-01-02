/**
 * OTP Input (Clean), adapted from https://www.affectui.com/r/otp-input-clean.json
 * Copyright (c) affectUI contributors. MIT License.
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies
 * of the Software, and to permit persons to whom the Software is furnished to do
 * so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
import { useEffect, useLayoutEffect, useRef, useState, type ClipboardEvent, type KeyboardEvent, type ReactNode } from "react";
import "./otp-input-clean.css";

// 保留受控输入、粘贴、键盘和焦点滑动。验证、错误及恢复码由调用表单管理。
type OtpInputProps = {
    id: string;
    label: string;
    value: string;
    onChange: (code: string) => void;
    disabled?: boolean;
    autoFocus?: boolean;
    invalid?: boolean;
    describedBy?: string;
};

const normalize = (text: string) =>
    text
        .normalize("NFKC")
        .replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x660))
        .replace(/[\u06f0-\u06f9]/g, (d) => String(d.charCodeAt(0) - 0x6f0));

const length = 6;
const clean = (text: string) => normalize(text).replace(/[\s-]/g, "");

export function OtpInput({ id, label, value: code, onChange, disabled, autoFocus, invalid, describedBy }: OtpInputProps) {
    const [idx, setIdx] = useState(Math.min(code.length, length - 1));
    const [focused, setFocused] = useState(false);
    const input = useRef<HTMLInputElement>(null);
    const slots = useRef<HTMLDivElement>(null);
    const ring = useRef<HTMLSpanElement>(null);
    const boxes = useRef<(HTMLSpanElement | null)[]>([]);
    const active = Math.min(idx, code.length, length - 1);

    const commit = (next: string, nextIdx: number) => {
        if (!/^\d{0,6}$/.test(next)) return;
        if (next !== code) onChange(next);
        setIdx(Math.max(0, Math.min(nextIdx, next.length, length - 1)));
    };

    const onInput = (el: HTMLInputElement) => {
        if (disabled) return;
        const raw = el.value;
        const caretRaw = el.selectionStart ?? raw.length;
        const next = clean(raw);
        // The caret counts the kept characters in front of it
        const caret = clean(raw.slice(0, caretRaw)).length;
        if (next === code) {
            el.value = code;
            syncSelection();
            return;
        }
        commit(next, caret);
    };

    const onPaste = (e: ClipboardEvent<HTMLInputElement>) => {
        e.preventDefault();
        if (disabled) return;
        const text = clean(e.clipboardData.getData("text"));
        if (!/^\d{1,6}$/.test(text)) return;
        // A whole code replaces everything; a part is written from the active box on
        if (text.length === length) return commit(text, length - 1);
        const next = (code.slice(0, active) + text + code.slice(active + text.length)).slice(0, length);
        commit(next, active + text.length);
    };

    const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
        const last = Math.min(code.length, length - 1);
        const moves: Record<string, number> = { ArrowLeft: active - 1, ArrowRight: active + 1, Home: 0, End: last, ArrowUp: 0, ArrowDown: last };
        if (e.key in moves && !e.shiftKey && !e.metaKey) {
            e.preventDefault();
            setIdx(Math.max(0, Math.min(moves[e.key], last)));
        }
    };

    /** A tap or click picks the box under the pointer – never beyond the first empty one */
    const pick = (x: number) => {
        let i = boxes.current.findIndex((b) => b && x < b.getBoundingClientRect().right + 4);
        if (i < 0) i = length - 1;
        setIdx(Math.min(i, code.length, length - 1));
        requestAnimationFrame(syncSelection);
    };

    // The real input selects the active character, so typing replaces it and Backspace removes it
    const syncSelection = () => {
        const el = input.current;
        if (!el || document.activeElement !== el) return;
        const i = Math.min(idx, code.length, length - 1);
        if (i < code.length) el.setSelectionRange(i, i + 1);
        else el.setSelectionRange(i, i);
    };
    useLayoutEffect(syncSelection);

    useEffect(() => {
        if (autoFocus) input.current?.focus({ preventScroll: true });
    }, [autoFocus]);

    useLayoutEffect(() => {
        const positionRing = () => {
            const r = ring.current;
            const box = boxes.current[active];
            if (r && box) {
                const first = !r.dataset.ready;
                if (first) r.style.transition = "none";
                r.style.width = `${box.offsetWidth}px`;
                r.style.height = `${box.offsetHeight}px`;
                r.style.transform = `translate(${box.offsetLeft}px, ${box.offsetTop}px)`;
                if (first) {
                    r.dataset.ready = "1";
                    void r.offsetWidth;
                    r.style.transition = "";
                }
            }
        };
        positionRing();
        if (!slots.current || typeof ResizeObserver === "undefined") return;
        const observer = new ResizeObserver(positionRing);
        observer.observe(slots.current);
        return () => observer.disconnect();
    }, [active]);

    const cells: ReactNode[] = [];
    for (let i = 0; i < length; i++) {
        if (i === length / 2) cells.push(<span key="sep" aria-hidden className="ui-otpc__sep" />);
        const ch = code[i];
        cells.push(
            <span
                key={i}
                ref={(el) => {
                    boxes.current[i] = el;
                }}
                aria-hidden
                className="ui-otpc__box"
            >
                {ch && (
                    <span key={ch} className="ui-otpc__char" style={{ animationDelay: `${i * 18}ms` }}>
                        {ch}
                    </span>
                )}
            </span>,
        );
    }

    return (
        <div className="ui-otpc" data-error={invalid || undefined} data-disabled={disabled || undefined}>
            <div ref={slots} className="ui-otpc__slots" dir="ltr">
                {cells}
                <span ref={ring} className="ui-otpc__ring" data-show={(focused && !disabled) || undefined} aria-hidden>
                    <span className="ui-otpc__caret" data-show={(focused && !code[active] && !disabled) || undefined} />
                </span>
                <input
                    id={id}
                    ref={input}
                    className="ui-otpc__input"
                    type="text"
                    value={code}
                    inputMode="numeric"
                    pattern="[0-9]*"
                    autoComplete="one-time-code"
                    autoCapitalize="off"
                    autoCorrect="off"
                    spellCheck={false}
                    enterKeyHint="done"
                    aria-label={label}
                    aria-invalid={invalid}
                    aria-describedby={describedBy}
                    disabled={disabled}
                    onChange={(e) => onInput(e.currentTarget)}
                    onPaste={onPaste}
                    onKeyDown={onKeyDown}
                    onFocus={() => {
                        setFocused(true);
                        requestAnimationFrame(syncSelection);
                    }}
                    onBlur={() => setFocused(false)}
                    onPointerUp={(e) => pick(e.clientX)}
                    onSelect={(e) => {
                        // A native caret move (long press, mouse drag) snaps back to a single box
                        const el = e.currentTarget;
                        const want = active < code.length ? [active, active + 1] : [active, active];
                        if (el.selectionStart !== want[0] || el.selectionEnd !== want[1]) syncSelection();
                    }}
                />
            </div>
        </div>
    );
}
