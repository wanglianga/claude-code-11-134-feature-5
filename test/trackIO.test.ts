import { describe, expect, it } from 'vitest';
import { importTrackText, parseTimecode } from '../src/core/trackIO';

const SRT = `1
00:00:00,000 --> 00:00:01,000
你好，世界

2
00:00:01,000 --> 00:00:02,500
第二句
第二行

3
01:02:03,250 --> 01:02:04,000
末句
`;

const VTT = `WEBVTT

NOTE 这是注释块，应被忽略

00:00:01.000 --> 00:00:02.000 position:50%
First line

00:00:02.500 --> 00:00:03.000
Second <b>line</b>
`;

describe('字幕轨导入（身份与时间保留）', () => {
  it('SRT：时间码精确到整数毫秒，文本与条数保留', () => {
    const r = importTrackText(SRT, 'demo.zh.srt', 'source', { format: 'srt', now: 123 });
    expect(r.ok).toBe(true);
    expect(r.errors).toEqual([]);
    expect(r.parsedCount).toBe(3);
    const track = r.track!;
    expect(track.side).toBe('source');
    expect(track.originName).toBe('demo.zh.srt');
    expect(track.format).toBe('srt');
    expect(track.importedAt).toBe(123);
    expect(track.trackId).toMatch(/^track_/);
    expect(track.cues.map((c) => [c.startMs, c.endMs])).toEqual([
      [0, 1000],
      [1000, 2500],
      [3723250, 3724000],
    ]);
    expect(track.cues[1].text).toBe('第二句\n第二行');
    // 各句 id 唯一且带侧前缀
    expect(new Set(track.cues.map((c) => c.id)).size).toBe(3);
    expect(track.cues.every((c) => c.id.startsWith('srcue_'))).toBe(true);
  });

  it('WebVTT：过滤注释/设置行并剥离内联标签', () => {
    const r = importTrackText(VTT, 'demo.en.vtt', 'translation', { format: 'webvtt' });
    expect(r.ok).toBe(true);
    const track = r.track!;
    expect(track.side).toBe('translation');
    expect(track.cues).toHaveLength(2);
    expect(track.cues[0].startMs).toBe(1000);
    expect(track.cues[1].text).toBe('Second line');
    expect(track.cues.every((c) => c.id.startsWith('trcue_'))).toBe(true);
  });

  it('JSON：接受裸 cue 数组与带 cues 包装两种形态', () => {
    const bare = JSON.stringify([
      { startMs: 0, endMs: 1000, text: 'A' },
      { startMs: 1000, endMs: 2000, text: 'B' },
    ]);
    const r1 = importTrackText(bare, 'a.json', 'source', { format: 'json' });
    expect(r1.ok).toBe(true);
    expect(r1.track!.cues).toHaveLength(2);
    const wrapped = JSON.stringify({ cues: [{ startMs: 500, endMs: 1500, text: 'X' }] });
    const r2 = importTrackText(wrapped, 'b.json', 'translation', { format: 'json' });
    expect(r2.ok).toBe(true);
    expect(r2.track!.cues[0].text).toBe('X');
  });

  it('时间码解析：百分秒、小时、非法输入', () => {
    expect(parseTimecode('00:00:01,500')).toBe(1500);
    expect(parseTimecode('01:02:03.25')).toBe(3723250);
    expect(parseTimecode('00:00:61.000')).toBe(61000); // 不做语义夹紧，只换算
    expect(parseTimecode('bad')).toBeNull();
  });

  it('轨内重叠整体拒绝（相邻端点允许）', () => {
    const overlap = `1
00:00:00,000 --> 00:00:01,500
A

2
00:00:01,000 --> 00:00:02,000
B
`;
    const r = importTrackText(overlap, 'bad.srt', 'source', { format: 'srt' });
    expect(r.ok).toBe(false);
    expect(r.errors.join(' ')).toContain('重叠');
  });

  it('相邻端点合法；end<=start 与空文件拒绝', () => {
    const adjacent = `1
00:00:00,000 --> 00:00:01,000
A

2
00:00:01,000 --> 00:00:02,000
B
`;
    expect(importTrackText(adjacent, 'ok.srt', 'source', { format: 'srt' }).ok).toBe(true);
    const bad = `1
00:00:02,000 --> 00:00:01,000
A
`;
    expect(importTrackText(bad, 'bad.srt', 'source', { format: 'srt' }).ok).toBe(false);
    expect(importTrackText('', 'empty.srt', 'source', { format: 'srt' }).ok).toBe(false);
  });

  it('JSON 语法错误返回失败而非抛异常', () => {
    const r = importTrackText('{not json', 'x.json', 'source', { format: 'json' });
    expect(r.ok).toBe(false);
    expect(r.errors[0]).toContain('解析失败');
  });
});
