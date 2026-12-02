import { describe, expect, it } from 'vitest';
import {
  ALIGNMENT_PACKAGE_FORMAT,
  ALIGNMENT_PACKAGE_VERSION,
  buildAlignmentPackage,
  exactTotalEqual,
  reloadAlignmentPackage,
} from '../src/core/alignmentExport';
import { confirmGroup, runSolve, setGroupLocked, syncDriftFlags, editTrackCue } from '../src/core/alignmentStore';
import { createSampleAlignmentDoc } from '../src/core/alignmentSample';
import { equal } from '../src/core/rational';

const NOW = 1_700_000_000_000;

describe('对齐台导出包与重读', () => {
  it('导出双轨身份、组关系、锁、缺口与费用组成', () => {
    let doc = runSolve(createSampleAlignmentDoc(NOW), NOW).doc;
    doc = confirmGroup(doc, doc.groups[1].id, NOW);
    doc = setGroupLocked(doc, doc.groups[2].id, true).doc;
    const pkg = buildAlignmentPackage(doc, '2026-12-02T00:00:00.000Z');

    expect(pkg.format).toBe(ALIGNMENT_PACKAGE_FORMAT);
    expect(pkg.schemaVersion).toBe(ALIGNMENT_PACKAGE_VERSION);
    // 双轨来源身份
    expect(pkg.tracks.source!.originName).toBe('sample-source.zh.srt');
    expect(pkg.tracks.source!.trackId).toBe('track-sample-source');
    expect(pkg.tracks.translation!.originName).toBe('sample-translation.en.vtt');
    expect(pkg.tracks.source!.cueCount).toBe(3);
    expect(pkg.tracks.translation!.cueCount).toBe(3);
    // 整数毫秒时间原样保留
    expect(pkg.tracks.source!.cues.map((c) => [c.startMs, c.endMs])[1]).toEqual([1000, 2000]);
    // 组关系：步类型、锁/确认、依据
    expect(pkg.groups.map((g) => g.kind)).toEqual(['1-0', '1-2', '1-1']);
    expect(pkg.groups[1].confirmed).toBe(true);
    expect(pkg.groups[2].locked).toBe(true);
    expect(pkg.groups[1].basis.entries.length).toBe(3); // 1 源 + 2 译
    // 费用组成保留精确分数
    expect(pkg.groups[0].cost.gapTerm).toEqual({ num: 500, den: 1 });
    expect(pkg.groups[0].cost.total).toEqual({ num: 500, den: 1 });
    // 缺口统计
    expect(pkg.gaps.missingTranslation.groupIds).toHaveLength(1);
    expect(pkg.gaps.missingTranslation.cueIds).toEqual(pkg.groups[0].sourceIds);
    expect(pkg.gaps.missingSource.groupIds).toEqual([]);
    expect(pkg.validation.publishable).toBe(true);
    expect(pkg.semanticNote).toContain('不代表译文语义正确');
  });

  it('JSON 可序列化且往返后锁/缺口/时间/身份一致', () => {
    let doc = runSolve(createSampleAlignmentDoc(NOW), NOW).doc;
    doc = setGroupLocked(doc, doc.groups[2].id, true).doc;
    const pkg = buildAlignmentPackage(doc);
    const reparsed = JSON.parse(JSON.stringify(pkg)) as typeof pkg;
    const reload = reloadAlignmentPackage(reparsed, NOW + 5000);
    expect(reload.issues).toEqual([]);
    const d = reload.doc;
    expect(d.source!.trackId).toBe('track-sample-source');
    expect(d.translation!.originName).toBe('sample-translation.en.vtt');
    expect(d.source!.cues.map((c) => [c.startMs, c.endMs])).toEqual(pkg.tracks.source!.cues.map((c) => [c.startMs, c.endMs]));
    expect(d.groups.map((g) => [g.kind, g.locked, g.confirmed])).toEqual(
      pkg.groups.map((g) => [g.kind, g.locked, g.confirmed]),
    );
    // 缺口仍在
    expect(d.groups[0].kind).toBe('1-0');
    expect(d.groups[0].translationIds).toEqual([]);
    // 费用精确相等
    for (let i = 0; i < d.groups.length; i += 1) {
      expect(exactTotalEqual(d.groups[i].cost.total, pkg.groups[i].cost.total)).toBe(true);
    }
  });

  it('重读后文字/时间漂移的组自动置待复核，且不自动接回', () => {
    let doc = runSolve(createSampleAlignmentDoc(NOW), NOW).doc;
    doc = confirmGroup(doc, doc.groups[1].id, NOW);
    const groupId = doc.groups[1].id;
    const basisText = doc.groups[1].basis.entries[0].text;
    const pkg = buildAlignmentPackage(doc);
    // 模拟导出后、重读前有人改了源句文字
    pkg.tracks.source!.cues[1].text = '重读前被修改过的源句文字';
    const reload = reloadAlignmentPackage(pkg, NOW + 9000);
    expect(reload.driftedGroupIds).toContain(groupId);
    const g = reload.doc.groups.find((x) => x.id === groupId)!;
    expect(g.needsReview).toBe(true);
    // 关系与旧依据保留，没有接回任何新句
    expect(g.basis.entries[0].text).toBe(basisText);
    expect(g.sourceIds).toEqual(doc.groups[1].sourceIds);
  });

  it('重读破坏覆盖不变量时报告问题', () => {
    const doc = runSolve(createSampleAlignmentDoc(NOW), NOW).doc;
    const pkg = buildAlignmentPackage(doc);
    // 让两个组引用同一个译句 → 重复覆盖
    pkg.groups[1].translationIds = [pkg.groups[1].translationIds[0]];
    pkg.groups[2].translationIds = [pkg.groups[1].translationIds[0]];
    const reload = reloadAlignmentPackage(pkg, NOW);
    expect(reload.issues.some((m) => m.includes('多个组'))).toBe(true);
  });

  it('轨道存在重叠问题时 publishable=false', () => {
    const doc = runSolve(createSampleAlignmentDoc(NOW), NOW).doc;
    const edited = editTrackCue(doc, 'source', doc.source!.cues[2].id, { startMs: 1500 }, 0, NOW);
    // 与 S1[1000,2000) 重叠 → 编辑被拒绝，用受控破坏包验证导出校验
    expect(edited.error).toBeTruthy();
    const pkg = buildAlignmentPackage(doc);
    pkg.tracks.source!.cues[2].startMs = 1500; // 人为破坏
    const reload = reloadAlignmentPackage(pkg, NOW);
    expect(reload.issues.some((m) => m.includes('重叠'))).toBe(true);
  });

  it('两回溯模式的解在导出包里总费用精确一致', () => {
    const d1 = runSolve({ ...createSampleAlignmentDoc(NOW), backtraceMode: 'full-table' }, NOW).doc;
    const d2 = runSolve({ ...createSampleAlignmentDoc(NOW), backtraceMode: 'divide-conquer' }, NOW).doc;
    const p1 = buildAlignmentPackage(d1);
    const p2 = buildAlignmentPackage(d2);
    let sum1 = p1.groups[0].cost.total;
    let sum2 = p2.groups[0].cost.total;
    for (let i = 1; i < p1.groups.length; i += 1) {
      sum1 = { num: sum1.num * p1.groups[i].cost.total.den + p1.groups[i].cost.total.num * sum1.den, den: sum1.den * p1.groups[i].cost.total.den };
      sum2 = { num: sum2.num * p2.groups[i].cost.total.den + p2.groups[i].cost.total.num * sum2.den, den: sum2.den * p2.groups[i].cost.total.den };
    }
    expect(equal(sum1, sum2)).toBe(true);
    expect(syncDriftFlags(d1).groups.every((g) => !g.needsReview)).toBe(true);
  });
});
