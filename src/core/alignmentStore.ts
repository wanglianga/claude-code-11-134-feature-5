/**
 * 对齐台文档操作（纯函数）：导入、求解、确认、锁定、复核、编辑、平移。
 * React 无关，便于单测；UI 层的 hook 只负责状态承载与持久化。
 */
import type { Cue, Ms } from './types';
import {
  detectDrift,
  markGroupsForReview,
  reconfirmGroup,
  solveAlignment,
  validateAlignment,
  validateLocks,
  recomputeGroupCost,
  type AlignmentIssue,
} from './alignment';
import { validateTrack } from './time';
import { uid } from './uid';
import { ZERO, add, type Rational } from './rational';
import type {
  AlignmentCostParams,
  AlignmentDoc,
  AlignmentGroup,
  AlignmentTrack,
  BacktraceMode,
  TrackSide,
} from './alignmentTypes';
import { DEFAULT_ALIGNMENT_PARAMS } from './alignmentTypes';

export function createEmptyAlignmentDoc(now = Date.now()): AlignmentDoc {
  return {
    version: 1,
    source: null,
    translation: null,
    params: { ...DEFAULT_ALIGNMENT_PARAMS },
    groups: [],
    backtraceMode: 'full-table',
    updatedAt: now,
  };
}

export function isReady(doc: AlignmentDoc): boolean {
  return Boolean(doc.source && doc.translation);
}

/** 导入/替换一条轨：保留轨身份；旧组中引用失效句的组标记待复核（不自动接回）。 */
export function importTrack(doc: AlignmentDoc, side: TrackSide, track: AlignmentTrack, now = Date.now()): AlignmentDoc {
  const next: AlignmentDoc = { ...doc, [side]: track, updatedAt: now };
  if (next.groups.length === 0) return next;
  // 新轨的句 id 全部重新生成，旧组对该侧的引用必然失效 → 全部待复核，等待人工处理
  return {
    ...next,
    groups: next.groups.map((g) =>
      (side === 'source' && g.sourceIds.length > 0) || (side === 'translation' && g.translationIds.length > 0)
        ? { ...g, needsReview: true }
        : g,
    ),
  };
}

export function setParams(doc: AlignmentDoc, patch: Partial<AlignmentCostParams>, now = Date.now()): AlignmentDoc {
  const params: AlignmentCostParams = {
    lengthWeight: Math.max(0, Math.round(patch.lengthWeight ?? doc.params.lengthWeight)),
    gapPenalty: Math.max(0, Math.round(patch.gapPenalty ?? doc.params.gapPenalty)),
  };
  return { ...doc, params, updatedAt: now };
}

export function setBacktraceMode(doc: AlignmentDoc, mode: BacktraceMode, now = Date.now()): AlignmentDoc {
  return { ...doc, backtraceMode: mode, updatedAt: now };
}

export interface SolveOutcome {
  doc: AlignmentDoc;
  totalCost: Rational;
  stats?: import('./alignmentTypes').AlignmentStats;
  table?: import('./alignmentTypes').DpCell[][] | null;
  issue?: string;
}

/**
 * 运行对齐求解：锁组作为硬约束保留，其余组重新生成为未确认候选；
 * 已确认但未锁的旧组在重新求解时被候选替换（参数/轨迹已变，需重新人工确认）。
 */
export function runSolve(doc: AlignmentDoc, now = Date.now()): SolveOutcome {
  if (!doc.source || !doc.translation) return { doc, totalCost: ZERO, issue: '请先导入源轨与译轨' };
  const locked = doc.groups.filter((g) => g.locked);
  try {
    const solution = solveAlignment(doc.source, doc.translation, doc.params, {
      mode: doc.backtraceMode,
      locked,
      now,
    });
    return {
      doc: { ...doc, groups: solution.groups, updatedAt: now },
      totalCost: solution.totalCost,
      stats: solution.stats,
      table: solution.table,
    };
  } catch (err) {
    return { doc, totalCost: ZERO, issue: (err as Error).message };
  }
}

/** 不改变分组，仅按当前轨与参数刷新全部组的费用快照。 */
export function refreshCosts(doc: AlignmentDoc, now = Date.now()): AlignmentDoc {
  if (!doc.source || !doc.translation) return doc;
  return {
    ...doc,
    groups: doc.groups.map((g) => ({ ...g, cost: recomputeGroupCost(doc, g) })),
    updatedAt: now,
  };
}

/** 确认候选组：建立关联并把依据刷新为当前双轨内容。 */
export function confirmGroup(doc: AlignmentDoc, groupId: string, now = Date.now()): AlignmentDoc {
  return reconfirmGroup(doc, groupId, now);
}

