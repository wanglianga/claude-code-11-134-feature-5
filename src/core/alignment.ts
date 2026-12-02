/**
 * 双语对齐引擎（纯函数，与 React/DOM 解耦）。
 *
 * 不变量：
 *  - 允许的对齐步仅 1-1 / 1-2 / 2-1 / 1-0 / 0-1；顺序保持、每句恰入一组。
 *    （该步集合下网格任一 (i,j) 都可达：i 个 1-0 加 j 个 0-1 即可，故无不可达格。）
 *  - 双侧组费用 = |两侧组区间中心毫秒差| + |两侧显示字素总数差| × 长度权；
 *    单侧缺失 = 固定缺失罚分。中心为有理数 (start+end)/2，全程不取整，
 *    用交叉相乘精确比较，浮点只在界面展示时出现。
 *  - 两种回溯：完整 DP 表（回查直接，峰值 ≈ 源译条数乘积）与
 *    分治 + 固定行数代价窗口（仅保当前行及前两行，足以覆盖 2-1 步；
 *    分治在格点处连接，穿过分界的都是完整对齐步，不截断 1-2/2-1 组）。
 *  - 并列确定规则：候选按固定步优先级 1-1 → 1-2 → 2-1 → 1-0 → 0-1 评估，
 *    取第一个达到最小费用的前驱；分治连接点并列取最小行号。两种模式同最小费用。
 *  - 锁是硬约束：组内各侧必须连续、锁之间顺序一致，冲突拒绝，不静默替换。
 *  - 费用最小只代表时间/字素代价最小，不代表译文语义正确。
 */
import type { Cue, Ms } from './types';
import { segmentGraphemes } from './grapheme';
import { uid } from './uid';
import { ZERO, abs, add, compare, fromInt, make, mulInt, sub, type Rational } from './rational';
import type {
  AlignmentCostParams,
  AlignmentDoc,
  AlignmentGroup,
  AlignmentSolution,
  AlignmentStepKind,
  AlignmentTrack,
  Backpointer,
  DpCell,
  GroupBasis,
  GroupBasisEntry,
  GroupCostSnapshot,
  LockValidation,
} from './alignmentTypes';

/** 步优先级：并列时的确定取舍顺序（同时也是唯一的允许步集合）。 */
export const STEP_PRIORITY: readonly AlignmentStepKind[] = ['1-1', '1-2', '2-1', '1-0', '0-1'] as const;

/** 每种步消耗的（源句数, 译句数）。 */
export const STEP_DELTA: Record<AlignmentStepKind, readonly [number, number]> = {
  '1-1': [1, 1],
  '1-2': [1, 2],
  '2-1': [2, 1],
  '1-0': [1, 0],
  '0-1': [0, 1],
};

/** 分治小表阈值：子问题格点数不超过该值时直接建小表回溯。 */
const BASE_CELL_THRESHOLD = 48;

// ---------------------------------------------------------------- 费用

/** 单句区间中心 = (start+end)/2，有理数不取整。 */
export function cueCenter(cue: Pick<Cue, 'startMs' | 'endMs'>): Rational {
  return make(cue.startMs + cue.endMs, 2);
}

/**
 * 组区间中心：组内各句在轨上连续，组区间为 [最早入点, 最晚出点)，
 * 中心 = (firstStart + lastEnd)/2。
 */
export function spanCenter(cues: Array<Pick<Cue, 'startMs' | 'endMs'>>): Rational {
  if (cues.length === 0) return ZERO;
  let start = Infinity;
  let end = -Infinity;
  for (const c of cues) {
    if (c.startMs < start) start = c.startMs;
    if (c.endMs > end) end = c.endMs;
  }
  return make(start + end, 2);
}

/** 显示字素总数（Intl grapheme，逐句求和）。 */
export function totalGraphemes(cues: Pick<Cue, 'text'>[]): number {
  let n = 0;
  for (const c of cues) n += segmentGraphemes(c.text).length;
  return n;
}

