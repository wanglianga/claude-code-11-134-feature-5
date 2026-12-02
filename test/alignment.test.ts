import { describe, expect, it } from 'vitest';
import {
  ZERO,
  abs,
  add,
  compare,
  equal,
  fromInt,
  make,
  mulInt,
  sub,
  toNumber,
} from '../src/core/rational';
import {
  STEP_DELTA,
  assertIntegerDelta,
  cueCenter,
  detectDrift,
  markGroupsForReview,
  reconfirmGroup,
  solveAlignment,
  spanCenter,
  stepCost,
  totalGraphemes,
  validateAlignment,
  validateLocks,
} from '../src/core/alignment';
import {
  confirmGroup,
  docIssues,
  editTrackCue,
  runSolve,
  setGroupLocked,
  syncDriftFlags,
} from '../src/core/alignmentStore';
import {
  SAMPLE_EXPECTED_KINDS,
  createLongTracks,
  createSampleAlignmentDoc,
  createSampleSourceTrack,
  createSampleTranslationTrack,
  createTwoByThreeTracks,
} from '../src/core/alignmentSample';
import { planGroupShift, applyGroupShift, groupStartMs } from '../src/core/sync';
import type { AlignmentDoc, AlignmentGroup, AlignmentTrack } from '../src/core/alignmentTypes';
import type { Cue } from '../src/core/types';

const NOW = 1_700_000_000_000;

function sampleDoc(): AlignmentDoc {
  return createSampleAlignmentDoc(NOW);
}

function kindsOf(groups: AlignmentGroup[]): string[] {
  return groups.map((g) => g.kind);
}

function cueIds(doc: AlignmentDoc): { source: string[]; translation: string[] } {
  return {
    source: doc.source!.cues.map((c) => c.id),
    translation: doc.translation!.cues.map((c) => c.id),
  };
}

describe('精确有理数', () => {
  it('半毫秒中心保持分数，不取整', () => {
    const cue = { startMs: 1, endMs: 2 };
    const center = cueCenter(cue);
    expect(center).toEqual({ num: 3, den: 2 });
    expect(toNumber(center)).toBe(1.5);
  });

  it('交叉相乘精确比较，不依赖浮点', () => {
    const a = make(1, 3);
    const b = make(333333333333, 1000000000000); // 浮点下 1/3 与该数极易误判
    expect(compare(a, b)).toBe(1); // 1/3 > 0.333333333333
    expect(equal(make(2, 6), a)).toBe(true);
    expect(equal(add(make(1, 2), make(1, 3)), make(5, 6))).toBe(true);
    expect(equal(sub(make(5, 6), make(1, 6)), make(2, 3))).toBe(true);
    expect(equal(mulInt(make(3, 2), 4), fromInt(6))).toBe(true);
    expect(equal(abs(make(-7, 2)), make(7, 2))).toBe(true);
    expect(compare(ZERO, make(-1, 2))).toBe(1);
  });

  it('非法分母/越界整数抛错', () => {
    expect(() => make(1, 0)).toThrow();
    expect(() => fromInt(Number.MAX_SAFE_INTEGER + 1)).toThrow();
  });
});

describe('单组费用组成', () => {
  const doc = sampleDoc();
  const src = doc.source!;
  const tr = doc.translation!;

  it('双侧组 = 中心差 + 字素总数差×长度权', () => {
    const s1 = src.cues[1]; // [1000,2000) 中心 1500
    const t1 = tr.cues[0]; // [1300,1400) 中心 1350
    const t2 = tr.cues[1]; // [1500,1600) 中心 1550；组区间 [1300,1600) 中心 1450
    const cost = stepCost('1-2', [s1], [t1, t2], doc.params);
    expect(equal(cost.centerDelta, fromInt(50))).toBe(true); // |1500-1450|
    const gS = totalGraphemes([s1]);
    const gT = totalGraphemes([t1, t2]);
    expect(equal(cost.lengthTerm, fromInt(Math.abs(gS - gT) * doc.params.lengthWeight))).toBe(true);
    expect(equal(cost.gapTerm, ZERO)).toBe(true);
    expect(equal(cost.total, add(cost.centerDelta, cost.lengthTerm))).toBe(true);
    expect(cost.sourceGraphemes).toBe(gS);
    expect(cost.translationGraphemes).toBe(gT);
  });

  it('单侧缺失只收固定罚分', () => {
    const s0 = src.cues[0];
    const gap = stepCost('1-0', [s0], [], doc.params);
    expect(equal(gap.total, fromInt(doc.params.gapPenalty))).toBe(true);
    expect(equal(gap.centerDelta, ZERO)).toBe(true);
    expect(equal(gap.lengthTerm, ZERO)).toBe(true);
    const gap2 = stepCost('0-1', [], [tr.cues[0]], doc.params);
    expect(equal(gap2.total, fromInt(doc.params.gapPenalty))).toBe(true);
  });

  it('步类型与句数不符直接抛错', () => {
    expect(() => stepCost('2-1', [src.cues[0]], [tr.cues[0]], doc.params)).toThrow();
  });

  it('spanCenter 取组区间最早入点与最晚出点', () => {
    const c = spanCenter([
      { startMs: 100, endMs: 200 },
      { startMs: 300, endMs: 401 },
    ]);
    expect(equal(c, make(501, 2))).toBe(true);
  });
});

