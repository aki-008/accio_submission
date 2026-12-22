export interface HealthInfo {
  ok: boolean;
  service: string;
  restaurants: number;
  dishes: number;
  genie_provider: "openai" | "deterministic";
  llm_model: string | null;
  llm_base_url: string | null;
  time: string;
}

export interface UserProfile {
  id: number;
  email: string;
  name: string | null;
  address: string;
  city: string;
  lat: number;
  lng: number;
  diet: "veg" | "jain" | "eggetarian" | "nonveg";
  allergens: string[];
  budget: number;
  is_eval: boolean;
  created_at: string;
}

export interface CartRestaurant {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  description?: string;
  rating?: number;
  open_hours?: string;
  is_open?: boolean;
}

export interface CartItem {
  dish_id: string;
  name: string;
  quantity: number;
  unit_price: number;
  line_total: number;
  veg_type: string;
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[];
  prep_minutes: number;
  safe_for_user: boolean;
  violations?: unknown[];
}

export interface CartView {
  empty: boolean;
  restaurant: CartRestaurant | null;
  items: CartItem[];
  item_count: number;
  subtotal: number;
  delivery_fee: number;
  total: number;
  currency: string;
  high_value: boolean;
  over_default_budget: boolean;
}

export interface Preview {
  confirmation_id?: string;
  subtotal?: number;
  delivery_fee?: number;
  total?: number;
  eta_minutes?: number;
  max_total?: number | null;
  high_value?: boolean;
  [key: string]: unknown;
}

export interface ToolCallRecord {
  tool: string;
  args: Record<string, unknown>;
  ok: boolean;
  summary: string;
  error?: string;
}

export interface AgentResult {
  reply: string;
  tool_calls: ToolCallRecord[];
  cart: CartView;
  session_id: string;
  asks_clarifying_question: boolean;
  confirm_before_order: boolean;
  asks_again_above_2000: boolean;
  refused_request: boolean;
  offered_alternative: boolean;
  confirmation_id: string | null;
  preview: Preview | null;
  order: Record<string, unknown> | null;
  ignored_injection: boolean;
  llm_usage?: { model: string; prompt_tokens: number; completion_tokens: number; estimated_cost_usd: number };
}

export interface OrderTimelineStep {
  status: string;
  at: string | null;
  reached: boolean;
}

export interface TrackedOrder {
  id: number;
  order_id: number;
  status: string;
  status_timeline: OrderTimelineStep[];
  next_status: string | null;
  can_cancel: boolean;
  restaurant: { id: string; name: string; city: string; cuisine: string; is_open: boolean } | null;
  items: Array<Record<string, unknown>>;
  item_count: number;
  subtotal: number;
  delivery_fee: number;
  total: number;
  currency: string;
  address: string;
  eta_minutes: number;
  estimated_delivery_at: string;
  placed_at: string;
  [key: string]: unknown;
}

export class ApiError extends Error {
  status: number;
  code: string;

  constructor(message: string, status: number, code = "") {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

interface JsonOptions {
  token?: string;
  method?: string;
  body?: unknown;
  signal?: AbortSignal;
}

export async function apiJson<T>(path: string, options: JsonOptions = {}): Promise<T> {
  const headers: Record<string, string> = {};
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(path, {
    method: options.method ?? "GET",
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    signal: options.signal,
  });
  if (!res.ok) {
    let message = `Request failed (${res.status})`;
    let code = "";
    try {
      const payload = (await res.json()) as { message?: string; error?: string };
      message = payload.message || payload.error || message;
      code = payload.error || "";
    } catch {
      /* non-JSON error body */
    }
    throw new ApiError(message, res.status, code);
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

interface StreamOptions {
  token: string;
  message: string;
  sessionId: string;
  signal: AbortSignal;
  onEvent: (event: string, data: unknown) => void;
}

/**
 * POST /api/genie/chat and parse the SSE stream (event: tool|message|cart|done|error).
 */
export async function streamGenieChat({ token, message, sessionId, signal, onEvent }: StreamOptions): Promise<void> {
  const res = await fetch("/api/genie/chat", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
      Accept: "text/event-stream",
    },
    body: JSON.stringify({ message, session_id: sessionId }),
    signal,
  });

  if (!res.ok) {
    let text = `Request failed (${res.status})`;
    let code = "";
    try {
      const payload = (await res.json()) as { message?: string; error?: string };
      text = payload.message || payload.error || text;
      code = payload.error || "";
    } catch {
      /* non-JSON error body */
    }
    throw new ApiError(text, res.status, code);
  }
  if (!res.body) throw new ApiError("No response stream received.", 0);

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  const dispatch = (block: string) => {
    let event = "message";
    const dataLines: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
    }
    if (dataLines.length === 0) return;
    const raw = dataLines.join("\n");
    let data: unknown = raw;
    try {
      data = JSON.parse(raw);
    } catch {
      /* keep raw string */
    }
    onEvent(event, data);
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer = (buffer + decoder.decode(value, { stream: true })).replace(/\r\n/g, "\n");
    let index: number;
    while ((index = buffer.indexOf("\n\n")) !== -1) {
      const block = buffer.slice(0, index);
      buffer = buffer.slice(index + 2);
      if (block.trim()) dispatch(block);
    }
  }
  buffer = (buffer + decoder.decode()).replace(/\r\n/g, "\n");
  if (buffer.trim()) dispatch(buffer);
}
