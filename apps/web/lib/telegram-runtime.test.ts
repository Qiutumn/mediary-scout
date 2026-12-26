import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkflowRepository } from "@media-track/workflow";
import { TelegramBot } from "./telegram-bot";

const owner = "acct_default";
const tv = { mediaType: "tv", tmdbId: 333, title: "大长今", originalTitle: "대장금", year: 2003 };
const movie = { ...tv, mediaType: "movie", originalTitle: "大长今", year: 2020 };
const search = vi.fn();
const preview = vi.fn();
const createExecutor = vi.fn(() => ({ getSpace: async () => null }));
const providers = vi.fn();
const getTvDetails = vi.fn();
let repo: WorkflowRepository;

async function addDrive(id: string, provider: string, label = "") {
  await repo.upsertConnectedStorage({
    accountId: owner, id, provider, providerUid: id, label,
    payload: { cookie: "private-cookie" }, createdAt: new Date().toISOString(),
    rootCid: "r", tvCid: "t", animeCid: "a", moviesCid: "m",
  });
}

// Real owner resolution, SQLite, metadata preparation, reservations and status.
// Only TMDB, the cloud provider and the Telegram transport are offline fixtures.
beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.stubEnv("MEDIA_TRACK_SQLITE_PATH", ":memory:");
  vi.stubEnv("MEDIA_TRACK_SEARCH_PROVIDER", "tmdb");
  vi.stubEnv("MEDIA_TRACK_DEMO_MODE", "0");
  search.mockResolvedValue([tv, movie]);
  preview.mockResolvedValue([{ file_name: "大长今.S02.1080p.mkv" }]);
  const fields = { genres: [], origin_country: ["KR"], poster_path: null, backdrop_path: null, overview: "" };
  getTvDetails.mockResolvedValue({
    ...fields, id: 333, name: tv.title, original_name: tv.originalTitle, first_air_date: "2003-01-01",
    seasons: [0, 1, 2].map(season_number => ({ season_number, episode_count: 3 })),
  });
  vi.doMock("@media-track/workflow", async () => ({
    ...await vi.importActual<typeof import("@media-track/workflow")>("@media-track/workflow"),
    createExecutorForBrand: createExecutor,
    allowedResourceTypesForProviders: providers,
    createTmdbSearchProvider: () => ({ searchMedia: search }),
    createTmdbMetadataProvider: () => ({
      getTvDetails,
      getTvSeason: async () => ({ episodes: [{ air_date: "2003-01-01", episode_number: 1 }] }),
      getMovieDetails: async () => ({ ...fields, id: 333, title: movie.title, original_title: movie.title, release_date: "2020-01-01" }),
    }),
    QuarkCookieClient: class {
      getShareToken = async () => "fake";
      listShareDetail = preview;
    },
  }));
  const rt = await import("./workflow-runtime");
  repo = rt.getWorkflowRepository();
  await addDrive("off-topic", "pan123", "隐藏账号");
  await addDrive("q", "quark");
  await addDrive("p", "pan115");
  await rt.setAccountDriveOrder(owner, ["off-topic", "p", "q"], repo);
});

afterEach(() => {
  if ("close" in repo && typeof repo.close === "function") repo.close();
  vi.doUnmock("@media-track/workflow");
  vi.unstubAllEnvs();
  vi.resetModules();
});

async function fixture() {
  const { createTelegramRuntime } = await import("./telegram-runtime");
  const runtime = await createTelegramRuntime();
  const sent: string[] = [];
  const api = vi.fn().mockImplementation(async (method, payload) => {
    if (method === "sendMessage") sent.push(payload.text);
  });
  const bot = new TelegramBot(runtime, new Set([11]), api, "local");
  let id = 0;
  async function send(text: string) {
    await bot.handle({ update_id: ++id, message: { message_id: id, text, chat: { id: 11, type: "private" }, from: { id: 11 } } });
    return sent.at(-1)!;
  }
  const active = () => repo.listActiveWorkflowRuns(owner);
  return { bot, runtime, send, sent, active };
}

