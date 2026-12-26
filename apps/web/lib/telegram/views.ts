import type { ConnectedStorage, PersistedWorkflowRunSnapshot, WorkflowStatus } from "@media-track/workflow";
import { BOT_DRIVES, isBotDrive, type BotDrive } from "./commands";

export type Drive = Pick<ConnectedStorage, "id" | "label" | "status"> & { provider: BotDrive; capacity?: string };

export function displayName(value: string): string {
  return value.replace(/https?:\/\/\S+/gi, "")
    .replace(/(?:提取码|访问码|密码|passcode|password|cookie|token)\s*[:：=]?\s*\S+/gi, "")
    .replace(/[\r\n\t\u202a-\u202e\u2066-\u2069]/g, " ").trim().slice(0, 90) || "未命名";
}

export function driveName(drive: Pick<Drive, "provider" | "label">): string {
  const brand = BOT_DRIVES[drive.provider];
  const label = drive.label?.trim();
  return label && label !== brand && label !== brand + "网盘" ? `${brand}（${displayName(label)}）` : brand;
}

export function describeDrives(drives: Drive[]): string {
  const lines = drives.map(d =>
    [driveName(d), d.status === "active" ? "已连接" : "需重新登录", d.capacity].filter(Boolean).join(" · "));
  for (const [provider, name] of Object.entries(BOT_DRIVES)) {
    if (!drives.some(d => d.provider === provider)) lines.push(`${name} · 未连接`);
  }
  const ready = drives.filter(d => d.status === "active");
  const hint = ready.length
    ? `自动获取按网盘优先级选择。可用 /get 片名 | ${BOT_DRIVES[ready[0]!.provider]} 指定网盘。`
    : "请先在网页设置中连接夸克或 115。";
  return [...lines, "", hint].join("\n");
}

export const STATUS: Record<WorkflowStatus, string> = {
  queued: "排队中", running: "进行中", reserved: "已预订",
  succeeded: "已完成", partial: "部分完成", failed: "失败", no_coverage: "未找到可用资源",
};

const PHASE: Record<string, string> = {
  search: "搜索资源", pick: "筛选资源", transfer: "转存中", verify: "核对文件",
  organize: "整理中", mark: "记录入库", finalize: "完成检查",
};

export function finished(status: WorkflowStatus) {
  return status !== "queued" && status !== "running" && status !== "reserved";
}

/** Render structured fields only. Provider errors, notifications and progress
 * activity may contain raw paths, credentials or untrusted share descriptions. */
export function describeRun(run: PersistedWorkflowRunSnapshot, drives: Drive[]): string {
  const { title, season, workflowRun, obtainedEpisodes } = run;
  const { status, progress, suppliedShare } = workflowRun;
  const tv = title.type !== "movie";
  const heading = `《${displayName(title.title)}》${title.year ? `（${title.year}）` : ""}${tv ? ` 第 ${season.seasonNumber} 季` : " 电影"}`;
  const drive = drives.find(d => d.id === run.connectedStorageId);
  const name = drive ? driveName(drive) : suppliedShare && isBotDrive(suppliedShare.provider)
    ? BOT_DRIVES[suppliedShare.provider] : undefined;
  const scope = (workflowRun.allowedStorageIds?.length ?? 0) > 1 ? "自动选盘" : name;
  const parts = [STATUS[status], scope];
  if (status === "running" && progress) {
    const percent = Math.round(Math.min(100, Math.max(0, progress.percent)));
    parts.push(`${PHASE[progress.phase] ?? "处理中"} ${percent}%`);
    if (tv && progress.needed) parts.push(`本次已获取 ${progress.obtained ?? 0}/${progress.needed} 集`);
  } else if (status === "queued" && workflowRun.autoRequeueCount) {
    parts.push("等待自动重试");
  } else if (tv && finished(status) && obtainedEpisodes.length) {
    parts.push(`已入库 ${obtainedEpisodes.length} 集`);
  }
  const lines = [heading, parts.filter(Boolean).join(" · ")];
  if (status === "failed") lines.push("可在网页「活动」中查看原因并重试。");
  if (status === "no_coverage") lines.push(suppliedShare ? "请核对分享内容和提取码。" : "也可以直接发送夸克或 115 分享链接。");
  return lines.join("\n");
}