describe('规范样例求解（源2译3的1-2 + 首句缺译）', () => {
  it('完整表：步序列 1-0 → 1-2 → 1-1，每句恰入一组且不串序', () => {
    const doc = sampleDoc();
    const sol = solveAlignment(doc.source!, doc.translation!, doc.params, { mode: 'full-table', now: NOW });
    expect(kindsOf(sol.groups)).toEqual([...SAMPLE_EXPECTED_KINDS]);

    // 每句恰入一组
    const sCovered = sol.groups.flatMap((g) => g.sourceIds);
    const tCovered = sol.groups.flatMap((g) => g.translationIds);
    const ids = cueIds(doc);
    expect([...sCovered].sort()).toEqual([...ids.source].sort());
    expect([...tCovered].sort()).toEqual([...ids.translation].sort());
    expect(new Set(sCovered).size).toBe(sCovered.length);
    expect(new Set(tCovered).size).toBe(tCovered.length);

    // 顺序保持：每组源/译索引都单调
    const sIndex = new Map(ids.source.map((id, i) => [id, i]));
    const tIndex = new Map(ids.translation.map((id, i) => [id, i]));
    let sMax = -1;
    let tMax = -1;
    for (const g of sol.groups) {
      for (const id of g.sourceIds) {
        const idx = sIndex.get(id)!;
        expect(idx).toBeGreaterThan(sMax);
        sMax = idx;
      }
      for (const id of g.translationIds) {
        const idx = tIndex.get(id)!;
        expect(idx).toBeGreaterThan(tMax);
        tMax = idx;
      }
    }

    // 缺口定位正确：第一源句 1-0；1-2 组吃前两译句
    expect(sol.groups[0].sourceIds).toEqual([ids.source[0]]);
    expect(sol.groups[0].translationIds).toEqual([]);
    expect(sol.groups[1].sourceIds).toEqual([ids.source[1]]);
    expect(sol.groups[1].translationIds).toEqual([ids.translation[0], ids.translation[1]]);
    expect(sol.groups[2].sourceIds).toEqual([ids.source[2]]);
    expect(sol.groups[2].translationIds).toEqual([ids.translation[2]]);

    // 总费用 = 各组精确费用之和
    let acc = ZERO;
    for (const g of sol.groups) acc = add(acc, g.cost.total);
    expect(equal(acc, sol.totalCost)).toBe(true);
    expect(sol.table).not.toBeNull();
    expect(sol.table).toHaveLength(doc.source!.cues.length + 1);
  });

  it('候选组默认未确认（编辑者确认后才建立关联）', () => {
    const doc = sampleDoc();
    const sol = solveAlignment(doc.source!, doc.translation!, doc.params, { mode: 'full-table', now: NOW });
    expect(sol.groups.every((g) => !g.confirmed && !g.locked)).toBe(true);
  });

  it('分治回溯与完整表同最小费用、同结构，且不截断 1-2 组', () => {
    const doc = sampleDoc();
    const full = solveAlignment(doc.source!, doc.translation!, doc.params, { mode: 'full-table', now: NOW });
    const dc = solveAlignment(doc.source!, doc.translation!, doc.params, { mode: 'divide-conquer', now: NOW });
    expect(equal(full.totalCost, dc.totalCost)).toBe(true);
    expect(kindsOf(dc.groups)).toEqual(kindsOf(full.groups));
    expect(dc.groups.flatMap((g) => g.sourceIds)).toEqual(full.groups.flatMap((g) => g.sourceIds));
    expect(dc.groups.flatMap((g) => g.translationIds)).toEqual(full.groups.flatMap((g) => g.translationIds));
    expect(dc.table).toBeNull();
    // 1-2 完整保留：第二组仍是 1-2 且包含连续两译句
    const oneTwo = dc.groups.find((g) => g.kind === '1-2')!;
    expect(oneTwo.translationIds).toHaveLength(2);
  });

  it('完整不变量校验通过', () => {
    const doc = sampleDoc();
    const { doc: solved } = runSolve(doc, NOW);
    expect(docIssues(solved)).toEqual([]);
    expect(validateAlignment(solved)).toEqual([]);
  });
});

