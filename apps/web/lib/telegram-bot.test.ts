import { describe, it, expect, vi } from "vitest";
import { TelegramBot, telegramTransport, parseImportMessage, type TelegramRuntime, type TelegramUpdate } from "./telegram-bot";

function setup() {
  const values = new Map<string, string>();
  const runtime: TelegramRuntime = {
    get: async k => values.get(k) ?? null, set: async (k, v) => { values.set(k, v); },
    importShare: vi.fn(async () => ({ text: "queued", workflowRunId: "share_1" })),
    acquire: vi.fn(async () => ({ text: "queued" })),
    drives: vi.fn(async () => "drive"), status: vi.fn(async () => ({ text: "done", terminal: true })),
  };
  const call = vi.fn().mockResolvedValue([]);
  const bot = new TelegramBot(runtime, new Set([123]), call, "test-token");
  const update = (text: string, id = 1): TelegramUpdate => ({ update_id: id, message: { message_id: id, text, from: { id: 123 }, chat: { id: 123, type: "private" } } });
  return { bot, runtime, call, update, values };
}

describe("Telegram authorization and durable delivery", () => {
  it("ignores unauthorized users and groups before doing any work", async () => {
    const { bot, runtime, call, update } = setup();
    const group = update("https://pan.quark.cn/s/abc"); group.message!.chat.type = "group";
    const stranger = update("/get movie"); stranger.message!.from!.id = 999;
    const missingId = update("/get movie"); Reflect.deleteProperty(missingId.message!.from!, "id");
    await bot.handle(group); await bot.handle(stranger); await bot.handle(missingId);
    expect(runtime.importShare).not.toHaveBeenCalled(); expect(runtime.acquire).not.toHaveBeenCalled(); expect(call).not.toHaveBeenCalled();
  });
  it("survives send failure + restart without re-enqueuing; notifies completion", async () => {
    const { bot, runtime, call, update } = setup();
    call.mockRejectedValueOnce(new Error("offline"));
    await expect(bot.handle(update("https://pan.quark.cn/s/abc"))).rejects.toThrow();
    const restarted = new TelegramBot(runtime, new Set([123]), call, "test-token");
    await restarted.handle(update("https://pan.quark.cn/s/abc"));
    expect(runtime.importShare).toHaveBeenCalledTimes(1);
    await restarted.notifyCompleted();
    const sent = call.mock.calls.length;
    await restarted.notifyCompleted();
    expect(call.mock.calls.length).toBe(sent);
  });
  it("persists candidate choice across restart", async () => {
    const { bot, runtime, call, update } = setup();
    vi.mocked(runtime.importShare).mockResolvedValueOnce({ text: "choose", candidates: [{ tmdbId: 42, type: "movie", title: "Movie", year: 2024 }] });
    await bot.handle(update("https://pan.quark.cn/s/abc"));
    await new TelegramBot(runtime, new Set([123]), call, "test-token").handle(update("/choose 1", 2));
    expect(runtime.importShare).toHaveBeenLastCalledWith({ url: "https://pan.quark.cn/s/abc", tmdbId: 42, type: "movie" });
  });
  it("advances getUpdates offset only after successful reply", async () => {
    const { bot, call, update } = setup();
    call.mockImplementation(async method => method === "getUpdates" ? [update("/help", 20)] : {});
    await bot.tick(); await bot.tick();
    expect(call.mock.calls.filter(([m]) => m === "getUpdates")[1]![1]).toMatchObject({ offset: 21, timeout: 25 });
  });
  it("parses explicit metadata and drive without sending credentials", () => {
    expect(parseImportMessage("/import https://115.com/s/a | 片名 | tv:42 | s2 | storage=cs_a")).toEqual({ url: "https://115.com/s/a", query: "片名", type: "tv", tmdbId: 42, season: 2, storageId: "cs_a" });
  });
  it("redacts tokens from transport failures", async () => {
    const transport = telegramTransport("secret", vi.fn().mockRejectedValue(new Error("https://api.telegram.org/botsecret/getUpdates")));
    await expect(transport("getUpdates", {})).rejects.toThrow("Telegram 网络连接失败");
  });
});

