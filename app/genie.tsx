import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUpRight,
  ChevronDown,
  Cpu,
  KeyRound,
  Moon,
  ShieldCheck,
  Sparkles,
  Sun,
} from "lucide-react";
import {
  ChatComposer,
  type ChatMessage,
  type ChatMention,
  type ChatModelOption,
  type ChatToolCall,
} from "@/components/ui/chat-composer";
import { CartPanel } from "@/components/genie/cart-panel";
import { ConnectModal } from "@/components/genie/connect-modal";
import { OrderTracker } from "@/components/genie/order-tracker";
import {
  ApiError,
  apiJson,
  streamGenieChat,
  type AgentResult,
  type CartView,
  type HealthInfo,
  type Preview,
  type TrackedOrder,
  type UserProfile,
} from "@/app/api";
import { cn } from "@/lib/utils";

const TOKEN_KEY = "twiggy.genie.token";
const THEME_KEY = "twiggy.genie.theme";

const QUICK_MENTIONS: ChatMention[] = [
  {
    name: "Spicy dinner under ₹300",
    handle: "spicy",
    emoji: "🌶️",
    prompt: "Find me something spicy under ₹300",
  },
  {
    name: "Reorder my usual",
    handle: "usual",
    emoji: "🔁",
    prompt: "Reorder my usual",
  },
  {
    name: "Track my order",
    handle: "track",
    emoji: "📦",
    prompt: "Track my order",
  },
  {
    name: "What's in my cart?",
    handle: "cart",
    emoji: "🛒",
    prompt: "What's in my cart?",
  },
];

const SUGGESTIONS = [
  { label: "Spicy dinner under ₹300", prompt: "Find me something spicy under ₹300", emoji: "🌶️" },
  { label: "Comfort food under ₹400", prompt: "Find me comforting food under ₹400", emoji: "🍜" },
  { label: "Reorder my usual", prompt: "Reorder my usual", emoji: "🔁" },
  { label: "Track my order", prompt: "Track my order", emoji: "📦" },
];

const CARD =
  "rounded-3xl border border-zinc-200/80 bg-white/90 p-5 shadow-[0_1px_2px_rgba(0,0,0,0.03),0_12px_32px_-18px_rgba(0,0,0,0.16)] backdrop-blur-sm dark:border-zinc-800/80 dark:bg-zinc-900/80 dark:shadow-black/30";

let uidCounter = 0;
const nid = (prefix: string) => `${prefix}-${Date.now().toString(36)}-${uidCounter++}`;

function readStorage(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string | null) {
  try {
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, value);
  } catch {
    /* storage unavailable */
  }
}

function initialTheme(): "light" | "dark" {
  const saved = readStorage(THEME_KEY);
  if (saved === "dark" || saved === "light") return saved;
  return typeof window !== "undefined" && window.matchMedia?.("(prefers-color-scheme: dark)").matches
    ? "dark"
    : "light";
}

