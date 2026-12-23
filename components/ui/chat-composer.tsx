"use client";

import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import {
  ArrowUp,
  AtSign,
  Check,
  CheckCircle2,
  ChevronDown,
  FileText,
  Image as ImageIcon,
  Paperclip,
  Smile,
  Square,
  Terminal,
  X,
  XCircle,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { MarkdownMessage } from "@/components/ui/markdown";

export type ChatModel = "Swift" | "Balanced" | "Deep" | (string & {});

export interface ChatToolCall {
  tool: string;
  args: Record<string, unknown>;
  ok: boolean;
  summary: string;
  error?: string;
}

export interface ChatAttachment {
  id: string;
  name: string;
  size: number;
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  attachments?: ChatAttachment[];
  stopped?: boolean;
  error?: boolean;
  /** Streamed tool-call trace attached to an assistant message. */
  tools?: ChatToolCall[];
}

export interface ChatMention {
  name: string;
  handle: string;
  avatar?: string;
  /** Emoji fallback when no avatar image is provided. */
  emoji?: string;
  /** Text inserted when the item is picked. Defaults to `@handle `. */
  prompt?: string;
}

export interface ChatModelOption {
  value: ChatModel;
  description: string;
  level: 1 | 2 | 3;
}

export interface ChatComposerProps {
  /** Controlled thread. When omitted, the component manages demo messages internally. */
  messages?: ChatMessage[];
  attachments?: ChatAttachment[];
  mentions?: ChatMention[];
  model?: ChatModel;
  models?: ChatModelOption[];
  maxLength?: number;
  placeholder?: string;
  /** Controlled sending/streaming state (used together with `messages`). */
  sending?: boolean;
  /** Called when a message is sent. */
  onSend?: (message: { text: string; attachments: ChatAttachment[]; model: ChatModel }) => void;
  /** Called when the stop button is pressed in controlled mode. */
  onStop?: () => void;
  className?: string;
  threadClassName?: string;
  assistantName?: string;
  showAttachments?: boolean;
  emptyState?: React.ReactNode;
}

const MODELS: ChatModelOption[] = [
  { value: "Swift", description: "Fastest replies for quick tasks", level: 1 },
  { value: "Balanced", description: "Great quality at good speed", level: 2 },
  { value: "Deep", description: "Thinks longer on hard problems", level: 3 },
];

function LevelBars({ level, className }: { level: 1 | 2 | 3; className?: string }) {
  return (
    <span aria-hidden className={cn("flex h-3 items-end gap-[2px]", className)}>
      {[1, 2, 3].map((i) => (
        <span
          key={i}
          className={cn(
            "w-[3px] rounded-full",
            i === 1 ? "h-1.5" : i === 2 ? "h-2.5" : "h-3",
            i <= level ? "bg-zinc-800 dark:bg-zinc-100" : "bg-zinc-300 dark:bg-zinc-600",
          )}
        />
      ))}
    </span>
  );
}

const EMOJIS = ["👍", "🎉", "🙏", "🔥", "✨", "👀", "🚀", "💡"];

const DEFAULT_MENTIONS: ChatMention[] = [
  { name: "Maya Chen", handle: "maya", avatar: "https://cdn.21st.dev/assets/mirror/19/198d85287fcb883a1bb9f1c885d0c1d764781ea2e3cd33d318cb459a85374c7b.jpg" },
  { name: "Leo Fischer", handle: "leo", avatar: "https://cdn.21st.dev/assets/mirror/0f/0f13af308f416a759fba7631d1b0f5250d783edd99e9aa0e3e9374841e5206d8.jpg" },
  { name: "Priya Nair", handle: "priya", avatar: "https://cdn.21st.dev/assets/mirror/44/44d7b692dce7679d125396bf6eb4f0ed528dc8b834e73f163115941d1c3218ef.jpg" },
];

const DEFAULT_MESSAGES: ChatMessage[] = [
  { id: "u1", role: "user", text: "Can you summarize the Q3 roadmap for the design review?" },
  {
    id: "a1",
    role: "assistant",
    text: "Sure — three themes: a faster onboarding flow, the new billing dashboard, and design-token cleanup ahead of the mobile launch.",
  },
];

const DEFAULT_ATTACHMENTS: ChatAttachment[] = [{ id: "att-1", name: "q3-roadmap.pdf", size: 1_840_000 }];

const REPLIES: Record<string, string[]> = {
  Swift: ["Done. Short version: ship onboarding first, billing second.", "Got it — I'll keep it brief and send a recap in the thread."],
  Balanced: [
    "Here's a draft: onboarding cuts setup from 6 steps to 3, billing adds usage charts, and tokens unlock dark mode on mobile.",
    "Good call. I'd lead with the onboarding metrics, then walk through billing screens and close with the token timeline.",
  ],
  Deep: [
    "Looking at dependencies, the token cleanup should land before billing — both screens reuse the new color scale, so doing it first avoids a second QA pass.",
    "I compared the three tracks: onboarding has the highest impact on activation, billing has the most risk, and tokens are the cheapest to parallelize.",
  ],
};

const formatSize = (b: number) => (b < 1024 * 1024 ? `${Math.max(1, Math.round(b / 1024))} KB` : `${(b / (1024 * 1024)).toFixed(1)} MB`);
const isImage = (n: string) => /\.(png|jpe?g|gif|webp|svg|avif|heic)$/i.test(n);

let idCounter = 0;
const nid = (p: string) => `${p}-${Date.now().toString(36)}-${idCounter++}`;

function usePopover() {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const down = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    const key = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", down);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("mousedown", down);
      document.removeEventListener("keydown", key);
    };
  }, [open]);
  return { open, setOpen, ref };
}

