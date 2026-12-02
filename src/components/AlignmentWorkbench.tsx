import { useMemo, useRef, useState } from 'react';
import type { Cue } from '../core/types';
import type { PlayerController } from '../hooks/usePlayer';
import type { AlignmentWorkbench } from '../hooks/useAlignmentWorkbench';
import type { AlignmentDoc, AlignmentGroup, AlignmentStats, TrackSide } from '../core/alignmentTypes';
import { importTrackFileAsync } from '../core/trackIO';
import { createSampleAlignmentDoc } from '../core/alignmentSample';
import { buildAlignmentPackage, downloadAlignmentPackage } from '../core/alignmentExport';
import { planGroupShift, applyGroupShift, groupStartMs } from '../core/sync';
import { formatExact, toNumber } from '../core/rational';
import { formatMs } from '../core/time';
import { segmentGraphemes } from '../core/grapheme';
import { sumGroupCosts } from '../core/alignmentStore';

interface WorkbenchProps {
  workbench: AlignmentWorkbench;
  player: PlayerController;
  onClose: () => void;
  onToast: (message: string, kind?: 'info' | 'success' | 'error') => void;
}

const KIND_LABEL: Record<AlignmentGroup['kind'], string> = {
  '1-1': '1 对 1',
  '1-2': '1 对 2',
  '2-1': '2 对 1',
  '1-0': '1 对 0 · 缺译',
  '0-1': '0 对 1 · 缺源',
};