export function GenieApp() {
  const [token, setToken] = useState<string>(() => readStorage(TOKEN_KEY) ?? "");
  const [user, setUser] = useState<UserProfile | null>(null);
  const [authChecking, setAuthChecking] = useState(Boolean(token));
  const [connectOpen, setConnectOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [health, setHealth] = useState<HealthInfo | null>(null);
  const [theme, setTheme] = useState<"light" | "dark">(initialTheme);

  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [sending, setSending] = useState(false);
  const [sessionId, setSessionId] = useState(() => `web-${Math.random().toString(36).slice(2, 10)}`);
  const abortRef = useRef<AbortController | null>(null);

  const [cart, setCart] = useState<CartView | null>(null);
  const [cartLoading, setCartLoading] = useState(false);
  const [cartClearing, setCartClearing] = useState(false);
  const [pendingPreview, setPendingPreview] = useState<Preview | null>(null);
  const [trackedOrder, setTrackedOrder] = useState<TrackedOrder | null>(null);
  const [trackedOrderId, setTrackedOrderId] = useState<number | null>(null);

  // Monotonic cart revision: SSE events always win over slower GET /api/cart
  // responses (e.g. hydration or a poll that started before an agent turn).
  const cartSeq = useRef(0);
  const lastOrderStatusRef = useRef<{ id: number; status: string } | null>(null);

  const applyCart = useCallback((next: CartView) => {
    cartSeq.current += 1;
    if (next.empty) setPendingPreview(null);
    setCart(next);
  }, []);

  const syncCart = useCallback(async () => {
    if (!token) return;
    const seq = cartSeq.current;
    try {
      const data = await apiJson<CartView>("/api/cart", { token });
      if (cartSeq.current === seq) {
        cartSeq.current += 1;
        if (data.empty) setPendingPreview(null);
        setCart(data);
      }
    } catch {
      /* keep last known cart */
    }
  }, [token]);

  useEffect(() => {
    const root = document.documentElement;
    root.classList.toggle("dark", theme === "dark");
    writeStorage(THEME_KEY, theme);
  }, [theme]);

  useEffect(() => {
    let cancelled = false;
    apiJson<HealthInfo>("/health")
      .then((data) => {
        if (!cancelled) setHealth(data);
      })
      .catch(() => {
        /* provider pill stays neutral */
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Validate the stored token and hydrate profile + cart + latest order.
  useEffect(() => {
    if (!token) {
      setUser(null);
      setAuthChecking(false);
      return;
    }
    // Invalidate any in-flight cart request from a previous token.
    cartSeq.current += 1;
    const seq = cartSeq.current;
    let cancelled = false;
    setAuthChecking(true);
    (async () => {
      try {
        const me = await apiJson<{ user: UserProfile }>("/api/auth/me", { token });
        if (cancelled) return;
        setUser(me.user);
        const [cartData, ordersData] = await Promise.all([
          apiJson<CartView>("/api/cart", { token }).catch(() => null),
          apiJson<{ orders: TrackedOrder[] }>("/api/orders", { token }).catch(() => null),
        ]);
        if (cancelled) return;
        // Only apply hydration if no SSE/poll cart update landed while loading.
        if (cartData && cartSeq.current === seq) {
          cartSeq.current += 1;
          setCart(cartData);
        }
        const latest =
          ordersData?.orders?.reduce<TrackedOrder | null>(
            (best, order) => (!best || order.order_id > best.order_id ? order : best),
            null,
          ) ?? null;
        if (latest) {
          setTrackedOrder(latest);
          setTrackedOrderId(latest.order_id);
        }
      } catch (err) {
        if (cancelled) return;
        if (err instanceof ApiError && err.status === 401) {
          cartSeq.current += 1;
          setToken("");
          writeStorage(TOKEN_KEY, null);
          setUser(null);
          setCart(null);
          setNotice("Your saved token is invalid or expired. Connect a new one to continue.");
          setConnectOpen(true);
        }
      } finally {
        if (!cancelled) setAuthChecking(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [token]);

  // Poll the tracked order while it is in flight.
  useEffect(() => {
    if (!token || trackedOrderId === null) return;
    let cancelled = false;
    let timer: number | undefined;

    const stopPolling = () => {
      if (timer !== undefined) {
        window.clearInterval(timer);
        timer = undefined;
      }
    };

    const poll = async () => {
      try {
        const data = await apiJson<TrackedOrder>(`/api/orders/${trackedOrderId}/track`, { token });
        if (cancelled) return;
        const prev = lastOrderStatusRef.current;
        lastOrderStatusRef.current = { id: data.order_id, status: data.status };
        setTrackedOrder(data);
        // Re-sync the cart whenever the order lifecycle moves (delivery/cancel
        // should always leave the sidebar matching the server's cart).
        if (prev && prev.id === data.order_id && prev.status !== data.status) {
          void syncCart();
        }
        if (data.status === "DELIVERED" || data.status === "CANCELLED") {
          stopPolling();
          void syncCart();
        }
      } catch {
        /* next tick retries */
      }
    };

    void poll();
    timer = window.setInterval(() => void poll(), 4000);
    return () => {
      cancelled = true;
      stopPolling();
    };
  }, [token, trackedOrderId, syncCart]);

  // Keep the cart reconciled with the server: on focus and on a light interval
  // (covers external REST/MCP edits and any missed SSE update).
  useEffect(() => {
    if (!token) return;
    const onVisible = () => {
      if (document.visibilityState === "visible") void syncCart();
    };
    window.addEventListener("focus", onVisible);
    document.addEventListener("visibilitychange", onVisible);
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void syncCart();
    }, 5000);
    return () => {
      window.removeEventListener("focus", onVisible);
      document.removeEventListener("visibilitychange", onVisible);
      window.clearInterval(timer);
    };
  }, [token, syncCart]);

  const saveConnection = useCallback((nextToken: string, nextUser: UserProfile) => {
    setToken(nextToken);
    setUser(nextUser);
    writeStorage(TOKEN_KEY, nextToken);
    setNotice(null);
    setConnectOpen(false);
  }, []);

  const disconnect = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    cartSeq.current += 1;
    lastOrderStatusRef.current = null;
    setSending(false);
    setToken("");
    setUser(null);
    setCart(null);
    setPendingPreview(null);
    setTrackedOrder(null);
    setTrackedOrderId(null);
    setMessages([]);
    setSending(false);
    setNotice(null);
    setConnectOpen(false);
    writeStorage(TOKEN_KEY, null);
  }, []);

  const refreshCart = useCallback(async () => {
    if (!token) return;
    setCartLoading(true);
    const seq = cartSeq.current;
    try {
      const data = await apiJson<CartView>("/api/cart", { token });
      if (cartSeq.current === seq) applyCart(data);
    } catch {
      /* keep last cart */
    } finally {
      setCartLoading(false);
    }
  }, [token, applyCart]);

  const clearCart = useCallback(async () => {
    if (!token) return;
    setCartClearing(true);
    try {
      applyCart(await apiJson<CartView>("/api/cart", { method: "DELETE", token }));
      setPendingPreview(null);
    } catch {
      /* keep last cart */
    } finally {
      setCartClearing(false);
    }
  }, [token, applyCart]);

  const sendMessage = useCallback(
    async (rawText: string) => {
      const text = rawText.trim();
      if (!text || sending) return;
      if (!token) {
        setConnectOpen(true);
        return;
      }

      const assistantId = nid("a");
      setMessages((prev) => [
        ...prev,
        { id: nid("u"), role: "user", text },
        { id: assistantId, role: "assistant", text: "", tools: [] },
      ]);
      setSending(true);
      const controller = new AbortController();
      abortRef.current = controller;

      try {
        await streamGenieChat({
          token,
          message: text,
          sessionId,
          signal: controller.signal,
          onEvent: (event, data) => {
            if (event === "tool") {
              const tool = data as ChatToolCall;
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === assistantId ? { ...m, tools: [...(m.tools ?? []), tool] } : m,
                ),
              );
            } else if (event === "message") {
              const nextText = String((data as { text?: string }).text ?? "");
              if (nextText) {
                setMessages((prev) =>
                  prev.map((m) => (m.id === assistantId ? { ...m, text: nextText } : m)),
                );
              }
            } else if (event === "cart") {
              applyCart(data as CartView);
            } else if (event === "done") {
              const result = data as AgentResult;
              if (result.session_id) setSessionId(result.session_id);
              if (result.cart) applyCart(result.cart);
              const tools: ChatToolCall[] | undefined = result.tool_calls?.length
                ? result.tool_calls.map((t) => ({
                    tool: t.tool,
                    args: t.args,
                    ok: t.ok,
                    summary: t.summary,
                    ...(t.error ? { error: t.error } : {}),
                  }))
                : undefined;
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === assistantId
                    ? { ...m, text: result.reply || m.text, tools: tools ?? m.tools }
                    : m,
                ),
              );
              if (result.order) {
                setPendingPreview(null);
                const order = result.order as unknown as TrackedOrder;
                if (typeof order.order_id === "number") {
                  lastOrderStatusRef.current = { id: order.order_id, status: order.status };
                  setTrackedOrder(order);
                  setTrackedOrderId(order.order_id);
                }
              } else if (result.confirm_before_order && result.preview) {
                setPendingPreview(result.preview);
              } else if (!result.cart || result.cart.empty) {
                setPendingPreview(null);
              }
            } else if (event === "error") {
              const msg = (data as { message?: string }).message || "Genie ran into a problem.";
              throw new Error(msg);
            }
          },
        });
        // Canonical reconciliation after every completed agent turn.
        void syncCart();
      } catch (err) {
        const aborted =
          (err instanceof DOMException && err.name === "AbortError") ||
          (err instanceof Error && err.name === "AbortError");
        if (aborted) {
          setMessages((prev) =>
            prev.map((m) =>
              m.id === assistantId ? { ...m, stopped: true, text: m.text || "Response stopped." } : m,
            ),
          );
        } else if (err instanceof ApiError && err.status === 401) {
          setMessages((prev) =>
            prev.map((m) =>
              m.id === assistantId
                ? {
                    ...m,
                    error: true,
                    text: "Your token is invalid or expired. Connect a valid token to continue.",
                  }
                : m,
            ),
          );
          setToken("");
          writeStorage(TOKEN_KEY, null);
          setUser(null);
          setCart(null);
          setNotice("Your token is invalid or expired. Connect a new one to continue.");
          setConnectOpen(true);
        } else {
          const msg = err instanceof Error ? err.message : "Something went wrong.";
          setMessages((prev) =>
            prev.map((m) => (m.id === assistantId ? { ...m, error: true, text: msg } : m)),
          );
        }
      } finally {
        if (abortRef.current === controller) abortRef.current = null;
        setSending(false);
      }
    },
    [sending, token, sessionId, applyCart, syncCart],
  );

  const modelOptions = useMemo<ChatModelOption[]>(() => {
    if (!health) {
      return [{ value: "Connecting…", description: "Checking the server provider", level: 2 }];
    }
    if (health.genie_provider === "openai") {
      const label = health.llm_model || "OpenAI";
      return [
        {
          value: label,
          description: `OpenAI-compatible provider${health.llm_base_url ? ` · ${health.llm_base_url}` : ""}`,
          level: 3,
        },
      ];
    }
    return [
      {
        value: "Deterministic",
        description: "Offline rule-based agent · $0 per chat",
        level: 2,
      },
    ];
  }, [health]);

  const providerLabel = health
    ? health.genie_provider === "openai"
      ? `OpenAI · ${health.llm_model ?? "model"}`
      : "Deterministic Genie"
    : authChecking
      ? "Connecting…"
      : "Server status";

  const emptyState = (
    <div className="mx-auto flex max-w-md flex-col items-center gap-4 py-4 text-center">
      <div className="relative grid h-12 w-12 place-items-center rounded-2xl bg-gradient-to-br from-orange-500 to-rose-500 text-white shadow-lg shadow-orange-500/25">
        <Sparkles className="h-6 w-6" />
      </div>
      <div>
        <h3 className="text-base font-semibold tracking-tight text-zinc-900 dark:text-zinc-50">
          Hi, I&apos;m Genie
        </h3>
        <p className="mt-1 text-xs leading-relaxed text-zinc-500 dark:text-zinc-400">
          Tell me what you&apos;re craving. I&apos;ll search menus, respect your diet and allergies, build your cart,
          and always confirm before placing an order.
        </p>
      </div>
      <div className="grid w-full gap-2 sm:grid-cols-2">
        {SUGGESTIONS.map((s) => (
          <button
            key={s.label}
            type="button"
            onClick={() => void sendMessage(s.prompt)}
            className="group flex items-center gap-2 rounded-xl border border-zinc-200 bg-white/80 px-3 py-2.5 text-left transition-all hover:-translate-y-0.5 hover:border-zinc-300 hover:shadow-sm dark:border-zinc-800 dark:bg-zinc-950/40 dark:hover:border-zinc-700"
          >
            <span className="text-sm">{s.emoji}</span>
            <span className="flex-1 text-[11.5px] font-medium leading-snug text-zinc-700 dark:text-zinc-200">
              {s.label}
            </span>
            <ArrowUpRight className="h-3 w-3 shrink-0 text-zinc-300 transition-colors group-hover:text-zinc-500 dark:text-zinc-600 dark:group-hover:text-zinc-400" />
          </button>
        ))}
      </div>
      {!token && (
        <p className="text-[11px] text-amber-600 dark:text-amber-400">
          Connect a profile token in the top-right to start ordering.
        </p>
      )}
    </div>
  );

  return (
    <div className="relative min-h-screen overflow-x-hidden bg-zinc-50 text-zinc-900 dark:bg-zinc-950 dark:text-zinc-50">
      <div aria-hidden className="pointer-events-none fixed inset-0 overflow-hidden">
        <div className="absolute -top-24 left-1/4 h-80 w-80 rounded-full bg-orange-300/20 blur-3xl dark:bg-orange-500/10" />
        <div className="absolute right-0 top-40 h-96 w-96 rounded-full bg-rose-300/15 blur-3xl dark:bg-rose-500/10" />
      </div>

      <header className="sticky top-0 z-30 border-b border-zinc-200/70 bg-white/80 backdrop-blur-xl dark:border-zinc-800/70 dark:bg-zinc-950/75">
        <div className="mx-auto flex h-16 max-w-[1400px] items-center gap-3 px-4">
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-gradient-to-br from-orange-500 to-rose-500 text-white shadow-md shadow-orange-500/20">
              <Sparkles className="h-[18px] w-[18px]" />
            </span>
            <div className="min-w-0">
              <p className="truncate text-sm font-semibold leading-tight tracking-tight">
                Twiggy <span className="font-normal text-zinc-400 dark:text-zinc-500">/</span> Genie
              </p>
              <p className="hidden truncate text-[10.5px] text-zinc-400 dark:text-zinc-500 sm:block">
                Guardrailed food concierge
              </p>
            </div>
          </div>

          <div className="ml-auto flex items-center gap-1.5 sm:gap-2">
            <span
              title={health?.llm_base_url ? `Provider base URL: ${health.llm_base_url}` : undefined}
              className="hidden items-center gap-1.5 rounded-full border border-zinc-200/80 bg-white/70 px-2.5 py-1.5 text-[10.5px] font-medium text-zinc-500 dark:border-zinc-800 dark:bg-zinc-900/70 dark:text-zinc-400 md:inline-flex"
            >
              <Cpu className="h-3 w-3" />
              <span
                className={cn(
                  "h-1.5 w-1.5 rounded-full",
                  health ? "bg-emerald-500" : "animate-pulse bg-zinc-300 dark:bg-zinc-600",
                )}
              />
              {providerLabel}
            </span>

            <button
              type="button"
              onClick={() => setTheme((t) => (t === "dark" ? "light" : "dark"))}
              aria-label={theme === "dark" ? "Switch to light mode" : "Switch to dark mode"}
              className="grid h-9 w-9 place-items-center rounded-xl border border-zinc-200/80 bg-white/70 text-zinc-500 transition-colors hover:bg-white hover:text-zinc-800 dark:border-zinc-800 dark:bg-zinc-900/70 dark:text-zinc-400 dark:hover:bg-zinc-900 dark:hover:text-zinc-100"
            >
              {theme === "dark" ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
            </button>

            <button
              type="button"
              onClick={() => setConnectOpen(true)}
              className={cn(
                "inline-flex h-9 items-center gap-2 rounded-xl border px-2.5 text-xs font-medium transition-colors",
                user
                  ? "border-zinc-200/80 bg-white/70 text-zinc-700 hover:bg-white dark:border-zinc-800 dark:bg-zinc-900/70 dark:text-zinc-200 dark:hover:bg-zinc-900"
                  : "border-orange-200 bg-orange-50 text-orange-700 hover:bg-orange-100 dark:border-orange-500/30 dark:bg-orange-500/10 dark:text-orange-300 dark:hover:bg-orange-500/20",
              )}
            >
              {user ? (
                <>
                  <span className="grid h-6 w-6 place-items-center rounded-full bg-gradient-to-br from-orange-500 to-rose-500 text-[10px] font-semibold text-white">
                    {(user.name || user.email || "U").slice(0, 1).toUpperCase()}
                  </span>
                  <span className="hidden max-w-[110px] truncate sm:block">{user.name || "Profile"}</span>
                  <span className="hidden max-w-[140px] truncate text-[10.5px] font-normal capitalize text-zinc-400 dark:text-zinc-500 lg:block">
                    {user.diet} · {user.city}
                  </span>
                </>
              ) : (
                <>
                  <KeyRound className="h-3.5 w-3.5" />
                  <span>{authChecking ? "Checking…" : "Connect token"}</span>
                </>
              )}
              <ChevronDown className="h-3 w-3 opacity-60" />
            </button>
          </div>
        </div>
      </header>

      <main className="relative z-10 mx-auto grid max-w-[1400px] grid-cols-1 gap-4 px-3 pb-6 pt-4 sm:px-4 lg:grid-cols-[minmax(0,1fr)_360px] lg:gap-5 lg:pt-5">
        <section className="flex min-w-0 flex-col gap-3">
          <div className="flex flex-wrap items-end justify-between gap-2 px-1">
            <div>
              <h1 className="text-lg font-semibold tracking-tight sm:text-xl">Order with Genie</h1>
              <p className="text-xs text-zinc-500 dark:text-zinc-400">
                Search menus, respect allergies, preview totals, and confirm before ordering.
              </p>
            </div>
            <div className="hidden items-center gap-1.5 sm:flex">
              <span className="inline-flex items-center gap-1 rounded-full border border-zinc-200/80 bg-white/70 px-2 py-1 text-[10px] font-medium text-zinc-500 dark:border-zinc-800 dark:bg-zinc-900/70 dark:text-zinc-400">
                <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-500" />
                SSE streaming
              </span>
              <span className="inline-flex items-center gap-1 rounded-full border border-zinc-200/80 bg-white/70 px-2 py-1 text-[10px] font-medium text-zinc-500 dark:border-zinc-800 dark:bg-zinc-900/70 dark:text-zinc-400">
                <ShieldCheck className="h-2.5 w-2.5 text-emerald-500" />
                Confirmation required
              </span>
            </div>
          </div>

          <ChatComposer
            messages={messages}
            sending={sending}
            onSend={(m) => void sendMessage(m.text)}
            onStop={() => abortRef.current?.abort()}
            mentions={QUICK_MENTIONS}
            model={modelOptions[0]?.value ?? "Auto"}
            models={modelOptions}
            attachments={[]}
            showAttachments={false}
            assistantName="Genie"
            placeholder={
              user
                ? 'Ask Genie… e.g. "spicy dinner under ₹300"  ·  @ for quick prompts'
                : "Connect a token to start chatting with Genie…"
            }
            emptyState={emptyState}
            className="h-[min(78dvh,760px)] min-h-[540px] max-w-none border-zinc-200/80 bg-white/90 backdrop-blur-sm dark:border-zinc-800/80 dark:bg-zinc-900/85 lg:h-[calc(100dvh_-_9.75rem)] lg:min-h-[620px]"
            threadClassName="h-auto min-h-0 flex-1 space-y-2.5"
          />
        </section>

        <aside className="space-y-4 lg:sticky lg:top-[5.25rem] lg:max-h-[calc(100dvh_-_6.5rem)] lg:self-start lg:overflow-y-auto lg:pb-1 lg:pr-0.5">
          <CartPanel
            cart={cart}
            loading={cartLoading}
            clearing={cartClearing}
            pendingPreview={pendingPreview}
            connected={Boolean(token && user)}
            onRefresh={() => void refreshCart()}
            onClear={() => void clearCart()}
          />

          {trackedOrder && token && (
            <OrderTracker
              order={trackedOrder}
              token={token}
              onOrderChange={(next) => {
                lastOrderStatusRef.current = { id: next.order_id, status: next.status };
                setTrackedOrder(next);
                if (next.status === "CANCELLED" || next.status === "DELIVERED") void syncCart();
              }}
            />
          )}

          {user && (
            <section className={CARD} aria-label="Your guardrails">
              <div className="flex items-center gap-2">
                <ShieldCheck className="h-4 w-4 text-emerald-500" />
                <h2 className="text-sm font-semibold tracking-tight text-zinc-900 dark:text-zinc-50">
                  Your guardrails
                </h2>
              </div>
              <div className="mt-3 flex flex-wrap gap-1.5">
                <span className="rounded-full bg-zinc-100 px-2.5 py-1 text-[10.5px] font-medium capitalize text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300">
                  {user.diet}
                </span>
                <span className="rounded-full bg-zinc-100 px-2.5 py-1 text-[10.5px] font-medium text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300">
                  Budget ₹{user.budget}
                </span>
                <span className="rounded-full bg-zinc-100 px-2.5 py-1 text-[10.5px] font-medium text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300">
                  {user.city}
                </span>
                {user.allergens.length > 0 ? (
                  user.allergens.map((a) => (
                    <span
                      key={a}
                      className="rounded-full bg-rose-50 px-2.5 py-1 text-[10.5px] font-medium text-rose-600 dark:bg-rose-500/10 dark:text-rose-300"
                    >
                      no {a.replace("_", " ")}
                    </span>
                  ))
                ) : (
                  <span className="rounded-full bg-zinc-100 px-2.5 py-1 text-[10.5px] font-medium text-zinc-500 dark:bg-zinc-800 dark:text-zinc-400">
                    no allergens saved
                  </span>
                )}
              </div>
              <p className="mt-3 text-[10.5px] leading-relaxed text-zinc-400 dark:text-zinc-500">
                Every dish and order is checked against this profile server-side, even if the model is persuaded
                otherwise.
              </p>
            </section>
          )}
        </aside>
      </main>

      <ConnectModal
        open={connectOpen}
        token={token}
        user={user}
        notice={notice}
        onClose={() => setConnectOpen(false)}
        onConnected={saveConnection}
        onDisconnect={disconnect}
      />
    </div>
  );
}

export default GenieApp;
