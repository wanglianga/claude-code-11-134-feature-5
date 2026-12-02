/**
 * 本地字幕轨导入：SRT / WebVTT / 工作台 JSON。
 *
 * 只做格式解析与整数毫秒归一，不翻译、不猜语言、不改写文字。
 * 每条轨保留独立身份（side / trackId / originName / format / importedAt），
 * 解析结果按入点升序并做半开区间不重叠校验（相邻端点允许）。
 */
import type { Cue, Ms } from './types';
import { uid } from './uid';
import { sortCuesByStart } from './time';
import type { AlignmentTrack, TrackSide } from './alignmentTypes';

export interface TrackParseResult {
  ok: boolean;
  track?: AlignmentTrack;
  errors: string[];
  /** 解析出的原始条数（校验失败也返回，便于界面提示） */
  parsedCount: number;
}

interface ParsedCue {
  startMs: Ms;
  endMs: Ms;
  text: string;
}

/** SRT/VTT 时间码 → 整数毫秒（四舍五入到毫秒，源文件本身为毫秒/百分秒精度）。 */
export function parseTimecode(raw: string): Ms | null {
  const t = raw.trim();
  // HH:MM:SS,mmm / HH:MM:SS.mmm / MM:SS.mmm
  const m = t.match(/^(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{1,3})$/);
  if (!m) return null;
  const hours = m[1] ? Number(m[1]) : 0;
  const minutes = Number(m[2]);
  const seconds = Number(m[3]);
  const frac = m[4].padEnd(3, '0');
  const value = hours * 3_600_000 + minutes * 60_000 + seconds * 1000 + Number(frac);
  return Number.isSafeInteger(value) ? value : null;
}

function parseTimestampLine(line: string): { startMs: Ms; endMs: Ms } | null {
  const idx = line.indexOf('-->');
  if (idx < 0) return null;
  const left = line.slice(0, idx).trim();
  const rightRaw = line.slice(idx + 3).trim().split(/\s+/)[0] ?? '';
  const startMs = parseTimecode(left);
  const endMs = parseTimecode(rightRaw);
  if (startMs === null || endMs === null) return null;
  return { startMs, endMs };
}

/** 解析 SRT 或 WebVTT 文本（二者块结构兼容，统一入口按内容区分）。 */
export function parseSubtitleText(content: string, formatHint: 'srt' | 'webvtt'): ParsedCue[] {
  const text = content.replace(/^﻿/, '');
  void formatHint; // SRT/VTT 块结构相同；VTT 头部与 NOTE/REGION/STYLE 块在下方过滤
  const blocks = text.split(/\r?\n\r?\n+/);
  const out: ParsedCue[] = [];
  for (const block of blocks) {
    const rawLines = block.split(/\r?\n/).map((l) => l.replace(/\r$/, ''));
    const lines = rawLines.filter((l) => {
      const head = l.trim();
      // VTT 注释与区域块、SRT 序号行在时间行处理中自然跳过
      return !head.startsWith('NOTE') && !head.startsWith('REGION') && !head.startsWith('STYLE');
    });
    const timeIdx = lines.findIndex((l) => l.includes('-->'));
    if (timeIdx < 0) continue;
    const ts = parseTimestampLine(lines[timeIdx]);
    if (!ts) continue;
    const body = lines
      .slice(timeIdx + 1)
      .join('\n')
      .replace(/<[^>]+>/g, '') // 去掉 VTT/HTML 内联标签，保留文字本身
      .trim();
    out.push({ startMs: ts.startMs, endMs: ts.endMs, text: body });
  }
  return out;
}

