import {
  createTmdbSearchProvider, createTmdbMetadataProvider, sortDrivesByOrder, DRIVE_SPACE_CACHE_TTL_MS, formatDriveSpaceSummary,
  type MediaSearchCandidate, type WorkflowRepository,
} from "@media-track/workflow";
import { getOwnerAccountId } from "./agent-api/owner";
import {
  getAccountDriveOrder, getAccountScopedSettings, getTmdbAccesses, getWorkflowRepository, queueCandidateTracking,
} from "./workflow-runtime";
import { importShare, ImportRequestError, type ShareImportInput } from "./share-import";
import {
  BOT_DRIVES, isBotDrive, type BotResult, type Candidate, type SearchInput, type TelegramRuntime,
} from "./telegram/commands";
import { describeDrives, describeRun, displayName, driveName, finished, STATUS, type Drive } from "./telegram/views";

async function botDrives(repo: WorkflowRepository, owner: string): Promise<Drive[]> {
  const [rows, order] = await Promise.all([repo.listConnectedStorages(owner), getAccountDriveOrder(owner, repo)]);
  return sortDrivesByOrder(rows, order).flatMap(({ id, provider, label, status }) =>
    isBotDrive(provider) ? [{ id, provider, label, status }] : []);
}

function storageChoice(drive: Pick<Drive, "id" | "provider" | "label">): Candidate {
  return { type: "storage", storageId: drive.id, label: driveName(drive) };
}

function importConflict(error: ImportRequestError, input: ShareImportInput): BotResult {
  const { storages, titles, seasons, candidates, workflowRunId } = error.details;
  const resumeInput = { ...input };
  if (error.resume) {
    resumeInput.storageId = error.resume.storageId;
    if (error.resume.season) resumeInput.season = error.resume.season;
  }
  const resume = { kind: "import" as const, input: resumeInput };
  if (storages) {
    if (input.storageId) return { text: "指定的网盘不可用或与链接不匹配，请用 /drives 检查后重发。" };
    const options = storages.flatMap(({ id, label, provider }) =>
      isBotDrive(provider) ? [storageChoice({ id, label, provider })] : []);
    return options.length
      ? { text: "选择接收分享的网盘", candidates: options }
      : { text: "没有可用的同品牌网盘，请用 /drives 检查连接。" };
  }
  if (titles?.length) {
    const options: Candidate[] = [];
    for (const title of titles) {
      const numbers = new Set(error.resume?.hints?.filter(h => h.query === title && h.season).map(h => h.season));
      if (!numbers.size || input.season) options.push({ type: "title", title });
      else for (const season of numbers) if (season) options.push({ type: "title", title, season });
    }
    return { text: "分享中有多部作品，选择本次导入的作品", candidates: options, resume };
  }
  if (seasons?.length) {
    return { text: "选择导入的季", candidates: seasons.map(season => ({ type: "season", season })), resume };
  }
  if (candidates?.length) {
    const choices = candidates.filter(c => !resumeInput.season || c.type === "tv");
    if (choices.length) return { text: "确认分享对应的影视作品", candidates: choices, resume };
  }
  if (workflowRunId) return { text: "这部作品已有任务在运行，当前分享未提交。可用 /status 查看进度。" };
  if (error.status === 422) return { text: "无法读取分享，请检查链接、提取码和网盘登录状态。也可发送 /import 链接 | 片名。" };
  if (error.status === 400) return { text: "导入参数无效。示例 /import 链接 | 大长今 | s1" };
  return { text: "无法确定作品，请补充片名。例如 /import 链接 | 大长今 | s1" };
}

function matchesTitle(result: MediaSearchCandidate, query: string) {
  const normalized = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ");
  return [result.title, result.originalTitle].some(title => title && normalized(title) === normalized(query));
}

