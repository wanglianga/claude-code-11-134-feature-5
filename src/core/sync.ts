/**
 * 已确认组的同步拖时（纯函数规划 + 提交校验）。
 *
 * 规则：
 *  - 只能对「已确认」组显式执行；候选/待复核组不允许同步平移。
 *  - 组内每一句的入/出点都按同一个整数毫秒平移量移动（保持时长）。
 *  - 平移后仍逐轨校验：非负、end>start、同轨半开区间不重叠（相邻端点允许）。
 *  - 任一轨任一约束失败 → 整组拒绝，不产生部分移动。
 */
import type { Cue, Ms } from './types';
import { assertIntegerDelta } from './alignment';
import type { AlignmentDoc, AlignmentGroup, AlignmentTrack, TrackSide } from './alignmentTypes';

export interface SyncShiftPlan {
  groupId: string;
  deltaMs: Ms;
  /** 受影响句（轨内 id → 旧/新区间） */
  changes: Array<{
    side: TrackSide;
    cueId: string;
    oldStartMs: Ms;
    oldEndMs: Ms;
    newStartMs: Ms;
    newEndMs: Ms;
  }>;
  /** 平移后的两条轨（未变化句保持原引用） */
  source: AlignmentTrack;
  translation: AlignmentTrack;
  rejected: boolean;
  reason?: string;
}

function shiftTrackCues(track: AlignmentTrack, moved: Map<string, Ms>): AlignmentTrack {
  return {
    ...track,
    cues: track.cues.map((c) => {
      const d = moved.get(c.id);
      return d === undefined ? c : { ...c, startMs: c.startMs + d, endMs: c.endMs + d };
    }),
  };
}

function validateTrackIntervals(cues: readonly Cue[]): string | null {
  for (const c of cues) {
    if (!Number.isInteger(c.startMs) || !Number.isInteger(c.endMs)) return `句 ${c.id} 时间不是整数毫秒`;
    if (c.startMs < 0) return `句 ${c.id} 平移后入点为负（${c.startMs}ms）`;
    if (c.endMs <= c.startMs) return `句 ${c.id} 平移后出点不大于入点`;
  }
  for (let i = 1; i < cues.length; i += 1) {
    const prev = cues[i - 1];
    const cur = cues[i];
    if (prev.endMs > cur.startMs) {
      return `同轨重叠：${prev.id}[${prev.startMs},${prev.endMs}) 与 ${cur.id}[${cur.startMs},${cur.endMs})`;
    }
  }
  return null;
}

/** 规划一次组同步平移；不修改入参文档。 */
export function planGroupShift(doc: AlignmentDoc, groupId: string, deltaMs: Ms): SyncShiftPlan {
  if (!doc.source || !doc.translation) {
    return rejected(groupId, deltaMs, [], doc.source ?? null, doc.translation ?? null, '双轨未导入，无法同步平移');
  }
  const group = doc.groups.find((g) => g.id === groupId);
  if (!group) return rejected(groupId, deltaMs, [], doc.source, doc.translation, '未找到要平移的对齐组');
  if (!group.confirmed) {
    return rejected(groupId, deltaMs, [], doc.source, doc.translation, '只能对已确认组执行同步拖时（请先确认该组关联）');
  }
  try {
    assertIntegerDelta(deltaMs);
  } catch (err) {
    return rejected(groupId, deltaMs, [], doc.source, doc.translation, (err as Error).message);
  }

  const sourceMoved = new Map<string, Ms>();
  const translationMoved = new Map<string, Ms>();
  const changes: SyncShiftPlan['changes'] = [];
  const record = (side: TrackSide, track: AlignmentTrack, ids: string[], moved: Map<string, Ms>): string | null => {
    for (const id of ids) {
      const cue = track.cues.find((c) => c.id === id);
      if (!cue) return `组引用的 ${side} 轨句 ${id} 不存在`;
      moved.set(id, deltaMs);
      changes.push({
        side,
        cueId: id,
        oldStartMs: cue.startMs,
        oldEndMs: cue.endMs,
        newStartMs: cue.startMs + deltaMs,
        newEndMs: cue.endMs + deltaMs,
      });
    }
    return null;
  };
  const errS = record('source', doc.source, group.sourceIds, sourceMoved);
  if (errS) return rejected(groupId, deltaMs, changes, doc.source, doc.translation, errS);
  const errT = record('translation', doc.translation, group.translationIds, translationMoved);
  if (errT) return rejected(groupId, deltaMs, changes, doc.source, doc.translation, errT);

  const nextSource = shiftTrackCues(doc.source, sourceMoved);
  const nextTranslation = shiftTrackCues(doc.translation, translationMoved);

  const sIssue = validateTrackIntervals(nextSource.cues);
  if (sIssue) return rejected(groupId, deltaMs, changes, nextSource, nextTranslation, `源轨校验失败：${sIssue}；整组拒绝`);
  const tIssue = validateTrackIntervals(nextTranslation.cues);
  if (tIssue) return rejected(groupId, deltaMs, changes, nextSource, nextTranslation, `译轨校验失败：${tIssue}；整组拒绝`);

  return {
    groupId,
    deltaMs,
    changes,
    source: nextSource,
    translation: nextTranslation,
    rejected: false,
  };
}

function rejected(
  groupId: string,
  deltaMs: Ms,
  changes: SyncShiftPlan['changes'],
  source: AlignmentTrack | null,
  translation: AlignmentTrack | null,
  reason: string,
): SyncShiftPlan {
  return {
    groupId,
    deltaMs,
    changes,
    source: source ?? {
      side: 'source',
      trackId: '',
      originName: '',
      format: '',
      importedAt: 0,
      cues: [],
    },
    translation: translation ?? {
      side: 'translation',
      trackId: '',
      originName: '',
      format: '',
      importedAt: 0,
      cues: [],
    },
    rejected: true,
    reason,
  };
}

/** 应用平移计划到文档（调用前必须检查 !rejected），返回新文档；受影响组保持原关系并进入待复核。 */
export function applyGroupShift(doc: AlignmentDoc, plan: SyncShiftPlan, now = Date.now()): AlignmentDoc {
  if (plan.rejected) throw new Error(plan.reason ?? '平移计划已被拒绝');
  if (!doc.source || !doc.translation) throw new Error('双轨未导入');
  // 每句恰入一组，因此只有被平移组自身的依据发生漂移
  const groups = doc.groups.map((g) => (g.id === plan.groupId ? { ...g, needsReview: true } : g));
  return {
    ...doc,
    source: plan.source,
    translation: plan.translation,
    groups,
    updatedAt: now,
  };
}

/** 组内任一侧最早入点（试听定位起点）。 */
export function groupStartMs(group: AlignmentGroup, doc: AlignmentDoc): Ms | null {
  if (!doc.source || !doc.translation) return null;
  const starts: number[] = [];
  for (const id of group.sourceIds) {
    const c = doc.source.cues.find((x) => x.id === id);
    if (c) starts.push(c.startMs);
  }
  for (const id of group.translationIds) {
    const c = doc.translation.cues.find((x) => x.id === id);
    if (c) starts.push(c.startMs);
  }
  return starts.length ? Math.min(...starts) : null;
}