// Virtual topics retain real sender IDs; the negative chat address is routing,
// never the principal. All gateway updates must pass both allowlists.
describe("Telegram gateway topics", () => {
  const chat = -7000000000042;
  function gatewayFixture(users = [123, 456], chats = [chat]) {
    const f = setup();
    const bot = new TelegramBot(f.runtime, new Set(users), f.call, "gateway-token", { mode: "gateway", chatIds: new Set(chats) });
    const message = (text: string, userId = 123, chatId = chat, id = 1): TelegramUpdate => ({ update_id: id, message: { message_id: id, text, from: { id: userId }, chat: { id: chatId, type: "supergroup" } } });
    return { ...f, bot, message };
  }
  it("accepts authorized topic commands, replies to the virtual address, and notifies completion", async () => {
    const f = gatewayFixture();
    await f.bot.handle(f.message("https://pan.quark.cn/s/abc"));
    expect(f.runtime.importShare).toHaveBeenCalledTimes(1);
    expect(f.call).toHaveBeenCalledWith("sendMessage", expect.objectContaining({ chat_id: chat, text: "queued" }));
    await f.bot.notifyCompleted();
    expect(f.call).toHaveBeenLastCalledWith("sendMessage", expect.objectContaining({ chat_id: chat, text: "done" }));
    await f.bot.notifyCompleted();
    expect(f.call).toHaveBeenCalledTimes(2);
  });
  it("rejects nonmembers, other topics, anonymous senders, missing users and empty allowlists", async () => {
    const f = gatewayFixture();
    const anonymous = f.message("/get movie"); anonymous.message!.sender_chat = { id: chat };
    const missing = f.message("/get movie"); delete missing.message!.from;
    for (const u of [f.message("/get movie", 999), f.message("/get movie", 123, chat - 1), anonymous, missing]) await f.bot.handle(u);
    for (const closed of [gatewayFixture([]), gatewayFixture([123], [])]) {
      await closed.bot.handle(f.message("/get movie"));
      expect(closed.runtime.acquire).not.toHaveBeenCalled(); expect(closed.call).not.toHaveBeenCalled();
    }
    const callback = { update_id: 2, callback_query: { from: { id: 999 }, data: "/get movie" } };
    await f.bot.handle(callback);
    expect(f.runtime.acquire).not.toHaveBeenCalled(); expect(f.call).not.toHaveBeenCalled();
  });
  it("isolates candidate selection by both topic and sender across restarts", async () => {
    const f = gatewayFixture([123, 456], [chat, chat - 1]);
    vi.mocked(f.runtime.importShare).mockResolvedValueOnce({ text: "choose", candidates: [{ tmdbId: 42, type: "movie", title: "Movie" }] });
    await f.bot.handle(f.message("https://pan.quark.cn/s/abc"));
    const restarted = new TelegramBot(f.runtime, new Set([123, 456]), f.call, "gateway-token", { mode: "gateway", chatIds: new Set([chat, chat - 1]) });
    await restarted.handle(f.message("/choose 1", 456, chat, 2));
    await restarted.handle(f.message("/choose 1", 123, chat - 1, 3));
    expect(f.runtime.importShare).toHaveBeenCalledTimes(1);
    await restarted.handle(f.message("/choose 1", 123, chat, 4));
    expect(f.runtime.importShare).toHaveBeenCalledTimes(2);
  });
  it("drops subscriptions after sender or topic access is revoked", async () => {
    for (const [users, chats] of [[[456], [chat]], [[123], []]]) {
      const f = gatewayFixture();
      await f.bot.handle(f.message("https://pan.quark.cn/s/abc"));
      const restarted = new TelegramBot(f.runtime, new Set(users), f.call, "gateway-token", { mode: "gateway", chatIds: new Set(chats) });
      await restarted.notifyCompleted();
      expect(f.call).toHaveBeenCalledTimes(1);
    }
  });
  it("does not automatically resend an uncertain gateway reply or notification", async () => {
    const { TelegramDeliveryUncertain } = await import("./telegram-bot");
    const f = gatewayFixture();
    f.call.mockRejectedValueOnce(new TelegramDeliveryUncertain("request-42"));
    await f.bot.handle(f.message("https://pan.quark.cn/s/abc"));
    await f.bot.handle(f.message("https://pan.quark.cn/s/abc"));
    expect(f.call).toHaveBeenCalledTimes(1);
    expect(f.runtime.importShare).toHaveBeenCalledTimes(1);
    f.call.mockRejectedValueOnce(new TelegramDeliveryUncertain("request-43"));
    await f.bot.notifyCompleted(); await f.bot.notifyCompleted();
    expect(f.call).toHaveBeenCalledTimes(2);
    expect([...f.values.values()].some(v => v.includes("request-43"))).toBe(true);
  });
  it("uses the gateway address, bypasses the global proxy, and preserves request IDs on errors", async () => {
    const fetcher = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true, result: [] })));
    const transport = telegramTransport("app-secret", fetcher, { apiRoot: "http://host.docker.internal:18765/", gateway: true });
    await transport("getUpdates", { timeout: 25 });
    expect(fetcher).toHaveBeenCalledWith("http://host.docker.internal:18765/botapp-secret/getUpdates", expect.objectContaining({ dispatcher: expect.any(Object), redirect: "error" }));
    fetcher.mockResolvedValue(new Response(JSON.stringify({ ok: false, description: "UPSTREAM_RESULT_UNKNOWN", gateway_request_id: "request-44" }), { status: 502 }));
    await expect(transport("sendMessage", {})).rejects.toMatchObject({ requestId: "request-44" });
    fetcher.mockResolvedValue(new Response(JSON.stringify({ ok: false, description: "UPSTREAM_CONNECT_FAILED", gateway_request_id: "request-45" }), { status: 503 }));
    await expect(transport("sendMessage", {})).rejects.toThrow("gateway_request_id=request-45");
  });
  it("fails closed when gateway or principal configuration is incomplete", async () => {
    const { telegramConfiguration } = await import("./telegram-bot");
    const env = { TELEGRAM_MODE: "gateway", TELEGRAM_BOT_TOKEN: "app-secret", TELEGRAM_ALLOWED_USER_IDS: "123", TELEGRAM_ALLOWED_CHAT_IDS: String(chat), TELEGRAM_API_ROOT: "http://host.docker.internal:18765" };
    expect(telegramConfiguration(env)?.allowed).toEqual(new Set([123]));
    for (const key of ["TELEGRAM_BOT_TOKEN", "TELEGRAM_ALLOWED_USER_IDS", "TELEGRAM_ALLOWED_CHAT_IDS", "TELEGRAM_API_ROOT"]) expect(telegramConfiguration({ ...env, [key]: "" })).toBeNull();
    expect(telegramConfiguration({ ...env, TELEGRAM_ALLOWED_CHAT_IDS: "123" })).toBeNull();
    expect(telegramConfiguration({ ...env, TELEGRAM_API_ROOT: "http://user:secret@localhost" })).toBeNull();
  });
});
describe("Telegram inline choices", () => {
  const chat = -7000000000042;
  function fixture() {
    const { runtime, call, values } = setup();
    const create = () => new TelegramBot(runtime, new Set([123, 456]), call, "gateway-token",
      { mode: "gateway", chatIds: new Set([chat, chat - 1]) });
    const send = (text: string, id = 1): TelegramUpdate => ({
      update_id: id,
      message: { message_id: id, text, from: { id: 123 }, chat: { id: chat, type: "supergroup" } },
    });
    const press = (data: string, id: number, user = 123, topic = chat): TelegramUpdate => ({
      update_id: id,
      callback_query: {
        id: `ack${id}`, data, from: { id: user },
        message: { message_id: id - 1, from: { is_bot: true, id: 88 }, chat: { id: topic, type: "supergroup" } },
      },
    });
    function button(label: string): string {
      const reply = call.mock.calls.filter(([m]) => m === "sendMessage").at(-1)![1];
      return reply.reply_markup.inline_keyboard.flat().find((b: { text: string }) => b.text === label).callback_data;
    }
    return { runtime, call, values, create, bot: create(), send, press, button };
  }

  it("acknowledges choices and isolates old, foreign, forged and replayed buttons", async () => {
    const f = fixture();
    const choice = { text: "请选择", candidates: [{ title: "作品", type: "tv" as const, tmdbId: 42 }] };
    vi.mocked(f.runtime.acquire).mockResolvedValueOnce(choice).mockResolvedValueOnce(choice);
    await f.bot.handle(f.send("作品"));
    const stale = f.button("1");
    await f.bot.handle(f.send("作品", 2));
    const current = f.button("1");
    expect(current).not.toBe(stale);
    expect(Buffer.byteLength(current)).toBeLessThanOrEqual(64);
    const restarted = f.create();
    await restarted.handle(f.press(stale, 3));
    await restarted.handle(f.press(current, 4, 456));
    await restarted.handle(f.press(current, 5, 123, chat - 1));
    await restarted.handle(f.press("ms:/get 随便", 6));
    expect(f.runtime.acquire).toHaveBeenCalledTimes(2);
    await restarted.handle(f.press(current, 7));
    expect(f.call).toHaveBeenCalledWith("answerCallbackQuery", { callback_query_id: "ack7" });
    expect(f.runtime.acquire).toHaveBeenLastCalledWith({ query: "作品", preview: true, type: "tv", tmdbId: 42 });
    await restarted.handle(f.press(current, 7));
    await restarted.handle(f.press(current, 8));
    expect(f.runtime.acquire).toHaveBeenCalledTimes(3);
  });

  it("rejects missing identity, bot clicks, foreign topics and nonmembers before acknowledging", async () => {
    const f = fixture();
    const anonymous = f.press("ms:drives", 1); delete anonymous.callback_query!.from;
    const channel = f.press("ms:drives", 2); channel.callback_query!.message!.sender_chat = { id: chat };
    const robot = f.press("ms:drives", 3); robot.callback_query!.from!.is_bot = true;
    for (const update of [anonymous, channel, robot, f.press("ms:drives", 4, 789), f.press("ms:drives", 5, 123, chat - 2)]) {
      await f.bot.handle(update);
    }
    expect(f.runtime.drives).not.toHaveBeenCalled();
    expect(f.call).not.toHaveBeenCalled();
    f.call.mockRejectedValueOnce(new Error("expired acknowledgement"));
    await f.bot.handle(f.press("ms:drives", 6));
    expect(f.runtime.drives).toHaveBeenCalledOnce();
  });

  it("keeps codes and storage IDs off the wire, paginates options and cancels without queuing", async () => {
    const f = fixture();
    vi.mocked(f.runtime.importShare).mockResolvedValueOnce({
      text: "选盘", candidates: Array.from({ length: 6 }, (_, i) => ({
        type: "storage", storageId: `private-${i}`, label: `夸克${i}`,
      })),
    });
    await f.bot.handle(f.send("分享 https://pan.quark.cn/s/sensitive?pwd=abcd"));
    await f.bot.handle(f.press(f.button("下一页"), 2));
    const pick = f.button("6");
    expect(JSON.stringify(f.call.mock.calls)).not.toMatch(/private-|sensitive|abcd/);
    await f.bot.handle(f.press(f.button("取消选择"), 3));
    await f.bot.handle(f.press(pick, 4));
    await f.bot.handle(f.send("/choose 6", 5));
    expect(f.runtime.importShare).toHaveBeenCalledOnce();
    expect([...f.values.values()].join("")).not.toMatch(/private-|sensitive|abcd/);
  });

  it("expires a selection and does not revive it by sending a number", async () => {
    const f = fixture();
    vi.mocked(f.runtime.acquire).mockResolvedValueOnce({
      text: "选择", candidates: [{ type: "movie", tmdbId: 89, title: "片名" }],
    });
    vi.useFakeTimers();
    try {
      await f.bot.handle(f.send("片名"));
      const pick = f.button("1");
      vi.advanceTimersByTime(31 * 60_000);
      await f.bot.handle(f.press(pick, 2));
      await f.bot.handle(f.send("1", 3));
      expect(f.runtime.acquire).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });

  it("handles real getUpdates shapes and retries only the reply after a failed send", async () => {
    const f = fixture();
    vi.mocked(f.runtime.acquire).mockResolvedValueOnce({ text: "选择", candidates: [{ type: "movie", title: "片名", tmdbId: 7 }] });
    await f.bot.handle(f.send("片名", 30));
    const click = f.press(f.button("1"), 31);
    let reject = true;
    f.call.mockImplementation(async method => {
      if (method === "getUpdates") return [click];
      if (method === "sendMessage" && reject) { reject = false; throw new Error("offline"); }
      return true;
    });
    await expect(f.bot.tick()).rejects.toThrow("offline");
    await f.create().tick();
    await f.create().tick();
    expect(f.call).toHaveBeenCalledWith("getUpdates", { offset: 32, timeout: 25, allowed_updates: ["message", "callback_query"] });
    expect(f.runtime.acquire).toHaveBeenCalledTimes(2);
    expect(f.call.mock.calls.filter(([m]) => m === "sendMessage")).toHaveLength(3);
  });

  it("blocks unsupported, insecure and mixed shares before importing, without echoing their URLs", async () => {
    const f = fixture();
    for (const [i, text] of [
      "https://123pan.com/s/abc", "https://cloud.189.cn/t/abc", "https://pan.quark.cn.example.org/s/abc",
      "https://115.com/s/a | https://pan.quark.cn/s/b", "http://115.com/s/a", "/import not-a-link",
      "pan.quark.cn/s/secret", "115.com/s/secret?pwd=abcd", "磁力 magnet:?xt=fake",
      "/get 片名 | 夸克 | 115", "https://115.com/s/x | 密码：!@#",
    ].entries()) await f.bot.handle(f.send(text, i + 1));
    expect(f.runtime.importShare).not.toHaveBeenCalled();
    expect(f.runtime.acquire).not.toHaveBeenCalled();
    expect(JSON.stringify(f.call.mock.calls)).not.toMatch(/https?:|123pan|189\.cn|example\.org/);
  });

  it("separates pasted codes from title metadata even after a pipe", async () => {
    const f = fixture();
    await f.bot.handle(f.send("/import https://115cdn.com/s/private | 大长今 | 提取码：abcd | s2"));
    expect(f.runtime.importShare).toHaveBeenCalledWith({
      url: "https://115.com/s/private", password: "abcd", query: "大长今", type: "tv", season: 2,
    });
    expect(JSON.stringify(f.call.mock.calls)).not.toMatch(/abcd|private/);
  });

  it("leaves malformed gateway responses for review and never prints provider errors", async () => {
    const transport = telegramTransport("secret", vi.fn().mockResolvedValueOnce(new Response("{}"))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: false, error_code: "secret", description: "secret" }), { status: 403 })),
      { gateway: true });
    await expect(transport("sendMessage", {})).rejects.toMatchObject({ requestId: "unknown" });
    await expect(transport("sendMessage", {})).rejects.toThrow(/^Telegram API 失败 \(403\)$/);
  });

  it.each(["receipt", "pending"])("does not use a redelivered number for a later step after failing a %s write", async failure => {
    const f = fixture();
    vi.mocked(f.runtime.acquire).mockImplementation(async input => {
      if (!input.tmdbId) return { text: "选片", candidates: [{ type: "tv", tmdbId: 3, title: "片名" }] };
      if (!input.season) return { text: "选季", candidates: [{ type: "season", season: 2 }] };
      return { text: "已提交", workflowRunId: "wrong" };
    });
    await f.bot.handle(f.send("片名"));
    const write = f.runtime.set;
    let fail = true;
    f.runtime.set = async (key, value) => {
      if (fail && key.includes("_" + failure)) {
        fail = false;
        throw new Error("database unavailable");
      }
      await write(key, value);
    };
    const message = f.send("1", 2);
    await expect(f.bot.handle(message)).rejects.toThrow("database unavailable");
    await f.create().handle(message);
    expect(f.call).toHaveBeenLastCalledWith("sendMessage", expect.objectContaining({ text: expect.stringContaining("选季") }));
    expect(vi.mocked(f.runtime.acquire).mock.calls.some(([request]) => request.season)).toBe(false);
  });

  it("keeps checking other recipients when one status query fails", async () => {
    const f = fixture();
    vi.mocked(f.runtime.importShare).mockResolvedValueOnce({ text: "a", workflowRunId: "one" })
      .mockResolvedValueOnce({ text: "b", workflowRunId: "two" });
    await f.bot.handle(f.send("https://115.com/s/a"));
    await f.bot.handle(f.send("https://115.com/s/b", 2));
    vi.mocked(f.runtime.status).mockRejectedValueOnce(new Error("private")).mockResolvedValueOnce({ text: "two done", terminal: true });
    await f.bot.notifyCompleted();
    expect(f.call).toHaveBeenLastCalledWith("sendMessage", expect.objectContaining({ text: "two done" }));
    await f.create().notifyCompleted();
    expect(vi.mocked(f.runtime.status).mock.calls).toEqual([["one"], ["two"], ["one"]]);
  });
});
