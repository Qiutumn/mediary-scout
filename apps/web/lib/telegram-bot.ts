import { BOT_COMMANDS, type TelegramRuntime } from "./telegram/commands";
import { BotState, TelegramDialog, type DialogStep, type Reply, type UserInput } from "./telegram/dialog";
import {
  TelegramApiError, TelegramDeliveryUncertain, telegramConfiguration, telegramTransport,
  type TelegramRouting, type TelegramUpdate,
} from "./telegram/transport";

export { parseImportMessage, type BotResult, type TelegramRuntime } from "./telegram/commands";
export { TelegramDeliveryUncertain, telegramConfiguration, telegramTransport, type TelegramRouting, type TelegramUpdate } from "./telegram/transport";

interface Recipient { chatId: number; userId?: number }
interface Delivery { delivered?: boolean; deliveryUncertain?: string; deliveryRejected?: number }
interface Subscription extends Recipient, Delivery { id: string }
interface Receipt extends Recipient, Delivery { updateId: number; result: DialogStep; subscribed?: boolean }

function safeError(error: unknown) {
  return error instanceof TelegramApiError ? error.message : "请检查服务连接";
}

/** Single consumer. Persist business results before replying. Keep the existing
 * state keys so a rolling upgrade can resume pending work without replay. */
export class TelegramBot {
  private readonly state: BotState;
  private readonly dialog: TelegramDialog;

  constructor(
    private readonly runtime: TelegramRuntime,
    private readonly allowed: Set<number>,
    private readonly call: ReturnType<typeof telegramTransport>,
    botIdentity: string,
    private readonly routing: TelegramRouting = { mode: "private", chatIds: new Set() },
  ) {
    this.state = new BotState(runtime, botIdentity);
    this.dialog = new TelegramDialog(runtime, this.state);
  }

  private accepts(chatId: number, userId: number): boolean {
    return Number.isSafeInteger(userId) && userId > 0 && this.allowed.has(userId) &&
      (this.routing.mode === "gateway" ? this.routing.chatIds.has(chatId) : chatId === userId);
  }

  private async deliver(chatId: number, reply: Reply): Promise<Delivery> {
    try {
      await this.call("sendMessage", {
        chat_id: chatId, text: reply.text.slice(0, 4000), link_preview_options: { is_disabled: true },
        ...(reply.keyboard ? { reply_markup: { inline_keyboard: reply.keyboard } } : {}),
      });
      return { delivered: true };
    } catch (error) {
      if (error instanceof TelegramDeliveryUncertain) {
        console.warn(`[telegram] 发送结果待核对，停止自动重发 gateway_request_id=${error.requestId}`);
        return { deliveryUncertain: error.requestId };
      }
      if (error instanceof TelegramApiError && [400, 403].includes(error.code)) {
        console.warn("[telegram] 发送被拒绝，停止重试该消息", safeError(error));
        return { deliveryRejected: error.code };
      }
      throw error;
    }
  }

