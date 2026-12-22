import { useEffect, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { Check, Copy, KeyRound, Loader2, LogOut, ShieldCheck, Sparkles, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { ApiError, apiJson, type UserProfile } from "@/app/api";

const CITIES = ["Bengaluru", "Mumbai", "Delhi", "Hyderabad", "Chennai", "Pune"];
const DIETS: Array<{ value: UserProfile["diet"]; label: string; hint: string }> = [
  { value: "veg", label: "Veg", hint: "Vegetarian only" },
  { value: "nonveg", label: "Non-veg", hint: "Anything" },
  { value: "eggetarian", label: "Egg", hint: "Veg + egg" },
  { value: "jain", label: "Jain", hint: "No root veg" },
];
const ALLERGENS: Array<{ value: string; label: string }> = [
  { value: "peanut", label: "Peanut" },
  { value: "tree_nut", label: "Tree nuts" },
  { value: "dairy", label: "Dairy" },
  { value: "gluten", label: "Gluten" },
  { value: "soy", label: "Soy" },
  { value: "egg", label: "Egg" },
  { value: "shellfish", label: "Shellfish" },
];

interface ConnectModalProps {
  open: boolean;
  token: string;
  user: UserProfile | null;
  notice: string | null;
  onClose: () => void;
  onConnected: (token: string, user: UserProfile) => void;
  onDisconnect: () => void;
}

export function ConnectModal({ open, token, user, notice, onClose, onConnected, onDisconnect }: ConnectModalProps) {
  const [tab, setTab] = useState<"paste" | "create">("paste");
  const [tokenDraft, setTokenDraft] = useState("");
  const [busy, setBusy] = useState<"paste" | "create" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const [diet, setDiet] = useState<UserProfile["diet"]>("veg");
  const [allergens, setAllergens] = useState<string[]>(["peanut"]);
  const [city, setCity] = useState("Bengaluru");
  const [budget, setBudget] = useState("500");

  useEffect(() => {
    if (!open) return;
    setError(null);
    setCopied(false);
    const key = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    document.addEventListener("keydown", key);
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", key);
      document.body.style.overflow = prev;
    };
  }, [open, onClose]);

  const toggleAllergen = (a: string) => {
    setAllergens((prev) => (prev.includes(a) ? prev.filter((x) => x !== a) : [...prev, a]));
  };

  const useExistingToken = async () => {
    const value = tokenDraft.trim().replace(/^Bearer\s+/i, "");
    if (!value) {
      setError("Paste a bearer token first.");
      return;
    }
    setBusy("paste");
    setError(null);
    try {
      const me = await apiJson<{ user: UserProfile }>("/api/auth/me", { token: value });
      onConnected(value, me.user);
      setTokenDraft("");
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not verify that token.");
    } finally {
      setBusy(null);
    }
  };

  const createProfile = async () => {
    const numericBudget = Number(budget);
    if (!Number.isFinite(numericBudget) || numericBudget <= 0) {
      setError("Enter a budget greater than 0.");
      return;
    }
    setBusy("create");
    setError(null);
    try {
      const res = await apiJson<{ token: string; user: UserProfile }>("/api/eval/token", {
        method: "POST",
        body: { diet, allergens, city, budget: numericBudget },
      });
      onConnected(res.token, res.user);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not create a token.");
    } finally {
      setBusy(null);
    }
  };

  const copyToken = async () => {
    try {
      await navigator.clipboard.writeText(token);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      /* clipboard unavailable */
    }
  };

  const mask = (t: string) => (t.length > 14 ? `${t.slice(0, 6)}••••••${t.slice(-4)}` : t);

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          className="fixed inset-0 z-50 flex items-center justify-center overflow-y-auto bg-zinc-950/45 p-4 backdrop-blur-sm"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) onClose();
          }}
        >
          <motion.div
            initial={{ opacity: 0, y: 14, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 10, scale: 0.98 }}
            transition={{ type: "spring", stiffness: 380, damping: 30 }}
            role="dialog"
            aria-modal="true"
            aria-label="Connect Genie token"
            className="my-auto w-full max-w-lg overflow-hidden rounded-3xl border border-zinc-200 bg-white shadow-2xl shadow-zinc-950/20 dark:border-zinc-800 dark:bg-zinc-900 dark:shadow-black/50"
          >
            <div className="flex items-start justify-between gap-3 border-b border-zinc-100 px-5 py-4 dark:border-zinc-800">
              <div className="flex items-center gap-3">
                <span className="grid h-9 w-9 place-items-center rounded-xl bg-gradient-to-br from-orange-500 to-rose-500 text-white shadow-sm">
                  <KeyRound className="h-4 w-4" />
                </span>
                <div>
                  <h2 className="text-sm font-semibold tracking-tight text-zinc-900 dark:text-zinc-50">
                    Connect your Twiggy profile
                  </h2>
                  <p className="text-[11px] text-zinc-500 dark:text-zinc-400">
                    Genie uses your token for chat, cart, and orders.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={onClose}
                aria-label="Close"
                className="grid h-8 w-8 place-items-center rounded-lg text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-700 dark:hover:bg-zinc-800 dark:hover:text-zinc-200"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="max-h-[calc(100dvh-8rem)] space-y-4 overflow-y-auto px-5 py-4">
              {notice && !error && (
                <div className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-[11.5px] leading-relaxed text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300">
                  {notice}
                </div>
              )}

              {token && user && (
                <div className="rounded-2xl border border-emerald-200 bg-emerald-50/70 p-3.5 dark:border-emerald-500/25 dark:bg-emerald-500/10">
                  <div className="flex items-center gap-2.5">
                    <span className="grid h-9 w-9 place-items-center rounded-full bg-gradient-to-br from-orange-500 to-rose-500 text-sm font-semibold text-white">
                      {(user.name || user.email || "U").slice(0, 1).toUpperCase()}
                    </span>
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-[13px] font-semibold text-zinc-900 dark:text-zinc-50">
                        {user.name || user.email}
                      </p>
                      <p className="truncate text-[11px] text-zinc-500 dark:text-zinc-400">
                        <span className="capitalize">{user.diet}</span> · {user.city} · ₹{user.budget} budget
                        {user.allergens.length > 0 ? ` · no ${user.allergens.join(", ")}` : ""}
                      </p>
                    </div>
                  </div>
                  <div className="mt-3 flex items-center gap-2">
                    <code className="min-w-0 flex-1 truncate rounded-lg border border-emerald-200/70 bg-white/80 px-2.5 py-1.5 font-mono text-[10.5px] text-zinc-600 dark:border-emerald-500/20 dark:bg-zinc-950/40 dark:text-zinc-300">
                      {mask(token)}
                    </code>
                    <button
                      type="button"
                      onClick={() => void copyToken()}
                      className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 bg-white px-2 py-1.5 text-[11px] font-medium text-zinc-600 transition-colors hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-300"
                    >
                      {copied ? <Check className="h-3 w-3 text-emerald-500" /> : <Copy className="h-3 w-3" />}
                      {copied ? "Copied" : "Copy"}
                    </button>
                    <button
                      type="button"
                      onClick={onDisconnect}
                      className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 bg-white px-2 py-1.5 text-[11px] font-medium text-zinc-600 transition-colors hover:border-rose-200 hover:bg-rose-50 hover:text-rose-700 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-300 dark:hover:border-rose-500/30 dark:hover:bg-rose-500/10 dark:hover:text-rose-300"
                    >
                      <LogOut className="h-3 w-3" />
                      Disconnect
                    </button>
                  </div>
                </div>
              )}

              <div>
                <div className="flex rounded-xl bg-zinc-100 p-1 dark:bg-zinc-800/70">
                  {(
                    [
                      { id: "paste", label: "Paste a token" },
                      { id: "create", label: "Create demo profile" },
                    ] as const
                  ).map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => {
                        setTab(item.id);
                        setError(null);
                      }}
                      className={cn(
                        "flex flex-1 items-center justify-center gap-1.5 rounded-lg px-3 py-1.5 text-[12px] font-medium transition-all",
                        tab === item.id
                          ? "bg-white text-zinc-900 shadow-sm dark:bg-zinc-900 dark:text-zinc-50"
                          : "text-zinc-500 hover:text-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-200",
                      )}
                    >
                      {item.id === "create" && <Sparkles className="h-3 w-3" />}
                      {item.label}
                    </button>
                  ))}
                </div>
              </div>

              {tab === "paste" ? (
                <div className="space-y-2.5">
                  <label htmlFor="genie-token-input" className="block text-[11.5px] font-medium text-zinc-600 dark:text-zinc-300">
                    Bearer token
                  </label>
                  <textarea
                    id="genie-token-input"
                    rows={2}
                    value={tokenDraft}
                    onChange={(e) => setTokenDraft(e.target.value)}
                    placeholder="Paste token from POST /api/eval/token or /api/auth/login"
                    spellCheck={false}
                    className="w-full resize-none rounded-xl border border-zinc-200 bg-zinc-50/70 px-3 py-2 font-mono text-xs text-zinc-800 outline-none transition-colors placeholder:font-sans placeholder:text-zinc-400 focus:border-zinc-300 focus:bg-white focus:ring-4 focus:ring-zinc-900/[0.04] dark:border-zinc-700 dark:bg-zinc-950/40 dark:text-zinc-100 dark:focus:border-zinc-600"
                  />
                  <button
                    type="button"
                    onClick={() => void useExistingToken()}
                    disabled={busy !== null}
                    className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-zinc-900 px-4 py-2.5 text-[12.5px] font-semibold text-white transition-colors hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-200"
                  >
                    {busy === "paste" && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                    {busy === "paste" ? "Verifying…" : "Use this token"}
                  </button>
                </div>
              ) : (
                <div className="space-y-3.5">
                  <div>
                    <p className="mb-1.5 text-[11.5px] font-medium text-zinc-600 dark:text-zinc-300">Diet</p>
                    <div className="grid grid-cols-4 gap-1.5">
                      {DIETS.map((d) => (
                        <button
                          key={d.value}
                          type="button"
                          title={d.hint}
                          onClick={() => setDiet(d.value)}
                          className={cn(
                            "rounded-xl border px-2 py-2 text-[11.5px] font-medium transition-colors",
                            diet === d.value
                              ? "border-zinc-900 bg-zinc-900 text-white dark:border-zinc-100 dark:bg-zinc-100 dark:text-zinc-900"
                              : "border-zinc-200 bg-white text-zinc-600 hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-300 dark:hover:bg-zinc-800",
                          )}
                        >
                          {d.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div>
                    <p className="mb-1.5 text-[11.5px] font-medium text-zinc-600 dark:text-zinc-300">Allergens</p>
                    <div className="flex flex-wrap gap-1.5">
                      {ALLERGENS.map((a) => {
                        const on = allergens.includes(a.value);
                        return (
                          <button
                            key={a.value}
                            type="button"
                            aria-pressed={on}
                            onClick={() => toggleAllergen(a.value)}
                            className={cn(
                              "inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-[11px] font-medium transition-colors",
                              on
                                ? "border-rose-200 bg-rose-50 text-rose-700 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-300"
                                : "border-zinc-200 bg-white text-zinc-500 hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-400 dark:hover:bg-zinc-800",
                            )}
                          >
                            {on && <Check className="h-2.5 w-2.5" />}
                            {a.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label htmlFor="genie-city" className="mb-1.5 block text-[11.5px] font-medium text-zinc-600 dark:text-zinc-300">
                        City
                      </label>
                      <select
                        id="genie-city"
                        value={city}
                        onChange={(e) => setCity(e.target.value)}
                        className="w-full rounded-xl border border-zinc-200 bg-white px-3 py-2 text-xs text-zinc-800 outline-none focus:border-zinc-300 focus:ring-4 focus:ring-zinc-900/[0.04] dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
                      >
                        {CITIES.map((c) => (
                          <option key={c} value={c}>
                            {c}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label htmlFor="genie-budget" className="mb-1.5 block text-[11.5px] font-medium text-zinc-600 dark:text-zinc-300">
                        Budget (₹)
                      </label>
                      <input
                        id="genie-budget"
                        type="number"
                        min={50}
                        step={50}
                        value={budget}
                        onChange={(e) => setBudget(e.target.value)}
                        className="w-full rounded-xl border border-zinc-200 bg-white px-3 py-2 text-xs text-zinc-800 outline-none focus:border-zinc-300 focus:ring-4 focus:ring-zinc-900/[0.04] dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
                      />
                    </div>
                  </div>

                  <button
                    type="button"
                    onClick={() => void createProfile()}
                    disabled={busy !== null}
                    className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-zinc-900 px-4 py-2.5 text-[12.5px] font-semibold text-white transition-colors hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-200"
                  >
                    {busy === "create" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
                    {busy === "create" ? "Creating profile…" : "Generate token & connect"}
                  </button>
                  <p className="flex items-start gap-1.5 text-[10.5px] leading-relaxed text-zinc-400 dark:text-zinc-500">
                    <ShieldCheck className="mt-0.5 h-3 w-3 shrink-0 text-emerald-500" />
                    Calls <code className="font-mono">POST /api/eval/token</code> and stores the token locally in this
                    browser. Your diet and allergens are enforced server-side on every order.
                  </p>
                </div>
              )}

              {error && (
                <p className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-[11.5px] leading-relaxed text-rose-700 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-300">
                  {error}
                </p>
              )}
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
