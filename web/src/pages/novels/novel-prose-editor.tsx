import { isolateHistory } from "@codemirror/commands";
import { Prec, StateEffect, StateField, Transaction } from "@codemirror/state";
import { Decoration, EditorView, WidgetType, keymap, type ViewUpdate } from "@codemirror/view";
import CodeMirror, { ExternalChange } from "@uiw/react-codemirror";
import { forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef } from "react";

import { cn } from "@/lib/utils";
import { useActiveTheme } from "@/stores/canvas/use-canvas-theme-store";

export type NovelEditorSnapshot = {
    text: string;
    from: number;
    to: number;
    composing: boolean;
    version: number;
};

export type NovelProseEditorHandle = {
    getSnapshot: () => NovelEditorSnapshot;
    focus: () => void;
    selectText: (range: { from: number; to: number; text: string }, baseline: string) => boolean;
    insertText: (text: string) => boolean;
    removeBlankLines: () => number | null;
    showCompletion: (text: string, baseline: NovelEditorSnapshot) => boolean;
    discardCompletion: () => void;
    acceptCompletion: (mode: "sentence" | "all") => boolean;
};

type NovelProseEditorProps = {
    value: string;
    onChange: (value: string) => void;
    readOnly?: boolean;
    ariaLabel?: string;
    className?: string;
    placeholder?: string;
    completionEnabled?: boolean;
    onSelectionChange?: (snapshot: NovelEditorSnapshot) => void;
    onRequestCompletion?: (snapshot: NovelEditorSnapshot) => void;
    onCompletionChange?: (text: string | null) => void;
};

type Completion = { position: number; text: string };
const setCompletion = StateEffect.define<Completion | null>();

class CompletionWidget extends WidgetType {
    constructor(readonly text: string) {
        super();
    }

    eq(other: CompletionWidget) {
        return this.text === other.text;
    }

    get lineBreaks() {
        return this.text.split("\n").length - 1;
    }

    toDOM(view: EditorView) {
        const span = view.dom.ownerDocument.createElement("span");
        span.className = "novel-inline-completion";
        span.setAttribute("aria-hidden", "true");
        span.textContent = this.text;
        return span;
    }
}

const completionField = StateField.define<Completion | null>({
    create: () => null,
    update(value, transaction) {
        // Any intervening edit or caret movement invalidates the original anchor.
        if (transaction.docChanged || (transaction.selection && !transaction.selection.eq(transaction.startState.selection))) value = null;
        for (const effect of transaction.effects) {
            if (effect.is(setCompletion)) value = effect.value;
        }
        return value;
    },
    provide: (field) => EditorView.decorations.from(field, (value) => (value ? Decoration.set([Decoration.widget({ widget: new CompletionWidget(value.text), side: 1 }).range(value.position)]) : Decoration.none)),
});

const basicSetup = {
    lineNumbers: false,
    foldGutter: false,
    highlightActiveLine: false,
    highlightActiveLineGutter: false,
    highlightSelectionMatches: false,
    syntaxHighlighting: false,
    bracketMatching: false,
    closeBrackets: false,
    autocompletion: false,
    completionKeymap: false,
    allowMultipleSelections: false,
    rectangularSelection: false,
};

// Reading colors inherit from the chapter workspace without recreating editor state.
const proseThemeStyles = {
    "&": { backgroundColor: "var(--novel-prose-bg, var(--workspace-surface-strong))", color: "var(--novel-prose-fg, var(--foreground))", border: "1px solid var(--novel-prose-border, var(--workspace-border-strong))", borderRadius: "var(--radius-md)" },
    "&.cm-focused": { outline: "var(--focus-ring-width) solid var(--novel-prose-focus, var(--ring))", outlineOffset: "-2px" },
    ".cm-scroller": { fontFamily: "var(--font-sans)", fontSize: "var(--fs-heading)", lineHeight: "1.65", overflow: "auto" },
    ".cm-content": { padding: "var(--space-4) var(--space-5)", minHeight: "100%", caretColor: "var(--novel-prose-fg, var(--foreground))" },
    ".cm-line": { padding: "0" },
    ".cm-placeholder": { color: "var(--novel-prose-muted, var(--muted-foreground))" },
    ".cm-cursor": { borderLeftColor: "var(--novel-prose-fg, var(--foreground))" },
    "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection": { backgroundColor: "var(--novel-prose-selection, var(--surface-active))" },
    ".novel-inline-completion": { color: "var(--novel-prose-muted, var(--muted-foreground))", whiteSpace: "pre-wrap", fontStyle: "italic" },
};

