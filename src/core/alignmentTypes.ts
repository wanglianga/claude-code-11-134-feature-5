/**
 * 双语对齐台领域类型。
 *
 * 两条字幕轨（源轨 / 译轨）各自保留独立身份（trackId、来源文件名）
 * 与整数毫秒时间；对齐只在组（AlignmentGroup）层面建立句间关系，
 * 不修改两轨字幕本身，也不做任何机器翻译或语言语义猜测。
 */
import type { Cue, Ms } from './types';
import type { Rational } from './rational';

export type TrackSide = 'source' | 'translation';

/** 一条导入的字幕轨：身份 + 按时间升序、互不重叠的字幕。 */
export interface AlignmentTrack {
  /** 轨身份（源/译固定各一） */
  side: TrackSide;
  /** 稳定 id，随工程与导出包保存 */
  trackId: string;
  /** 导入时的本地文件名（来源身份的一部分） */
  originName: string;
  /** 导入格式，如 srt / webvtt / json */
  format: string;
  /** 导入时刻（epoch ms），仅用于展示与溯源 */
  importedAt: number;
  cues: Cue[];
}

/**
 * 用户给定的非负整数费用参数：
 *  - 双侧组费用 = |两侧组区间中心的毫秒差| + |两侧显示字素总数差| × 长度权
 *  - 单侧缺失（1 对 0 / 0 对 1）= 固定缺失罚分
 * 中心按有理数计算不取整；全部费用精确累加后再比较。
 */
export interface AlignmentCostParams {
  /** 长度权（非负整数），乘在字素总数差上 */
  lengthWeight: number;
  /** 单侧缺失固定罚分（非负整数毫秒当量） */
  gapPenalty: number;
}

/** 允许的对齐步：仅 1对1、1对2、2对1、1对0、0对1。 */
export type AlignmentStepKind = '1-1' | '1-2' | '2-1' | '1-0' | '0-1';

/** 一个对齐组：每侧至多两句、同一句恰入一组。 */
export interface AlignmentGroup {
  id: string;
  kind: AlignmentStepKind;
  /** 源轨 cue id（1-0 时为空） */
  sourceIds: string[];
  /** 译轨 cue id（0-1 时为空） */
  translationIds: string[];
  /** 作者锁定：锁定后组内各侧连续且锁之间顺序一致，冲突锁拒绝 */
  locked: boolean;
  /** 编辑者确认后才建立关联；未确认组只是候选连线 */
  confirmed: boolean;
  /**
   * 待复核：组内任一句文字或时间在确认/锁定后发生变化即置位。
   * 复核通过前关系保留原依据，不自动接回后来同号新句。
   */
  needsReview: boolean;
  /** 建立/上次确认关系时的依据（句 id + 当时文字指纹 + 时间指纹） */
  basis: GroupBasis;
  /** 建组时的精确费用快照（界面展示费用组成用） */
  cost: GroupCostSnapshot;
}

/** 关系依据：确认时逐句记录，供变更检测与「不自动接回」判定。 */
export interface GroupBasisEntry {
  cueId: string;
  side: TrackSide;
  /** 确认时的文字（字素拼接的原文） */
  text: string;
  /** 确认时的整数毫秒区间 */
  startMs: Ms;
  endMs: Ms;
}

export interface GroupBasis {
  entries: GroupBasisEntry[];
  /** 确认时的修订时间戳（doc.updatedAt） */
  confirmedAt: number;
}

/** 单组费用的组成拆解（全部保留精确分数，数值仅展示用）。 */
export interface GroupCostSnapshot {
  /** |中心差|，有理数毫秒 */
  centerDelta: Rational;
  /** |字素总数差| × 长度权（缺失组为 0） */
  lengthTerm: Rational;
  /** 单侧缺失罚分（双侧组为 0） */
  gapTerm: Rational;
  /** 合计费用 */
  total: Rational;
  /** 建组时两侧字素数（用于界面解释长度项） */
  sourceGraphemes: number;
  translationGraphemes: number;
}

/** DP 单个单元格的回溯指针。 */
export interface Backpointer {
  /** 从哪个 (i,j) 跳来 */
  fromI: number;
  fromJ: number;
  kind: AlignmentStepKind;
}

export interface DpCell {
  /** 到达 (i,j) 的最小精确费用 */
  cost: Rational;
  /** 最优前驱（并列时按确定规则唯一选定） */
  back: Backpointer | null;
}

/** 回溯模式：完整 DP 表 或 分治固定行数窗口。 */
export type BacktraceMode = 'full-table' | 'divide-conquer';

export interface AlignmentStats {
  mode: BacktraceMode;
  /** 源/译句数 */
  sourceCount: number;
  translationCount: number;
  /** 实际求值的单元格数（工作量） */
  cellsEvaluated: number;
  /** 费用求值次数（与 cellsEvaluated 在本表实现中相等，分治会因重复分界而变大） */
  costEvaluations: number;
  /**
   * 峰值保存的 Rational 费用值数量：
   * 全表 ≈ (n+1)(m+1)；分治为固定行数窗口 × 递归深度内的最大值。
   */
  peakCostSlots: number;
  /** 分治模式的递归调用次数（全表为 1） */
  recursionNodes: number;
  /** 分治重复计算的分界单元格数 */
  recomputedBoundaryCells: number;
  elapsedMs: number;
}

export interface AlignmentSolution {
  groups: AlignmentGroup[];
  totalCost: Rational;
  stats: AlignmentStats;
  /** 全表模式保留的完整 DP 表（分治模式为 null） */
  table: DpCell[][] | null;
}

/** 锁约束校验结果。 */
export interface LockValidation {
  ok: boolean;
  error?: string;
  /** 冲突的已存在锁组 id */
  conflictGroupId?: string;
}

/** 整个对齐台文档：双轨 + 费用参数 + 组序列。 */
export interface AlignmentDoc {
  version: 1;
  source: AlignmentTrack | null;
  translation: AlignmentTrack | null;
  params: AlignmentCostParams;
  /** 组始终按源/译句顺序排列；每句恰入一组由不变量保证 */
  groups: AlignmentGroup[];
  backtraceMode: BacktraceMode;
  updatedAt: number;
}

export const DEFAULT_ALIGNMENT_PARAMS: AlignmentCostParams = {
  lengthWeight: 10,
  gapPenalty: 500,
};