describe("Telegram title search and acquisition scope", () => {
  it("shows both kinds with the same TMDB id, asks season, then pins only the chosen drive", async () => {
    const { send, active } = await fixture();
    const list = await send("大长今");
    expect(list).toContain("2003 · 剧集");
    expect(list).toContain("2020 · 电影");
    expect(getTvDetails).not.toHaveBeenCalled();
    expect(await send("1")).toContain("第 2 季");
    const choices = await send("2");
    expect(choices).toContain("自动选择");
    expect(choices).toContain("2. 115");
    expect(choices).toContain("3. 夸克");
    expect(choices).not.toContain("隐藏账号");
    expect(await active()).toHaveLength(0);
    expect(await send("3")).toContain("已排队 · 夸克");
    expect(await active()).toMatchObject([{
      connectedStorageId: "q", title: { type: "tv", tmdbId: 333 },
      season: { seasonNumber: 2 }, workflowRun: { kind: "type2_init", allowedStorageIds: ["q"] },
    }]);
    expect(search).toHaveBeenCalledTimes(1);
  });

  it("respects drive order and omits all other brands from automatic search", async () => {
    const { send, active } = await fixture();
    await send("/search 大长今 | 电影");
    expect(await send("1")).toContain("选择目标网盘");
    await send("/choose 1");
    expect(await active()).toMatchObject([{
      connectedStorageId: "p", title: { type: "movie" },
      workflowRun: { kind: "movie_init", allowedStorageIds: ["p", "q"] },
    }]);
  });

  it("does not enqueue ambiguous or fuzzy /get matches until confirmed", async () => {
    const { send, active } = await fixture();
    expect(await send("/get 大长今")).toContain("选择要获取的作品");
    search.mockResolvedValue([tv]);
    expect(await send("/get 大长")).toContain("选择要获取的作品");
    expect(await active()).toHaveLength(0);
    expect(await send("/get 大长今 第2季 | 115 | 2003")).toContain("已排队 · 115");
    expect(await active()).toMatchObject([{ season: { seasonNumber: 2 }, workflowRun: { allowedStorageIds: ["p"] } }]);
  });

  it("does not use a sibling drive after a choice goes offline", async () => {
    const { send, active } = await fixture();
    await send("大长今 | 电影");
    await send("1");
    await repo.setConnectedStorageStatus("q", "frozen", "private reason", new Date().toISOString());
    expect(await send("3")).toContain("不可用");
    expect(await send("/get 大长今 | 夸克")).toContain("不可用");
    const drives = await send("/drives");
    expect(drives).toContain("夸克 · 需重新登录");
    expect(drives).toContain("115 · 已连接");
    expect(drives).not.toMatch(/private|隐藏账号|pan123|off-topic/);
    expect(await active()).toHaveLength(0);
  });

  it("restricts resource source assembly and capacity probes before the worker touches a sibling", async () => {
    vi.stubEnv("MEDIA_TRACK_STORAGE_ADAPTER", "115");
    vi.stubEnv("MEDIA_TRACK_WORKFLOW_ADAPTER", "pansou");
    vi.stubEnv("MEDIA_TRACK_AGENT_ADAPTER", "vercel-ai");
    providers.mockReturnValue({ kinds: ["pansou-quark"], allowedTypes: ["quark"] });
    const { send, active } = await fixture();
    await send("/import https://pan.quark.cn/s/share | movie:333");
    const [run] = await active();
    const resolver = (await import("./workflow-runtime")).buildAccountContextResolver();
    const ctx = await resolver(owner, run!.connectedStorageId, run!.workflowRun.allowedStorageIds);
    expect(ctx.drives?.map(d => d.storageId)).toEqual(["q"]);
    expect(providers).toHaveBeenCalledWith(["quark"]);
    expect(createExecutor).toHaveBeenCalled();
    for (const args of createExecutor.mock.calls) expect(args).toMatchObject([{ provider: "quark" }]);
    await repo.setConnectedStorageStatus("q", "frozen", "offline", new Date().toISOString());
    createExecutor.mockClear();
    await expect(resolver(owner, "q", ["q"])).rejects.toThrow("指定网盘不可用");
    expect(createExecutor).not.toHaveBeenCalled();
  });

  it("shows cached capacity only while it is fresh", async () => {
    const { send } = await fixture();
    await repo.upsertDriveSpaceCache?.({ storageId: "p", totalBytes: 10 * 1024 ** 3, usedBytes: 0, probedAt: new Date().toISOString() });
    await repo.upsertDriveSpaceCache?.({ storageId: "q", totalBytes: 1, usedBytes: 1, probedAt: new Date(0).toISOString() });
    const drives = await send("/drives");
    expect(drives).toContain("115 · 已连接 · 剩余");
    expect(drives).not.toContain("空间已满");
  });

  it("renders phase, counts and terminal state without forwarding raw provider text", async () => {
    const { send, sent, bot, active } = await fixture();
    await send("/get 大长今 S1 | 夸克");
    const [run] = await active();
    const id = run!.workflowRun.id;
    await repo.claimNextQueuedWorkflowRun({ kind: "type2_init", now: new Date().toISOString() });
    await repo.updateWorkflowRunProgress(id, {
      phase: "transfer", activity: "password=secret", percent: 72, updatedAt: new Date().toISOString(), obtained: 1, needed: 3,
    });
    const progress = await send("/status");
    expect(progress).toContain("转存中 72%");
    expect(progress).toContain("本次已获取 1/3 集");
    await repo.saveWorkflowRunSnapshot({
      ...run!, workflowRun: { ...run!.workflowRun, status: "failed", finishedAt: new Date().toISOString() },
      notifications: [{ id: "x", kind: "type2_init", workflowRunId: id, title: "internal", body: "https://example.org/s/secret", createdAt: new Date().toISOString() }],
    });
    await bot.notifyCompleted();
    expect(sent.at(-1)).toContain("失败");
    const count = sent.length;
    await bot.notifyCompleted();
    expect(sent).toHaveLength(count);
    expect(await send("/status")).toContain("最近提交");
    expect(sent.join("")).not.toMatch(/secret|password|private-cookie|internal|https:\/\//);
  });
});

describe("Telegram share imports", () => {
  it("applies an inferred season before exact matches and truncation, even when a movie has the same name", async () => {
    const { send, active } = await fixture();
    const films = Array.from({ length: 6 }, (_, i) => ({ ...movie, title: `电影 ${i}`, originalTitle: `电影 ${i}` }));
    search.mockResolvedValue([movie, ...films, { ...tv, title: "大长今特别版" }]);
    const response = await send("https://pan.quark.cn/s/inferred");
    expect(response).toContain("大长今特别版");
    expect(response).not.toContain("电影");
    expect(await active()).toHaveLength(0);
    await send("1");
    expect(await active()).toMatchObject([{ season: { seasonNumber: 2 }, title: { type: "tv" } }]);
  });

  it("redacts passcodes in shared filenames and account display names", async () => {
    const { send } = await fixture();
    await addDrive("p2", "pan115", "主盘 pwd=secret");
    expect(await send("/drives")).not.toContain("secret");
    preview.mockResolvedValue([{ file_name: "大长今 pwd=secret.mkv" }, { file_name: "另一部.mkv" }]);
    expect(await send("https://pan.quark.cn/s/hints")).not.toContain("secret");
  });

  it("keeps multiple unlabeled accounts distinct in the same priority order without leaking the UID", async () => {
    const { send, active } = await fixture();
    await addDrive("test-account-8821", "quark");
    const rt = await import("./workflow-runtime");
    await rt.setAccountDriveOrder(owner, ["test-account-8821", "q", "p"], repo);
    const drives = await send("/drives");
    expect(drives).toContain("账号 1 · 尾号 8821");
    expect(drives).toContain("账号 2");
    expect(drives).not.toContain("test-account");
    const options = await send("/import https://pan.quark.cn/s/choice | movie:333");
    expect(options).toContain("1. 夸克（账号 1 · 尾号 8821）");
    expect(options).toContain("2. 夸克（账号 2）");
    await send("1");
    expect(await active()).toMatchObject([{
      connectedStorageId: "test-account-8821", workflowRun: { allowedStorageIds: ["test-account-8821"] },
    }]);
  });

  it("distinguishes same-title shares by year before matching the selected title", async () => {
    const { send, active } = await fixture();
    preview.mockResolvedValue([{ file_name: "大长今.2020.mkv" }, { file_name: "大长今.2003.mkv" }]);
    const options = await send("https://pan.quark.cn/s/both");
    expect(options).toContain("1. 大长今 · 2020");
    expect(options).toContain("2. 大长今 · 2003");
    expect(await active()).toHaveLength(0);
    await send("2");
    expect(await active()).toMatchObject([{ title: { type: "tv", year: 2003 } }]);
  });

  it("selects between accounts, keeps the inferred season through TMDB ambiguity and never prints secrets", async () => {
    await addDrive("q2", "quark", "影视盘");
    search.mockResolvedValue([tv, { ...tv, tmdbId: 3333, year: 2023 }]);
    const { send, sent, active } = await fixture();
    const options = await send("分享 https://pan.quark.cn/s/test 提取码：x123");
    expect(options).toContain("影视盘");
    expect(options).not.toMatch(/115|隐藏账号/);
    expect(preview).not.toHaveBeenCalled();
    expect(await send("2")).toContain("确认分享");
    expect(await send("1")).toContain("排队中");
    expect(await active()).toMatchObject([{
      connectedStorageId: "q2", season: { seasonNumber: 2 },
      workflowRun: { suppliedShare: { password: "x123", provider: "quark" } },
    }]);
    expect(sent.join("")).not.toMatch(/private-cookie|https:|x123/);
  });

  it("offers distinct works and seasons and never searches for a replacement link", async () => {
    const { send, active } = await fixture();
    preview.mockResolvedValue(["大长今.S01", "大长今.S02", "另一部.S01"].map(file_name => ({ file_name })));
    search.mockResolvedValue([tv]);
    expect(await send("https://pan.quark.cn/s/test")).toContain("2. 大长今 · 第 2 季");
    expect(await send("2")).toContain("排队中");
    expect(await active()).toMatchObject([{ season: { seasonNumber: 2 }, workflowRun: { suppliedShare: { shareCode: "test" } } }]);
  });

  it("offers multiple seasons for a single show and keeps the selected account", async () => {
    const { send, active } = await fixture();
    preview.mockResolvedValue(["大长今.S01", "大长今.S02"].map(file_name => ({ file_name })));
    search.mockResolvedValue([tv]);
    expect(await send("https://pan.quark.cn/s/test")).toContain("选择导入的季");
    await send("2");
    expect(await active()).toMatchObject([{ connectedStorageId: "q", season: { seasonNumber: 2 } }]);
  });

  it("normalizes a 115 alias and does not re-subscribe to an existing finished import", async () => {
    const { send, sent, active, bot } = await fixture();
    const message = "/import https://anxia.com/s/sample?password=abcd | movie:333";
    await send(message);
    const [run] = await active();
    expect(run).toMatchObject({ connectedStorageId: "p", workflowRun: { suppliedShare: { provider: "pan115", password: "abcd" } } });
    await repo.saveWorkflowRunSnapshot({ ...run!, workflowRun: { ...run!.workflowRun, status: "succeeded", finishedAt: new Date().toISOString() } });
    await bot.notifyCompleted();
    expect(await send(message)).toContain("已完成，未重复提交");
    const count = sent.length;
    await bot.notifyCompleted();
    expect(sent).toHaveLength(count);
    expect(sent.join("")).not.toMatch(/abcd|sample|password|https:/);
  });
});
