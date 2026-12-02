/**
 * 双语对齐台规范样例（纯数据，无 DOM 依赖）。
 *
 * 结构覆盖题目点名的两种形态：
 *  1. 源两句、译三句，第一源句对应前两译句（1-2 步），第二源句对第三译句（1-1）；
 *  2. 首句缺译：最前面的源句没有任何译句对应（1-0 单侧缺口）。
 *
 * 时间按整数毫秒布置，使期望结构在默认费用参数下即费用最优；
 * 单测同时固定「每句恰入一组、不串序」的不变量。
 */
import type { AlignmentDoc, AlignmentTrack } from './alignmentTypes';
import { DEFAULT_ALIGNMENT_PARAMS } from './alignmentTypes';

/**
 * 源轨三句（S0 为首句缺译）：
 *  S0 [0,500)        无译句
 *  S1 [1000,2000)    对 T1+T2
 *  S2 [3000,4000)    对 T3
 */
export const SAMPLE_SOURCE_ROWS: ReadonlyArray<readonly [number, number, string]> = [
  [0, 500, '片头独白：今天讲双语对齐'],
  [1000, 2000, '第一源句：译文把它拆成两句'],
  [3000, 4000, '第二源句：与第三译句一一对应'],
];

/**
 * 译轨三句（短文本，使两侧字素总量可比，避免长度项压过时间项）：
 *  T1 [1300,1400) ┐
 *  T2 [1500,1600) ┘ 合起来对 S1（两句中心紧贴 S1 中心 1500）
 *  T3 [3000,4000)    对 S2（中心完全重合）
 */
export const SAMPLE_TRANSLATION_ROWS: ReadonlyArray<readonly [number, number, string]> = [
  [1300, 1400, 'First half.'],
  [1500, 1600, 'Second half.'],
  [3000, 4000, 'One to one.'],
];

/** 期望对齐结构（步类型序列）：1-0 → 1-2 → 1-1。 */
export const SAMPLE_EXPECTED_KINDS = ['1-0', '1-2', '1-1'] as const;

export function createSampleSourceTrack(now = 0): AlignmentTrack {
  return {
    side: 'source',
    trackId: 'track-sample-source',
    originName: 'sample-source.zh.srt',
    format: 'srt',
    importedAt: now,
    cues: SAMPLE_SOURCE_ROWS.map(([startMs, endMs, text], i) => ({
      id: `sample-src-${i + 1}`,
      startMs,
      endMs,
      text,
      source: { kind: 'original' as const },
    })),
  };
}

export function createSampleTranslationTrack(now = 0): AlignmentTrack {
  return {
    side: 'translation',
    trackId: 'track-sample-translation',
    originName: 'sample-translation.en.vtt',
    format: 'webvtt',
    importedAt: now,
    cues: SAMPLE_TRANSLATION_ROWS.map(([startMs, endMs, text], i) => ({
      id: `sample-tr-${i + 1}`,
      startMs,
      endMs,
      text,
      source: { kind: 'original' as const },
    })),
  };
}

export function createSampleAlignmentDoc(now = 0): AlignmentDoc {
  return {
    version: 1,
    source: createSampleSourceTrack(now),
    translation: createSampleTranslationTrack(now),
    params: { ...DEFAULT_ALIGNMENT_PARAMS },
    groups: [],
    backtraceMode: 'full-table',
    updatedAt: now,
  };
}

/**
 * 字面「源两句、译三句」夹具（无缺口版本）：
 *  源 S1 [1000,2000) 对译 T1+T2（1-2），源 S2 [3000,4000) 对译 T3（1-1）。
 * 与带首句缺译的三句样例互补，专门固定题目点名的 2×3 全覆盖结构。
 */
export function createTwoByThreeTracks(now = 0): { source: AlignmentTrack; translation: AlignmentTrack } {
  return {
    source: {
      side: 'source',
      trackId: 'track-2x3-source',
      originName: 'two-by-three-source.srt',
      format: 'srt',
      importedAt: now,
      cues: [
        { id: 's23-1', startMs: 1000, endMs: 2000, text: '第一源句：译文把它拆成两句', source: { kind: 'original' as const } },
        { id: 's23-2', startMs: 3000, endMs: 4000, text: '第二源句：与第三译句一一对应', source: { kind: 'original' as const } },
      ],
    },
    translation: {
      side: 'translation',
      trackId: 'track-2x3-translation',
      originName: 'two-by-three-translation.vtt',
      format: 'webvtt',
      importedAt: now,
      cues: [
        { id: 't23-1', startMs: 1300, endMs: 1400, text: 'First half.', source: { kind: 'original' as const } },
        { id: 't23-2', startMs: 1500, endMs: 1600, text: 'Second half.', source: { kind: 'original' as const } },
        { id: 't23-3', startMs: 3000, endMs: 4000, text: 'One to one.', source: { kind: 'original' as const } },
      ],
    },
  };
}

/**
 * 长片夹具：按等间隔生成 n 源句 / m 译句，时间轴整齐对应，
 * 用于比较完整表与分治回溯的工作量（cellsEvaluated）与保存量（peakCostSlots）。
 */
export function createLongTracks(
  sourceCount: number,
  translationCount: number,
  now = 0,
): { source: AlignmentTrack; translation: AlignmentTrack } {
  const slot = 2000;
  const source: AlignmentTrack = {
    side: 'source',
    trackId: 'track-long-source',
    originName: 'long-source.srt',
    format: 'srt',
    importedAt: now,
    cues: Array.from({ length: sourceCount }, (_, i) => ({
      id: `long-src-${i + 1}`,
      startMs: i * slot,
      endMs: i * slot + 1000,
      text: `长片源句 ${i + 1}`,
      source: { kind: 'original' as const },
    })),
  };
  const translation: AlignmentTrack = {
    side: 'translation',
    trackId: 'track-long-translation',
    originName: 'long-translation.vtt',
    format: 'webvtt',
    importedAt: now,
    cues: Array.from({ length: translationCount }, (_, i) => ({
      id: `long-tr-${i + 1}`,
      startMs: i * slot,
      endMs: i * slot + 900,
      text: `Long translation line ${i + 1}`,
      source: { kind: 'original' as const },
    })),
  };
  return { source, translation };
}
