import fs from "node:fs";
import path from "node:path";
import type { WorkflowRunState, WorkflowRunView } from "@chat-sop/sop-kernel";

type Proposal = { proposalTitle?: string; proposalPath?: string };
type ProposalIndex = { signature: string; entries: Map<string, Proposal> };
const indexes = new Map<string, ProposalIndex>();
const proposalFiles = new Map<string, { signature: string; proposal: Proposal }>();

function regularFile(file: string): string {
  const stat = fs.lstatSync(file);
  if (!stat.isFile()) throw new Error("Expected a regular file");
  return [stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(":");
}

function openProposalFile(file: string): number {
  const descriptor = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    if (!fs.fstatSync(descriptor).isFile() || fs.realpathSync(file) !== file) throw new Error("Expected a regular proposal file");
    return descriptor;
  } catch (error) {
    fs.closeSync(descriptor);
    throw error;
  }
}

function cleanProposalTitle(input: string): string {
  return input.trim().replace(/^提案\s*[:：]\s*/, "").trim();
}

function loadIndex(directory: string): Map<string, Proposal> {
  const file = path.join(directory, "INDEX.md");
  try {
    const signature = regularFile(file);
    const cached = indexes.get(directory);
    if (cached?.signature === signature) return cached.entries;
    const entries = new Map<string, Proposal>();
    const descriptor = openProposalFile(file);
    let source: string;
    try { source = fs.readFileSync(descriptor, "utf8"); } finally { fs.closeSync(descriptor); }
    for (const line of source.split(/\r?\n/)) {
      const row = line.match(/^\s*\|\s*`([\w-]+)`\s*\|\s*\[(.+?)\]\(([^)]+)\)\s*\|/);
      if (!row) continue;
      const [, id, title, link] = row;
      if (!/^[\w-]+\.md$/.test(link)) continue;
      const proposalTitle = cleanProposalTitle(title);
      if (proposalTitle) entries.set(id, { proposalTitle, proposalPath: path.join(directory, link) });
    }
    indexes.set(directory, { signature, entries });
    return entries;
  } catch {
    indexes.delete(directory);
    return new Map();
  }
}

function readProposalHeader(file: string): string | undefined {
  const descriptor = openProposalFile(file);
  try {
    const buffer = Buffer.alloc(4096);
    let header = "";
    let bytes = 0;
    const decoder = new TextDecoder();
    while (bytes < 65536 && header.split("\n").length <= 40) {
      const count = fs.readSync(descriptor, buffer);
      if (!count) {
        header += decoder.decode();
        break;
      }
      bytes += count;
      header += decoder.decode(buffer.subarray(0, count), { stream: true });
    }
    for (const line of header.split(/\r?\n/).slice(0, 40)) {
      const match = /^#\s+(.+)$/.exec(line);
      if (match) return cleanProposalTitle(match[1]);
    }
    return undefined;
  } finally {
    fs.closeSync(descriptor);
  }
}

/** Instantiate once per list/SSE snapshot so the index is checked once per response. */
export function createWorkflowProposalResolver(): (proposalId?: string) => Proposal {
  const configured = process.env.TEDCUB_PROPOSALS_DIR || "/home/martin/文档/Tedcub/proposals";
  let directory: string | undefined;
  let entries: Map<string, Proposal> | undefined;
  return (proposalId) => {
    if (!proposalId || !/^[\w-]+$/.test(proposalId)) return {};
    if (!entries) {
      try { directory = fs.realpathSync(configured); } catch { /* Proposals are optional. */ }
      entries = directory ? loadIndex(directory) : new Map();
    }
    const checkIndexedPath = (indexed: Proposal): Proposal => {
      // Recheck the linked path so a replaced file cannot expose a symlink target.
      if (!indexed.proposalPath) return indexed;
      try { regularFile(indexed.proposalPath); return indexed; } catch { return { proposalTitle: indexed.proposalTitle }; }
    };
    const indexed = entries.get(proposalId);
    if (indexed) return checkIndexedPath(indexed);
    if (!directory) return {};
    const file = path.join(directory, `${proposalId}.md`);
    try {
      const signature = regularFile(file);
      const cached = proposalFiles.get(file);
      if (cached?.signature === signature) return cached.proposal;
      const proposalTitle = readProposalHeader(file);
      const proposal = { ...(proposalTitle ? { proposalTitle } : {}), proposalPath: file };
      proposalFiles.set(file, { signature, proposal });
      return proposal;
    } catch {
      proposalFiles.delete(file);
      if (!/^\d{8}-\d{4}$/.test(proposalId)) return {};
      const matches = [...entries].filter(([id]) => id.startsWith(`${proposalId}-`));
      return matches.length === 1 ? checkIndexedPath(matches[0][1]) : {};
    }
  };
}