export function AlignmentWorkbench({ workbench, player, onClose, onToast }: WorkbenchProps) {
  const { doc } = workbench;
  const [selectedGroupId, setSelectedGroupId] = useState<string | null>(null);
  const [selectedCue, setSelectedCue] = useState<{ side: TrackSide; cueId: string } | null>(null);
  const [stats, setStats] = useState<AlignmentStats | null>(null);
  const [shiftDraft, setShiftDraft] = useState('');
  const sourceFileRef = useRef<HTMLInputElement | null>(null);
  const translationFileRef = useRef<HTMLInputElement | null>(null);

  const totalCost = useMemo(() => (doc ? sumGroupCosts(doc.groups) : null), [doc]);
  const reviewCount = doc?.groups.filter((g) => g.needsReview).length ?? 0;
  const confirmedCount = doc?.groups.filter((g) => g.confirmed).length ?? 0;
  const lockedCount = doc?.groups.filter((g) => g.locked).length ?? 0;

  const handleFile = async (file: File, side: TrackSide) => {
    const r = await importTrackFileAsync(file, side);
    if (!r.ok || !r.track) {
      onToast(r.errors.join('；') || '导入失败', 'error');
      return;
    }
    workbench.importTrack(side, r.track);
    onToast(`已导入${side === 'source' ? '源' : '译'}轨「${file.name}」：${r.parsedCount} 句，身份与整数毫秒时间已保留`, 'success');
  };

  const handleSolve = () => {
    const r = workbench.solve();
    if (r.issue) {
      onToast(r.issue, 'error');
      return;
    }
    setStats(r.stats ?? null);
    setSelectedGroupId(null);
    onToast(
      `已按「${workbench.doc?.backtraceMode === 'full-table' ? '完整 DP 表' : '分治窗口'}」生成候选对齐：${workbench.doc?.groups.length ?? 0} 组，候选未确认`,
      'success',
    );
  };

  const handleLoadSample = () => {
    const sample = createSampleAlignmentDoc();
    workbench.applyDoc(sample);
    setStats(null);
    setSelectedGroupId(null);
    onToast('已载入对齐样例：源 3 句（首句缺译）、译 3 句，第一源句对应前两译句', 'info');
  };

  const handleExport = () => {
    if (!doc || !doc.source || !doc.translation) {
      onToast('请先导入双轨再导出', 'error');
      return;
    }
    const pkg = buildAlignmentPackage(doc);
    downloadAlignmentPackage(pkg);
    onToast(
      pkg.validation.publishable
        ? '已导出双轨对齐包：含来源身份、组关系、锁、缺口与精确费用'
        : `已导出（存在 ${pkg.validation.alignmentIssues.length + pkg.validation.trackIssues.length} 个校验问题，包内 validation 已标注）`,
      pkg.validation.publishable ? 'success' : 'info',
    );
  };

  const handleShift = (group: AlignmentGroup) => {
    if (!doc) return;
    const delta = Number(shiftDraft);
    if (!Number.isSafeInteger(delta)) {
      onToast('平移量必须是整数毫秒', 'error');
      return;
    }
    const plan = planGroupShift(doc, group.id, delta);
    if (plan.rejected) {
      onToast(plan.reason ?? '同步平移被拒绝', 'error');
      return;
    }
    workbench.applyDoc(applyGroupShift(doc, plan));
    onToast(`组 ${group.id.slice(-6)} 已统一平移 ${delta}ms；关系保留并进入待复核`, 'success');
    setShiftDraft('');
  };

  if (!workbench.booted || !doc) {
    return (
      <div className="align-overlay" data-testid="align-workbench">
        <div className="align-boot"><span className="spinner" /> 正在加载双语对齐台…</div>
      </div>
    );
  }

  const selectedGroup = doc.groups.find((g) => g.id === selectedGroupId) ?? null;
  const cueOf = (side: TrackSide, cueId: string) => (side === 'source' ? doc.source?.cues.find((c) => c.id === cueId) : doc.translation?.cues.find((c) => c.id === cueId)) ?? null;

  return (
    <div className="align-overlay" data-testid="align-workbench">
      <div className="align-shell">
        <header className="align-header">
          <div className="align-title">
            <span className="align-title-mark">双</span>
            <div>
              <strong>双语字幕对齐台</strong>
              <span className="align-sub">仅 1-1 / 1-2 / 2-1 / 1-0 / 0-1 · 顺序保持 · 每句恰入一组 · 不做机器翻译</span>
            </div>
          </div>
          <div className="align-header-actions">
            <span className={`align-save align-save-${workbench.saveState}`} data-testid="align-save-state">
              {workbench.saveState === 'saving' ? '保存中…' : workbench.saveState === 'saved' ? '已存 IndexedDB' : workbench.saveState === 'error' ? '保存失败' : ''}
            </span>
            <button type="button" className="btn btn-ghost btn-sm" data-testid="align-export" onClick={handleExport}>⬇ 导出双轨对齐包</button>
            <button type="button" className="btn btn-icon btn-sm" data-testid="align-close" onClick={onClose} title="返回主工作台">✕</button>
          </div>
        </header>

        <div className="align-toolbar panel">
          <div className="align-imports">
            <input ref={sourceFileRef} type="file" accept=".srt,.vtt,.json" className="hidden-file" data-testid="align-source-input"
              onChange={(e) => { const f = e.target.files?.[0]; if (f) void handleFile(f, 'source'); e.target.value = ''; }} />
            <input ref={translationFileRef} type="file" accept=".srt,.vtt,.json" className="hidden-file" data-testid="align-translation-input"
              onChange={(e) => { const f = e.target.files?.[0]; if (f) void handleFile(f, 'translation'); e.target.value = ''; }} />
            <button type="button" className="btn btn-secondary btn-sm" data-testid="align-import-source" onClick={() => sourceFileRef.current?.click()}>
              📥 导入源轨（.srt/.vtt/.json）
            </button>
            <button type="button" className="btn btn-secondary btn-sm" data-testid="align-import-translation" onClick={() => translationFileRef.current?.click()}>
              📥 导入译轨
            </button>
            <button type="button" className="btn btn-ghost btn-sm" data-testid="align-sample" onClick={handleLoadSample}>🧪 对齐样例</button>
          </div>

          <div className="align-params" data-testid="align-params">
            <label className="align-param">
              长度权（非负整数）
              <input
                type="number" min={0} step={1} value={doc.params.lengthWeight} data-testid="align-length-weight"
                onChange={(e) => workbench.changeParams({ lengthWeight: Number(e.target.value) })}
              />
            </label>
            <label className="align-param">
              缺失罚分（非负整数）
              <input
                type="number" min={0} step={1} value={doc.params.gapPenalty} data-testid="align-gap-penalty"
                onChange={(e) => workbench.changeParams({ gapPenalty: Number(e.target.value) })}
              />
            </label>
            <label className="align-param">
              回溯模式
              <select
                value={doc.backtraceMode} data-testid="align-mode"
                onChange={(e) => workbench.changeMode(e.target.value as AlignmentDoc['backtraceMode'])}
              >
                <option value="full-table">完整 DP 表（回查直接，占乘积空间）</option>
                <option value="divide-conquer">分治窗口（三行窗口，峰值小、分界重复算）</option>
              </select>
            </label>
            <button type="button" className="btn btn-primary btn-sm" data-testid="align-solve" onClick={handleSolve}
              disabled={!doc.source || !doc.translation}>
              🔍 运行对齐求解
            </button>
          </div>
        </div>

        <div className="align-track-meta panel">
          <TrackMeta side="source" track={doc.source} />
          <TrackMeta side="translation" track={doc.translation} />
          <div className="align-summary" data-testid="align-summary">
            <span>组 {doc.groups.length}</span>
            <span>已确认 {confirmedCount}</span>
            <span>已锁 {lockedCount}</span>
            <span className={reviewCount > 0 ? 'align-review-warn' : ''}>待复核 {reviewCount}</span>
            {totalCost && <span title="精确有理数累加">总费用 {formatExact(totalCost)}（≈{toNumber(totalCost).toFixed(3)}）</span>}
          </div>
        </div>

        <p className="align-semantic-note" data-testid="align-semantic-note">
          ⚠ 费用最小只代表在给定参数下「时间中心差 + 字素长度差」的总代价最小，<strong>不代表译文语义正确</strong>；
          本台不做机器翻译、不猜语言，所有关联须经编辑者逐组确认。
        </p>

        {workbench.issues.length > 0 && (
          <div className="align-issues" data-testid="align-issues">
            {workbench.issues.slice(0, 6).map((i, k) => (
              <div key={k} className="align-issue-row">⚠ {i.message}</div>
            ))}
          </div>
        )}

        {stats && (
          <div className="align-stats panel" data-testid="align-stats">
            <strong>上次求解工作量（{stats.mode === 'full-table' ? '完整表' : '分治窗口'}）</strong>
            <span>求值单元格 {stats.cellsEvaluated}</span>
            <span>费用求值 {stats.costEvaluations}</span>
            <span>峰值保存槽位 {stats.peakCostSlots}</span>
            <span>递归节点 {stats.recursionNodes}</span>
            <span>分界重复 {stats.recomputedBoundaryCells}</span>
            <span>耗时 {stats.elapsedMs.toFixed(2)}ms</span>
          </div>
        )}

        {(!doc.source || !doc.translation) && (
          <div className="align-empty panel" data-testid="align-empty">
            请分别导入源轨与译轨（本地 SRT / WebVTT / JSON），或点击「🧪 对齐样例」。两轨身份与时间各自保留，互不改写。
          </div>
        )}

        <div className="align-groups" data-testid="align-groups">
          {doc.groups.map((g, idx) => (
            <GroupRow
              key={g.id}
              index={idx}
              group={g}
              doc={doc}
              selected={g.id === selectedGroupId}
              selectedCue={selectedCue}
              cueOf={cueOf}
              shiftDraft={g.id === selectedGroupId ? shiftDraft : ''}
              onSelectGroup={() => setSelectedGroupId(g.id)}
              onSelectCue={(side, cueId) => {
                setSelectedCue({ side, cueId });
                // 逐句试听定位：点哪句就跳到该句入点
                const cue = cueOf(side, cueId);
                if (cue) player.seekTo(cue.startMs);
              }}
              onShiftDraft={setShiftDraft}
              onShift={() => handleShift(g)}
              onSeek={() => {
                const t = groupStartMs(g, doc);
                if (t !== null) player.seekTo(t);
              }}
              onConfirm={() => { workbench.confirm(g.id); onToast('关联已确认：依据已记录', 'success'); }}
              onReview={() => {
                const err = workbench.review(g.id);
                if (err) onToast(err, 'error');
                else onToast('复核通过：依据已按当前双轨刷新', 'success');
              }}
              onToggleLock={() => {
                const err = workbench.toggleLock(g.id, !g.locked);
                if (err) onToast(err, 'error');
                else onToast(!g.locked ? '组已锁定（冲突锁会被拒绝）' : '组已解锁', 'info');
              }}
              onRemove={() => {
                const err = workbench.remove(g.id);
                if (err) onToast(err, 'error');
              }}
            />
          ))}
        </div>

        {selectedGroup && (
          <GroupDetail
            doc={doc}
            group={selectedGroup}
            cueOf={cueOf}
            selectedCue={selectedCue}
            onEditCue={(side, cueId, patch) => {
              const err = workbench.editCue(side, cueId, patch);
              if (err) onToast(err, 'error');
              else onToast('已保存：受影响组标记待复核，关系依据保留', 'success');
            }}
          />
        )}
      </div>
    </div>
  );
}