const popoverMotion = {
  initial: { opacity: 0, y: 6, scale: 0.97 },
  animate: { opacity: 1, y: 0, scale: 1 },
  exit: { opacity: 0, y: 6, scale: 0.97 },
  transition: { duration: 0.15 },
};

const POPOVER =
  "absolute bottom-full z-30 mb-2 rounded-xl border border-zinc-200 bg-white p-1 shadow-lg shadow-zinc-200/50 dark:border-zinc-800 dark:bg-zinc-900 dark:shadow-black/40";

const TOOL_BTN =
  "grid h-8 w-8 place-items-center rounded-lg text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400/60 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-200";

export function ChatComposer({
  messages: controlledMessages,
  attachments: initialAttachments = DEFAULT_ATTACHMENTS,
  mentions = DEFAULT_MENTIONS,
  model: initialModel = "Balanced",
  models = MODELS,
  maxLength = 2000,
  placeholder = "Ask anything, @mention a teammate…",
  sending: controlledSending,
  onSend,
  onStop,
  className,
  threadClassName,
  assistantName = "Assistant",
  showAttachments = true,
  emptyState,
}: ChatComposerProps) {
  const isControlled = controlledMessages !== undefined;
  const [internalMessages, setInternalMessages] = useState<ChatMessage[]>(controlledMessages ?? DEFAULT_MESSAGES);
  const messages = controlledMessages ?? internalMessages;
  const [attachments, setAttachments] = useState<ChatAttachment[]>(showAttachments ? initialAttachments : []);
  const [text, setText] = useState("");
  const [caret, setCaret] = useState(0);
  const [model, setModel] = useState<ChatModel>(initialModel);
  const [internalSending, setInternalSending] = useState(false);
  const sending = controlledSending ?? internalSending;
  const [mentionIndex, setMentionIndex] = useState(0);
  const [mentionDismissed, setMentionDismissed] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const threadRef = useRef<HTMLDivElement>(null);
  const replyTimer = useRef<number | undefined>(undefined);
  const replyCount = useRef(0);
  const emoji = usePopover();
  const modelPop = usePopover();
  const uid = useId();

  useEffect(() => () => window.clearTimeout(replyTimer.current), []);

  // Keep the selected model valid when the available models change (e.g. provider label loads).
  useEffect(() => {
    if (models.length > 0 && !models.some((m) => m.value === model)) {
      setModel(models[0].value);
    }
  }, [models, model]);

  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "0px";
    el.style.height = `${Math.min(el.scrollHeight, 120)}px`;
  }, [text]);

  useEffect(() => {
    const el = threadRef.current;
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  }, [messages, sending]);

  const before = text.slice(0, caret);
  const mentionMatch = /(^|\s)@(\w*)$/.exec(before);
  const mentionQuery = mentionMatch ? mentionMatch[2].toLowerCase() : null;
  const mentionOptions =
    mentionQuery !== null
      ? mentions.filter((m) => m.handle.startsWith(mentionQuery) || m.name.toLowerCase().includes(mentionQuery))
      : [];
  const mentionOpen = mentionQuery !== null && !mentionDismissed && mentionOptions.length > 0;
  const activeMention = Math.min(mentionIndex, Math.max(0, mentionOptions.length - 1));

  const insertAt = (insert: string, replaceFrom = caret) => {
    const next = (text.slice(0, replaceFrom) + insert + text.slice(caret)).slice(0, maxLength);
    const pos = Math.min(replaceFrom + insert.length, next.length);
    setText(next);
    setCaret(pos);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(pos, pos);
    });
  };

  const pickMention = (m: ChatMention) => {
    const start = caret - (mentionQuery?.length ?? 0) - 1;
    insertAt(m.prompt ?? `@${m.handle} `, start);
    setMentionIndex(0);
  };

  const send = () => {
    const body = text.trim();
    const goingAttachments = showAttachments ? attachments : [];
    if ((!body && goingAttachments.length === 0) || sending) return;
    if (!isControlled) {
      setInternalMessages((prev) => [
        ...prev,
        { id: nid("u"), role: "user", text: body, attachments: goingAttachments },
      ]);
    }
    onSend?.({ text: body, attachments: goingAttachments, model });
    setText("");
    setCaret(0);
    if (showAttachments) setAttachments([]);
    // Uncontrolled demo mode: synthesize a local reply, like the original component.
    if (!isControlled) {
      setInternalSending(true);
      const delay = model === "Swift" ? 900 : model === "Balanced" ? 1600 : 2600;
      replyTimer.current = window.setTimeout(() => {
        const pool = REPLIES[String(model)] ?? REPLIES.Balanced;
        const reply = pool[replyCount.current++ % pool.length];
        setInternalMessages((prev) => [...prev, { id: nid("a"), role: "assistant", text: reply }]);
        setInternalSending(false);
      }, delay);
    }
  };

  const stop = () => {
    if (isControlled) {
      onStop?.();
      textareaRef.current?.focus();
      return;
    }
    window.clearTimeout(replyTimer.current);
    setInternalSending(false);
    setInternalMessages((prev) => [
      ...prev,
      { id: nid("a"), role: "assistant", text: "Response stopped.", stopped: true },
    ]);
    textareaRef.current?.focus();
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (mentionOpen) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const d = e.key === "ArrowDown" ? 1 : -1;
        setMentionIndex((activeMention + d + mentionOptions.length) % mentionOptions.length);
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        pickMention(mentionOptions[activeMention]);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setMentionDismissed(true);
        return;
      }
    }
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      send();
    }
  };

  const currentModel =
    models.find((m) => m.value === model) ?? models[1] ?? models[0] ?? { value: model, description: "", level: 2 as const };
  const canSend = (text.trim().length > 0 || (showAttachments && attachments.length > 0)) && !sending;
  const nearLimit = text.length > maxLength * 0.9;

  return (
    <div
      className={cn(
        "flex w-full max-w-sm flex-col rounded-3xl border border-zinc-200/80 bg-white p-4 shadow-[0_1px_2px_rgba(0,0,0,0.04),0_12px_32px_-12px_rgba(0,0,0,0.12)]",
        "dark:border-zinc-800 dark:bg-zinc-900 dark:shadow-black/40",
        className,
      )}
    >
      <div className="flex items-center justify-between px-1">
        <div className="flex items-center gap-2">
          <span className="grid h-7 w-7 place-items-center rounded-lg bg-zinc-900 dark:bg-zinc-100">
            <span className="h-2.5 w-2.5 rounded-full border-2 border-white dark:border-zinc-900" />
          </span>
          <span className="text-sm font-semibold tracking-tight text-zinc-900 dark:text-zinc-50">{assistantName}</span>
        </div>
        <span className="flex items-center gap-1.5 text-[11px] text-zinc-400 dark:text-zinc-500">
          <span className={cn("h-1.5 w-1.5 rounded-full", sending ? "animate-pulse bg-amber-400" : "bg-emerald-400")} />
          {sending ? "Thinking" : "Online"}
        </span>
      </div>

      <div
        ref={threadRef}
        role="log"
        aria-live="polite"
        aria-label="Conversation"
        className={cn("mt-3 h-[172px] space-y-2 overflow-y-auto px-1 [scrollbar-width:thin]", threadClassName)}
      >
        {messages.length === 0 && !sending ? (
          <div className="flex h-full items-center justify-center">
            {emptyState ?? (
              <p className="max-w-[260px] text-center text-xs leading-relaxed text-zinc-400 dark:text-zinc-500">
                No messages yet. Ask {assistantName} something to get started.
              </p>
            )}
          </div>
        ) : (
          <AnimatePresence initial={false}>
            {messages.map((m) => (
              <motion.div
                key={m.id}
                initial={{ opacity: 0, y: 8, scale: 0.98 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                transition={{ type: "spring", stiffness: 420, damping: 32 }}
                className={cn("flex flex-col", m.role === "user" ? "items-end" : "items-start")}
              >
                {m.tools && m.tools.length > 0 && (
                  <div className="mb-1.5 w-full max-w-[95%] space-y-1">
                    <div className="flex items-center gap-1.5 px-0.5 text-[10px] font-semibold uppercase tracking-wider text-zinc-400 dark:text-zinc-500">
                      <Terminal className="h-3 w-3" />
                      Tool trace · {m.tools.length}
                    </div>
                    {m.tools.map((t, i) => (
                      <details
                        key={`${m.id}-tool-${i}`}
                        className="group rounded-xl border border-zinc-200/80 bg-zinc-50/80 dark:border-zinc-800 dark:bg-zinc-950/40"
                      >
                        <summary className="flex cursor-pointer list-none items-center gap-2 px-2.5 py-1.5 text-[11px] [&::-webkit-details-marker]:hidden">
                          {t.ok ? (
                            <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
                          ) : (
                            <XCircle className="h-3.5 w-3.5 shrink-0 text-rose-500" />
                          )}
                          <span className="font-mono font-medium text-zinc-700 dark:text-zinc-200">{t.tool}</span>
                          <span className="min-w-0 flex-1 truncate text-zinc-500 dark:text-zinc-400">{t.summary}</span>
                          <ChevronDown className="h-3 w-3 shrink-0 text-zinc-400 transition-transform group-open:rotate-180" />
                        </summary>
                        <div className="border-t border-zinc-200/70 px-2.5 py-2 dark:border-zinc-800">
                          <pre className="overflow-x-auto whitespace-pre-wrap break-words font-mono text-[10.5px] leading-relaxed text-zinc-500 dark:text-zinc-400">
                            {Object.keys(t.args ?? {}).length > 0
                              ? JSON.stringify(t.args, null, 2)
                              : "No arguments"}
                          </pre>
                          {t.error && (
                            <p className="mt-1.5 font-mono text-[10.5px] text-rose-600 dark:text-rose-400">{t.error}</p>
                          )}
                        </div>
                      </details>
                    ))}
                  </div>
                )}
                {m.attachments && m.attachments.length > 0 && (
                  <div className="mb-1 flex flex-wrap justify-end gap-1">
                    {m.attachments.map((a) => (
                      <span
                        key={a.id}
                        className="flex items-center gap-1 rounded-lg border border-zinc-200 bg-white px-1.5 py-0.5 text-[11px] text-zinc-500 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-400"
                      >
                        <FileText className="h-3 w-3" />
                        {a.name}
                      </span>
                    ))}
                  </div>
                )}
                {m.text &&
                  (m.role === "user" ? (
                    <p className="max-w-[85%] whitespace-pre-wrap break-words rounded-2xl rounded-br-md bg-zinc-900 px-3.5 py-2 text-[13px] leading-relaxed text-white dark:bg-zinc-100 dark:text-zinc-900">
                      {m.text.split(/(@\w+)/g).map((part, i) =>
                        /^@\w+$/.test(part) ? (
                          <span key={i} className="font-medium text-sky-300 dark:text-sky-600">
                            {part}
                          </span>
                        ) : (
                          part
                        ),
                      )}
                    </p>
                  ) : (
                    <div
                      className={cn(
                        "max-w-[92%] rounded-2xl rounded-bl-md px-3.5 py-2.5 text-[13px] leading-relaxed",
                        m.error
                          ? "border border-rose-200 bg-rose-50 text-rose-700 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-300"
                          : m.stopped
                            ? "border border-dashed border-zinc-200 text-zinc-400 dark:border-zinc-700 dark:text-zinc-500"
                            : "bg-zinc-100 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-200",
                      )}
                    >
                      <MarkdownMessage text={m.text} />
                      {sending && messages[messages.length - 1]?.id === m.id && (
                        <span
                          aria-hidden
                          className="ml-0.5 inline-block h-3.5 w-1.5 animate-pulse rounded-sm bg-zinc-400 align-middle dark:bg-zinc-500"
                        />
                      )}
                    </div>
                  ))}
              </motion.div>
            ))}
            {sending && (
              <motion.div
                key="typing"
                initial={{ opacity: 0, y: 8 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, transition: { duration: 0.1 } }}
                className="flex items-start"
              >
                <span
                  className="flex items-center gap-1 rounded-2xl rounded-bl-md bg-zinc-100 px-3 py-2.5 dark:bg-zinc-800"
                  aria-label="Assistant is typing"
                >
                  {[0, 1, 2].map((i) => (
                    <motion.span
                      key={i}
                      className="h-1.5 w-1.5 rounded-full bg-zinc-400 dark:bg-zinc-500"
                      animate={{ y: [0, -3, 0], opacity: [0.5, 1, 0.5] }}
                      transition={{ duration: 0.9, repeat: Infinity, delay: i * 0.15, ease: "easeInOut" }}
                    />
                  ))}
                </span>
              </motion.div>
            )}
          </AnimatePresence>
        )}
      </div>

      <div
        className={cn(
          "relative mt-3 rounded-2xl border bg-zinc-50/70 transition-colors",
          "focus-within:border-zinc-300 focus-within:bg-white focus-within:ring-4 focus-within:ring-zinc-900/[0.04]",
          "dark:bg-zinc-800/40 dark:focus-within:border-zinc-600 dark:focus-within:bg-zinc-900 dark:focus-within:ring-white/[0.04]",
          "border-zinc-200 dark:border-zinc-700",
        )}
      >
        <AnimatePresence>
          {mentionOpen && (
            <motion.ul
              {...popoverMotion}
              id={`${uid}-mentions`}
              role="listbox"
              aria-label="Quick prompts"
              className={cn(POPOVER, "left-2 w-64 max-w-[calc(100%-1rem)]")}
            >
              {mentionOptions.map((m, i) => (
                <li key={m.handle} role="option" aria-selected={i === activeMention}>
                  <button
                    type="button"
                    tabIndex={-1}
                    onMouseDown={(e) => e.preventDefault()}
                    onMouseEnter={() => setMentionIndex(i)}
                    onClick={() => pickMention(m)}
                    className={cn(
                      "flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors",
                      i === activeMention ? "bg-zinc-100 dark:bg-zinc-800" : "hover:bg-zinc-50 dark:hover:bg-zinc-800/60",
                    )}
                  >
                    {m.avatar ? (
                      <img src={m.avatar} alt="" className="h-6 w-6 shrink-0 rounded-full object-cover" />
                    ) : (
                      <span className="grid h-6 w-6 shrink-0 place-items-center rounded-full bg-zinc-100 text-xs dark:bg-zinc-800">
                        {m.emoji ?? m.name.slice(0, 1)}
                      </span>
                    )}
                    <span className="min-w-0 flex-1 truncate text-xs font-medium text-zinc-800 dark:text-zinc-100">
                      {m.name}
                    </span>
                    <span className="shrink-0 text-[11px] text-zinc-400 dark:text-zinc-500">@{m.handle}</span>
                  </button>
                </li>
              ))}
            </motion.ul>
          )}
        </AnimatePresence>

        <AnimatePresence initial={false}>
          {showAttachments && attachments.length > 0 && (
            <motion.div
              initial={{ height: 0, opacity: 0 }}
              animate={{ height: "auto", opacity: 1 }}
              exit={{ height: 0, opacity: 0 }}
              className="overflow-hidden"
            >
              <div className="flex flex-wrap gap-1.5 px-2.5 pt-2.5">
                <AnimatePresence initial={false}>
                  {attachments.map((a) => {
                    const Icon = isImage(a.name) ? ImageIcon : FileText;
                    return (
                      <motion.span
                        key={a.id}
                        layout
                        initial={{ opacity: 0, scale: 0.85 }}
                        animate={{ opacity: 1, scale: 1 }}
                        exit={{ opacity: 0, scale: 0.85, transition: { duration: 0.12 } }}
                        className="flex h-8 items-center gap-2 rounded-xl border border-zinc-200 bg-white pl-1 pr-1 text-xs dark:border-zinc-700 dark:bg-zinc-900"
                      >
                        <span
                          className={cn(
                            "grid h-6 w-6 place-items-center rounded-lg",
                            isImage(a.name)
                              ? "bg-violet-50 text-violet-600 dark:bg-violet-500/10 dark:text-violet-400"
                              : "bg-rose-50 text-rose-600 dark:bg-rose-500/10 dark:text-rose-400",
                          )}
                        >
                          <Icon className="h-3.5 w-3.5" />
                        </span>
                        <span className="max-w-[120px] truncate font-medium text-zinc-700 dark:text-zinc-200">{a.name}</span>
                        <span className="text-[11px] text-zinc-400 dark:text-zinc-500">{formatSize(a.size)}</span>
                        <button
                          type="button"
                          aria-label={`Remove ${a.name}`}
                          onClick={() => setAttachments((prev) => prev.filter((x) => x.id !== a.id))}
                          className="grid h-5 w-5 place-items-center rounded-md text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400/60 dark:hover:bg-zinc-800 dark:hover:text-zinc-200"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </motion.span>
                    );
                  })}
                </AnimatePresence>
              </div>
            </motion.div>
          )}
        </AnimatePresence>

        <label htmlFor={`${uid}-input`} className="sr-only">
          Message
        </label>
        <textarea
          ref={textareaRef}
          id={`${uid}-input`}
          rows={1}
          value={text}
          maxLength={maxLength}
          placeholder={placeholder}
          aria-autocomplete="list"
          aria-controls={mentionOpen ? `${uid}-mentions` : undefined}
          onChange={(e) => {
            setText(e.target.value);
            setCaret(e.target.selectionStart);
            setMentionDismissed(false);
          }}
          onSelect={(e) => setCaret(e.currentTarget.selectionStart)}
          onKeyDown={onKeyDown}
          className="block max-h-[120px] min-h-[44px] w-full resize-none bg-transparent px-3.5 pb-1 pt-3 text-sm leading-relaxed text-zinc-900 outline-none placeholder:text-zinc-400 dark:text-zinc-50 dark:placeholder:text-zinc-500"
        />

        <div className="flex items-center gap-0.5 px-1.5 pb-1.5">
          {showAttachments && (
            <>
              <button type="button" aria-label="Attach files" onClick={() => fileRef.current?.click()} className={TOOL_BTN}>
                <Paperclip className="h-4 w-4" />
              </button>
              <input
                ref={fileRef}
                type="file"
                multiple
                className="sr-only"
                tabIndex={-1}
                aria-hidden
                onChange={(e) => {
                  const list = Array.from(e.target.files ?? []);
                  if (list.length) {
                    setAttachments((prev) => [
                      ...prev,
                      ...list.map((f) => ({ id: nid("att"), name: f.name, size: f.size })),
                    ]);
                  }
                  e.target.value = "";
                  textareaRef.current?.focus();
                }}
              />
            </>
          )}

          <div ref={emoji.ref} className="relative">
            <button
              type="button"
              aria-label="Insert emoji"
              aria-expanded={emoji.open}
              onClick={() => emoji.setOpen((o) => !o)}
              className={cn(TOOL_BTN, emoji.open && "bg-zinc-100 text-zinc-800 dark:bg-zinc-800 dark:text-zinc-200")}
            >
              <Smile className="h-4 w-4" />
            </button>
            <AnimatePresence>
              {emoji.open && (
                <motion.div {...popoverMotion} className={cn(POPOVER, "left-0 grid w-[168px] grid-cols-4 gap-0.5")}>
                  {EMOJIS.map((em) => (
                    <button
                      key={em}
                      type="button"
                      aria-label={`Insert ${em}`}
                      onClick={() => {
                        insertAt(em);
                        emoji.setOpen(false);
                      }}
                      className="grid h-9 w-9 place-items-center rounded-lg text-lg transition-transform hover:scale-110 hover:bg-zinc-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400/60 dark:hover:bg-zinc-800"
                    >
                      {em}
                    </button>
                  ))}
                </motion.div>
              )}
            </AnimatePresence>
          </div>

          {mentions.length > 0 && (
            <button
              type="button"
              aria-label="Insert a quick prompt"
              onClick={() => {
                const needsSpace = caret > 0 && !/\s/.test(text[caret - 1] ?? "");
                insertAt(needsSpace ? " @" : "@");
                setMentionDismissed(false);
              }}
              className={TOOL_BTN}
            >
              <AtSign className="h-4 w-4" />
            </button>
          )}

          <div ref={modelPop.ref} className="relative ml-0.5">
            <button
              type="button"
              aria-haspopup="listbox"
              aria-expanded={modelPop.open}
              aria-label={`Model: ${currentModel.value}`}
              onClick={() => modelPop.setOpen((o) => !o)}
              className="flex h-8 max-w-[160px] items-center gap-1.5 rounded-lg px-2 text-xs font-medium text-zinc-600 transition-colors hover:bg-zinc-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400/60 dark:text-zinc-300 dark:hover:bg-zinc-800"
            >
              <LevelBars level={currentModel.level} />
              <span className="truncate">{currentModel.value}</span>
              <ChevronDown className={cn("h-3 w-3 shrink-0 text-zinc-400 transition-transform", modelPop.open && "rotate-180")} />
            </button>
            <AnimatePresence>
              {modelPop.open && (
                <motion.div {...popoverMotion} role="listbox" aria-label="Choose model" className={cn(POPOVER, "-left-16 w-64")}>
                  {models.map((m) => (
                    <button
                      key={m.value}
                      type="button"
                      role="option"
                      aria-selected={m.value === currentModel.value}
                      onClick={() => {
                        setModel(m.value);
                        modelPop.setOpen(false);
                        textareaRef.current?.focus();
                      }}
                      className="flex w-full items-start gap-2.5 rounded-lg px-2 py-2 text-left transition-colors hover:bg-zinc-100 focus-visible:bg-zinc-100 focus-visible:outline-none dark:hover:bg-zinc-800 dark:focus-visible:bg-zinc-800"
                    >
                      <LevelBars level={m.level} className="mt-1 shrink-0" />
                      <span className="flex-1">
                        <span className="block text-xs font-medium text-zinc-800 dark:text-zinc-100">{m.value}</span>
                        <span className="block text-[11px] leading-snug text-zinc-500 dark:text-zinc-400">{m.description}</span>
                      </span>
                      {m.value === currentModel.value && <Check className="mt-0.5 h-3.5 w-3.5 text-zinc-500 dark:text-zinc-400" />}
                    </button>
                  ))}
                </motion.div>
              )}
            </AnimatePresence>
          </div>

          <span
            className={cn(
              "ml-auto mr-1.5 text-[11px] tabular-nums transition-colors",
              nearLimit ? "text-amber-500 dark:text-amber-400" : "text-zinc-400 dark:text-zinc-500",
            )}
            aria-label={`${text.length} of ${maxLength} characters`}
          >
            {text.length}/{maxLength}
          </span>

          <motion.button
            type="button"
            onClick={sending ? stop : send}
            disabled={!sending && !canSend}
            aria-label={sending ? "Stop generating" : "Send message"}
            whileTap={{ scale: 0.92 }}
            animate={{ borderRadius: sending ? 10 : 999 }}
            transition={{ type: "spring", stiffness: 500, damping: 30 }}
            className={cn(
              "relative grid h-8 w-8 place-items-center overflow-hidden transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400/60 focus-visible:ring-offset-2 focus-visible:ring-offset-white dark:focus-visible:ring-offset-zinc-900",
              sending
                ? "bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900"
                : canSend
                  ? "bg-zinc-900 text-white hover:bg-zinc-800 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-200"
                  : "cursor-not-allowed bg-zinc-200 text-zinc-400 dark:bg-zinc-800 dark:text-zinc-500",
            )}
          >
            {sending && (
              <motion.span
                aria-hidden
                className="absolute inset-0 rounded-[inherit] border-2 border-transparent border-t-white/70 dark:border-t-zinc-900/60"
                animate={{ rotate: 360 }}
                transition={{ duration: 0.9, repeat: Infinity, ease: "linear" }}
              />
            )}
            <AnimatePresence mode="popLayout" initial={false}>
              {sending ? (
                <motion.span
                  key="stop"
                  initial={{ scale: 0, rotate: -90 }}
                  animate={{ scale: 1, rotate: 0 }}
                  exit={{ scale: 0 }}
                  transition={{ type: "spring", stiffness: 500, damping: 24 }}
                >
                  <Square className="h-3 w-3 fill-current" />
                </motion.span>
              ) : (
                <motion.span
                  key="send"
                  initial={{ scale: 0, y: 6 }}
                  animate={{ scale: 1, y: 0 }}
                  exit={{ scale: 0, y: -6 }}
                  transition={{ type: "spring", stiffness: 500, damping: 24 }}
                >
                  <ArrowUp className="h-4 w-4" strokeWidth={2.5} />
                </motion.span>
              )}
            </AnimatePresence>
          </motion.button>
        </div>
      </div>
      <p className="mt-2 text-center text-[11px] text-zinc-400 dark:text-zinc-500">
        <kbd className="font-sans font-medium text-zinc-500 dark:text-zinc-400">Enter</kbd> to send ·{" "}
        <kbd className="font-sans font-medium text-zinc-500 dark:text-zinc-400">Shift + Enter</kbd> for a new line
      </p>
    </div>
  );
}

export default ChatComposer;
