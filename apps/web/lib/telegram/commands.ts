import { parseSuppliedShare } from "@media-track/workflow";
import type { ShareImportInput } from "../share-import";

export const BOT_DRIVES = { quark: "夸克", pan115: "115" } as const;
export type BotDrive = keyof typeof BOT_DRIVES;
export function isBotDrive(provider: string): provider is BotDrive {
  return Object.hasOwn(BOT_DRIVES, provider);
}

export const BOT_COMMANDS = [
  { command: "help", description: "查看用法" },
  { command: "search", description: "搜索片名，确认作品后获取" },
  { command: "get", description: "快速获取，可指定夸克或 115" },
  { command: "import", description: "导入夸克或 115 分享" },
  { command: "drives", description: "查看网盘连接" },
  { command: "status", description: "查看任务进度和最近结果" },
  { command: "choose", description: "按序号选择" },
  { command: "cancel", description: "退出当前选择" },
];

export const HELP = `巡影 · 夸克 / 115

发片名，例如「大长今」，选中作品后获取。
发网盘分享链接，可带提取码，自动转存到同品牌网盘。

/get 大长今 | 115  快速获取到指定网盘
/search 大长今 S1  搜索指定季
/import 链接 | 片名 | s2  补充分享信息
/status  查看进度和最近结果
/drives  查看网盘连接

有多个结果时可点按钮、回复数字或发送 /choose 1。/cancel 退出选择。`;

export interface SearchInput {
  query: string;
  type?: "tv" | "movie";
  year?: number;
  season?: number;
  tmdbId?: number;
  provider?: BotDrive;
  storageId?: string;
  preview?: boolean;
  automatic?: boolean;
}

export type Request =
  | { kind: "import"; input: ShareImportInput }
  | { kind: "acquire"; input: SearchInput };

export type Candidate =
  | { type: "tv" | "movie"; tmdbId: number; title: string; year?: number | null }
  | { type: "title"; title: string; season?: number }
  | { type: "season"; season: number }
  | { type: "storage"; storageId: string; label: string }
  | { type: "auto"; label: string };

export interface BotResult {
  text: string;
  workflowRunId?: string;
  terminal?: boolean;
  candidates?: Candidate[];
  resume?: Request;
}

export interface TelegramRuntime {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  importShare(input: ShareImportInput): Promise<BotResult>;
  acquire(input: SearchInput): Promise<BotResult>;
  drives(): Promise<string>;
  status(id?: string, latestId?: string): Promise<BotResult>;
}

export function parseImportMessage(text: string): ShareImportInput {
  const [url, ...options] = text.replace(/^\/import(?:@\w+)?\s*/i, "").split(/\s*\|\s*/);
  const input: ShareImportInput = { url: url?.trim() ?? "" };
  for (const option of options) {
    const code = /(?:^|\s)(?:提取码|访问码|密码|pwd|passcode|password)\s*[:：=]?\s*([a-z0-9]{1,32})(?=\s|$)/i.exec(option);
    if (code) input.password = code[1]!;
    const part = code ? option.replace(code[0], "").trim() : option;
    const target = /^(movie|tv):(\d+)$/i.exec(part);
    const season = /^s(\d+)$/i.exec(part);
    if (target) {
      input.type = target[1]!.toLowerCase() === "tv" ? "tv" : "movie";
      input.tmdbId = Number(target[2]);
    } else if (season) input.season = Number(season[1]);
    else if (part.startsWith("storage=")) input.storageId = part.slice(8);
    else if (part) input.query = part;
  }
  return input;
}

// Strip surrounding forwarded text before saving a pending choice. Never echo
// a URL, password or parse exception into the topic.
export function normalizedShare(input: ShareImportInput): ShareImportInput | null {
  try {
    const share = parseSuppliedShare(input.url, input.password);
    if (!isBotDrive(share.provider)) return null;
    const result = { ...input, url: share.url };
    if (share.password) result.password = share.password;
    return result;
  } catch { return null; }
}