/** 工作台 JSON：既接受完整导出包，也接受裸 cue 数组或 { cues: [...] }。 */
export function parseJsonTrack(content: string): ParsedCue[] {
  const data = JSON.parse(content) as unknown;
  const list: unknown[] = Array.isArray(data)
    ? data
    : data && typeof data === 'object' && Array.isArray((data as { cues?: unknown[] }).cues)
      ? (data as { cues: unknown[] }).cues
      : [];
  const out: ParsedCue[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const c = item as { startMs?: unknown; endMs?: unknown; text?: unknown };
    if (typeof c.startMs !== 'number' || typeof c.endMs !== 'number' || typeof c.text !== 'string') continue;
    out.push({ startMs: Math.round(c.startMs), endMs: Math.round(c.endMs), text: c.text });
  }
  return out;
}

function detectFormat(fileName: string, mime: string): 'srt' | 'webvtt' | 'json' | null {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.srt')) return 'srt';
  if (lower.endsWith('.vtt')) return 'webvtt';
  if (lower.endsWith('.json') || mime.includes('json')) return 'json';
  if (mime.includes('vtt')) return 'webvtt';
  return null;
}

function validateCues(cues: Cue[]): string[] {
  const errors: string[] = [];
  for (const c of cues) {
    if (!Number.isInteger(c.startMs) || !Number.isInteger(c.endMs)) errors.push(`存在非整数毫秒时间：${c.id}`);
    if (c.startMs < 0) errors.push(`存在负入点：${c.id}`);
    if (c.endMs <= c.startMs) errors.push(`出点必须严格大于入点：${c.id} [${c.startMs},${c.endMs})`);
  }
  const sorted = sortCuesByStart(cues);
  for (let i = 1; i < sorted.length; i += 1) {
    const prev = sorted[i - 1];
    const cur = sorted[i];
    if (prev.endMs > cur.startMs) {
      errors.push(`轨内字幕重叠：${prev.id}[${prev.startMs},${prev.endMs}) 与 ${cur.id}[${cur.startMs},${cur.endMs})（相邻端点允许）`);
    }
  }
  return errors;
}

/** 纯文本入口（测试与 async 文件读取后复用）。 */
export interface ImportTextOptions {
  format: 'srt' | 'webvtt' | 'json';
  now?: number;
}

export function importTrackText(
  content: string,
  originName: string,
  side: TrackSide,
  options: ImportTextOptions,
): TrackParseResult {
  let parsed: ParsedCue[];
  try {
    parsed =
      options.format === 'json'
        ? parseJsonTrack(content)
        : parseSubtitleText(content, options.format === 'srt' ? 'srt' : 'webvtt');
  } catch (err) {
    return { ok: false, errors: [`解析失败：${(err as Error).message}`], parsedCount: 0 };
  }
  if (parsed.length === 0) {
    return { ok: false, errors: [`${originName} 未解析出任何字幕块（请检查文件格式与时间码）`], parsedCount: 0 };
  }
  const cues: Cue[] = parsed.map((p) => ({
    id: uid(side === 'source' ? 'srcue' : 'trcue'),
    startMs: p.startMs,
    endMs: p.endMs,
    text: p.text,
    source: { kind: 'original' as const },
  }));
  const sorted = sortCuesByStart(cues);
  const errors = validateCues(sorted);
  if (errors.length > 0) return { ok: false, errors, parsedCount: parsed.length };
  const track: AlignmentTrack = {
    side,
    trackId: uid('track'),
    originName,
    format: options.format,
    importedAt: options.now ?? Date.now(),
    cues: sorted,
  };
  return { ok: true, track, errors: [], parsedCount: parsed.length };
}

/** 浏览器文件入口（File.text 是异步 API）。 */
export async function importTrackFileAsync(
  file: File,
  side: TrackSide,
  options?: { now?: number },
): Promise<TrackParseResult> {
  const format = detectFormat(file.name, file.type);
  if (!format) {
    return { ok: false, errors: [`不支持的字幕文件类型：${file.name || file.type || '未知'}（仅 .srt/.vtt/.json）`], parsedCount: 0 };
  }
  const content = await file.text();
  return importTrackText(content, file.name, side, { format, now: options?.now });
}
