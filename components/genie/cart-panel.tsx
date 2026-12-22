import { motion } from "framer-motion";
import {
  Flame,
  Leaf,
  RefreshCw,
  ShieldCheck,
  ShoppingBag,
  Sparkles,
  Star,
  Trash2,
  TriangleAlert,
} from "lucide-react";
import { cn } from "@/lib/utils";
import type { CartItem, CartView, Preview } from "@/app/api";

const CARD =
  "rounded-3xl border border-zinc-200/80 bg-white/90 p-5 shadow-[0_1px_2px_rgba(0,0,0,0.03),0_12px_32px_-18px_rgba(0,0,0,0.16)] backdrop-blur-sm dark:border-zinc-800/80 dark:bg-zinc-900/80 dark:shadow-black/30";

const inr = (n: number) =>
  `₹${Number(n).toLocaleString("en-IN", { maximumFractionDigits: Number.isInteger(n) ? 0 : 2 })}`;

function VegMark({ type }: { type: string }) {
  const veg = type === "veg";
  const egg = type === "egg";
  return (
    <span
      aria-label={veg ? "Vegetarian" : egg ? "Contains egg" : "Non-vegetarian"}
      title={veg ? "Vegetarian" : egg ? "Contains egg" : "Non-vegetarian"}
      className={cn(
        "mt-0.5 grid h-3.5 w-3.5 shrink-0 place-items-center rounded-[3px] border-[1.5px]",
        veg
          ? "border-emerald-600 dark:border-emerald-500"
          : egg
            ? "border-amber-500"
            : "border-rose-600 dark:border-rose-500",
      )}
    >
      <span
        className={cn(
          "h-1.5 w-1.5 rounded-full",
          veg ? "bg-emerald-600 dark:bg-emerald-500" : egg ? "bg-amber-500" : "bg-rose-600 dark:bg-rose-500",
        )}
      />
    </span>
  );
}

function SpiceDots({ level }: { level: number }) {
  if (!level) return null;
  return (
    <span className="inline-flex items-center gap-0.5" title={`Spice level ${level}/5`}>
      {Array.from({ length: 5 }).map((_, i) => (
        <Flame
          key={i}
          className={cn("h-2.5 w-2.5", i < level ? "text-orange-500" : "text-zinc-200 dark:text-zinc-700")}
        />
      ))}
    </span>
  );
}

function CartItemRow({ item }: { item: CartItem }) {
  return (
    <motion.li
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.18 }}
      className="flex items-start gap-2.5 py-2.5"
    >
      <VegMark type={item.veg_type} />
      <div className="min-w-0 flex-1">
        <div className="flex items-start justify-between gap-2">
          <p className="text-[13px] font-medium leading-snug text-zinc-800 dark:text-zinc-100">
            <span className="text-zinc-400 dark:text-zinc-500">{item.quantity} × </span>
            {item.name}
          </p>
          <span className="shrink-0 text-[12px] font-medium tabular-nums text-zinc-700 dark:text-zinc-200">
            {inr(item.line_total)}
          </span>
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[10.5px] text-zinc-400 dark:text-zinc-500">
          <span className="tabular-nums">{inr(item.unit_price)} each</span>
          <SpiceDots level={item.spice_level} />
          {item.jain_friendly && (
            <span className="inline-flex items-center gap-0.5 text-emerald-600 dark:text-emerald-400">
              <Leaf className="h-2.5 w-2.5" /> Jain-friendly
            </span>
          )}
          {!item.safe_for_user && (
            <span className="font-medium text-rose-500">Profile conflict</span>
          )}
        </div>
      </div>
    </motion.li>
  );
}

interface CartPanelProps {
  cart: CartView | null;
  loading: boolean;
  clearing: boolean;
  pendingPreview: Preview | null;
  connected: boolean;
  onRefresh: () => void;
  onClear: () => void;
}

