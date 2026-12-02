/** 题目规范样例工程：媒体长 5000ms，A=[0,1000)、B=[2000,3000)。 */
import type { ProjectDoc } from './types';
import { DEFAULT_SETTINGS } from './types';

export const SAMPLE_MEDIA_DURATION_MS = 5000;
export const SAMPLE_BLOB_KEY = 'media:sample-pattern-5000';

export function createSampleDoc(): ProjectDoc {
  const now = Date.now();
  return {
    id: 'project-sample-ab-5000',
    name: '规范示例 · A/B 拖动 5000ms',
    media: {
      name: '代码生成时间标记画面-5000ms.webm',
      durationMs: SAMPLE_MEDIA_DURATION_MS,
      kind: 'sample',
      blobKey: SAMPLE_BLOB_KEY,
      mime: 'video/webm',
      width: 1280,
      height: 720,
    },
    settings: { ...DEFAULT_SETTINGS, box: { ...DEFAULT_SETTINGS.box } },
    cues: [
      {
        id: 'cue-A',
        startMs: 0,
        endMs: 1000,
        text: 'A 句：从零毫秒开始',
        source: { kind: 'original' },
      },
      {
        id: 'cue-B',
        startMs: 2000,
        endMs: 3000,
        text: 'B 句：两秒位置的标记',
        source: { kind: 'original' },
      },
    ],
    revision: 1,
    updatedAt: now,
  };
}

/** 空白工程（导入视频后使用）。 */
export function createEmptyDoc(name = '未命名工程'): ProjectDoc {
  return {
    id: `project-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}`,
    name,
    media: null,
    settings: { ...DEFAULT_SETTINGS, box: { ...DEFAULT_SETTINGS.box } },
    cues: [],
    revision: 1,
    updatedAt: Date.now(),
  };
}
