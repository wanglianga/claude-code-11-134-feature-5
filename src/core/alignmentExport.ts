/**
 * 双语对齐台导出包（alignment-package/v1）。
 *
 * 包内完整保留：
 *  - 两条轨的独立身份（trackId/originName/format/importedAt）与整数毫秒字幕；
 *  - 组关系（步类型、两侧句 id、锁定/确认/待复核、确认依据与费用快照）；
 *  - 费用参数、回溯模式与缺口（1-0 / 0-1 组）。
 * 重读时重新跑不变量校验，并把文字/时间漂移的组置为待复核，不自动接回同号新句。
 */
import type { Cue } from './types';
import { compare } from './rational';
import { validateTrack } from './time';
import { detectDrift, validateAlignment } from './alignment';
import { createEmptyAlignmentDoc, syncDriftFlags } from './alignmentStore';
import type {
  AlignmentDoc,
  AlignmentGroup,
  AlignmentTrack,
  GroupCostSnapshot,
  TrackSide,
} from './alignmentTypes';

export const ALIGNMENT_PACKAGE_FORMAT = 'cc-subtitle-workbench/alignment-package';
export const ALIGNMENT_PACKAGE_VERSION = 1;

export interface ExportTrack {
  side: TrackSide;
  trackId: string;
  originName: string;
  format: string;
  importedAt: number;
  cueCount: number;
  cues: Cue[];
}

export interface ExportGroup {
  id: string;
  kind: AlignmentGroup['kind'];
  sourceIds: string[];
  translationIds: string[];
  locked: boolean;
  confirmed: boolean;
  needsReview: boolean;
  basis: AlignmentGroup['basis'];
  cost: {
    centerDelta: GroupCostSnapshot['centerDelta'];
    lengthTerm: GroupCostSnapshot['lengthTerm'];
    gapTerm: GroupCostSnapshot['gapTerm'];
    total: GroupCostSnapshot['total'];
    sourceGraphemes: number;
    translationGraphemes: number;
  };
}

export interface AlignmentPackage {
  format: typeof ALIGNMENT_PACKAGE_FORMAT;
  schemaVersion: number;
  exportedAt: string;
  params: AlignmentDoc['params'];
  backtraceMode: AlignmentDoc['backtraceMode'];
  tracks: {
    source: ExportTrack | null;
    translation: ExportTrack | null;
  };
  groups: ExportGroup[];
  /** 单侧缺口统计：1-0（缺译）与 0-1（缺源）各自的组数与涉及句 */
  gaps: {
    missingTranslation: { groupIds: string[]; cueIds: string[] };
    missingSource: { groupIds: string[]; cueIds: string[] };
  };
  validation: {
    trackIssues: ReturnType<typeof validateTrack>;
    alignmentIssues: ReturnType<typeof validateAlignment>;
    /** 重读校验用：双轨时间互不重叠、每句恰入一组、锁合法 */
    publishable: boolean;
  };
  semanticNote: string;
}

function exportTrack(track: AlignmentTrack | null): ExportTrack | null {
  if (!track) return null;
  return {
    side: track.side,
    trackId: track.trackId,
    originName: track.originName,
    format: track.format,
    importedAt: track.importedAt,
    cueCount: track.cues.length,
    cues: track.cues.map((c) => ({ ...c })),
  };
}

export function buildAlignmentPackage(doc: AlignmentDoc, exportedAt = new Date().toISOString()): AlignmentPackage {
  const sourceIssues = doc.source ? validateTrack(doc.source.cues, 0) : [];
  const translationIssues = doc.translation ? validateTrack(doc.translation.cues, 0) : [];
  const alignmentIssues = validateAlignment(doc);
  const groups: ExportGroup[] = doc.groups.map((g) => ({
    id: g.id,
    kind: g.kind,
    sourceIds: [...g.sourceIds],
    translationIds: [...g.translationIds],
    locked: g.locked,
    confirmed: g.confirmed,
    needsReview: g.needsReview,
    basis: {
      confirmedAt: g.basis.confirmedAt,
      entries: g.basis.entries.map((e) => ({ ...e })),
    },
    cost: {
      centerDelta: { ...g.cost.centerDelta },
      lengthTerm: { ...g.cost.lengthTerm },
      gapTerm: { ...g.cost.gapTerm },
      total: { ...g.cost.total },
      sourceGraphemes: g.cost.sourceGraphemes,
      translationGraphemes: g.cost.translationGraphemes,
    },
  }));

  const missingTranslationGroups = doc.groups.filter((g) => g.kind === '1-0');
  const missingSourceGroups = doc.groups.filter((g) => g.kind === '0-1');

  const pkg: AlignmentPackage = {
    format: ALIGNMENT_PACKAGE_FORMAT,
    schemaVersion: ALIGNMENT_PACKAGE_VERSION,
    exportedAt,
    params: { ...doc.params },
    backtraceMode: doc.backtraceMode,
    tracks: {
      source: exportTrack(doc.source),
      translation: exportTrack(doc.translation),
    },
    groups,
    gaps: {
      missingTranslation: {
        groupIds: missingTranslationGroups.map((g) => g.id),
        cueIds: missingTranslationGroups.flatMap((g) => g.sourceIds),
      },
      missingSource: {
        groupIds: missingSourceGroups.map((g) => g.id),
        cueIds: missingSourceGroups.flatMap((g) => g.translationIds),
      },
    },
    validation: {
      trackIssues: [...sourceIssues, ...translationIssues],
      alignmentIssues,
      publishable: sourceIssues.length === 0 && translationIssues.length === 0 && alignmentIssues.length === 0,
    },
    semanticNote:
      '费用最小仅表示在给定非负整数参数下时间中心差与字素长度差的总代价最小，不代表译文语义正确；关联须经编辑者确认。',
  };
  return pkg;
}