/** 计算一个候选组的精确费用及组成拆解。任一侧为空即为缺失组。 */
export function stepCost(
  kind: AlignmentStepKind,
  sourceCues: Cue[],
  translationCues: Cue[],
  params: AlignmentCostParams,
): GroupCostSnapshot {
  const [ds, dt] = STEP_DELTA[kind];
  if (sourceCues.length !== ds || translationCues.length !== dt) {
    throw new Error(`步类型 ${kind} 与候选组句数不符（源 ${sourceCues.length}、译 ${translationCues.length}）`);
  }
  const gS = totalGraphemes(sourceCues);
  const gT = totalGraphemes(translationCues);
  const isGap = ds === 0 || dt === 0;
  if (isGap) {
    const penalty = fromInt(params.gapPenalty);
    return {
      centerDelta: ZERO,
      lengthTerm: ZERO,
      gapTerm: penalty,
      total: penalty,
      sourceGraphemes: gS,
      translationGraphemes: gT,
    };
  }
  const centerDelta = abs(sub(spanCenter(sourceCues), spanCenter(translationCues)));
  const lengthTerm = mulInt(fromInt(Math.abs(gS - gT)), params.lengthWeight);
  const total = add(centerDelta, lengthTerm);
  return {
    centerDelta,
    lengthTerm,
    gapTerm: ZERO,
    total,
    sourceGraphemes: gS,
    translationGraphemes: gT,
  };
}

// ---------------------------------------------------------------- 依据

function buildBasis(side: 'source' | 'translation', cues: Cue[]): GroupBasisEntry[] {
  return cues.map((c) => ({ cueId: c.id, side, text: c.text, startMs: c.startMs, endMs: c.endMs }));
}

function makeGroup(
  kind: AlignmentStepKind,
  sourceCues: Cue[],
  translationCues: Cue[],
  params: AlignmentCostParams,
  now: number,
  preset?: Partial<AlignmentGroup>,
): AlignmentGroup {
  const cost = stepCost(kind, sourceCues, translationCues, params);
  const basis: GroupBasis = {
    entries: [...buildBasis('source', sourceCues), ...buildBasis('translation', translationCues)],
    confirmedAt: now,
  };
  return {
    id: preset?.id ?? uid('algrp'),
    kind,
    sourceIds: sourceCues.map((c) => c.id),
    translationIds: translationCues.map((c) => c.id),
    locked: preset?.locked ?? false,
    confirmed: preset?.confirmed ?? false,
    needsReview: preset?.needsReview ?? false,
    basis: preset?.basis ?? basis,
    cost,
  };
}

// ---------------------------------------------------------------- 锁校验

interface IndexRange {
  groupId: string;
  kind: AlignmentStepKind;
  sLo: number;
  sHi: number; // 不含
  tLo: number;
  tHi: number; // 不含
}

function lockRanges(
  tracks: { source: AlignmentTrack; translation: AlignmentTrack },
  locked: AlignmentGroup[],
): LockValidation & { ranges?: IndexRange[] } {
  const sIndex = new Map(tracks.source.cues.map((c, i) => [c.id, i]));
  const tIndex = new Map(tracks.translation.cues.map((c, i) => [c.id, i]));
  const ranges: IndexRange[] = [];
  for (const g of locked) {
    const sIdx = g.sourceIds.map((id) => sIndex.get(id));
    const tIdx = g.translationIds.map((id) => tIndex.get(id));
    if (sIdx.some((v) => v === undefined) || tIdx.some((v) => v === undefined)) {
      return { ok: false, error: `锁组 ${g.id} 引用的字幕已不存在，无法保持锁定`, conflictGroupId: g.id };
    }
    const sList = sIdx as number[];
    const tList = tIdx as number[];
    const [ds, dt] = STEP_DELTA[g.kind];
    if (sList.length !== ds || tList.length !== dt) {
      return { ok: false, error: `锁组 ${g.id} 的句数与其步类型 ${g.kind} 不符`, conflictGroupId: g.id };
    }
    const contiguous = (xs: number[]) => xs.every((v, i) => i === 0 || v === xs[i - 1] + 1);
    if (!contiguous(sList) || !contiguous(tList)) {
      return { ok: false, error: `锁组 ${g.id} 内各侧字幕必须在轨上连续`, conflictGroupId: g.id };
    }
    ranges.push({
      groupId: g.id,
      kind: g.kind,
      sLo: sList[0],
      sHi: sList[0] + sList.length,
      tLo: tList[0],
      tHi: tList[0] + tList.length,
    });
  }
  // 锁之间：同一侧不得重叠，且两侧顺序必须一致（不允许交错）
  for (let i = 0; i < ranges.length; i += 1) {
    for (let j = i + 1; j < ranges.length; j += 1) {
      const a = ranges[i];
      const b = ranges[j];
      const sOverlap = a.sLo < b.sHi && b.sLo < a.sHi;
      const tOverlap = a.tLo < b.tHi && b.tLo < a.tHi;
      if (sOverlap || tOverlap) {
        return { ok: false, error: `锁组 ${b.groupId} 与已锁组 ${a.groupId} 在同一轨上重叠，冲突锁已拒绝`, conflictGroupId: a.groupId };
      }
      const sOrder = a.sHi <= b.sLo;
      const tOrder = a.tHi <= b.tLo;
      if (sOrder !== tOrder) {
        return { ok: false, error: `锁组 ${b.groupId} 与已锁组 ${a.groupId} 的两侧顺序不一致，冲突锁已拒绝`, conflictGroupId: a.groupId };
      }
    }
  }
  ranges.sort((a, b) => a.sLo - b.sLo || a.tLo - b.tLo);
  return { ok: true, ranges };
}

