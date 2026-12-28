// AIHOT 同步引擎回归测试（node monitor/tests/test-aihot-parse.js，无网络依赖）
// 背景：2026-12 官方封禁 .data 端点导致羊毛路连续失败近一周；本测试锁定新开放清单
// （free-tokens.md）的解析口径与三条保护规则：人工结论不回退、共用落地页不抢占、下架按标题匹配。
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { parseFreeTokensMd, mapDeal, mergeProtected, dedup, endedTitleMatcher, extractDATA } = require('../aihot-fetch.js');

let passed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('ok - ' + name); }
  catch (e) { console.error('FAIL - ' + name + '\n  ' + e.message); process.exitCode = 1; }
}

// 结构取自官方 free-tokens.md 真实样例（截选，字段口径与线上一致）
const FIXTURE = `# 大模型免费额度与免费 API：Token 羊毛

- 更新：2026-12-28 18:41（北京时间）

## 每天都能领（2 个）

### 海绵音乐每天登录领 100 积分

- 提供方：海绵音乐
- 能领多少：100 积分（每天 · 暂无适用的积分单独售价，暂不折价）
- API 调用：不支持
- 怎么领：App 和网页各自发放每日登录积分，余额互通。
- 能用在：海绵音乐内的 Music 5.3 写歌、歌曲生成与改编
- 门槛：限产品内使用、登录自动发放
- 有效期：按积分条款，登录积分次日凌晨 5 点清零
- 核实：2026-12-28 00:41（北京时间）；官方页面
- 去领：https://www.haimian.com/
- 活动详情：https://aihot.news/free-tokens#deal-haimian-music-daily-100

### 华为云码道免费版每日签到领 50 积分

- 提供方：华为云码道
- 能领多少：50 积分（每天）
- API 调用：不支持
- 怎么领：在码道的“活动福利”点击“每日领取”。
- 能用在：码道内置模型；Kimi K3.1 Pro、GLM-5.3-Flash
- 门槛：限产品内使用、需每日手动领取
- 有效期：当日领取当日有效
- 截止：2026-12-31 23:59（北京时间）
- 核实：2026-12-28 00:41（北京时间）；官方页面
- 去领：https://support.huaweicloud.com/offers-codeartsagent/codeartsagent_offers_0004.html
- 活动详情：https://aihot.news/free-tokens#deal-codearts-daily-100-202611

## 其他福利（3 个）

### 阿里云在读学生领 300 元模型抵扣金

- 提供方：阿里云百炼
- 能领多少：¥300（面值）
- API 调用：支持
- 怎么领：中国高校在读学生完成学生实名认证后可领 300 元。
- 能用在：百炼后付费推理、训练、部署
- 门槛：仅在读学生、要实名
- 有效期：领取后一年
- 截止：2027-03-31 23:59（北京时间）
- 核实：2026-12-28 00:41（北京时间）；官方页面
- 去领：https://help.aliyun.com/zh/model-studio/introduction-to-yungongkaiwu
- 活动详情：https://aihot.news/free-tokens#deal-aliyun-student-300-2027

### 面壁 MiniCPM-OCR API 限时免费

- 提供方：面壁智能 MiniCPM
- 能领多少：免费（两款 OCR 模型输入和输出限时免费）
- API 调用：支持
- 怎么领：登录面壁国内开放平台后创建 API Key。
- 能用在：MiniCPM-OCR-1.0、MiniCPM-OCR-Jev
- 核实：2026-12-28 10:11（北京时间）；官方页面
- 去领：https://platform.modelbest.cn/console/docs/models
- 活动详情：https://aihot.news/free-tokens#deal-modelbest-minicpm-ocr-free-api

### 面壁 MiniCPM-V 4.7 两款视觉模型限时免费

- 提供方：面壁智能 MiniCPM
- 能领多少：免费（两款 MiniCPM-V 4.7 输入和输出限时免费）
- API 调用：支持
- 怎么领：在面壁开放平台登录后创建 API Key。
- 能用在：MiniCPM-V-4.7-1B、MiniCPM-V-4.7-35B-A3B
- 核实：2026-12-28 10:11（北京时间）；官方页面
- 去领：https://platform.modelbest.cn/console/docs/models
- 活动详情：https://aihot.news/free-tokens#deal-modelbest-minicpm-v47-free-api-202611

## 免费额度更新记录

- 2026-12-28 05:51（北京时间） · 领取条件更新 · 讯飞 AStudio 体验版每天登录领 100 积分 https://aihot.news/free-tokens#deal-iflytek-astudio-daily-100

## 已截止或撤下的活动

- 2026-12-28 18:43（北京时间） · 本站撤下 · 模思 MOSS-MOVA-1.1 视频生成限时免费
- 2026-12-16 00:00（北京时间） · 已截止 · 扣子免费版限时每天登录领 120 积分

## 回答提示
- 额度、门槛和截止时间以活动页为准。
`;