export interface ReloadResult {
  doc: AlignmentDoc;
  issues: string[];
  /** 重读后检测到漂移（文字/时间相对确认依据变化）的组 id */
  driftedGroupIds: string[];
}

/**
 * 从导出包重读：恢复双轨身份、组关系、锁、缺口与时间；
 * 重新执行全部不变量校验并同步待复核标记。
 */
export function reloadAlignmentPackage(pkg: AlignmentPackage, now = Date.now()): ReloadResult {
  const issues: string[] = [];
  if (pkg.format !== ALIGNMENT_PACKAGE_FORMAT || pkg.schemaVersion !== ALIGNMENT_PACKAGE_VERSION) {
    issues.push(`包格式/版本不匹配：${pkg.format} v${pkg.schemaVersion}`);
  }
  const restoreTrack = (t: ExportTrack | null): AlignmentTrack | null =>
    t
      ? {
          side: t.side,
          trackId: t.trackId,
          originName: t.originName,
          format: t.format,
          importedAt: t.importedAt,
          cues: t.cues.map((c) => ({ ...c, source: { ...c.source } })),
        }
      : null;

  const doc: AlignmentDoc = {
    ...createEmptyAlignmentDoc(now),
    source: restoreTrack(pkg.tracks.source),
    translation: restoreTrack(pkg.tracks.translation),
    params: { ...pkg.params },
    backtraceMode: pkg.backtraceMode,
    groups: pkg.groups.map((g) => ({
      id: g.id,
      kind: g.kind,
      sourceIds: [...g.sourceIds],
      translationIds: [...g.translationIds],
      locked: g.locked,
      confirmed: g.confirmed,
      needsReview: g.needsReview,
      basis: {
        confirmedAt: g.basis.confirmedAt,
        entries: g.basis.entries.map((e) => ({ ...e })),
      },
      cost: {
        centerDelta: { ...g.cost.centerDelta },
        lengthTerm: { ...g.cost.lengthTerm },
        gapTerm: { ...g.cost.gapTerm },
        total: { ...g.cost.total },
        sourceGraphemes: g.cost.sourceGraphemes,
        translationGraphemes: g.cost.translationGraphemes,
      },
    })),
    updatedAt: now,
  };

  if (doc.source && doc.translation) {
    for (const issue of validateTrack(doc.source.cues, 0)) issues.push(`源轨：${issue.message}`);
    for (const issue of validateTrack(doc.translation.cues, 0)) issues.push(`译轨：${issue.message}`);
    for (const issue of validateAlignment(doc)) issues.push(issue.message);
    const drifted = detectDrift(doc);
    const synced = syncDriftFlags(doc, now);
    return { doc: synced, issues, driftedGroupIds: drifted };
  }
  return { doc, issues: [...issues, '包内缺少完整双轨，无法建立对齐台'], driftedGroupIds: [] };
}

/** 浏览器下载 JSON。 */
export function downloadAlignmentPackage(pkg: AlignmentPackage, filename?: string): void {
  const json = JSON.stringify(pkg, null, 2);
  const blob = new Blob([json], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename ?? `alignment-package-${pkg.tracks.source?.originName ?? 'dual'}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

/** 校验两份解的总费用是否精确相等（双回溯模式同最小费用的测试钩子）。 */
export function exactTotalEqual(a: { num: number; den: number }, b: { num: number; den: number }): boolean {
  return compare(a, b) === 0;
}