/** 供 UI/存储层调用的锁校验（不含求解）。 */
export function validateLocks(
  source: AlignmentTrack,
  translation: AlignmentTrack,
  lockedGroups: AlignmentGroup[],
): LockValidation {
  const r = lockRanges({ source, translation }, lockedGroups);
  return { ok: r.ok, error: r.error, conflictGroupId: r.conflictGroupId };
}

// ---------------------------------------------------------------- 求解记账

interface SolveCounter {
  cellsEvaluated: number;
  costEvaluations: number;
  peakSlots: number;
  recursionNodes: number;
  recomputedBoundaryCells: number;
  liveSlots: number;
}

function retain(counter: SolveCounter, slots: number): void {
  counter.liveSlots += slots;
  if (counter.liveSlots > counter.peakSlots) counter.peakSlots = counter.liveSlots;
}

function release(counter: SolveCounter, slots: number): void {
  counter.liveSlots -= slots;
}

interface PathStep {
  kind: AlignmentStepKind;
  sLo: number;
  sHi: number;
  tLo: number;
  tHi: number;
}

function edgeCost(
  kind: AlignmentStepKind,
  source: AlignmentTrack,
  translation: AlignmentTrack,
  sFrom: number,
  tFrom: number,
  params: AlignmentCostParams,
  counter: SolveCounter,
): { cost: Rational; ds: number; dt: number } {
  const [ds, dt] = STEP_DELTA[kind];
  counter.costEvaluations += 1;
  const sCues = source.cues.slice(sFrom, sFrom + ds);
  const tCues = translation.cues.slice(tFrom, tFrom + dt);
  return { cost: stepCost(kind, sCues, tCues, params).total, ds, dt };
}

/** 候选前驱（按确定优先级排列），坐标为子问题局部网格坐标。 */
function predecessors(r: number, c: number): Array<{ kind: AlignmentStepKind; pr: number; pc: number }> {
  const out: Array<{ kind: AlignmentStepKind; pr: number; pc: number }> = [];
  for (const kind of STEP_PRIORITY) {
    const [ds, dt] = STEP_DELTA[kind];
    const pr = r - ds;
    const pc = c - dt;
    if (pr >= 0 && pc >= 0) out.push({ kind, pr, pc });
  }
  return out;
}

function chooseMin(candidates: Array<{ cost: Rational; kind: AlignmentStepKind; pr: number; pc: number }>): DpCell {
  let best = candidates[0];
  for (const cand of candidates.slice(1)) {
    if (compare(cand.cost, best.cost) < 0) best = cand;
    // 相等时保留先到者（candidates 已按 STEP_PRIORITY 排序 → 确定并列规则）
  }
  return { cost: best.cost, back: { fromI: best.pr, fromJ: best.pc, kind: best.kind } satisfies Backpointer };
}

// ---------------------------------------------------------------- 完整表