async function searchOrQueue(input: SearchInput, owner: string, drives: Drive[]): Promise<BotResult> {
  const ready = drives.filter(d => d.status === "active"
    && (!input.provider || d.provider === input.provider)
    && (!input.storageId || d.id === input.storageId));
  if (!ready.length) {
    const target = input.provider ? BOT_DRIVES[input.provider] : input.storageId ? "所选" : "夸克或 115";
    return { text: `${target}网盘不可用，请用 /drives 检查连接。` };
  }
  const target = { ...input };
  const accesses = () => getTmdbAccesses(getAccountScopedSettings(owner));
  if (!target.tmdbId) {
    // One title search, no serial details requests for the other TV candidates.
    const provider = createTmdbSearchProvider(await accesses(), { tvDetailsLimit: 0 });
    const matches = (await provider.searchMedia({ query: target.query }))
      .filter(c => (!target.type || c.mediaType === target.type) && (!target.year || c.year === target.year));
    if (!matches.length) return { text: "未找到匹配作品。请检查片名、年份或类型后重试。" };
    const exact = matches.filter(c => matchesTitle(c, target.query));
    if (target.preview || exact.length !== 1) {
      const ranked = [...exact, ...matches.filter(c => !exact.includes(c))];
      return {
        text: "选择要获取的作品",
        candidates: ranked.map(c => ({ type: c.mediaType, title: c.title, year: c.year, tmdbId: c.tmdbId })),
      };
    }
    const best = exact[0]!;
    target.tmdbId = best.tmdbId;
    target.type = best.mediaType;
    target.query = best.title;
  }
  if (!target.type) return { text: "缺少作品类型，请重新发送片名。" };
  const name = `《${displayName(target.query)}》`;
  const resume = { kind: "acquire" as const, input: target };
  if (target.type === "tv" && !target.season) {
    if (target.preview) {
      const details = await createTmdbMetadataProvider(await accesses()).getTvDetails(target.tmdbId);
      const seasons = (details.seasons ?? []).map(s => s.season_number ?? 0).filter(n => n > 0 && n <= 200);
      if (seasons.length > 1) {
        return { text: `${name}选择要获取的季`, candidates: seasons.map(season => ({ type: "season", season })), resume };
      }
      target.season = seasons[0] ?? 1;
    } else target.season = 1;
  }
  const heading = name + (target.type === "movie" ? " 电影" : ` 第 ${target.season} 季`);
  if (ready.length > 1 && !target.automatic && (target.preview || target.provider)) {
    const options = ready.map(storageChoice);
    if (!target.provider) options.unshift({ type: "auto", label: `自动选择（${ready.map(d => driveName(d)).join("、")}）` });
    return { text: `${heading}\n选择目标网盘`, candidates: options, resume };
  }
  const candidateId = target.type === "movie" ? `tmdb_movie_${target.tmdbId}` : `tmdb_tv_${target.tmdbId}_s${target.season}`;
  const result = await queueCandidateTracking(candidateId, ready[0]!.id, owner, ready.map(d => d.id));
  if (result.status === "unsupported") return { text: `${heading}\n暂时无法提交，请检查网盘连接和作品信息。` };
  if (result.status === "already_tracked") return { text: `${heading}\n已在追踪，无需重复提交。` };
  const destination = ready.length > 1 ? "自动选盘" : driveName(ready[0]!);
  return {
    text: `${heading}\n${result.status === "queued" ? `已排队 · ${destination}` : "已有任务在运行，未重复提交"}。完成后通知。`,
    ...(result.workflowRunId ? { workflowRunId: result.workflowRunId } : {}),
  };
}

export async function createTelegramRuntime(): Promise<TelegramRuntime> {
  const repo = getWorkflowRepository();
  const owner = await getOwnerAccountId();
  const drives = () => botDrives(repo, owner);
  return {
    get: key => repo.getAccountSetting(owner, key),
    set: (key, value) => repo.setAccountSetting(owner, key, value),
    async importShare(input) {
      try {
        const result = await importShare(input, owner);
        const terminal = finished(result.workflowStatus);
        const name = `《${displayName(result.title)}》`;
        return {
          text: `${name}\n${result.status === "existing" ? "已有导入任务 · " : ""}${STATUS[result.workflowStatus]}${terminal ? "，未重复提交。" : "，完成后通知。"}`,
          workflowRunId: result.workflowRunId, terminal,
        };
      } catch (error) {
        if (error instanceof ImportRequestError) return importConflict(error, input);
        return { text: "导入暂时失败，请检查网盘和影视信息配置后重试。" };
      }
    },
    async acquire(input) {
      try { return await searchOrQueue(input, owner, await drives()); }
      catch { return { text: "获取失败，请检查片名、季数和服务配置后重试。" }; }
    },
    async drives() {
      const rows = await drives();
      // Use only fresh cached capacities. Opening the menu never logs in or probes a drive.
      await Promise.all(rows.map(async drive => {
        if (drive.status !== "active") return;
        const space = await repo.getDriveSpaceCache?.(drive.id).catch(() => null);
        if (space && Date.now() - Date.parse(space.probedAt) < DRIVE_SPACE_CACHE_TTL_MS) {
          drive.capacity = formatDriveSpaceSummary(space).badgeText;
        }
      }));
      return describeDrives(rows);
    },
    async status(id, latestId) {
      const available = await drives();
      if (id) {
        const run = await repo.getWorkflowRunSnapshot(id, owner);
        if (!run) return { text: "任务不存在或已清理。", terminal: true };
        return { text: describeRun(run, available), terminal: finished(run.workflowRun.status) };
      }
      const active = (await repo.listActiveWorkflowRuns(owner)).filter(run => run.workflowRun.kind !== "staging_recovery"
        && available.some(d => d.id === run.connectedStorageId));
      const lines = active.slice(0, 10).map(run => describeRun(run, available));
      if (active.length > 10) lines.push(`另有 ${active.length - 10} 项任务，请在网页「活动」中查看。`);
      if (latestId && !active.some(run => run.workflowRun.id === latestId)) {
        const last = await repo.getWorkflowRunSnapshot(latestId, owner);
        if (last) lines.push(`最近提交\n${describeRun(last, available)}`);
      }
      return { text: lines.join("\n\n") || "当前没有运行中的任务。" };
    },
  };
}
