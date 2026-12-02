/**
 * 本题规定的 JSON 字幕包（subtitle-package/v1）。
 * 文字、整数毫秒时间、断行预览与导出包绑定同一个已确认修订：
 * 导出函数只接收调用时刻捕获的文档快照与据此实测的布局，
 * 导出期间用户继续编辑产生的新修订不会进入该包。
 */
import type { Cue, CueLayout, ProjectDoc } from './types';
import { FRAME_SIZES } from './types';
import { describeMeasurement } from './layout';
import { validateTrack } from './time';

export const PACKAGE_FORMAT = 'cc-subtitle-workbench/package';
export const PACKAGE_SCHEMA_VERSION = 1;

export interface ExportCue {
  id: string;
  startMs: number;
  endMs: number;
  durationMs: number;
  /** 原文（合并句保留 '\n' 硬换行；拆分句保留字素切分后的原文片段） */
  text: string;
  source: Cue['source'];
  layout: {
    lineCount: number;
    maxLines: number;
    overflow: boolean;
    lines: Array<{ text: string; widthPx: number }>;
  };
}

export interface SubtitlePackage {
  format: typeof PACKAGE_FORMAT;
  schemaVersion: number;
  revisionId: string;
  revision: number;
  exportedAt: string;
  media: ProjectDoc['media'];
  display: {
    aspect: string;
    frame: { width: number; height: number };
    fontFamilyId: string;
    fontString: string;
    fontSize: number;
    maxLines: number;
    lineHeightRatio: number;
    box: ProjectDoc['settings']['box'];
  };
  measurement: ReturnType<typeof describeMeasurement>;
  timingRule: {
    unit: 'integer-ms';
    visibleCondition: 'startMs <= floor(currentTime*1000) < endMs';
    trackCount: 1;
    overlapAllowed: false;
    adjacentEndpointsAllowed: true;
  };
  cues: ExportCue[];
  validation: {
    trackIssues: ReturnType<typeof validateTrack>;
    overflowCueIds: string[];
    publishable: boolean;
  };
}

export interface BuildPackageInput {
  doc: ProjectDoc;
  layouts: Record<string, CueLayout>;
  fontReady: boolean;
  exportedAt?: string;
}

export function buildExportPackage(input: BuildPackageInput): SubtitlePackage {
  const { doc, layouts, fontReady } = input;
  const frameSize = FRAME_SIZES[doc.settings.aspect] ?? FRAME_SIZES['16:9'];

  const trackIssues = validateTrack(doc.cues, doc.media?.durationMs ?? 0);
  const overflowCueIds = doc.cues.filter((c) => layouts[c.id]?.overflow).map((c) => c.id);
  const publishable = trackIssues.length === 0 && overflowCueIds.length === 0;

  const pkg: SubtitlePackage = {
    format: PACKAGE_FORMAT,
    schemaVersion: PACKAGE_SCHEMA_VERSION,
    revisionId: `rev-${doc.revision}`,
    revision: doc.revision,
    exportedAt: input.exportedAt ?? new Date().toISOString(),
    media: doc.media ? { ...doc.media } : null,
    display: {
      aspect: doc.settings.aspect,
      frame: frameSize,
      fontFamilyId: doc.settings.fontFamilyId,
      fontString: layouts[doc.cues[0]?.id ?? '']?.fontString ?? '',
      fontSize: doc.settings.fontSize,
      maxLines: doc.settings.maxLines,
      lineHeightRatio: doc.settings.lineHeightRatio,
      box: { ...doc.settings.box },
    },
    measurement: describeMeasurement(doc.settings, fontReady),
    timingRule: {
      unit: 'integer-ms',
      visibleCondition: 'startMs <= floor(currentTime*1000) < endMs',
      trackCount: 1,
      overlapAllowed: false,
      adjacentEndpointsAllowed: true,
    },
    cues: doc.cues.map((cue) => {
      const layout = layouts[cue.id];
      return {
        id: cue.id,
        startMs: cue.startMs,
        endMs: cue.endMs,
        durationMs: cue.endMs - cue.startMs,
        text: cue.text,
        source: cue.source,
        layout: {
          lineCount: layout?.lineCount ?? 0,
          maxLines: doc.settings.maxLines,
          overflow: layout?.overflow ?? false,
          lines: (layout?.lines ?? []).map((l) => ({ text: l.text, widthPx: Math.round(l.width * 100) / 100 })),
        },
      };
    }),
    validation: { trackIssues, overflowCueIds, publishable },
  };
  return pkg;
}

/** 触发浏览器下载 JSON 包。 */
export function downloadPackage(pkg: SubtitlePackage, filename?: string): void {
  const json = JSON.stringify(pkg, null, 2);
  const blob = new Blob([json], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename ?? `subtitle-package-rev${pkg.revision}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}