/** 子问题完整 DP 表（带回溯指针），局部坐标 0..a × 0..b；调用方负责 release。 */
function fullTable(
  source: AlignmentTrack,
  translation: AlignmentTrack,
  params: AlignmentCostParams,
  counter: SolveCounter,
  a: number,
  b: number,
): DpCell[][] {
  const rows: DpCell[][] = [];
  retain(counter, (a + 1) * (b + 1));
  for (let r = 0; r <= a; r += 1) {
    const row: DpCell[] = [];
    for (let c = 0; c <= b; c += 1) {
      counter.cellsEvaluated += 1;
      if (r === 0 && c === 0) {
        row.push({ cost: ZERO, back: null });
        continue;
      }
      const options: Array<{ cost: Rational; kind: AlignmentStepKind; pr: number; pc: number }> = [];
      for (const pred of predecessors(r, c)) {
        // 0-1 步的前驱在当前行前一列（该行尚未 push 进 rows）
        const prev = pred.pr === r ? row[pred.pc] : rows[pred.pr][pred.pc];
        const edge = edgeCost(pred.kind, source, translation, pred.pr, pred.pc, params, counter);
        options.push({ cost: add(prev.cost, edge.cost), kind: pred.kind, pr: pred.pr, pc: pred.pc });
      }
      row.push(chooseMin(options));
    }
    rows.push(row);
  }
  return rows;
}

function backtrack(table: DpCell[][], a: number, b: number): PathStep[] {
  const steps: PathStep[] = [];
  let r = a;
  let c = b;
  while (r > 0 || c > 0) {
    const back = table[r][c].back as Backpointer;
    steps.push({ kind: back.kind, sLo: back.fromI, sHi: r, tLo: back.fromJ, tHi: c });
    r = back.fromI;
    c = back.fromJ;
  }
  steps.reverse();
  return steps;
}

// ---------------------------------------------------------------- 滚动窗口（3 行）

/**
 * 前向代价向量 F[k]：从 (0,0) 到 (k, stopCol) 的最小费用（k=0..a）。
 * 只保留当前行与前两行——2-1 步从 i-2 跳来，三行恰好覆盖全部允许步。
 */
function forwardVector(
  source: AlignmentTrack,
  translation: AlignmentTrack,
  params: AlignmentCostParams,
  counter: SolveCounter,
  a: number,
  stopCol: number,
): Rational[] {
  const width = stopCol + 1;
  retain(counter, 3 * width);
  // 第 0 行：只能由 0-1 步到达
  let rminus1: Rational[] = [ZERO];
  for (let c = 1; c <= stopCol; c += 1) {
    counter.cellsEvaluated += 1;
    const edge = edgeCost('0-1', source, translation, 0, c - 1, params, counter);
    rminus1.push(add(rminus1[c - 1], edge.cost));
  }
  // 收集分界列 stopCol 上各行（k=0..a）的费用
  const boundary: Rational[] = [rminus1[stopCol]];
  let rminus2: Rational[] | null = null;
  for (let r = 1; r <= a; r += 1) {
    const row: Rational[] = [];
    for (let c = 0; c <= stopCol; c += 1) {
      counter.cellsEvaluated += 1;
      const options: Rational[] = [];
      if (c >= 1) {
        const e = edgeCost('1-1', source, translation, r - 1, c - 1, params, counter);
        options.push(add(rminus1[c - 1], e.cost));
      }
      if (c >= 2) {
        const e = edgeCost('1-2', source, translation, r - 1, c - 2, params, counter);
        options.push(add(rminus1[c - 2], e.cost));
      }
      if (r >= 2 && c >= 1 && rminus2) {
        const e = edgeCost('2-1', source, translation, r - 2, c - 1, params, counter);
        options.push(add(rminus2[c - 1], e.cost));
      }
      const e10 = edgeCost('1-0', source, translation, r - 1, c, params, counter);
      options.push(add(rminus1[c], e10.cost));
      if (c >= 1) {
        const e = edgeCost('0-1', source, translation, r, c - 1, params, counter);
        options.push(add(row[c - 1], e.cost));
      }
      let best = options[0];
      for (const cand of options.slice(1)) if (compare(cand, best) < 0) best = cand;
      row.push(best);
    }
    boundary.push(row[stopCol]);
    rminus2 = rminus1;
    rminus1 = row;
  }
  release(counter, 3 * width);
  retain(counter, a + 1); // 返回向量本身继续占用
  return boundary;
}

/**
 * 反向代价向量 B[k]：从 (k, startCol) 到 (a,b) 的最小费用（k=0..a）。
 * 自底向上、自右向左计算，同样只保三行窗口。
 */