/** 锁定/解锁；冲突锁拒绝并返回错误，不静默替换。 */
export function setGroupLocked(doc: AlignmentDoc, groupId: string, locked: boolean): { doc: AlignmentDoc; error?: string } {
  if (!doc.source || !doc.translation) return { doc, error: '双轨未导入' };
  const target = doc.groups.find((g) => g.id === groupId);
  if (!target) return { doc, error: '未找到该对齐组' };
  if (!locked) {
    return { doc: { ...doc, groups: doc.groups.map((g) => (g.id === groupId ? { ...g, locked: false } : g)) } };
  }
  const candidateLocked = doc.groups.filter((g) => g.locked || g.id === groupId);
  const validation = validateLocks(doc.source, doc.translation, candidateLocked);
  if (!validation.ok) return { doc, error: validation.error };
  return {
    doc: {
      ...doc,
      groups: doc.groups.map((g) => (g.id === groupId ? { ...g, locked: true, confirmed: true } : g)),
    },
  };
}

/** 复核通过（依据刷新、清除待复核）；依据句缺失时抛错由 UI 提示。 */
export function reviewGroup(doc: AlignmentDoc, groupId: string, now = Date.now()): { doc: AlignmentDoc; error?: string } {
  try {
    return { doc: reconfirmGroup(doc, groupId, now) };
  } catch (err) {
    return { doc, error: (err as Error).message };
  }
}

/** 删除组：锁定组必须先解锁。 */
export function removeGroup(doc: AlignmentDoc, groupId: string): { doc: AlignmentDoc; error?: string } {
  const target = doc.groups.find((g) => g.id === groupId);
  if (!target) return { doc, error: '未找到该对齐组' };
  if (target.locked) return { doc, error: '锁定组不能删除，请先解锁' };
  return { doc: { ...doc, groups: doc.groups.filter((g) => g.id !== groupId) } };
}

/** 编辑轨内单句文字或时间；同轨不重叠校验失败则拒绝；成功后受影响组进入待复核。 */
export function editTrackCue(
  doc: AlignmentDoc,
  side: TrackSide,
  cueId: string,
  patch: { startMs?: Ms; endMs?: Ms; text?: string },
  mediaDurationMs = 0,
  now = Date.now(),
): { doc: AlignmentDoc; error?: string } {
  const track = side === 'source' ? doc.source : doc.translation;
  if (!track) return { doc, error: '该轨尚未导入' };
  const target = track.cues.find((c) => c.id === cueId);
  if (!target) return { doc, error: '未找到该字幕' };
  const candidate: Cue = {
    ...target,
    startMs: patch.startMs ?? target.startMs,
    endMs: patch.endMs ?? target.endMs,
    text: patch.text ?? target.text,
  };
  const issues = validateTrack(
    track.cues.map((c) => (c.id === cueId ? candidate : c)),
    mediaDurationMs,
  );
  if (issues.length > 0) return { doc, error: issues[0].message };
  const nextTrack: AlignmentTrack = { ...track, cues: track.cues.map((c) => (c.id === cueId ? candidate : c)) };
  const nextDoc: AlignmentDoc = { ...doc, [side]: nextTrack, updatedAt: now };
  return { doc: markGroupsForReview(nextDoc, [cueId]) };
}

/** 依据漂移巡检：把文字/时间已变化的组统一置为待复核（加载/重读后调用）。 */
export function syncDriftFlags(doc: AlignmentDoc, now = Date.now()): AlignmentDoc {
  const drifted = new Set(detectDrift(doc));
  if (drifted.size === 0) return doc;
  return {
    ...doc,
    groups: doc.groups.map((g) => (drifted.has(g.id) ? { ...g, needsReview: true } : g)),
    updatedAt: now,
  };
}

export function docIssues(doc: AlignmentDoc): AlignmentIssue[] {
  if (!doc.source || !doc.translation) return [];
  return validateAlignment(doc);
}

/** 全部组费用求和（精确）。 */
export function sumGroupCosts(groups: AlignmentGroup[]): Rational {
  let acc = ZERO;
  for (const g of groups) acc = add(acc, g.cost.total);
  return acc;
}

/** 生成一条调试用轨（样例/测试夹具复用）。 */
export function buildTrack(
  side: TrackSide,
  originName: string,
  rows: Array<[Ms, Ms, string]>,
  format = 'fixture',
  now = 0,
): AlignmentTrack {
  return {
    side,
    trackId: uid('track'),
    originName,
    format,
    importedAt: now,
    cues: rows.map(([startMs, endMs, text]) => ({
      id: uid(side === 'source' ? 'srcue' : 'trcue'),
      startMs,
      endMs,
      text,
      source: { kind: 'original' as const },
    })),
  };
}
