// 双语对齐台真实浏览器端到端验证（可选开发依赖，不进入应用运行时与 Docker 构建）。
//
// 用法：
//   终端 A：npm run preview            （默认 http://127.0.0.1:4173）
//   终端 B（独立目录安装 playwright）：
//     cd /tmp/wb-e2e && npm i playwright@1.49.1
//     npx playwright install chromium
//     node e2e/alignment-check.mjs
//
// 环境变量：WB_URL（默认 http://127.0.0.1:4173）、WB_SHOT_DIR（默认 /tmp/wb-e2e/shots-align）、
// CHROME_BIN（指定 chromium/headless_shell）。
import { chromium } from 'playwright';
import fs from 'node:fs';

const BASE = process.env.WB_URL || 'http://127.0.0.1:4173';
const SHOT_DIR = process.env.WB_SHOT_DIR || '/tmp/wb-e2e/shots-align';
fs.mkdirSync(SHOT_DIR, { recursive: true });

const results = [];
function check(name, cond, extra = '') {
  results.push({ name, ok: !!cond, extra: String(extra) });
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ::  ' + extra : ''}`);
  if (!cond) process.exitCode = 1;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const launchOpts = {
  headless: true,
  args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--force-color-profile=srgb'],
};
if (process.env.CHROME_BIN) launchOpts.executablePath = process.env.CHROME_BIN;
const browser = await chromium.launch(launchOpts);
const context = await browser.newContext({ viewport: { width: 1500, height: 950 }, deviceScaleFactor: 1 });
const page = await context.newPage();

const consoleErrors = [];
page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
page.on('pageerror', (e) => consoleErrors.push('PAGEERROR: ' + e.message));

const api = (fn, ...args) => page.evaluate(({ fn, args }) => {
  const parts = fn.split('.');
  let cur = window.__WB__;
  for (const p of parts) cur = cur[p];
  return cur(...args);
}, { fn, args });

const SRT_SOURCE = `1
00:00:00,000 --> 00:00:00,500
片头独白：今天讲双语对齐

2
00:00:01,000 --> 00:00:02,000
第一源句：译文把它拆成两句

3
00:00:03,000 --> 00:00:04,000
第二源句：与第三译句一一对应
`;

const VTT_TRANSLATION = `WEBVTT

00:00:01.300 --> 00:00:01.400
First half.

00:00:01.500 --> 00:00:01.600
Second half.

00:00:03.000 --> 00:00:04.000
One to one.
`;

try {
  await page.goto(BASE, { waitUntil: 'networkidle' });
  await page.waitForSelector('[data-testid=welcome-overlay]', { timeout: 15000 });

  // 先载入主工程规范示例，获得真实 5000ms 媒体（试听定位需要）
  await page.click('[data-testid=welcome-sample]');
  await page.waitForFunction(
    () => { const s = window.__WB__?.getState(); return s && s.cues.length === 2 && s.durationMs > 4000; },
    null, { timeout: 90000 },
  );

  // 打开对齐台
  await page.click('[data-testid=btn-alignment]');
  await page.waitForSelector('[data-testid=align-workbench]', { timeout: 8000 });
  check('对齐台打开', await page.locator('[data-testid=align-workbench]').isVisible());
  check('初始双轨未导入提示', await page.locator('[data-testid=align-empty]').isVisible());

  // 真实文件输入导入双轨
  await page.setInputFiles('[data-testid=align-source-input]', { name: 'demo.zh.srt', mimeType: 'text/plain', buffer: Buffer.from(SRT_SOURCE, 'utf8') });
  await page.setInputFiles('[data-testid=align-translation-input]', { name: 'demo.en.vtt', mimeType: 'text/plain', buffer: Buffer.from(VTT_TRANSLATION, 'utf8') });
  await sleep(300);
  let doc = await api('alignment.getDoc');
  check('真实文件导入双轨身份与句数', doc.source.cues.length === 3 && doc.translation.cues.length === 3 &&
    doc.source.originName === 'demo.zh.srt' && doc.translation.format === 'webvtt',
    JSON.stringify([doc.source?.originName, doc.translation?.originName]));
  check('导入保留整数毫秒时间', doc.source.cues[1].startMs === 1000 && doc.translation.cues[2].endMs === 4000);

  // 完整表求解
  const fullResult = await api('alignment.solve');
  check('完整表求解无错误', !fullResult.issue, String(fullResult.issue));
  doc = await api('alignment.getDoc');
  const kinds = doc.groups.map((g) => g.kind);
  check('步序列 1-0 → 1-2 → 1-1', kinds.join(',') === '1-0,1-2,1-1', kinds.join(','));
  check('候选默认未确认', doc.groups.every((g) => !g.confirmed && !g.locked));
  check('每句恰入一组（源3译3全覆盖不重复）',
    new Set(doc.groups.flatMap((g) => g.sourceIds)).size === 3 &&
    new Set(doc.groups.flatMap((g) => g.translationIds)).size === 3 &&
    doc.groups.flatMap((g) => g.translationIds).length === 3);
  check('首句缺译缺口定位', doc.groups[0].kind === '1-0' && doc.groups[0].translationIds.length === 0);
  check('第一源句对应前两译句',
    doc.groups[1].sourceIds.length === 1 && doc.groups[1].translationIds.length === 2 &&
    doc.groups[1].translationIds[0] === doc.translation.cues[0].id &&
    doc.groups[1].translationIds[1] === doc.translation.cues[1].id);
  check('UI 渲染组数与缺口芯片',
    (await page.locator('[data-testid=align-group-row]').count()) === 3 &&
    (await page.locator('[data-testid=align-gap-translation]').count()) === 1);
  check('界面明示费用最小不代表语义正确',
    (await page.locator('[data-testid=align-semantic-note]').textContent()).includes('不代表译文语义正确'));
  check('费用组成完整展示',
    (await page.locator('[data-testid=align-cost]').first().textContent()).includes('中心差') &&
    (await page.locator('[data-testid=align-cost]').first().textContent()).includes('长度项'));
  check('完整表统计暴露乘积级峰值槽位', fullResult.stats.peakCostSlots === 16, JSON.stringify(fullResult.stats));
  await page.screenshot({ path: `${SHOT_DIR}/01-full-table.png` });

  // 分治窗口求解：同费用、峰值更小
  await api('alignment.setMode', 'divide-conquer');
  const dcResult = await api('alignment.solve');
  const dcDoc = await api('alignment.getDoc');
  check('分治模式给出相同步序列', dcDoc.groups.map((g) => g.kind).join(',') === '1-0,1-2,1-1');
  const sum = (groups) => groups.reduce((acc, g) => {
    const t = g.cost.total;
    return { num: acc.num * t.den + t.num * acc.den, den: acc.den * t.den };
  }, { num: 0, den: 1 });
  check('两模式总费用精确相等（分数）', JSON.stringify(sum(doc.groups)) === JSON.stringify(sum(dcDoc.groups)),
    `${JSON.stringify(sum(doc.groups))} vs ${JSON.stringify(sum(dcDoc.groups))}`);
  check('小问题（3×3≤48 格阈值）分治回退小表，峰值不劣于完整表；大尺寸的缩减由单测固定',
    dcResult.stats.peakCostSlots <= fullResult.stats.peakCostSlots &&
    dcResult.stats.recomputedBoundaryCells >= 0,
    `full=${fullResult.stats.peakCostSlots} dc=${dcResult.stats.peakCostSlots} recompute=${dcResult.stats.recomputedBoundaryCells}`);
  check('分治不返回整表', dcResult.table === null && fullResult.table !== null);
  await page.screenshot({ path: `${SHOT_DIR}/02-divide-conquer.png` });

  // 切回完整表，走确认/锁定/复核/平移全流程
  await api('alignment.setMode', 'full-table');
  await api('alignment.solve');
  doc = await api('alignment.getDoc');
  const g12 = doc.groups[1].id;
  const g11 = doc.groups[2].id;

  // 未确认组禁止平移
  const shiftRejected = await api('alignment.shift', g12, 100);
  check('未确认组同步平移被拒绝', shiftRejected.ok === false && shiftRejected.error.includes('已确认'));

  await api('alignment.confirm', g12);
  await api('alignment.confirm', g11);
  const lockErr = await api('alignment.toggleLock', g11, true);
  check('锁定成功无冲突错误', !lockErr, String(lockErr));
  doc = await api('alignment.getDoc');
  check('确认/锁定标志落库', doc.groups[1].confirmed === true && doc.groups[2].locked === true);

  // 改大缺失罚分后重解：锁组原样保留（高罚分下整体结构可能重排，属预期，只验证锁不丢）
  await api('alignment.setParams', { lengthWeight: 10, gapPenalty: 5000 });
  await api('alignment.solve');
  doc = await api('alignment.getDoc');
  const stillLocked = doc.groups.find((g) => g.id === g11);
  check('重解后锁组保留原 id/锁定/句引用', !!stillLocked && stillLocked.locked === true &&
    stillLocked.sourceIds.length === 1 && stillLocked.translationIds.length === 1);

  // 恢复默认参数重解：锁组在末端约束自由段，结构回到 1-0 → 1-2 → 1-1
  await api('alignment.setParams', { lengthWeight: 10, gapPenalty: 500 });
  await api('alignment.solve');
  doc = await api('alignment.getDoc');
  check('默认参数下结构恢复且锁仍在',
    doc.groups.map((g) => g.kind).join(',') === '1-0,1-2,1-1' && doc.groups.some((g) => g.locked));
  // 未锁的 1-2 组按结构重新定位（新 id、新候选）
  const g12Fresh = doc.groups.find((g) => g.kind === '1-2').id;
  await api('alignment.confirm', g12Fresh);

  // 合法统一平移
  const okShift = await api('alignment.shift', g11, 200);
  check('已确认组合法平移成功', okShift.ok && okShift.changes.length === 2, JSON.stringify(okShift.changes?.length));
  doc = await api('alignment.getDoc');
  const shiftedGroup = doc.groups.find((g) => g.id === g11);
  check('平移后组进入待复核且关系保留', shiftedGroup.needsReview === true && shiftedGroup.sourceIds.length === 1);
  check('两侧统一平移量、时长不变',
    doc.source.cues[2].startMs === 3200 && doc.source.cues[2].endMs === 4200 &&
    doc.translation.cues[2].startMs === 3200);

  // 制造重叠的平移必须整组拒绝
  const badShift = await api('alignment.shift', g11, -2500);
  check('重叠平移整组拒绝', badShift.ok === false && String(badShift.error).includes('整组拒绝'));
  doc = await api('alignment.getDoc');
  check('拒绝后轨时间不变', doc.source.cues[2].startMs === 3200);

  // 复核通过清除标记
  await api('alignment.review', g11);
  doc = await api('alignment.getDoc');
  check('复核通过后待复核清除、依据刷新',
    doc.groups.find((g) => g.id === g11).needsReview === false &&
    doc.groups.find((g) => g.id === g11).basis.entries[0].startMs === 3200);

  // 改文字 → 待复核，依据保留旧文字，不自动接回
  const g12Group = doc.groups.find((g) => g.id === g12Fresh);
  const cueId = g12Group.sourceIds[0];
  const oldBasisText = g12Group.basis.entries[0].text;
  await api('alignment.editCue', 'source', cueId, { text: '被人工修改过的第一源句' });
  doc = await api('alignment.getDoc');
  const drifted = doc.groups.find((g) => g.id === g12Fresh);
  check('改文字使组待复核', drifted.needsReview === true);
  check('确认依据保留旧文字（不自动接回）',
    drifted.basis.entries.find((e) => e.cueId === cueId).text === oldBasisText &&
    drifted.basis.entries.find((e) => e.cueId === cueId).text !== '被人工修改过的第一源句');

  // UI 点击句卡片 → 逐句试听定位到该句入点（真实媒体已载入）
  const targetStart = doc.source.cues.find((c) => c.id === cueId).startMs;
  await page.locator(`[data-testid=align-cue-card][data-cue-id="${cueId}"]`).first().click();
  await page.waitForFunction(
    (target) => Math.abs(window.__WB__.getState().timeMs - target) <= 50,
    targetStart,
    { timeout: 8000 },
  );
  const stSeek = await page.evaluate(() => window.__WB__.getState());
  check('点击句卡片逐句定位到入点', Math.abs(stSeek.timeMs - targetStart) <= 50, `timeMs=${stSeek.timeMs} target=${targetStart}`);
  await page.screenshot({ path: `${SHOT_DIR}/03-review-drift.png` });

  // 导出对齐包（真实下载）
  const [download] = await Promise.all([
    page.waitForEvent('download', { timeout: 10000 }),
    page.click('[data-testid=align-export]'),
  ]);
  const pkg = JSON.parse(fs.readFileSync(await download.path(), 'utf8'));
  check('导出包格式/双轨身份/组关系/锁/缺口',
    pkg.format === 'cc-subtitle-workbench/alignment-package' &&
    pkg.tracks.source.originName === 'demo.zh.srt' &&
    pkg.tracks.translation.originName === 'demo.en.vtt' &&
    pkg.groups.some((g) => g.locked) &&
    pkg.gaps.missingTranslation.cueIds.length === 1 &&
    typeof pkg.groups[0].cost.total.num === 'number');
  check('导出包语义免责声明', String(pkg.semanticNote).includes('不代表译文语义正确'));
  fs.writeFileSync(`${SHOT_DIR}/alignment-package.json`, JSON.stringify(pkg, null, 2));

  // IndexedDB 持久化：刷新后恢复
  await sleep(900);
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('[data-testid=welcome-overlay]', { timeout: 15000 });
  // 主工程未恢复时顶栏按钮不渲染，直接用验证钩子打开对齐台
  await api('alignment.open');
  await page.waitForSelector('[data-testid=align-workbench]', { timeout: 8000 });
  await sleep(400);
  const restored = await api('alignment.getDoc');
  check('刷新后对齐台文档恢复（组/锁/漂移标记）',
    restored.groups.length === 3 &&
    restored.groups.some((g) => g.locked) &&
    restored.groups.find((g) => g.id === g12Fresh).needsReview === true,
    JSON.stringify(restored.groups.map((g) => [g.kind, g.locked, g.needsReview])));
  check('恢复后双轨时间与来源身份不变',
    restored.source.originName === 'demo.zh.srt' && restored.source.cues[2].startMs === 3200);
  await page.screenshot({ path: `${SHOT_DIR}/04-restored.png` });
} catch (err) {
  check('E2E 执行无异常', false, err?.stack || String(err));
  await page.screenshot({ path: `${SHOT_DIR}/error.png` }).catch(() => {});
} finally {
  await sleep(400);
  const realErrors = consoleErrors.filter((e) => !/Failed to load resource|favicon|404|dbus|DBus|bus\.cc|Floss|VizNull|sandbox_linux/i.test(e));
  check('浏览器控制台无未预期错误', realErrors.length === 0, realErrors.slice(0, 5).join(' || '));
  await browser.close();
  const failed = results.filter((r) => !r.ok);
  console.log(`\n==== ALIGN E2E SUMMARY: ${results.length - failed.length}/${results.length} passed ====`);
  process.exit(failed.length === 0 ? 0 : 1);
}