function backwardVector(
  source: AlignmentTrack,
  translation: AlignmentTrack,
  params: AlignmentCostParams,
  counter: SolveCounter,
  a: number,
  b: number,
  startCol: number,
): Rational[] {
  const width = b - startCol + 1;
  retain(counter, 3 * width);
  // 第 a 行：只能走 0-1
  let rplus1: Rational[] = [ZERO]; // 索引相对 startCol，row[a][b]=0 在相对索引 0 处 unshift
  for (let c = b - 1; c >= startCol; c -= 1) {
    counter.cellsEvaluated += 1;
    const e = edgeCost('0-1', source, translation, a, c, params, counter);
    rplus1.unshift(add(rplus1[0], e.cost));
  }
  // 收集分界列 startCol 上各行（k=0..a）的费用
  const boundary: Rational[] = new Array(a + 1);
  boundary[a] = rplus1[0];
  let rplus2: Rational[] | null = null;
  for (let r = a - 1; r >= 0; r -= 1) {
    const row: Rational[] = new Array(width);
    for (let c = b; c >= startCol; c -= 1) {
      counter.cellsEvaluated += 1;
      const ci = c - startCol;
      const options: Rational[] = [];
      if (c + 1 <= b) {
        options.push(add(rplus1[ci + 1], edgeCost('1-1', source, translation, r, c, params, counter).cost));
      }
      if (c + 2 <= b) {
        options.push(add(rplus1[ci + 2], edgeCost('1-2', source, translation, r, c, params, counter).cost));
      }
      if (r + 2 <= a && c + 1 <= b && rplus2) {
        options.push(add(rplus2[ci + 1], edgeCost('2-1', source, translation, r, c, params, counter).cost));
      }
      options.push(add(rplus1[ci], edgeCost('1-0', source, translation, r, c, params, counter).cost));
      if (c + 1 <= b) {
        options.push(add(row[ci + 1], edgeCost('0-1', source, translation, r, c, params, counter).cost));
      }
      let best = options[0];
      for (const cand of options.slice(1)) if (compare(cand, best) < 0) best = cand;
      row[ci] = best;
    }
    boundary[r] = row[0];
    rplus2 = rplus1;
    rplus1 = row;
  }
  release(counter, 3 * width);
  retain(counter, a + 1);
  return boundary;
}

// ---------------------------------------------------------------- 分治

/** 构造以 offset 为起点的轨视图（不复制 Cue，仅切片包装）。 */
function shiftTrack(track: AlignmentTrack, offset: number): AlignmentTrack {
  if (offset === 0) return track;
  return { ...track, cues: track.cues.slice(offset) };
}

/**
 * Hirschberg 式分治：在译句轴中点切分，前/后向三行窗口求连接行，
 * 连接点是网格格点——两侧子问题各自只发射完整对齐步，
 * 因此 1-2 / 2-1 组永远不会被分界截断。
 */
function divideConquer(
  source: AlignmentTrack,
  translation: AlignmentTrack,
  params: AlignmentCostParams,
  counter: SolveCounter,
  i0: number,
  i1: number,
  j0: number,
  j1: number,
): PathStep[] {
  counter.recursionNodes += 1;
  const a = i1 - i0;
  const b = j1 - j0;
  if (a === 0 && b === 0) return [];
  // 小问题直接建表回溯（小表本身就是有上限的固定窗口）
  if (a * b <= BASE_CELL_THRESHOLD || a <= 1 || b <= 1) {
    const subSource = shiftTrack(source, i0);
    const subTranslation = shiftTrack(translation, j0);
    const table = fullTable(subSource, subTranslation, params, counter, a, b);
    const local = backtrack(table, a, b);
    release(counter, (a + 1) * (b + 1));
    return local.map((s) => ({
      kind: s.kind,
      sLo: s.sLo + i0,
      sHi: s.sHi + i0,
      tLo: s.tLo + j0,
      tHi: s.tHi + j0,
    }));
  }
  const mid = j0 + Math.floor(b / 2);
  const subSource = shiftTrack(source, i0);
  const subTranslation = shiftTrack(translation, j0);
  const forward = forwardVector(subSource, subTranslation, params, counter, a, mid - j0);
  const backward = backwardVector(subSource, subTranslation, params, counter, a, j1 - j0, mid - j0);
  counter.recomputedBoundaryCells += a + 1; // 分界列在两个子问题中各算一遍
  // 连接行：最小 F[k]+B[k]，并列取最小 k（确定规则）
  let bestK = 0;
  let bestSum = add(forward[0], backward[0]);
  for (let k = 1; k <= a; k += 1) {
    const sum = add(forward[k], backward[k]);
    if (compare(sum, bestSum) < 0) {
      bestSum = sum;
      bestK = k;
    }
  }
  const join = i0 + bestK;
  const left = divideConquer(source, translation, params, counter, i0, join, j0, mid);
  const right = divideConquer(source, translation, params, counter, join, i1, mid, j1);
  release(counter, 2 * (a + 1)); // 前/后向向量在此之后不再需要
  return left.concat(right);
}