const parsed = parseFreeTokensMd(FIXTURE);

test('解析：活动/撤下/更新记录条数', () => {
  assert.strictEqual(parsed.deals.length, 5);
  assert.strictEqual(parsed.ended.length, 2);
  assert.strictEqual(parsed.updates.length, 1);
  assert.strictEqual(parsed.updates[0].title, '讯飞 AStudio 体验版每天登录领 100 积分');
});

test('解析：deal id 从活动详情锚点提取，与旧接口同源', () => {
  assert.strictEqual(parsed.deals[0].id, 'haimian-music-daily-100');
  assert.ok(parsed.deals.every(d => d.id && d.url));
});

test('解析：分组定周期，其他福利按标题推断', () => {
  const byId = Object.fromEntries(parsed.deals.map(d => [d.id, d]));
  assert.strictEqual(byId['haimian-music-daily-100'].kind, 'daily');
  assert.strictEqual(byId['codearts-daily-100-202611'].kind, 'daily');
  assert.strictEqual(byId['aliyun-student-300-2027'].kind, 'once');
  assert.strictEqual(byId['modelbest-minicpm-ocr-free-api'].kind, 'limited');
});

test('解析：门槛/截止/核实/API 支持字段', () => {
  const byId = Object.fromEntries(parsed.deals.map(d => [d.id, d]));
  const stu = byId['aliyun-student-300-2027'];
  assert.ok(stu.studentOnly && stu.realName);
  assert.strictEqual(stu.endsAt, '2027-03-31');
  assert.strictEqual(stu.verifiedAt, '2026-12-28');
  assert.strictEqual(stu.evidence, 'official');
  assert.strictEqual(byId['haimian-music-daily-100'].apiSupport, false);
  assert.strictEqual(stu.apiSupport, true);
  assert.strictEqual(byId['codearts-daily-100-202611'].endsAt, '2026-12-31');
});