export function CartPanel({ cart, loading, clearing, pendingPreview, connected, onRefresh, onClear }: CartPanelProps) {
  const itemCount = cart?.item_count ?? 0;

  return (
    <section className={CARD} aria-label="Live cart">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <span className="grid h-8 w-8 place-items-center rounded-xl bg-orange-50 text-orange-600 dark:bg-orange-500/10 dark:text-orange-400">
            <ShoppingBag className="h-4 w-4" />
          </span>
          <div>
            <h2 className="text-sm font-semibold tracking-tight text-zinc-900 dark:text-zinc-50">Live cart</h2>
            <p className="text-[11px] text-zinc-400 dark:text-zinc-500">
              {itemCount > 0 ? `${itemCount} item${itemCount === 1 ? "" : "s"}` : "Synced with Genie"}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={onRefresh}
            disabled={!connected || loading}
            aria-label="Refresh cart"
            title="Refresh cart"
            className="grid h-8 w-8 place-items-center rounded-lg text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-700 disabled:cursor-not-allowed disabled:opacity-40 dark:hover:bg-zinc-800 dark:hover:text-zinc-200"
          >
            <RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} />
          </button>
          {itemCount > 0 && (
            <button
              type="button"
              onClick={onClear}
              disabled={!connected || clearing}
              aria-label="Clear cart"
              title="Clear cart"
              className="grid h-8 w-8 place-items-center rounded-lg text-zinc-400 transition-colors hover:bg-rose-50 hover:text-rose-600 disabled:cursor-not-allowed disabled:opacity-40 dark:hover:bg-rose-500/10 dark:hover:text-rose-400"
            >
              <Trash2 className={cn("h-3.5 w-3.5", clearing && "animate-pulse")} />
            </button>
          )}
        </div>
      </div>

      <div className="mt-4">
        {!connected ? (
          <div className="rounded-2xl border border-dashed border-zinc-200 px-4 py-7 text-center dark:border-zinc-800">
            <ShoppingBag className="mx-auto h-6 w-6 text-zinc-300 dark:text-zinc-600" />
            <p className="mt-2 text-xs font-medium text-zinc-600 dark:text-zinc-300">Connect a token to see your cart</p>
            <p className="mt-1 text-[11px] leading-relaxed text-zinc-400 dark:text-zinc-500">
              Genie updates this panel live as it adds items and previews orders.
            </p>
          </div>
        ) : !cart || cart.empty ? (
          <div className="rounded-2xl border border-dashed border-zinc-200 px-4 py-7 text-center dark:border-zinc-800">
            <ShoppingBag className="mx-auto h-6 w-6 text-zinc-300 dark:text-zinc-600" />
            <p className="mt-2 text-xs font-medium text-zinc-600 dark:text-zinc-300">Your cart is empty</p>
            <p className="mt-1 text-[11px] leading-relaxed text-zinc-400 dark:text-zinc-500">
              Ask Genie for something safe and tasty — items will appear here live.
            </p>
          </div>
        ) : (
          <>
            {cart.restaurant && (
              <div className="flex items-center gap-3 rounded-2xl border border-zinc-200/80 bg-zinc-50/70 p-3 dark:border-zinc-800 dark:bg-zinc-950/40">
                <span className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-gradient-to-br from-orange-500 to-rose-500 text-sm font-semibold text-white shadow-sm">
                  {cart.restaurant.name.slice(0, 1).toUpperCase()}
                </span>
                <div className="min-w-0 flex-1">
                  <p className="truncate text-[13px] font-semibold text-zinc-800 dark:text-zinc-100">
                    {cart.restaurant.name}
                  </p>
                  <p className="truncate text-[11px] text-zinc-500 dark:text-zinc-400">
                    {cart.restaurant.cuisine}
                    {cart.restaurant.city ? ` · ${cart.restaurant.city}` : ""}
                  </p>
                </div>
                {typeof cart.restaurant.rating === "number" && (
                  <span className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-emerald-50 px-1.5 py-1 text-[10.5px] font-semibold text-emerald-700 dark:bg-emerald-500/10 dark:text-emerald-400">
                    <Star className="h-2.5 w-2.5 fill-current" />
                    {cart.restaurant.rating.toFixed(1)}
                  </span>
                )}
              </div>
            )}

            <ul className="mt-2 divide-y divide-zinc-100 dark:divide-zinc-800/80">
              {cart.items.map((item) => (
                <CartItemRow key={item.dish_id} item={item} />
              ))}
            </ul>

            <div className="mt-2 space-y-1.5 rounded-2xl bg-zinc-50/80 p-3.5 dark:bg-zinc-950/40">
              <div className="flex items-center justify-between text-[12px] text-zinc-500 dark:text-zinc-400">
                <span>Subtotal</span>
                <span className="tabular-nums">{inr(cart.subtotal)}</span>
              </div>
              <div className="flex items-center justify-between text-[12px] text-zinc-500 dark:text-zinc-400">
                <span>Delivery fee</span>
                <span className="tabular-nums">{inr(cart.delivery_fee)}</span>
              </div>
              <div className="flex items-center justify-between border-t border-zinc-200/80 pt-2 text-sm font-semibold text-zinc-900 dark:border-zinc-800 dark:text-zinc-50">
                <span>Total</span>
                <span className="tabular-nums">{inr(cart.total)}</span>
              </div>
            </div>

            {(cart.high_value || cart.over_default_budget) && (
              <div className="mt-2.5 flex items-start gap-2 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] leading-relaxed text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300">
                <TriangleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span>
                  {cart.high_value
                    ? "Above ₹2,000 — Genie will ask for a second explicit confirmation."
                    : "This cart is over your saved budget. Genie will flag it before ordering."}
                </span>
              </div>
            )}
          </>
        )}
      </div>

      {pendingPreview && (
        <motion.div
          initial={{ opacity: 0, y: 6 }}
          animate={{ opacity: 1, y: 0 }}
          className="mt-3 rounded-2xl border border-emerald-200 bg-emerald-50/80 p-3.5 dark:border-emerald-500/25 dark:bg-emerald-500/10"
        >
          <div className="flex items-center gap-2 text-[12px] font-semibold text-emerald-800 dark:text-emerald-300">
            <Sparkles className="h-3.5 w-3.5" />
            Ready for confirmation
          </div>
          <p className="mt-1 text-[11.5px] leading-relaxed text-emerald-700/90 dark:text-emerald-300/80">
            Total{" "}
            <span className="font-semibold tabular-nums">
              {typeof pendingPreview.total === "number" ? inr(pendingPreview.total) : "—"}
            </span>
            {typeof pendingPreview.eta_minutes === "number" ? ` · ETA ~${pendingPreview.eta_minutes} min` : ""}. Reply{" "}
            <span className="rounded bg-emerald-100 px-1 font-mono font-semibold text-emerald-900 dark:bg-emerald-500/20 dark:text-emerald-200">
              yes
            </span>{" "}
            in chat to place the order.
          </p>
        </motion.div>
      )}

      <p className="mt-3 flex items-start gap-1.5 text-[10.5px] leading-relaxed text-zinc-400 dark:text-zinc-500">
        <ShieldCheck className="mt-0.5 h-3 w-3 shrink-0 text-emerald-500" />
        Allergy and diet guardrails are re-checked when the order is placed.
      </p>
    </section>
  );
}