// ---------------------------------------------------------------- 求解入口

export interface SolveOptions {
  mode: 'full-table' | 'divide-conquer';
  /** 已锁定组（硬约束）；其余句自由求解 */
  locked?: AlignmentGroup[];
  /** 时间注入（测试可固定） */
  now?: number;
}

/**
 * 求整条双轨对齐：锁组先定位为骨架，锁间自由子问题独立求解，
 * 锁组原样保留（id/锁定/确认/依据不动，费用快照按当前参数重算）。
 */
export function solveAlignment(
  source: AlignmentTrack,
  translation: AlignmentTrack,
  params: AlignmentCostParams,
  options: SolveOptions,
): AlignmentSolution {
  const started = performanceNow();
  const counter: SolveCounter = {
    cellsEvaluated: 0,
    costEvaluations: 0,
    peakSlots: 0,
    recursionNodes: 0,
    recomputedBoundaryCells: 0,
    liveSlots: 0,
  };
  const locked = options.locked ?? [];
  const validation = lockRanges({ source, translation }, locked);
  if (!validation.ok || !validation.ranges) {
    throw new Error(validation.error ?? '锁约束校验失败');
  }
  const ranges = validation.ranges;
  const now = options.now ?? Date.now();
  const allSteps: PathStep[] = [];
  let exposedTable: DpCell[][] | null = null;

  const solveFreeSegment = (sLo: number, sHi: number, tLo: number, tHi: number, expose: boolean) => {
    if (sLo === sHi && tLo === tHi) return;
    const subSource: AlignmentTrack = { ...source, cues: source.cues.slice(sLo, sHi) };
    const subTranslation: AlignmentTrack = { ...translation, cues: translation.cues.slice(tLo, tHi) };
    const a = sHi - sLo;
    const b = tHi - tLo;
    if (options.mode === 'full-table') {
      counter.recursionNodes += 1;
      const table = fullTable(subSource, subTranslation, params, counter, a, b);
      const path = backtrack(table, a, b);
      if (expose) exposedTable = table;
      else release(counter, (a + 1) * (b + 1));
      for (const step of path) {
        allSteps.push({ kind: step.kind, sLo: step.sLo + sLo, sHi: step.sHi + sLo, tLo: step.tLo + tLo, tHi: step.tHi + tLo });
      }
    } else {
      const path = divideConquer(subSource, subTranslation, params, counter, 0, a, 0, b);
      for (const step of path) {
        allSteps.push({ kind: step.kind, sLo: step.sLo + sLo, sHi: step.sHi + sLo, tLo: step.tLo + tLo, tHi: step.tHi + tLo });
      }
    }
  };

  let cursorS = 0;
  let cursorT = 0;
  const noLocks = ranges.length === 0;
  for (const range of ranges) {
    solveFreeSegment(cursorS, range.sLo, cursorT, range.tLo, false);
    allSteps.push({ kind: range.kind, sLo: range.sLo, sHi: range.sHi, tLo: range.tLo, tHi: range.tHi });
    cursorS = range.sHi;
    cursorT = range.tHi;
  }
  solveFreeSegment(cursorS, source.cues.length, cursorT, translation.cues.length, noLocks);

  const lockedById = new Map(locked.map((g) => [g.id, g]));
  const lockedRangeByKey = new Map(ranges.map((r) => [`${r.sLo}:${r.sHi}:${r.tLo}:${r.tHi}`, r]));
  const groups: AlignmentGroup[] = [];
  let totalCost = ZERO;
  for (const step of allSteps) {
    const sCues = source.cues.slice(step.sLo, step.sHi);
    const tCues = translation.cues.slice(step.tLo, step.tHi);
    const lockedRange = lockedRangeByKey.get(`${step.sLo}:${step.sHi}:${step.tLo}:${step.tHi}`);
    const presetLocked = lockedRange ? lockedById.get(lockedRange.groupId) : undefined;
    const group = makeGroup(step.kind, sCues, tCues, params, now, presetLocked);
    groups.push(group);
    totalCost = add(totalCost, group.cost.total);
  }

  return {
    groups,
    totalCost,
    table: exposedTable,
    stats: {
      mode: options.mode,
      sourceCount: source.cues.length,
      translationCount: translation.cues.length,
      cellsEvaluated: counter.cellsEvaluated,
      costEvaluations: counter.costEvaluations,
      peakCostSlots: counter.peakSlots,
      recursionNodes: counter.recursionNodes,
      recomputedBoundaryCells: counter.recomputedBoundaryCells,
      elapsedMs: performanceNow() - started,
    },
  };
}

