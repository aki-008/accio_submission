import { useEffect, useState } from "react";
import { motion } from "framer-motion";
import { Bike, Check, ChefHat, Clock, PackageCheck, ReceiptText, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { ApiError, apiJson, type TrackedOrder } from "@/app/api";

const CARD =
  "rounded-3xl border border-zinc-200/80 bg-white/90 p-5 shadow-[0_1px_2px_rgba(0,0,0,0.03),0_12px_32px_-18px_rgba(0,0,0,0.16)] backdrop-blur-sm dark:border-zinc-800/80 dark:bg-zinc-900/80 dark:shadow-black/30";

const STATUS_LABEL: Record<string, string> = {
  PLACED: "Placed",
  ACCEPTED: "Accepted",
  PREPARING: "Preparing",
  OUT_FOR_DELIVERY: "Out for delivery",
  DELIVERED: "Delivered",
  CANCELLED: "Cancelled",
};

const STATUS_STYLE: Record<string, string> = {
  PLACED: "bg-zinc-100 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-200",
  ACCEPTED: "bg-sky-50 text-sky-700 dark:bg-sky-500/10 dark:text-sky-300",
  PREPARING: "bg-amber-50 text-amber-700 dark:bg-amber-500/10 dark:text-amber-300",
  OUT_FOR_DELIVERY: "bg-orange-50 text-orange-700 dark:bg-orange-500/10 dark:text-orange-300",
  DELIVERED: "bg-emerald-50 text-emerald-700 dark:bg-emerald-500/10 dark:text-emerald-300",
  CANCELLED: "bg-rose-50 text-rose-700 dark:bg-rose-500/10 dark:text-rose-300",
};

const STEP_ICONS: Record<string, typeof Check> = {
  PLACED: ReceiptText,
  ACCEPTED: Check,
  PREPARING: ChefHat,
  OUT_FOR_DELIVERY: Bike,
  DELIVERED: PackageCheck,
};

const inr = (n: number) => `₹${Number(n).toLocaleString("en-IN", { maximumFractionDigits: 0 })}`;

interface OrderTrackerProps {
  order: TrackedOrder;
  token: string;
  onOrderChange: (order: TrackedOrder) => void;
}

export function OrderTracker({ order, token, onOrderChange }: OrderTrackerProps) {
  const [cancelling, setCancelling] = useState(false);
  const [cancelError, setCancelError] = useState<string | null>(null);
  const [showDetails, setShowDetails] = useState(false);

  useEffect(() => {
    setCancelError(null);
  }, [order.order_id]);

  const cancel = async () => {
    setCancelling(true);
    setCancelError(null);
    try {
      const data = await apiJson<TrackedOrder>(`/api/orders/${order.order_id}/cancel`, {
        method: "POST",
        token,
        body: { order_id: order.order_id },
      });
      onOrderChange(data);
    } catch (err) {
      setCancelError(err instanceof ApiError ? err.message : "Could not cancel this order.");
    } finally {
      setCancelling(false);
    }
  };

  const steps = order.status_timeline.filter((s) => s.status !== "CANCELLED");
  const cancelled = order.status === "CANCELLED";
  const delivered = order.status === "DELIVERED";

  return (
    <motion.section
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      className={CARD}
      aria-label={`Order ${order.order_id}`}
    >
      <div className="flex items-start justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold tracking-tight text-zinc-900 dark:text-zinc-50">
            Order #{order.order_id}
          </h2>
          <p className="mt-0.5 truncate text-[11px] text-zinc-400 dark:text-zinc-500">
            {order.restaurant?.name ?? "Twiggy order"} · {order.item_count} item{order.item_count === 1 ? "" : "s"} ·{" "}
            {inr(order.total)}
          </p>
        </div>
        <span
          className={cn(
            "shrink-0 rounded-full px-2.5 py-1 text-[10.5px] font-semibold",
            STATUS_STYLE[order.status] ?? STATUS_STYLE.PLACED,
          )}
        >
          {STATUS_LABEL[order.status] ?? order.status}
        </span>
      </div>

      <div className="mt-4 flex items-start gap-1">
        {steps.map((step) => {
          const Icon = STEP_ICONS[step.status] ?? Check;
          const active = order.status === step.status;
          const reached = step.reached && !cancelled;
          return (
            <div key={step.status} className="flex flex-1 flex-col items-center gap-1.5 text-center">
              <div className="flex w-full items-center">
                <span
                  className={cn(
                    "h-px flex-1 transition-colors",
                    step.status === steps[0]?.status
                      ? "bg-transparent"
                      : reached
                        ? "bg-emerald-400"
                        : "bg-zinc-200 dark:bg-zinc-800",
                  )}
                />
                <span
                  className={cn(
                    "grid h-7 w-7 shrink-0 place-items-center rounded-full border transition-colors",
                    reached
                      ? "border-emerald-200 bg-emerald-50 text-emerald-600 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-400"
                      : "border-zinc-200 bg-white text-zinc-300 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-600",
                    active && "ring-2 ring-emerald-400/30",
                  )}
                >
                  <Icon className="h-3.5 w-3.5" />
                </span>
                <span
                  className={cn(
                    "h-px flex-1 transition-colors",
                    step.status === steps[steps.length - 1]?.status
                      ? "bg-transparent"
                      : reached && order.status !== step.status
                        ? "bg-emerald-400"
                        : "bg-zinc-200 dark:bg-zinc-800",
                  )}
                />
              </div>
              <span
                className={cn(
                  "text-[9.5px] font-medium uppercase tracking-wide",
                  active ? "text-zinc-800 dark:text-zinc-100" : "text-zinc-400 dark:text-zinc-500",
                )}
              >
                {STATUS_LABEL[step.status] ?? step.status}
              </span>
            </div>
          );
        })}
      </div>

      {!cancelled && !delivered && (
        <div className="mt-3 flex items-center justify-between rounded-xl bg-zinc-50/80 px-3 py-2 text-[11px] text-zinc-500 dark:bg-zinc-950/40 dark:text-zinc-400">
          <span className="inline-flex items-center gap-1.5">
            <Clock className="h-3 w-3" />
            ETA ~{order.eta_minutes} min
          </span>
          <span className="tabular-nums">
            by{" "}
            {new Date(order.estimated_delivery_at).toLocaleTimeString("en-IN", {
              hour: "2-digit",
              minute: "2-digit",
            })}
          </span>
        </div>
      )}

      {cancelError && <p className="mt-2 text-[11px] text-rose-600 dark:text-rose-400">{cancelError}</p>}

      <div className="mt-3 flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => setShowDetails((v) => !v)}
          className="text-[11px] font-medium text-zinc-500 underline-offset-2 hover:text-zinc-800 hover:underline dark:text-zinc-400 dark:hover:text-zinc-200"
        >
          {showDetails ? "Hide items" : "View items"}
        </button>
        {order.can_cancel && (
          <button
            type="button"
            onClick={() => void cancel()}
            disabled={cancelling}
            className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 px-2 py-1 text-[11px] font-medium text-zinc-600 transition-colors hover:border-rose-200 hover:bg-rose-50 hover:text-rose-700 disabled:cursor-not-allowed disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-300 dark:hover:border-rose-500/30 dark:hover:bg-rose-500/10 dark:hover:text-rose-300"
          >
            <X className="h-3 w-3" />
            {cancelling ? "Cancelling…" : "Cancel"}
          </button>
        )}
      </div>

      {showDetails && (
        <ul className="mt-2 space-y-1 border-t border-zinc-100 pt-2 text-[11.5px] text-zinc-600 dark:border-zinc-800 dark:text-zinc-300">
          {order.items.map((item, i) => (
            <li key={i} className="flex justify-between gap-2">
              <span className="truncate">
                {String(item.quantity ?? 1)} × {String(item.name ?? "Item")}
              </span>
              <span className="shrink-0 tabular-nums">
                {typeof item.line_total === "number" ? inr(item.line_total) : ""}
              </span>
            </li>
          ))}
        </ul>
      )}
    </motion.section>
  );
}