describe('字面源2译3（无缺口全覆盖，第一源句对前两译句）', () => {
  it('两模式都给出 1-2 → 1-1，源2句/译3句各覆盖一次', () => {
    const { source, translation } = createTwoByThreeTracks(NOW);
    const params = { lengthWeight: 10, gapPenalty: 500 };
    const full = solveAlignment(source, translation, params, { mode: 'full-table', now: NOW });
    const dc = solveAlignment(source, translation, params, { mode: 'divide-conquer', now: NOW });
    for (const sol of [full, dc]) {
      expect(kindsOf(sol.groups)).toEqual(['1-2', '1-1']);
      const sCovered = sol.groups.flatMap((g) => g.sourceIds);
      const tCovered = sol.groups.flatMap((g) => g.translationIds);
      expect([...sCovered].sort()).toEqual(source.cues.map((c) => c.id).sort());
      expect([...tCovered].sort()).toEqual(translation.cues.map((c) => c.id).sort());
      expect(new Set(sCovered).size).toBe(2);
      expect(new Set(tCovered).size).toBe(3);
      expect(sol.groups[0].translationIds).toEqual(['t23-1', 't23-2']);
      expect(sol.groups[1].translationIds).toEqual(['t23-3']);
    }
    expect(equal(full.totalCost, dc.totalCost)).toBe(true);
  });
});

describe('并列确定规则', () => {
  it('完全对称数据下两次求解（含两模式）给出相同结构', () => {
    const source: AlignmentTrack = {
      side: 'source',
      trackId: 's',
      originName: 's.srt',
      format: 'srt',
      importedAt: 0,
      cues: [
        { id: 'a', startMs: 0, endMs: 1000, text: 'aa', source: { kind: 'original' } },
        { id: 'b', startMs: 1000, endMs: 2000, text: 'bb', source: { kind: 'original' } },
      ],
    };
    const translation: AlignmentTrack = {
      side: 'translation',
      trackId: 't',
      originName: 't.vtt',
      format: 'webvtt',
      importedAt: 0,
      cues: [
        { id: 'x', startMs: 0, endMs: 1000, text: 'aa', source: { kind: 'original' } },
        { id: 'y', startMs: 1000, endMs: 2000, text: 'bb', source: { kind: 'original' } },
      ],
    };
    const params = { lengthWeight: 0, gapPenalty: 100 };
    const f = solveAlignment(source, translation, params, { mode: 'full-table', now: NOW });
    const d = solveAlignment(source, translation, params, { mode: 'divide-conquer', now: NOW });
    expect(equal(f.totalCost, d.totalCost)).toBe(true);
    expect(kindsOf(f.groups)).toEqual(['1-1', '1-1']);
    expect(kindsOf(d.groups)).toEqual(['1-1', '1-1']);
  });

  it('步集合只含五种允许步', () => {
    expect(Object.keys(STEP_DELTA).sort()).toEqual(['0-1', '1-0', '1-1', '1-2', '2-1'].sort());
  });
});