export const INVALID_SHARE = "请一次发送一个夸克或 115 的 HTTPS 分享链接，可附提取码。";
const INVALID_SEARCH = "请发送片名，可加季数、年份或网盘。例如 /get 大长今 S1 | 2003 | 夸克";

function looksSensitive(value: string) {
  return /(?:[a-z][a-z0-9+.-]*:\/\/|(?:^|\s)(?:[a-z0-9-]+\.)+[a-z]{2,}\/|magnet:\?|提取码|访问码|(?:密码|pwd|passcode|password|cookie|token)\s*[:：=])/i.test(value);
}

export function parseRequest(text: string): Request | BotResult {
  if (/^\/import(?:@\w+)?(?:\s|$)/i.test(text) || /https?:\/\//i.test(text)) {
    // A second link after a pipe must not become a query sent to TMDB.
    if ((text.match(/https?:\/\//gi) ?? []).length !== 1) return { text: INVALID_SHARE };
    const input = parseImportMessage(text);
    if (input.query && looksSensitive(input.query)) return { text: INVALID_SHARE };
    if (input.season !== undefined && (input.season < 1 || input.season > 200 || input.type === "movie")) {
      return { text: "剧集季数需在 1 到 200 之间，电影请省略季数。" };
    }
    if (input.season) input.type = "tv";
    return { kind: "import", input };
  }
  const command = /^\/(get|search)(?:@\w+)?(?:\s+|$)/i.exec(text);
  if (text.startsWith("/") && !command) return { text: HELP };
  const [title, ...options] = text.slice(command?.[0].length ?? 0).split(/\s*\|\s*/);
  const input: SearchInput = { query: (title ?? "").trim() };
  if (command?.[1]?.toLowerCase() !== "get") input.preview = true;
  const suffix = /(?:\s+s(\d+)|\s*第\s*(\d+)\s*季)$/i.exec(input.query);
  if (suffix) {
    input.season = Number(suffix[1] ?? suffix[2]);
    input.query = input.query.slice(0, suffix.index).trim();
  }
  for (const part of options) {
    if (/^(?:夸克(?:网盘)?|quark|115(?:网盘)?|pan115)$/i.test(part)) {
      if (input.provider) return { text: INVALID_SEARCH };
      input.provider = /115/.test(part) ? "pan115" : "quark";
    }
    else if (/^s\d+$/i.test(part)) input.season = Number(part.slice(1));
    else if (/^(?:19|20)\d{2}$/.test(part)) input.year = Number(part);
    else if (/^(?:电影|movie)$/i.test(part)) input.type = "movie";
    else if (/^(?:剧集|tv)$/i.test(part)) input.type = "tv";
    else return { text: INVALID_SEARCH };
  }
  if (input.season !== undefined) {
    if (input.type === "movie" || input.season < 1 || input.season > 200) return { text: INVALID_SEARCH };
    input.type = "tv";
  }
  if (looksSensitive(input.query)) return { text: INVALID_SHARE };
  if (!input.query || input.query.length > 200 || /[\r\n]/.test(input.query)) {
    return { text: INVALID_SEARCH };
  }
  return { kind: "acquire", input };
}

export function selectCandidate(request: Request, choice: Candidate): Request | null {
  switch (choice.type) {
    case "storage":
      request.input.storageId = choice.storageId;
      break;
    case "auto":
      if (request.kind !== "acquire") return null;
      request.input.automatic = true;
      break;
    case "title":
      request.input.query = choice.title;
      if (choice.season) {
        request.input.season = choice.season;
        request.input.type = "tv";
      }
      break;
    case "season":
      request.input.type = "tv";
      request.input.season = choice.season;
      break;
    case "movie":
    case "tv":
      request.input.tmdbId = choice.tmdbId;
      request.input.type = choice.type;
      if (request.kind === "acquire") request.input.query = choice.title;
      break;
  }
  return request;
}