export const NovelProseEditor = forwardRef<NovelProseEditorHandle, NovelProseEditorProps>(function NovelProseEditor(
    { value, onChange, readOnly = false, ariaLabel = "章节正文", className, placeholder = "开始写作，或选择文字进行改写。", completionEnabled = true, onSelectionChange, onRequestCompletion, onCompletionChange },
    ref,
) {
    const theme = useActiveTheme();
    const proseTheme = useMemo(() => EditorView.theme(proseThemeStyles, { dark: theme === "dark" }), [theme]);
    const viewRef = useRef<EditorView | null>(null);
    const versionRef = useRef(0);
    const composingRef = useRef(false);
    const callbacks = useRef({ value, onChange, readOnly, completionEnabled, onSelectionChange, onRequestCompletion, onCompletionChange });
    callbacks.current = { value, onChange, readOnly, completionEnabled, onSelectionChange, onRequestCompletion, onCompletionChange };

    const snapshot = useCallback((): NovelEditorSnapshot => {
        const view = viewRef.current;
        const range = view?.state.selection.main;
        return { text: view?.state.doc.toString() ?? callbacks.current.value, from: range?.from ?? 0, to: range?.to ?? 0, composing: composingRef.current || Boolean(view?.composing), version: view ? versionRef.current : -1 };
    }, []);

    const discardCompletion = useCallback(() => {
        const view = viewRef.current;
        if (view?.state.field(completionField)) view.dispatch({ effects: setCompletion.of(null) });
    }, []);

    const acceptCompletion = useCallback((mode: "sentence" | "all") => {
        const view = viewRef.current;
        const suggestion = view?.state.field(completionField);
        if (!view || !suggestion || callbacks.current.readOnly || !callbacks.current.completionEnabled || view.composing || composingRef.current) return false;
        const range = view.state.selection.main;
        if (!range.empty || range.head !== suggestion.position) return false;
        const sentence = suggestion.text.match(/^[\s\S]*?[。！？.!?\n]+[”’"')）\]]*/u)?.[0];
        const accepted = mode === "sentence" ? sentence || suggestion.text : suggestion.text;
        const remaining = suggestion.text.slice(accepted.length);
        const position = range.head + accepted.length;
        view.dispatch({
            changes: { from: range.head, insert: accepted },
            selection: { anchor: position },
            effects: setCompletion.of(remaining ? { text: remaining, position } : null),
            annotations: [Transaction.userEvent.of("input.complete"), isolateHistory.of("full")],
            scrollIntoView: true,
        });
        view.focus();
        return true;
    }, []);

    const requestCompletion = useCallback(() => {
        const current = snapshot();
        if (!viewRef.current || callbacks.current.readOnly || !callbacks.current.completionEnabled || current.composing || current.from !== current.to || !callbacks.current.onRequestCompletion) return false;
        discardCompletion();
        callbacks.current.onRequestCompletion(current);
        return true;
    }, [snapshot, discardCompletion]);

    const extensions = useMemo(
        () => [
            EditorView.lineWrapping,
            completionField,
            EditorView.contentAttributes.of({ "aria-label": ariaLabel, "aria-multiline": "true", spellcheck: "false" }),
            Prec.highest(
                keymap.of([
                    { key: "Mod-Alt-Enter", run: requestCompletion },
                    { key: "Mod-Enter", run: () => acceptCompletion("all") },
                    { key: "Mod-Shift-Enter", run: () => acceptCompletion("sentence") },
                    {
                        key: "Escape",
                        run: () => {
                            const active = Boolean(viewRef.current?.state.field(completionField));
                            discardCompletion();
                            return active;
                        },
                    },
                ]),
            ),
            EditorView.domEventHandlers({
                compositionstart: () => {
                    composingRef.current = true;
                    versionRef.current++;
                    discardCompletion();
                    callbacks.current.onSelectionChange?.(snapshot());
                },
                compositionend: () => {
                    composingRef.current = false;
                    versionRef.current++;
                    queueMicrotask(() => {
                        if (viewRef.current) callbacks.current.onSelectionChange?.(snapshot());
                    });
                },
            }),
        ],
        [ariaLabel, requestCompletion, acceptCompletion, discardCompletion, snapshot],
    );

    const handleUpdate = useCallback(
        (update: ViewUpdate) => {
            if (update.docChanged || !update.startState.selection.eq(update.state.selection)) {
                versionRef.current++;
                callbacks.current.onSelectionChange?.(snapshot());
            }
            const before = update.startState.field(completionField)?.text ?? null;
            const after = update.state.field(completionField)?.text ?? null;
            if (before !== after) callbacks.current.onCompletionChange?.(after);
        },
        [snapshot],
    );

    const handleChange = useCallback((text: string) => callbacks.current.onChange(text), []);
    useImperativeHandle(
        ref,
        () => ({
            getSnapshot: snapshot,
            focus: () => viewRef.current?.focus(),
            selectText(range, baseline) {
                const view = viewRef.current;
                if (!view || view.composing || composingRef.current || callbacks.current.readOnly) return false;
                const content = view.state.doc.toString();
                if (content !== baseline || !Number.isInteger(range.from) || !Number.isInteger(range.to) || range.from < 0 || range.to <= range.from || range.to > content.length || content.slice(range.from, range.to) !== range.text) return false;
                const splitsSurrogate = (offset: number) => offset > 0 && offset < content.length && /[\uD800-\uDBFF]/.test(content[offset - 1]) && /[\uDC00-\uDFFF]/.test(content[offset]);
                if (splitsSurrogate(range.from) || splitsSurrogate(range.to)) return false;
                view.dispatch({ selection: { anchor: range.from, head: range.to }, effects: setCompletion.of(null), scrollIntoView: true });
                view.focus();
                return true;
            },
            insertText(text) {
                const view = viewRef.current;
                if (!view || callbacks.current.readOnly || view.composing || composingRef.current) return false;
                const range = view.state.selection.main;
                view.dispatch({ changes: { from: range.from, to: range.to, insert: text }, selection: { anchor: range.from + text.length }, annotations: [Transaction.userEvent.of("input.paste"), isolateHistory.of("full")], scrollIntoView: true });
                view.focus();
                return true;
            },
            removeBlankLines() {
                const view = viewRef.current;
                if (!view || callbacks.current.readOnly || view.composing || composingRef.current) return null;
                const doc = view.state.doc;
                const changes: { from: number; to: number }[] = [];
                let removed = 0;
                for (let number = 1; number <= doc.lines;) {
                    const first = doc.line(number);
                    if (first.text.trim()) {
                        number++;
                        continue;
                    }
                    const start = number;
                    while (number <= doc.lines && !doc.line(number).text.trim()) number++;
                    const from = number > doc.lines ? Math.max(0, first.from - 1) : first.from;
                    const to = number > doc.lines ? doc.length : doc.line(number).from;
                    if (from < to) {
                        changes.push({ from, to });
                        removed += number - start;
                    }
                }
                if (!changes.length) return 0;
                view.dispatch({ changes, effects: setCompletion.of(null), annotations: [Transaction.userEvent.of("delete.format"), isolateHistory.of("full")], scrollIntoView: true });
                view.focus();
                return removed;
            },
            showCompletion(text, baseline) {
                const view = viewRef.current;
                const current = snapshot();
                if (
                    !view ||
                    callbacks.current.readOnly ||
                    !callbacks.current.completionEnabled ||
                    !text.trim() ||
                    current.composing ||
                    baseline.composing ||
                    current.from !== current.to ||
                    current.text !== baseline.text ||
                    current.from !== baseline.from ||
                    current.to !== baseline.to ||
                    current.version !== baseline.version
                )
                    return false;
                view.dispatch({ effects: setCompletion.of({ text, position: current.to }) });
                return true;
            },
            discardCompletion,
            acceptCompletion,
        }),
        [snapshot, discardCompletion, acceptCompletion],
    );

    useEffect(() => {
        if (readOnly || !completionEnabled) {
            versionRef.current++;
            discardCompletion();
        }
    }, [readOnly, completionEnabled, discardCompletion]);

    useLayoutEffect(() => {
        const view = viewRef.current;
        // Synchronize before the wrapper's delayed typing effect so subsequent
        // commands never operate on a superseded document. Keep its undo history.
        if (view && value !== view.state.doc.toString()) {
            view.dispatch({
                changes: { from: 0, to: view.state.doc.length, insert: value },
                selection: { anchor: Math.min(view.state.selection.main.head, value.length) },
                annotations: [ExternalChange.of(true), isolateHistory.of("full")],
            });
        }
    }, [value]);

    useEffect(
        () => () => {
            viewRef.current = null;
            versionRef.current++;
        },
        [],
    );

    return (
        <CodeMirror
            className={cn("novel-prose-codemirror min-h-0 min-w-0 flex-1", className)}
            value={value}
            onChange={handleChange}
            onUpdate={handleUpdate}
            onCreateEditor={(view) => {
                viewRef.current = view;
                versionRef.current++;
                callbacks.current.onSelectionChange?.(snapshot());
            }}
            height="100%"
            minHeight="360px"
            theme={proseTheme}
            readOnly={readOnly}
            editable={!readOnly}
            indentWithTab={false}
            basicSetup={basicSetup}
            extensions={extensions}
            placeholder={placeholder}
        />
    );
});