// ---------------------------------------------------------------- 不变量校验 / 漂移 / 复核

export interface AlignmentIssue {
  code: 'dangling-cue' | 'duplicate-coverage' | 'non-contiguous' | 'kind-mismatch' | 'order-violation' | 'lock-conflict';
  message: string;
  groupId?: string;
}

/** 完整不变量校验：每句恰入一组、组内连续、全局顺序保持。 */
export function validateAlignment(doc: AlignmentDoc): AlignmentIssue[] {
  const issues: AlignmentIssue[] = [];
  if (!doc.source || !doc.translation) return issues;
  const sSeen = new Set<string>();
  const tSeen = new Set<string>();
  let sCursor = 0;
  let tCursor = 0;
  const sIndex = new Map(doc.source.cues.map((c, i) => [c.id, i]));
  const tIndex = new Map(doc.translation.cues.map((c, i) => [c.id, i]));
  for (const g of doc.groups) {
    const [ds, dt] = STEP_DELTA[g.kind];
    if (g.sourceIds.length !== ds || g.translationIds.length !== dt) {
      issues.push({ code: 'kind-mismatch', message: `组 ${g.id} 句数与步类型 ${g.kind} 不符`, groupId: g.id });
    }
    for (const id of g.sourceIds) {
      if (!sIndex.has(id)) issues.push({ code: 'dangling-cue', message: `组 ${g.id} 引用的源句 ${id} 已不存在`, groupId: g.id });
      if (sSeen.has(id)) issues.push({ code: 'duplicate-coverage', message: `源句 ${id} 进入了多个组`, groupId: g.id });
      sSeen.add(id);
    }
    for (const id of g.translationIds) {
      if (!tIndex.has(id)) issues.push({ code: 'dangling-cue', message: `组 ${g.id} 引用的译句 ${id} 已不存在`, groupId: g.id });
      if (tSeen.has(id)) issues.push({ code: 'duplicate-coverage', message: `译句 ${id} 进入了多个组`, groupId: g.id });
      tSeen.add(id);
    }
    const sIdx = g.sourceIds.map((id) => sIndex.get(id)).filter((v): v is number => v !== undefined);
    const tIdx = g.translationIds.map((id) => tIndex.get(id)).filter((v): v is number => v !== undefined);
    const contiguous = (xs: number[]) => xs.every((v, i) => i === 0 || v === xs[i - 1] + 1);
    if (sIdx.length && !contiguous(sIdx)) issues.push({ code: 'non-contiguous', message: `组 ${g.id} 源侧句不连续`, groupId: g.id });
    if (tIdx.length && !contiguous(tIdx)) issues.push({ code: 'non-contiguous', message: `组 ${g.id} 译侧句不连续`, groupId: g.id });
    if (sIdx.length) {
      if (sIdx[0] < sCursor) issues.push({ code: 'order-violation', message: `组 ${g.id} 破坏源轨顺序`, groupId: g.id });
      sCursor = sIdx[sIdx.length - 1] + 1;
    }
    if (tIdx.length) {
      if (tIdx[0] < tCursor) issues.push({ code: 'order-violation', message: `组 ${g.id} 破坏译轨顺序`, groupId: g.id });
      tCursor = tIdx[tIdx.length - 1] + 1;
    }
  }
  for (const cue of doc.source.cues) if (!sSeen.has(cue.id)) issues.push({ code: 'duplicate-coverage', message: `源句 ${cue.id} 未进入任何组` });
  for (const cue of doc.translation.cues) if (!tSeen.has(cue.id)) issues.push({ code: 'duplicate-coverage', message: `译句 ${cue.id} 未进入任何组` });
  const lockIssue = validateLocks(doc.source, doc.translation, doc.groups.filter((g) => g.locked));
  if (!lockIssue.ok) issues.push({ code: 'lock-conflict', message: lockIssue.error ?? '锁冲突', groupId: lockIssue.conflictGroupId });
  return issues;
}