test('映射：不支持 API 的签到活动归 signin，学生归 student，限免归 event', () => {
  const byId = Object.fromEntries(parsed.deals.map(d => [d.id, d]));
  assert.strictEqual(mapDeal(byId['haimian-music-daily-100']).c, 'signin');
  assert.strictEqual(mapDeal(byId['aliyun-student-300-2027']).c, 'student');
  const ocr = mapDeal(byId['modelbest-minicpm-ocr-free-api']);
  assert.strictEqual(ocr.c, 'event');
  assert.strictEqual(ocr.s, 'event');
  assert.strictEqual(ocr.v, '第三方');
  assert.ok(ocr.L.every(l => /^https?:\/\//.test(l[1])));
});

test('映射：必填字段齐全且日期格式合法（validate-build 口径）', () => {
  for (const deal of parsed.deals) {
    const m = mapDeal(deal);
    for (const k of ['n', 'p', 'q', 't', 'u', 'e', 's', 'v', 'd']) assert.ok(m[k], deal.id + ' 缺 ' + k);
    assert.ok(['active', 'event', 'dead'].includes(m.s));
    assert.ok(/^\d{4}-\d{2}-\d{2}$/.test(m.d));
  }
});

test('保护：人工升级条目刷新不回退可信度/核实日期/来源/复核备注', () => {
  const deal = parsed.deals[0];
  const old = {
    n: deal.title, ai: deal.id, v: '官方', d: '2026-12-07', c: 'signin', r: 'c', e: '人工核实的有效期', s: 'active', g: 'x',
    k: '限制：旧。AIHOT 自动收录（证据标注：官方页面）；2026-12-07 官方页复核：官方定价页直核，每日 100 积分',
    L: [['AIHOT Token羊毛', 'https://aihot.news/free-tokens'], ['厂商页面（经 AIHOT 核实）', 'https://vendor.example/pricing']]
  };
  const out = mergeProtected(mapDeal(deal), old);
  assert.strictEqual(out.v, '官方');
  assert.strictEqual(out.d, '2026-12-07');
  assert.strictEqual(out.e, '人工核实的有效期');
  assert.strictEqual(out.g, 'x');
  assert.deepStrictEqual(out.L, old.L);
  assert.ok(out.k.includes('2026-12-07 官方页复核'));
  assert.ok(out.k.includes('AIHOT 自动收录')); // 新事实字段仍刷新
  assert.strictEqual(out.q, deal.detail);
});

test('保护：第三方条目正常整体刷新', () => {
  const deal = parsed.deals[0];
  const old = { n: deal.title, ai: deal.id, v: '第三方', d: '2026-11-10', k: 'AIHOT 自动收录（证据标注：客户端实测）', L: [], c: 'signin', r: 'c', e: '旧', s: 'active' };
  const out = mergeProtected(mapDeal(deal), old);
  assert.strictEqual(out.v, '第三方');
  assert.strictEqual(out.d, deal.verifiedAt);
  assert.strictEqual(out.e, mapDeal(deal).e);
});

test('迁移：官方改 deal id 后按 URL 命中旧自动条目 → update+migrate', () => {
  const DATA = [{ n: 'AStudio 体验版每天登录领 100 积分', ai: 'astudio-daily-100', s: 'active', v: '官方', q: '', l: '', p: '讯飞', L: [['x', 'https://agent.xfyun.cn/studio-guide/pricing']] }];
  const deal = { id: 'iflytek-astudio-daily-100', title: '讯飞 AStudio 体验版每天登录领 100 积分', url: 'https://agent.xfyun.cn/studio-guide/pricing', provider: '讯飞 AStudio', kind: 'daily', label: '', tags: [] };
  const v = dedup(deal, DATA, new Set());
  assert.strictEqual(v.action, 'update');
  assert.strictEqual(v.migrate, true);
  assert.strictEqual(v.entry.ai, 'astudio-daily-100');
});

test('防抢占：共用落地页的两个活动，id 精确命中者优先，后者不得覆盖', () => {
  const DATA = [{ n: '面壁 MiniCPM-OCR API 限时免费', ai: 'modelbest-minicpm-ocr-free-api', s: 'event', v: '第三方', q: '', l: '', p: '面壁', L: [['x', 'https://platform.modelbest.cn/console/docs/models']] }];
  const ocr = parsed.deals.find(d => d.id === 'modelbest-minicpm-ocr-free-api');
  const v47 = parsed.deals.find(d => d.id === 'modelbest-minicpm-v47-free-api-202611');
  const claimed = new Set(['modelbest-minicpm-ocr-free-api']);
  assert.strictEqual(dedup(ocr, DATA, claimed).action, 'update');
  assert.notStrictEqual(dedup(v47, DATA, claimed).action, 'update'); // 不许迁移抢占
  assert.strictEqual(dedup(v47, DATA, new Set()).migrate, true);      // 无认领时才允许 URL 迁移
});

test('下架：撤下清单按标题匹配（含包含式），短标题不误伤', () => {
  const hit = endedTitleMatcher(parsed.ended);
  assert.ok(hit('模思 MOSS-MOVA-1.1 视频生成限时免费'));
  assert.ok(hit('扣子免费版限时每天登录领 120 积分'));
  assert.ok(!hit('TRAE 每天签到领 50 积分'));
  assert.ok(!endedTitleMatcher([{ title: '短' }])('短尾巴活动名称'));
});

test('真实模板冒烟：DATA 可提取，全部自动条目映射后仍满足必填口径', () => {
  const tpl = fs.readFileSync(path.resolve(__dirname, '../../app_template.html'), 'utf8');
  const { DATA } = extractDATA(tpl);
  assert.ok(DATA.length >= 80);
  const aiEntries = DATA.filter(d => d.ai);
  assert.ok(aiEntries.length >= 50);
  for (const d of aiEntries) {
    assert.ok(['active', 'event', 'dead'].includes(d.s), d.ai + ' 状态非法');
    assert.ok(/^\d{4}-\d{2}-\d{2}$/.test(d.d), d.ai + ' 日期非法');
  }
});

console.log('\n' + passed + ' tests passed' + (process.exitCode ? ' (有失败)' : ''));