describe('锁约束', () => {
  it('合法锁被求解器原样保留（id/锁定/依据不变），自由段绕开', () => {
    let doc = sampleDoc();
    const r1 = runSolve(doc, NOW);
    doc = r1.doc;
    // 锁定第三组（1-1）
    const target = doc.groups[2];
    const locked = setGroupLocked(doc, target.id, true);
    expect(locked.error).toBeUndefined();
    doc = locked.doc;
    // 改大缺失罚分后重解：锁组仍在原位
    doc = { ...doc, params: { lengthWeight: 10, gapPenalty: 5000 } };
    const r2 = runSolve(doc, NOW);
    expect(r2.issue).toBeUndefined();
    const still = r2.doc.groups.find((g) => g.id === target.id);
    expect(still).toBeDefined();
    expect(still!.locked).toBe(true);
    expect(still!.sourceIds).toEqual(target.sourceIds);
    expect(still!.translationIds).toEqual(target.translationIds);
    expect(still!.basis.entries).toEqual(target.basis.entries);
    expect(docIssues(r2.doc)).toEqual([]);
  });

  it('与已锁组同轨重叠的锁被拒绝', () => {
    let doc = sampleDoc();
    doc = runSolve(doc, NOW).doc;
    const g1 = doc.groups[1]; // 1-2 占用 T1,T2
    const first = setGroupLocked(doc, g1.id, true);
    expect(first.error).toBeUndefined();
    doc = first.doc;
    // 手工构造一个与 g1 译侧重叠的冲突组并尝试锁定
    const conflict: AlignmentGroup = {
      ...doc.groups[0],
      id: 'algrp_conflict',
      kind: '1-1',
      sourceIds: [doc.source!.cues[0].id],
      translationIds: [doc.translation!.cues[0].id], // 与 g1 的 T1 重叠
      locked: false,
    };
    doc = { ...doc, groups: [...doc.groups, conflict] };
    const bad = setGroupLocked(doc, conflict.id, true);
    expect(bad.error).toContain('冲突锁已拒绝');
    // 文档未被静默修改
    expect(bad.doc.groups.find((g) => g.id === conflict.id)!.locked).toBe(false);
  });

  it('两侧顺序交错的锁被拒绝', () => {
    const source = createSampleSourceTrack(NOW);
    const translation = createSampleTranslationTrack(NOW);
    // 两个锁组：A 源在前/译在后，B 源在后/译在前 → 顺序不一致
    const gA: AlignmentGroup = {
      id: 'lock-A',
      kind: '1-1',
      sourceIds: [source.cues[1].id],
      translationIds: [translation.cues[2].id],
      locked: true,
      confirmed: true,
      needsReview: false,
      basis: { entries: [], confirmedAt: NOW },
      cost: stepCost('1-1', [source.cues[1]], [translation.cues[2]], { lengthWeight: 10, gapPenalty: 500 }),
    };
    const gB: AlignmentGroup = {
      id: 'lock-B',
      kind: '1-1',
      sourceIds: [source.cues[2].id],
      translationIds: [translation.cues[0].id],
      locked: true,
      confirmed: true,
      needsReview: false,
      basis: { entries: [], confirmedAt: NOW },
      cost: stepCost('1-1', [source.cues[2]], [translation.cues[0]], { lengthWeight: 10, gapPenalty: 500 }),
    };
    const v = validateLocks(source, translation, [gA, gB]);
    expect(v.ok).toBe(false);
    expect(v.error).toContain('顺序不一致');
  });

  it('组内非连续的锁被拒绝', () => {
    const source = createSampleSourceTrack(NOW);
    const translation = createSampleTranslationTrack(NOW);
    const g: AlignmentGroup = {
      id: 'lock-skip',
      kind: '2-1',
      sourceIds: [source.cues[0].id, source.cues[2].id], // 跳过中间句
      translationIds: [translation.cues[0].id],
      locked: true,
      confirmed: true,
      needsReview: false,
      basis: { entries: [], confirmedAt: NOW },
      cost: stepCost('2-1', [source.cues[0], source.cues[2]], [translation.cues[0]], { lengthWeight: 10, gapPenalty: 500 }),
    };
    const v = validateLocks(source, translation, [g]);
    expect(v.ok).toBe(false);
    expect(v.error).toContain('连续');
  });

  it('带锁求解遇到冲突锁直接抛错而非静默替换', () => {
    const doc = sampleDoc();
    const solved = runSolve(doc, NOW).doc;
    const lockedGroup = solved.groups[2]; // 1-1，引用源句 S2
    const locked = setGroupLocked(solved, lockedGroup.id, true).doc;
    const lockedCueId = lockedGroup.sourceIds[0];
    // 人为删除锁组引用的源句，制造不可满足约束
    const broken: AlignmentDoc = {
      ...locked,
      source: { ...locked.source!, cues: locked.source!.cues.filter((c) => c.id !== lockedCueId) },
    };
    expect(() =>
      solveAlignment(broken.source!, broken.translation!, broken.params, {
        mode: 'full-table',
        locked: broken.groups.filter((g) => g.locked),
        now: NOW,
      }),
    ).toThrow();
  });
});