export function resolveWorkflowProposal(proposalId?: string): Proposal {
  return createWorkflowProposalResolver()(proposalId);
}

export function truncateWorkflowTitle(title: string, length = 24): string {
  return Array.from(title).slice(0, length).join("").trimEnd();
}

export function deriveWorkflowShortTitle(task: string, proposalTitle?: string): string {
  const cleaned = (typeof task === "string" ? task.trim() : "")
    .replace(/^(?:请\s*)?(?:帮我\s*)?(?:完整\s*)?(?:按要求\s*)?(?:按|实施|实现|执行|完成|落实)\s*(?:(?:已批准|定稿|轻量优化)\s*)*提案\s*[\w-]+\s*[:：，、.\s-]*/u, "")
    .replace(/^(?:请\s*)?(?:帮我\s*)?(?:按要求\s*)?(?:(?:实施|实现|执行|完成|落实)\s*以下(?:的)?(?:任务|需求|改动)|任务目标|本轮任务)\s*[:：，、.\s-]*/u, "")
    .replace(/^(?:请\s*(?:帮我\s*)?(?:实现|完成|实施|执行|修复|添加|开发)\s*|(?:实施|实现|执行|完成|落实)\s*)/u, "")
    .replace(/^[:：，、.\s]+/u, "")
    .replace(/^[（(](?:高优快修|完整提案[^）)]*|\/[^）)]*)[）)]\s*[:：]?\s*/u, "")
    .replace(/^[（(]/u, "");
  const short = cleaned.split(/[\n。！？；]/u)
    .map((part) => part.trim()
      .replace(/^(?:【[^】]+】\s*|的模块\s*[\w一二三四五六七八九十]+\s*[:：]\s*)/u, ""))
    .find((part) => part &&
      !/^(?:与母房派单验收项|的[一二三四五六七八九十]+(?:大|项)核心(?:模块|优化)|(?:一句话|核心改动|目标)[:：]?)[：:]?$/u.test(part) &&
      !/^(?:请)?(?:阅读|读取|读|详见|参见)\s*[「（(]?(?:\/|https?:)/u.test(part));
  return truncateWorkflowTitle((short || proposalTitle || "").replace(/\s+/g, " ").trim());
}

export function toWorkflowRunView(
  run: WorkflowRunState,
  resolveProposal = resolveWorkflowProposal,
): WorkflowRunView {
  const proposal = resolveProposal(run.proposalId);
  const proposalTitle = run.proposalTitle?.trim() || proposal.proposalTitle;
  const title = truncateWorkflowTitle(run.title?.trim().replace(/\s+/g, " ") || "") ||
    deriveWorkflowShortTitle(run.task, proposalTitle) || run.runId;
  return {
    ...structuredClone(run),
    title,
    ...(proposalTitle ? { proposalTitle } : {}),
    displayTitle: title,
    ...(proposal.proposalPath ? { proposalPath: proposal.proposalPath } : {}),
  };
}

export function formatWorkflowDisplayLabel(run: WorkflowRunState): string {
  const view = "displayTitle" in run ? run as WorkflowRunView : toWorkflowRunView(run);
  const proposal = view.proposalTitle && view.proposalTitle !== view.displayTitle
    ? ` · 提案《${view.proposalTitle}》`
    : "";
  return `《${view.displayTitle}》（${view.runId}）${proposal}`;
}