function TrackMeta({ side, track }: { side: TrackSide; track: AlignmentDoc['source'] }) {
  return (
    <div className={`align-track-meta-col align-${side}`} data-testid={`align-meta-${side}`}>
      <strong>{side === 'source' ? '源轨' : '译轨'}</strong>
      {track ? (
        <span title="来源身份随工程与导出包保存">
          {track.originName} · {track.format} · {track.cues.length} 句 · {track.trackId.slice(-8)}
        </span>
      ) : (
        <span className="muted">未导入</span>
      )}
    </div>
  );
}

interface GroupRowProps {
  index: number;
  group: AlignmentGroup;
  doc: AlignmentDoc;
  selected: boolean;
  selectedCue: { side: TrackSide; cueId: string } | null;
  cueOf: (side: TrackSide, cueId: string) => Cue | null;
  shiftDraft: string;
  onSelectGroup: () => void;
  onSelectCue: (side: TrackSide, cueId: string) => void;
  onShiftDraft: (v: string) => void;
  onShift: () => void;
  onSeek: () => void;
  onConfirm: () => void;
  onReview: () => void;
  onToggleLock: () => void;
  onRemove: () => void;
}

function GroupRow(props: GroupRowProps) {
  const { group: g, cueOf } = props;
  const stateClass = g.needsReview ? 'is-review' : g.locked ? 'is-locked' : g.confirmed ? 'is-confirmed' : 'is-candidate';
  return (
    <div
      className={['align-group-row', 'panel', stateClass, props.selected ? 'selected' : ''].join(' ')}
      data-testid="align-group-row"
      data-group-id={g.id}
      data-kind={g.kind}
      onClick={props.onSelectGroup}
      role="button"
      tabIndex={0}
    >
      <div className="align-row-index">#{props.index + 1}</div>
      <div className="align-row-side">
        {g.sourceIds.length === 0 ? (
          <div className="align-gap-chip" data-testid="align-gap-source">缺源缺口（0-1）</div>
        ) : (
          g.sourceIds.map((id) => (
            <CueCard key={id} side="source" cue={cueOf('source', id)} active={props.selectedCue?.cueId === id}
              onClick={() => props.onSelectCue('source', id)} />
          ))
        )}
      </div>

      <div className="align-row-connector" data-testid="align-connector">
        <svg viewBox="0 0 80 40" preserveAspectRatio="none" aria-hidden="true">
          <path d="M2,20 C 24,6 56,34 78,20" fill="none" className={`align-link ${stateClass}`} />
        </svg>
        <span className="align-kind-badge" data-testid="align-kind">{KIND_LABEL[g.kind]}</span>
      </div>

      <div className="align-row-side">
        {g.translationIds.length === 0 ? (
          <div className="align-gap-chip" data-testid="align-gap-translation">缺译缺口（1-0）</div>
        ) : (
          g.translationIds.map((id) => (
            <CueCard key={id} side="translation" cue={cueOf('translation', id)} active={props.selectedCue?.cueId === id}
              onClick={() => props.onSelectCue('translation', id)} />
          ))
        )}
      </div>

      <div className="align-row-actions" onClick={(e) => e.stopPropagation()}>
        <div className="align-flags">
          {g.confirmed && <span className="tag tag-primary" data-testid="align-flag-confirmed">已确认</span>}
          {g.locked && <span className="tag tag-warn" data-testid="align-flag-locked">已锁定</span>}
          {g.needsReview && <span className="tag tag-danger" data-testid="align-flag-review">待复核</span>}
          {!g.confirmed && !g.locked && !g.needsReview && <span className="tag">候选</span>}
        </div>
        <div className="align-cost" data-testid="align-cost">
          <span title="|两侧组区间中心毫秒差|（有理数不取整）">中心差 {formatExact(g.cost.centerDelta)}</span>
          <span title="|两侧显示字素总数差| × 长度权">
            长度项 {formatExact(g.cost.lengthTerm)}（{g.cost.sourceGraphemes}↔{g.cost.translationGraphemes} 字素）
          </span>
          <span title="单侧缺失固定罚分">缺口项 {formatExact(g.cost.gapTerm)}</span>
          <strong>合计 {formatExact(g.cost.total)} ≈ {toNumber(g.cost.total).toFixed(3)}</strong>
        </div>
        <div className="align-buttons">
          <button type="button" className="btn btn-ghost btn-sm" data-testid="align-seek" onClick={props.onSeek}>▶ 逐句试听定位</button>
          {!g.confirmed && (
            <button type="button" className="btn btn-primary btn-sm" data-testid="align-confirm" onClick={props.onConfirm}>确认关联</button>
          )}
          {g.needsReview && (
            <button type="button" className="btn btn-secondary btn-sm" data-testid="align-review" onClick={props.onReview}>复核通过</button>
          )}
          <button type="button" className="btn btn-ghost btn-sm" data-testid="align-lock" onClick={props.onToggleLock}>
            {g.locked ? '🔓 解锁' : '🔒 锁定'}
          </button>
          <button type="button" className="btn btn-icon btn-sm" data-testid="align-remove" onClick={props.onRemove} disabled={g.locked} title="锁定组需先解锁">🗑</button>
        </div>
        <div className="align-shift">
          <label>
            同步平移（仅已确认组，整数 ms）
            <input
              type="number" step={1} value={props.shiftDraft} data-testid="align-shift-input"
              disabled={!g.confirmed} placeholder={g.confirmed ? '如 -200 / 500' : '先确认关联'}
              onChange={(e) => props.onShiftDraft(e.target.value)}
            />
          </label>
          <button type="button" className="btn btn-secondary btn-sm" data-testid="align-shift-apply" disabled={!g.confirmed} onClick={props.onShift}>
            执行平移
          </button>
        </div>
      </div>
    </div>
  );
}