describe('漂移检测与待复核（不自动接回同号新句）', () => {
  it('改文字后受影响组待复核，未影响组不变', () => {
    let doc = runSolve(sampleDoc(), NOW).doc;
    const target = doc.groups[1];
    const untouched = doc.groups[2];
    const edited = editTrackCue(doc, 'source', target.sourceIds[0], { text: '改过的第一源句文字' }, 0, NOW);
    expect(edited.error).toBeUndefined();
    doc = syncDriftFlags(edited.doc, NOW);
    const g = doc.groups.find((x) => x.id === target.id)!;
    expect(g.needsReview).toBe(true);
    expect(doc.groups.find((x) => x.id === untouched.id)!.needsReview).toBe(false);
    expect(detectDrift(doc)).toContain(target.id);
  });

  it('改时间同样触发待复核；复核确认后依据刷新、标记清除', () => {
    let doc = runSolve(sampleDoc(), NOW).doc;
    const cue = doc.source!.cues[1];
    const edited = editTrackCue(doc, 'source', cue.id, { startMs: 1050, endMs: 1950 }, 0, NOW);
    expect(edited.error).toBeUndefined();
    doc = syncDriftFlags(edited.doc, NOW);
    const groupId = doc.groups.find((g) => g.sourceIds.includes(cue.id))!.id;
    expect(doc.groups.find((g) => g.id === groupId)!.needsReview).toBe(true);
    const reviewed = reconfirmGroup(doc, groupId, NOW + 1000);
    const g2 = reviewed.groups.find((g) => g.id === groupId)!;
    expect(g2.needsReview).toBe(false);
    expect(g2.basis.entries.find((e) => e.cueId === cue.id)!.startMs).toBe(1050);
    expect(g2.basis.confirmedAt).toBe(NOW + 1000);
  });

  it('依据句消失后复核拒绝，且新同号句不会被自动接回', () => {
    let doc = runSolve(sampleDoc(), NOW).doc;
    doc = confirmGroup(doc, doc.groups[1].id, NOW);
    const groupId = doc.groups[1].id;
    const oldId = doc.groups[1].sourceIds[0];
    // 模拟重新导入：旧句删除，后来出现一个「同号」新句（复用相同 id 但内容不同）
    const replacement: Cue = { ...doc.source!.cues[1], text: '完全不同的新句子' };
    const nextSource: AlignmentTrack = {
      ...doc.source!,
      cues: doc.source!.cues.map((c) => (c.id === oldId ? replacement : c)),
    };
    const drifted: AlignmentDoc = { ...doc, source: nextSource };
    expect(detectDrift(drifted)).toContain(groupId);
    const flagged = markGroupsForReview(drifted, [oldId]);
    expect(flagged.groups.find((g) => g.id === groupId)!.needsReview).toBe(true);
    // 同号新句内容不同 → 仍是漂移；复核会刷新到新内容（仅当人工显式复核），
    // 系统本身从不自动重接：未复核前关系依据保留旧文字
    const before = flagged.groups.find((g) => g.id === groupId)!.basis.entries.find((e) => e.cueId === oldId)!;
    expect(before.text).not.toBe(replacement.text);

    // 依据句真正缺失（id 不存在）时复核直接拒绝
    const removed: AlignmentDoc = {
      ...doc,
      source: { ...doc.source!, cues: doc.source!.cues.filter((c) => c.id !== oldId) },
    };
    expect(() => reconfirmGroup(removed, groupId, NOW)).toThrow(/不能自动接回/);
  });

  it('平移后自动置待复核且关系保留', () => {
    let doc = runSolve(sampleDoc(), NOW).doc;
    doc = confirmGroup(doc, doc.groups[2].id, NOW);
    const plan = planGroupShift(doc, doc.groups[2].id, 200);
    expect(plan.rejected).toBe(false);
    const next = applyGroupShift(doc, plan, NOW + 1);
    const g = next.groups.find((x) => x.id === doc.groups[2].id)!;
    expect(g.needsReview).toBe(true);
    expect(g.sourceIds).toEqual(doc.groups[2].sourceIds);
  });
});

