import { Agent } from "undici";

export interface TelegramRouting {
  mode: "private" | "gateway";
  chatIds: Set<number>;
}

interface Sender { id: number; is_bot?: boolean }
interface ChatMessage {
  message_id: number;
  chat: { id: number; type: string };
  sender_chat?: { id: number };
  from?: Sender;
  text?: string;
  caption?: string;
}

export interface TelegramUpdate {
  update_id: number;
  message?: ChatMessage;
  callback_query?: { id?: string; from?: Sender; data?: string; message?: ChatMessage };
}

export class TelegramApiError extends Error {
  constructor(public readonly code: number, requestId?: string) {
    super(`Telegram API 失败 (${code})${requestId ? ` gateway_request_id=${requestId}` : ""}`);
  }
}

export class TelegramDeliveryUncertain extends Error {
  constructor(public readonly requestId: string = "unknown") { super("Telegram 发送结果待核对"); }
}

/** Gateway requests bypass the global/env proxy and allow its outbound queue
 * plus upstream timeout. Never include token URLs or raw errors in diagnostics. */
export function telegramTransport(token: string, fetchImpl: typeof fetch = fetch, options: { apiRoot?: string; gateway?: boolean } = {}) {
  const root = (options.apiRoot ?? "https://api.telegram.org").replace(/\/+$/, "");
  const dispatcher = options.gateway ? new Agent() : undefined;
  return async <T>(method: string, body: Record<string, unknown>): Promise<T> => {
    let response: Response;
    const init: RequestInit & { dispatcher?: Agent } = {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      signal: AbortSignal.timeout(options.gateway ? 95_000 : method === "getUpdates" ? 35_000 : 15_000),
      redirect: "error", ...(dispatcher ? { dispatcher } : {}),
    };
    try { response = await fetchImpl(`${root}/bot${token}/${method}`, init); }
    catch {
      if (options.gateway && method === "sendMessage") throw new TelegramDeliveryUncertain();
      throw new Error("Telegram 网络连接失败");
    }
    const envelope = await response.json().catch(() => null) as { ok?: boolean; result?: T; error_code?: number; description?: string; gateway_request_id?: string } | null;
    const rawId = envelope?.gateway_request_id;
    const requestId = typeof rawId === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(rawId) ? rawId : undefined;
    const unknown = typeof envelope?.ok !== "boolean" ||
      (typeof envelope.description === "string" && envelope.description.includes("UPSTREAM_RESULT_UNKNOWN"));
    if (options.gateway && method === "sendMessage" && unknown) {
      throw new TelegramDeliveryUncertain(requestId);
    }
    if (!response.ok || !envelope?.ok) {
      const code = typeof envelope?.error_code === "number" ? envelope.error_code : response.status;
      throw new TelegramApiError(code, requestId);
    }
    return envelope.result as T;
  };
}

/** Fail closed on empty user/topic lists; gateway addresses are explicit. */
export function telegramConfiguration(env: Readonly<Record<string, string | undefined>>) {
  const token = env.TELEGRAM_BOT_TOKEN?.trim();
  const allowed = new Set((env.TELEGRAM_ALLOWED_USER_IDS ?? "").split(",").map(s => Number(s.trim())).filter(n => Number.isSafeInteger(n) && n > 0));
  const mode = env.TELEGRAM_MODE ?? "private";
  if (!token || !allowed.size || (mode !== "private" && mode !== "gateway")) return null;
  const chatIds = new Set((env.TELEGRAM_ALLOWED_CHAT_IDS ?? "").split(",").map(s => Number(s.trim())).filter(n => Number.isSafeInteger(n) && n < 0));
  const apiRoot = env.TELEGRAM_API_ROOT?.trim() || (mode === "private" ? "https://api.telegram.org" : "");
  try {
    const url = new URL(apiRoot);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) return null;
  } catch { return null; }
  if (mode === "gateway" && !chatIds.size) return null;
  const routing: TelegramRouting = { mode, chatIds };
  return { token, allowed, apiRoot, routing };
}