function CueCard({ side, cue, active, onClick }: {
  side: TrackSide;
  cue: Cue | null | undefined;
  active: boolean;
  onClick: () => void;
}) {
  if (!cue) return <div className="align-cue-card align-cue-missing">依据句已缺失（不自动接回）</div>;
  return (
    <div
      className={['align-cue-card', `align-cue-${side}`, active ? 'active' : ''].join(' ')}
      data-testid="align-cue-card"
      data-cue-id={cue.id}
      onClick={onClick}
      role="button"
      tabIndex={0}
    >
      <div className="align-cue-time mono">[{cue.startMs}, {cue.endMs}) · {formatMs(cue.startMs)}</div>
      <div className="align-cue-text">{cue.text || <em className="muted">（空文本）</em>}</div>
      <div className="align-cue-meta">{segmentGraphemes(cue.text).length} 字素</div>
    </div>
  );
}

function GroupDetail({ doc, group, cueOf, selectedCue, onEditCue }: {
  doc: AlignmentDoc;
  group: AlignmentGroup;
  cueOf: GroupRowProps['cueOf'];
  selectedCue: { side: TrackSide; cueId: string } | null;
  onEditCue: (side: TrackSide, cueId: string, patch: { startMs?: number; endMs?: number; text?: string }) => void;
}) {
  const target = selectedCue ? cueOf(selectedCue.side, selectedCue.cueId) : null;
  return (
    <div className="align-detail panel" data-testid="align-detail">
      <h3>组详情与句编辑（改动会使所在组待复核）</h3>
      <div className="align-basis">
        <strong>确认依据（保留原依据，不自动接回同号新句）</strong>
        {group.basis.entries.map((e) => {
          const live = cueOf(e.side, e.cueId);
          const drifted = !live || live.text !== e.text || live.startMs !== e.startMs || live.endMs !== e.endMs;
          return (
            <div key={`${e.side}-${e.cueId}`} className={['align-basis-row', drifted ? 'drifted' : ''].join(' ')} data-testid="align-basis-row">
              <span className="mono">{e.side === 'source' ? '源' : '译'}·{e.cueId.slice(-6)}</span>
              <span>依据 [{e.startMs},{e.endMs}) 「{e.text}」</span>
              {drifted && <span className="tag tag-danger">已漂移</span>}
            </div>
          );
        })}
      </div>
      {target && selectedCue && (
        <CueEditorForm
          key={target.id}
          side={selectedCue.side}
          cue={target}
          onSave={(patch) => onEditCue(selectedCue.side, target.id, patch)}
        />
      )}
      {!target && <p className="muted">点击上方任一句卡片可编辑其文字或整数毫秒时间（{doc.groups.length} 个组）。</p>}
    </div>
  );
}