describe('同步拖时', () => {
  it('只允许已确认组执行', () => {
    const doc = runSolve(sampleDoc(), NOW).doc;
    const plan = planGroupShift(doc, doc.groups[0].id, 100);
    expect(plan.rejected).toBe(true);
    expect(plan.reason).toContain('已确认');
  });

  it('统一平移量同时作用两侧，时长不变', () => {
    let doc = runSolve(sampleDoc(), NOW).doc;
    doc = confirmGroup(doc, doc.groups[2].id, NOW);
    const beforeS = doc.source!.cues[2];
    const beforeT = doc.translation!.cues[2];
    const plan = planGroupShift(doc, doc.groups[2].id, -200);
    expect(plan.rejected).toBe(false);
    expect(plan.changes.every((c) => c.newStartMs - c.oldStartMs === -200)).toBe(true);
    const next = applyGroupShift(doc, plan, NOW);
    expect(next.source!.cues[2].startMs).toBe(beforeS.startMs - 200);
    expect(next.source!.cues[2].endMs - next.source!.cues[2].startMs).toBe(beforeS.endMs - beforeS.startMs);
    expect(next.translation!.cues[2].startMs).toBe(beforeT.startMs - 200);
    expect(groupStartMs(next.groups[2], next)).toBe(next.source!.cues[2].startMs);
  });

  it('平移造成同轨重叠 → 整组拒绝，轨不变', () => {
    let doc = runSolve(sampleDoc(), NOW).doc;
    doc = confirmGroup(doc, doc.groups[2].id, NOW);
    // S2[3000,4000) 前移 2500 → [500,1500)，与 S1[1000,2000) 重叠
    const plan = planGroupShift(doc, doc.groups[2].id, -2500);
    expect(plan.rejected).toBe(true);
    expect(plan.reason).toContain('整组拒绝');
    expect(doc.source!.cues[2].startMs).toBe(3000);
  });

  it('负入点与非整数平移量被拒绝', () => {
    let doc = runSolve(sampleDoc(), NOW).doc;
    doc = confirmGroup(doc, doc.groups[1].id, NOW);
    expect(planGroupShift(doc, doc.groups[1].id, -5000).rejected).toBe(true);
    expect(() => assertIntegerDelta(1.5)).toThrow();
  });
});