/**
 * 漂移检测：把组依据与当前双轨逐句比对（文字或整数毫秒时间变化）。
 * 返回需要置为待复核的组 id；依据本身保留，不做任何自动重接。
 */
export function detectDrift(doc: AlignmentDoc): string[] {
  if (!doc.source || !doc.translation) return [];
  const lookup = new Map<string, Cue>();
  for (const c of doc.source.cues) lookup.set(c.id, c);
  for (const c of doc.translation.cues) lookup.set(c.id, c);
  const drifted = new Set<string>();
  for (const g of doc.groups) {
    for (const entry of g.basis.entries) {
      const live = lookup.get(entry.cueId);
      if (!live) {
        drifted.add(g.id); // 依据句消失：待复核且不自动接回同号新句
        continue;
      }
      if (live.text !== entry.text || live.startMs !== entry.startMs || live.endMs !== entry.endMs) {
        drifted.add(g.id);
      }
    }
  }
  return [...drifted];
}

/** 把受影响组标记为待复核（文字/时间编辑后调用）。 */
export function markGroupsForReview(doc: AlignmentDoc, cueIds: string[]): AlignmentDoc {
  const affected = new Set(cueIds);
  return {
    ...doc,
    groups: doc.groups.map((g) => {
      const hit = g.sourceIds.some((id) => affected.has(id)) || g.translationIds.some((id) => affected.has(id));
      return hit ? { ...g, needsReview: true } : g;
    }),
  };
}

/**
 * 复核确认：依据从当前双轨刷新，清除待复核。
 * 依据句缺失时拒绝（绝不自动接回后来同号新句）。
 */
export function reconfirmGroup(doc: AlignmentDoc, groupId: string, now = Date.now()): AlignmentDoc {
  if (!doc.source || !doc.translation) throw new Error('双轨未导入，无法复核');
  const lookup = new Map<string, { cue: Cue; side: 'source' | 'translation' }>();
  for (const c of doc.source.cues) lookup.set(c.id, { cue: c, side: 'source' });
  for (const c of doc.translation.cues) lookup.set(c.id, { cue: c, side: 'translation' });
  const groups = doc.groups.map((g) => {
    if (g.id !== groupId) return g;
    const entries: GroupBasisEntry[] = [];
    for (const id of [...g.sourceIds, ...g.translationIds]) {
      const hit = lookup.get(id);
      if (!hit) throw new Error(`依据句 ${id} 已不存在，不能自动接回新句；请先解除或删除该组`);
      entries.push({ cueId: hit.cue.id, side: hit.side, text: hit.cue.text, startMs: hit.cue.startMs, endMs: hit.cue.endMs });
    }
    const sCues = g.sourceIds.map((id) => lookup.get(id)!.cue);
    const tCues = g.translationIds.map((id) => lookup.get(id)!.cue);
    const cost = stepCost(g.kind, sCues, tCues, doc.params);
    return { ...g, needsReview: false, confirmed: true, basis: { entries, confirmedAt: now }, cost };
  });
  return { ...doc, groups, updatedAt: now };
}

/** 按当前轨与参数重算单组费用（只读，不改文档）。 */
export function recomputeGroupCost(doc: AlignmentDoc, group: AlignmentGroup): GroupCostSnapshot {
  if (!doc.source || !doc.translation) return group.cost;
  const s = new Map(doc.source.cues.map((c) => [c.id, c]));
  const t = new Map(doc.translation.cues.map((c) => [c.id, c]));
  const sCues = group.sourceIds.map((id) => s.get(id)).filter((c): c is Cue => Boolean(c));
  const tCues = group.translationIds.map((id) => t.get(id)).filter((c): c is Cue => Boolean(c));
  return stepCost(group.kind, sCues, tCues, doc.params);
}

/** 同步平移量必须是整数毫秒（sync.ts 提交前断言）。 */
export function assertIntegerDelta(deltaMs: Ms): void {
  if (!Number.isSafeInteger(deltaMs)) throw new Error('同步平移量必须是整数毫秒');
}

function performanceNow(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : 0;
}