function CueEditorForm({ side, cue, onSave }: {
  side: TrackSide;
  cue: Cue;
  onSave: (patch: { startMs?: number; endMs?: number; text?: string }) => void;
}) {
  const [startMs, setStartMs] = useState(String(cue.startMs));
  const [endMs, setEndMs] = useState(String(cue.endMs));
  const [text, setText] = useState(cue.text);
  return (
    <div className="align-cue-editor" data-testid="align-cue-editor">
      <div className="align-cue-editor-head">
        <strong>{side === 'source' ? '源' : '译'}句 {cue.id.slice(-6)}</strong>
        <span className="muted">同轨重叠/非法时间会被整次拒绝</span>
      </div>
      <div className="align-cue-editor-times">
        <label>入点 ms<input type="number" step={1} value={startMs} data-testid="align-edit-start" onChange={(e) => setStartMs(e.target.value)} /></label>
        <label>出点 ms<input type="number" step={1} value={endMs} data-testid="align-edit-end" onChange={(e) => setEndMs(e.target.value)} /></label>
      </div>
      <textarea rows={2} value={text} data-testid="align-edit-text" onChange={(e) => setText(e.target.value)} />
      <button
        type="button"
        className="btn btn-primary btn-sm"
        data-testid="align-edit-save"
        onClick={() =>
          onSave({
            startMs: Number(startMs),
            endMs: Number(endMs),
            text,
          })
        }
      >
        保存改动
      </button>
    </div>
  );
}