describe('长片：完整表 vs 分治回溯的工作量与保存量', () => {
  it('两模式同最小费用；分治峰值保存量显著变小、分界重复计算变大', () => {
    const { source, translation } = createLongTracks(40, 40, NOW);
    const params = { lengthWeight: 10, gapPenalty: 500 };
    const full = solveAlignment(source, translation, params, { mode: 'full-table', now: NOW });
    const dc = solveAlignment(source, translation, params, { mode: 'divide-conquer', now: NOW });

    expect(equal(full.totalCost, dc.totalCost)).toBe(true);
    expect(kindsOf(dc.groups)).toEqual(kindsOf(full.groups));

    // 完整表峰值 ≈ 条数乘积空间
    expect(full.stats.peakCostSlots).toBe(41 * 41);
    // 分治峰值远小于乘积（三行窗口 × 递归路径上的窄表）
    expect(dc.stats.peakCostSlots).toBeLessThan(full.stats.peakCostSlots / 2);
    // 分治因分界重复计算，费用求值量不低于完整表
    expect(dc.stats.costEvaluations).toBeGreaterThanOrEqual(full.stats.costEvaluations);
    expect(dc.stats.recomputedBoundaryCells).toBeGreaterThan(0);
    expect(dc.stats.recursionNodes).toBeGreaterThan(1);

    // 打印实际数值供验收核对
    console.log('长片(40×40) 完整表统计:', JSON.stringify(full.stats));
    console.log('长片(40×40) 分治统计:', JSON.stringify(dc.stats));
  });

  it('在中间拆句后两模式仍给出同费用同结构', () => {
    const { source, translation } = createLongTracks(24, 24, NOW);
    // 中间源句拆成两条相邻句（模拟长片中间拆句）
    const mid = source.cues[12];
    const left: Cue = { id: 'split-l', startMs: mid.startMs, endMs: mid.startMs + 500, text: `${mid.text}·上`, source: { kind: 'split', parentId: mid.id, rootId: mid.id, splitTimeMs: mid.startMs + 500, graphemeIndex: 3 } };
    const right: Cue = { id: 'split-r', startMs: mid.startMs + 500, endMs: mid.endMs, text: `${mid.text}·下`, source: { kind: 'split', parentId: mid.id, rootId: mid.id, splitTimeMs: mid.startMs + 500, graphemeIndex: 3 } };
    const splitSource: AlignmentTrack = {
      ...source,
      cues: [...source.cues.slice(0, 12), left, right, ...source.cues.slice(13)],
    };
    const params = { lengthWeight: 10, gapPenalty: 500 };
    const full = solveAlignment(splitSource, translation, params, { mode: 'full-table', now: NOW });
    const dc = solveAlignment(splitSource, translation, params, { mode: 'divide-conquer', now: NOW });
    expect(equal(full.totalCost, dc.totalCost)).toBe(true);
    expect(kindsOf(dc.groups)).toEqual(kindsOf(full.groups));
    // 拆分句各自恰入一组
    const covered = full.groups.flatMap((g) => g.sourceIds);
    expect(covered).toContain('split-l');
    expect(covered).toContain('split-r');
    expect(new Set(covered).size).toBe(covered.length);
    console.log('拆句后(25×24) 完整表统计:', JSON.stringify(full.stats));
    console.log('拆句后(25×24) 分治统计:', JSON.stringify(dc.stats));
  });

  it('大网格触发真正递归：分治不截断 2-1 组且与完整表逐项一致', () => {
    // 显式构造：前 4 个译句各由两句紧贴的源句对应（2-1），后 4 个译句各对一句（1-1）。
    // 源 12 × 译 8 = 96 格 > 小表阈值 48，强制分治进入递归。
    const srcCues: Cue[] = [];
    const trCues: Cue[] = [];
    for (let j = 0; j < 4; j += 1) {
      const base = j * 2000;
      trCues.push({ id: `tr-${j}`, startMs: base, endMs: base + 1000, text: `T${j}`, source: { kind: 'original' } });
      srcCues.push({ id: `src-${j}-a`, startMs: base, endMs: base + 500, text: `A${j}`, source: { kind: 'original' } });
      srcCues.push({ id: `src-${j}-b`, startMs: base + 500, endMs: base + 1000, text: `B${j}`, source: { kind: 'original' } });
    }
    for (let j = 4; j < 8; j += 1) {
      const base = j * 2000;
      trCues.push({ id: `tr-${j}`, startMs: base, endMs: base + 1000, text: `T${j}`, source: { kind: 'original' } });
      srcCues.push({ id: `src-${j}`, startMs: base, endMs: base + 1000, text: `S${j}`, source: { kind: 'original' } });
    }
    const source: AlignmentTrack = { side: 'source', trackId: 'r-src', originName: 'r.srt', format: 'srt', importedAt: NOW, cues: srcCues };
    const translation: AlignmentTrack = { side: 'translation', trackId: 'r-tr', originName: 'r.vtt', format: 'webvtt', importedAt: NOW, cues: trCues };
    const params = { lengthWeight: 10, gapPenalty: 500 };
    const full = solveAlignment(source, translation, params, { mode: 'full-table', now: NOW });
    const dc = solveAlignment(source, translation, params, { mode: 'divide-conquer', now: NOW });

    // 分治确实进入递归（不是全走小表）
    expect(dc.stats.recursionNodes).toBeGreaterThan(1);
    expect(dc.stats.recomputedBoundaryCells).toBeGreaterThan(0);
    // 解中存在 2-1 组，且两模式的每一组（步类型+双侧句引用）逐项一致
    expect(full.groups.filter((g) => g.kind === '2-1')).toHaveLength(4);
    expect(dc.groups.filter((g) => g.kind === '2-1')).toHaveLength(4);
    expect(equal(full.totalCost, dc.totalCost)).toBe(true);
    expect(dc.groups.map((g) => [g.kind, g.sourceIds.join(','), g.translationIds.join(',')])).toEqual(
      full.groups.map((g) => [g.kind, g.sourceIds.join(','), g.translationIds.join(',')]),
    );
    // 每个 2-1 组都由连续两源句组成，未被分界切开
    for (const g of dc.groups.filter((x) => x.kind === '2-1')) {
      const idx = g.sourceIds.map((id) => source.cues.findIndex((c) => c.id === id));
      expect(idx[1]).toBe(idx[0] + 1);
    }
    // 全覆盖
    expect(new Set(dc.groups.flatMap((g) => g.sourceIds)).size).toBe(12);
    expect(new Set(dc.groups.flatMap((g) => g.translationIds)).size).toBe(8);
    console.log('2-1 大网格(12×8) 分治统计:', JSON.stringify(dc.stats));
  });
});
