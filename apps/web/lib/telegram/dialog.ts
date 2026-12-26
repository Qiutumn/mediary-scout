import { createHash, randomBytes } from "node:crypto";
import { displayName } from "../share-text";
import {
  HELP, INVALID_SHARE, normalizedShare, parseRequest, selectCandidate,
  type BotResult, type Candidate, type Request, type TelegramRuntime,
} from "./commands";

type Button = { text: string; callback_data: string };
export type Reply = Pick<BotResult, "text" | "workflowRunId" | "terminal"> & { keyboard?: Button[][] };
export type DialogStep = Reply & { pending?: Pending | null };
export type UserInput = { text: string } | { callback: string };

type Pending = Request & {
  // Older, text-only pending records have no nonce. /choose still works.
  nonce?: string;
  candidates: Candidate[];
  expires: number;
  prompt: string;
};

const PAGE_SIZE = 5;
const EXPIRED = "这组选项已失效，请使用最新的选项，或重新发送片名或链接。";
const button = (text: string, action: string): Button => ({ text, callback_data: `ms:${action}` });
const menu = [[button("任务进度", "status"), button("网盘状态", "drives"), button("用法", "help")]];

export class BotState {
  private readonly prefix: string;
  constructor(private readonly runtime: TelegramRuntime, identity: string) {
    this.prefix = `telegram_${createHash("sha256").update(identity).digest("hex").slice(0, 16)}_`;
  }
  async read<T>(key: string, fallback: T): Promise<T> {
    const value = await this.runtime.get(this.prefix + key);
    return value ? JSON.parse(value) as T : fallback;
  }
  async write(key: string, value: unknown) {
    await this.runtime.set(this.prefix + key, JSON.stringify(value));
  }
}

function choiceLabel(choice: Candidate): string {
  switch (choice.type) {
    case "auto":
    case "storage": return choice.label;
    case "title":
      return [displayName(choice.title), choice.year, choice.season ? `第 ${choice.season} 季` : ""].filter(Boolean).join(" · ");
    case "season": return `第 ${choice.season} 季`;
    case "tv":
    case "movie": return `${displayName(choice.title)} · ${choice.year || "年份未知"} · ${choice.type === "tv" ? "剧集" : "电影"}`;
  }
}

function renderChoices(pending: Pending, page = 0): Reply {
  const { candidates, prompt, nonce } = pending;
  const start = page * PAGE_SIZE;
  const visible = candidates.slice(start, start + PAGE_SIZE);
  if (!visible.length) return { text: EXPIRED };
  const lines = visible.map((choice, i) => `${start + i + 1}. ${choiceLabel(choice)}`);
  const controls: Button[] = [];
  if (page > 0) controls.push(button("上一页", `${nonce}:p${page - 1}`));
  controls.push(button("取消选择", `${nonce}:cancel`));
  if (start + PAGE_SIZE < candidates.length) controls.push(button("下一页", `${nonce}:p${page + 1}`));
  const choices = visible.map((_, i) => {
    const number = String(start + i + 1);
    return button(number, `${nonce}:${number}`);
  });
  return {
    text: [prompt, ...lines, "点序号或回复数字，30 分钟内有效。"].join("\n"),
    keyboard: [choices, controls],
  };
}

/** One dialogue per real user and virtual topic. Only opaque, single-step
 * choices cross the callback boundary; all business data stays server-side. */
export class TelegramDialog {
  constructor(private readonly runtime: TelegramRuntime, private readonly state: BotState) {}

  /** Called only after the receipt is durable. Reapplying the same step after
   * a crash is safe, including a numeric reply that opens a second menu. */
  async apply(session: string, step: DialogStep): Promise<void> {
    if (step.pending !== undefined) await this.state.write(`pending_${session}`, step.pending);
    if (step.workflowRunId) await this.state.write(`latest_${session}`, step.workflowRunId);
  }

  async respond(session: string, input: UserInput): Promise<DialogStep> {
    const key = `pending_${session}`;
    const latest = `latest_${session}`;
    const callback = "callback" in input ? input.callback : "";
    const text = "text" in input ? input.text.replace(/^(\/\w+)@\w+(?=\s|$)/, "$1") : "";
    if (callback === "ms:help" || /^\/(start|help)$/i.test(text)) return { text: HELP, keyboard: menu };
    if (callback === "ms:drives" || /^\/drives$/i.test(text)) {
      return { text: await this.runtime.drives(), keyboard: menu };
    }
    const status = /^\/status(?:\s+([\w-]{1,128}))?$/i.exec(text);
    if (callback === "ms:status" || status) {
      const id = status?.[1];
      const result = id ? await this.runtime.status(id) : await this.runtime.status(undefined, await this.state.read<string | undefined>(latest, undefined));
      return { text: result.text, keyboard: menu };
    }
    const action = /^ms:([a-f0-9]{16}):(cancel|p\d{1,3}|\d{1,3})$/.exec(callback);
    const choose = /^\/choose\s+(\d{1,3})$/i.exec(text) ?? /^(\d{1,3})$/.exec(text);
    const cancel = /^\/cancel$/i.test(text);
    let request: Request | null;
    if (action || choose || cancel) {
      const pending = await this.state.read<Pending | null>(key, null);
      if (action && action[1] !== pending?.nonce) return { text: EXPIRED };
      if (cancel || action?.[2] === "cancel") {
        return { pending: null, text: pending ? "已退出选择。已提交的任务不受影响。" : "当前没有待选项。" };
      }
      if (!pending || pending.expires <= Date.now()) {
        return { pending: null, text: EXPIRED };
      }
      if (action?.[2]?.startsWith("p")) return renderChoices(pending, Number(action[2].slice(1)));
      const selected = pending.candidates[Number(action?.[2] ?? choose?.[1]) - 1];
      if (!selected) return { text: `请输入 1 到 ${pending.candidates.length} 之间的序号，或用 /cancel 退出。` };
      request = selectCandidate(pending, selected);
      if (!request) return { text: EXPIRED };
    } else {
      if (callback) return { text: EXPIRED };
      const parsed = parseRequest(text);
      if ("text" in parsed) return { text: parsed.text, keyboard: menu };
      request = parsed;
    }
    if (request.kind === "import") {
      // Recheck legacy selections after upgrades and normalize forwarded links.
      const share = normalizedShare(request.input);
      if (!share) return { pending: null, text: INVALID_SHARE };
      request.input = share;
    }
    const result = request.kind === "import"
      ? await this.runtime.importShare(request.input)
      : await this.runtime.acquire(request.input);
    if (result.candidates?.length) {
      const pending: Pending = {
        ...(result.resume ?? request), nonce: randomBytes(8).toString("hex"), prompt: result.text,
        candidates: result.candidates, expires: Date.now() + 30 * 60_000,
      };
      return { ...renderChoices(pending), pending };
    }
    return { ...result, keyboard: menu, pending: null };
  }
}