  async handle(update: TelegramUpdate): Promise<void> {
    // For callbacks the message author is the bot. Authorize the person who
    // pressed the button, plus the actual chat containing the original message.
    const callback = update.callback_query;
    const message = callback ? callback.message : update.message;
    const sender = callback ? callback.from : message?.from;
    if (!message?.chat || message.sender_chat || !sender || sender.is_bot) return;
    const { id: chatId, type } = message.chat;
    const userId = sender.id;
    if (!this.accepts(chatId, userId)) return;
    if (this.routing.mode === "gateway" ? !["group", "supergroup"].includes(type) : type !== "private") return;
    let input: UserInput;
    if (callback) {
      if (!callback.id || !callback.data?.startsWith("ms:")) return;
      input = { callback: callback.data };
      // A stale Telegram acknowledgement must not block an otherwise valid update.
      void this.call("answerCallbackQuery", { callback_query_id: callback.id }).catch(() => {});
    } else {
      const text = (message.text ?? message.caption ?? "").trim();
      if (!text) return;
      input = { text };
    }

    const session = this.routing.mode === "gateway" ? `${chatId}_${userId}` : String(chatId);
    let receipt = await this.state.read<Receipt | null>("receipt", null);
    if (receipt?.updateId !== update.update_id) {
      const result = await this.dialog.respond(session, input);
      receipt = { updateId: update.update_id, chatId, userId, result };
      await this.state.write("receipt", receipt);
    }
    if (receipt.chatId !== chatId || (receipt.userId ?? chatId) !== userId) return;
    if (receipt.result.pending !== undefined) {
      await this.dialog.apply(session, receipt.result);
      // Only the pending session needs to retain share credentials after commit.
      delete receipt.result.pending;
      await this.state.write("receipt", receipt);
    }
    const id = receipt.result.workflowRunId;
    if (id && !receipt.result.terminal && !receipt.subscribed) {
      const jobs = await this.state.read<Subscription[]>("jobs", []);
      if (!jobs.some(j => j.chatId === chatId && j.id === id && (j.userId ?? j.chatId) === userId)) {
        jobs.push({ chatId, userId, id });
        await this.state.write("jobs", jobs);
      }
      receipt.subscribed = true;
      await this.state.write("receipt", receipt);
    }
    if (!receipt.delivered && !receipt.deliveryUncertain && !receipt.deliveryRejected) {
      Object.assign(receipt, await this.deliver(chatId, receipt.result));
      await this.state.write("receipt", receipt);
    }
  }

  async notifyCompleted() {
    const jobs = await this.state.read<Subscription[]>("jobs", []);
    const pending = new Set(jobs);
    for (const job of jobs) {
      if (!this.accepts(job.chatId, job.userId ?? job.chatId)) pending.delete(job);
      else if (job.deliveryUncertain || job.deliveryRejected) continue;
      else {
        try {
          const status = await this.runtime.status(job.id);
          if (!status.terminal) continue;
          const delivery = await this.deliver(job.chatId, status);
          if (delivery.delivered) pending.delete(job);
          else Object.assign(job, delivery);
        } catch (error) {
          console.warn("[telegram] 单条通知稍后重试", safeError(error));
          continue;
        }
      }
      // Persist each result. A later failed recipient cannot replay earlier sends.
      await this.state.write("jobs", [...pending]);
    }
  }

  async tick() {
    let offset = await this.state.read<number>("offset", 0);
    const updates = await this.call<TelegramUpdate[]>("getUpdates", {
      offset, timeout: 25, allowed_updates: ["message", "callback_query"],
    });
    for (const update of updates) {
      if (update.update_id < offset) continue;
      await this.handle(update);
      offset = update.update_id + 1;
      await this.state.write("offset", offset);
    }
    await this.notifyCompleted();
  }
}

let started = false;
export async function startTelegramBot() {
  if (started || process.env.MEDIA_TRACK_DEMO_MODE === "1" || process.env.TELEGRAM_ENABLED !== "1") return;
  const config = telegramConfiguration(process.env);
  if (!config) { console.warn("[telegram] 未启动，请检查凭据、用户白名单和网关配置"); return; }
  const { token, allowed, apiRoot, routing } = config;
  const gateway = routing.mode === "gateway";
  const call = telegramTransport(token, fetch, { apiRoot, gateway });
  const { createTelegramRuntime } = await import("./telegram-runtime");
  const bot = new TelegramBot(await createTelegramRuntime(), allowed, call, gateway ? `gateway:${token}` : token, routing);
  started = true;
  // The virtual gateway keeps this menu local to the app, never global to the shared bot.
  if (gateway) void call("setMyCommands", { commands: BOT_COMMANDS })
    .catch(error => console.warn("[telegram] 网关命令登记失败", safeError(error)));
  const loop = async () => {
    let delay = 1000;
    try { await bot.tick(); }
    catch (error) {
      console.warn("[telegram] 本次轮询失败，稍后重试", safeError(error));
      delay = 10_000;
    }
    setTimeout(() => { void loop(); }, delay).unref();
  };
  void loop();
  console.log(`[telegram] ${gateway ? "网关话题" : "私聊"}机器人已启动（long polling）`);
}
