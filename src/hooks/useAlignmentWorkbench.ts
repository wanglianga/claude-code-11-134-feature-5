import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  AlignmentCostParams,
  AlignmentDoc,
  AlignmentStats,
  AlignmentTrack,
  BacktraceMode,
  DpCell,
  TrackSide,
} from '../core/alignmentTypes';
import {
  confirmGroup as confirmGroupOp,
  createEmptyAlignmentDoc,
  docIssues,
  editTrackCue,
  importTrack as importTrackOp,
  removeGroup as removeGroupOp,
  reviewGroup,
  runSolve,
  setBacktraceMode,
  setGroupLocked,
  setParams,
  syncDriftFlags,
} from '../core/alignmentStore';
import { clearAlignmentDoc, loadAlignmentDoc, saveAlignmentDoc } from '../storage/idb';

/**
 * 对齐台文档状态：纯函数操作 + IndexedDB 自动保存 + 漂移巡检。
 * 与主工程的撤销栈独立（对齐台有自己的确认/复核语义）。
 */
export function useAlignmentWorkbench() {
  const [doc, setDoc] = useState<AlignmentDoc | null>(null);
  const docRef = useRef<AlignmentDoc | null>(null);
  const [booted, setBooted] = useState(false);
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const saveTimer = useRef<number | null>(null);

  const update = useCallback((next: AlignmentDoc) => {
    docRef.current = next;
    setDoc(next);
  }, []);

  // 启动读取持久化的对齐台文档
  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const saved = await loadAlignmentDoc();
        if (alive && saved) {
          const flagged = syncDriftFlags({ ...saved, updatedAt: Date.now() });
          docRef.current = flagged;
          setDoc(flagged);
        } else {
          const empty = createEmptyAlignmentDoc();
          docRef.current = empty;
          setDoc(empty);
        }
      } catch {
        const empty = createEmptyAlignmentDoc();
        docRef.current = empty;
        setDoc(empty);
      } finally {
        if (alive) setBooted(true);
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  // 防抖自动保存
  useEffect(() => {
    if (!doc || !booted) return;
    if (saveTimer.current) window.clearTimeout(saveTimer.current);
    setSaveState('saving');
    saveTimer.current = window.setTimeout(() => {
      void (async () => {
        try {
          await saveAlignmentDoc(doc);
          setSaveState('saved');
        } catch {
          setSaveState('error');
        }
      })();
    }, 400);
    return () => {
      if (saveTimer.current) window.clearTimeout(saveTimer.current);
    };
  }, [doc, booted]);

  const flushSave = useCallback(async () => {
    if (docRef.current) await saveAlignmentDoc(docRef.current);
  }, []);

  const reset = useCallback(async () => {
    await clearAlignmentDoc();
    update(createEmptyAlignmentDoc());
  }, [update]);

  const importTrack = useCallback(
    (side: TrackSide, track: AlignmentTrack) => {
      const base = docRef.current ?? createEmptyAlignmentDoc();
      update(importTrackOp(base, side, track));
    },
    [update],
  );

  const solve = useCallback(
    (): { issue?: string; stats?: AlignmentStats; table?: DpCell[][] | null } => {
      const base = docRef.current;
      if (!base) return { issue: '对齐台尚未初始化' };
      const outcome = runSolve(base);
      update(outcome.doc);
      return { issue: outcome.issue, stats: outcome.stats, table: outcome.table };
    },
    [update],
  );

  const changeParams = useCallback(
    (patch: Partial<AlignmentCostParams>) => {
      const base = docRef.current;
      if (base) update(setParams(base, patch));
    },
    [update],
  );

  const changeMode = useCallback(
    (mode: BacktraceMode) => {
      const base = docRef.current;
      if (base) update(setBacktraceMode(base, mode));
    },
    [update],
  );

  const confirm = useCallback(
    (groupId: string) => {
      const base = docRef.current;
      if (base) update(confirmGroupOp(base, groupId));
    },
    [update],
  );

  const toggleLock = useCallback(
    (groupId: string, locked: boolean): string | undefined => {
      const base = docRef.current;
      if (!base) return '对齐台尚未初始化';
      const r = setGroupLocked(base, groupId, locked);
      update(r.doc);
      return r.error;
    },
    [update],
  );

  const review = useCallback(
    (groupId: string): string | undefined => {
      const base = docRef.current;
      if (!base) return '对齐台尚未初始化';
      const r = reviewGroup(base, groupId);
      update(r.doc);
      return r.error;
    },
    [update],
  );

  const remove = useCallback(
    (groupId: string): string | undefined => {
      const base = docRef.current;
      if (!base) return '对齐台尚未初始化';
      const r = removeGroupOp(base, groupId);
      update(r.doc);
      return r.error;
    },
    [update],
  );

  const editCue = useCallback(
    (side: TrackSide, cueId: string, patch: { startMs?: number; endMs?: number; text?: string }, mediaDurationMs = 0): string | undefined => {
      const base = docRef.current;
      if (!base) return '对齐台尚未初始化';
      const r = editTrackCue(base, side, cueId, patch, mediaDurationMs);
      update(r.doc);
      return r.error;
    },
    [update],
  );

  const applyDoc = useCallback(
    (next: AlignmentDoc) => update(next),
    [update],
  );

  const issues = doc ? docIssues(doc) : [];

  return {
    doc,
    docRef,
    booted,
    saveState,
    issues,
    flushSave,
    reset,
    importTrack,
    solve,
    changeParams,
    changeMode,
    confirm,
    toggleLock,
    review,
    remove,
    editCue,
    applyDoc,
  };
}

export type AlignmentWorkbench = ReturnType<typeof useAlignmentWorkbench>;
