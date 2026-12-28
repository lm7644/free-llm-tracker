// AIHOT 同步引擎：抓取 aihot.news 的 Token羊毛清单（free-tokens.md 开放接口）与每日日报，合并进 DATA / NEWS。
// 匿名只读接口，无需 key；UA 按官方要求用 aihot-api/2.0.0，单 IP ≤60 次/分钟（本脚本每次运行 3 个请求）。
// 2026-12-28 改造：官方封禁网页自用数据端点（.data 返回 403 use_open_interfaces），
//   改用官方指定开放入口 https://aihot.news/free-tokens.md（Markdown 清单）；
//   /api/v1/* 强制压缩协商（不带 Accept-Encoding 返回 406），请求统一显式声明 gzip/br。
// 用法：node monitor/aihot-fetch.js [--dry-run]
// 约定：自动收录条目带 ai:<dealId> 标记、可信度固定「第三方」（人工核实后才可升级）；
//       命中去重的跳过并写入报告，不自动改写人工维护的条目；
//       已人工升级（官方/多方）的条目刷新时保留人工结论（可信度/核实日期/来源链接/分类/有效期/复核备注）。
const fs = require('fs');
const vm = require('vm');
const path = require('path');

const root = path.resolve(__dirname, '..');
const TPL = path.join(root, 'app_template.html');
const UA = 'aihot-api/2.0.0';
const DRY = process.argv.includes('--dry-run');
// 统一北京时间口径：runner 为 UTC，凌晨运行（00:00-07:59 UTC）若按本地日期
// 会把报告/核实日期写进「前一天」，与页面北京时间出刊日错位。
const todayISO = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);

const sleep = ms => new Promise(r => setTimeout(r, ms));
// 官方开放接口强制压缩协商：显式声明 Accept-Encoding（node fetch/undici 自动解压 gzip/br/deflate）。
// 403 use_open_interfaces = 误用了网页自用端点；406 = 压缩协商缺失。两者都给出明确指引而不是裸状态码。
async function getText(url, accept) {
  for (let attempt = 0; ; attempt++) {
    let res;
    try {
      res = await fetch(url, {
        headers: { 'User-Agent': UA, 'Accept': accept || '*/*', 'Accept-Encoding': 'gzip, deflate, br' },
        signal: AbortSignal.timeout(25000)
      });
    } catch (e) {
      if (attempt === 0) { await sleep(3000); continue; }
      throw new Error(url + ' 网络失败: ' + e.message);
    }
    if (res.status === 429 && attempt === 0) {
      const wait = Math.min(Number(res.headers.get('retry-after')) || 30, 60);
      console.warn('429 限流，等待 ' + wait + 's 重试'); await sleep(wait * 1000); continue;
    }
    if (res.status >= 500 && attempt === 0) { await sleep(3000); continue; }
    if (res.status === 403) {
      const body = await res.text().catch(() => '');
      if (body.includes('use_open_interfaces')) {
        throw new Error(url + ' HTTP 403：官方已封禁该端点，请改用开放入口（Token羊毛 https://aihot.news/free-tokens.md ，日报 /api/v1/dailies/latest）');
      }
      throw new Error(url + ' HTTP 403');
    }
    if (res.status === 406) throw new Error(url + ' HTTP 406：官方接口要求压缩协商（Accept-Encoding: gzip/br）');
    if (!res.ok) throw new Error(url + ' HTTP ' + res.status);
    return res.text();
  }
}
async function getJSON(url) {
  return JSON.parse(await getText(url, 'application/json'));
}

// ---------- 解析官方 free-tokens.md 开放清单 ----------
// 结构：## 每天都能领 / 每周都能领 / 每月都能领 / 其他福利 → ### 活动标题 + 「- 字段：值」行；
//       ## 已截止或撤下的活动 → 「- 日期 时间（北京时间） · 类型 · 标题」（无 deal id，按标题匹配）；
//       ## 免费额度更新记录 → 同上行格式但带活动详情 URL。
// deal id 从「活动详情」URL 的 #deal- 后缀提取，与旧 .data 接口的 id 同源（可无缝续刷）。
function parseFreeTokensMd(md) {
  const deals = [], ended = [], updates = [];
  let section = null, cur = null;
  const flush = () => {
    if (!cur) return;
    const f = cur.fields;
    const detailUrl = f['活动详情'] || '';
    const idm = /#deal-([a-z0-9-]+)/i.exec(detailUrl);
    const gate = f['门槛'] || '';
    const verify = f['核实'] || '';
    const appliesRaw = f['能用在'] || '';
    // 「能用在」尾段（最后一个「；」后）常为模型名清单；排除「不含/不抵/以…为准」类说明段
    const segs = appliesRaw.split('；').map(s => s.trim()).filter(Boolean);
    const lastSeg = segs.length > 1 ? segs[segs.length - 1] : '';
    const models = lastSeg && !/^(不含|不抵|不支持|不)|以.+为准/.test(lastSeg) ? lastSeg.split('、').map(s => s.trim()).filter(Boolean) : [];
    const title = cur.title;
    let kind = cur.kind;
    if (kind === 'other') {
      if (/每天|每日/.test(title)) kind = 'daily';
      else if (/每周/.test(title)) kind = 'weekly';
      else if (/每月|每 ?30 ?天/.test(title)) kind = 'monthly';
      else if (/限时|限免/.test(title)) kind = 'limited';
      else if (/新用户|新人|新客|注册|实名|首次|试用|体验|激活|学生|送|领/.test(title)) kind = 'once';
      else kind = 'free';
    }
    const endsm = /(\d{4}-\d{2}-\d{2})/.exec(f['截止'] || '');
    const vm2 = /(\d{4}-\d{2}-\d{2})/.exec(verify);
    deals.push({
      id: idm ? idm[1] : null,
      title, kind,
      provider: f['提供方'] || '',
      url: f['去领'] || '',
      label: f['能领多少'] || '',
      detail: f['怎么领'] || '',
      appliesTo: appliesRaw,
      models,
      tags: gate ? gate.split('、').map(s => s.trim()).filter(Boolean) : [],
      validity: f['有效期'] || '',
      endsAt: endsm ? endsm[1] : null,
      verifiedAt: vm2 ? vm2[1] : null,
      evidence: /官方/.test(verify) ? 'official' : 'client',
      apiSupport: /^支持/.test(f['API 调用'] || ''),
      studentOnly: /学生/.test(title + gate),
      realName: /实名/.test(gate),
      clientOnly: /仅电脑端|仅客户端|仅限客户端/.test(gate),
      note: ''
    });
    cur = null;
  };
  for (const raw of String(md).split('\n')) {
    const line = raw.trim();
    const h2 = /^## (.+)$/.exec(line);
    if (h2) {
      flush();
      const t = h2[1];
      section = /每天都能领/.test(t) ? 'daily' : /每周都能领/.test(t) ? 'weekly' : /每月都能领/.test(t) ? 'monthly'
        : /其他福利/.test(t) ? 'other' : /已截止或撤下/.test(t) ? 'ended' : /更新记录/.test(t) ? 'updates' : null;
      continue;
    }
    const h3 = /^### (.+)$/.exec(line);
    if (h3) {
      flush();
      if (section && section !== 'ended' && section !== 'updates') cur = { title: h3[1].trim(), kind: section, fields: {} };
      continue;
    }
    if (cur && /^- ([^：]+)：(.*)$/.test(line)) {
      const m = /^- ([^：]+)：(.*)$/.exec(line);
      cur.fields[m[1].trim()] = m[2].trim();
      continue;
    }
    if ((section === 'ended' || section === 'updates') && /^- /.test(line)) {
      const m = /^- (\d{4}-\d{2}-\d{2}) [\d:]+（北京时间） · (.+?) · (.+)$/.exec(line);
      if (!m) continue;
      if (section === 'ended') ended.push({ date: m[1], reason: m[2].trim(), title: m[3].trim() });
      else {
        const um = /^(.*?)\s+(https?:\/\/\S+)$/.exec(m[3]);
        updates.push({ date: m[1], type: m[2].trim(), title: um ? um[1] : m[3], url: um ? um[2] : '' });
      }
    }
  }
  flush();
  return { deals, ended, updates };
}

async function fetchDeals() {
  const md = await getText('https://aihot.news/free-tokens.md', 'text/markdown, text/plain, */*');
  const data = parseFreeTokensMd(md);
  if (!data.deals.length) throw new Error('free-tokens.md 解析出 0 条活动（官方清单结构可能又改版，需人工检查）');
  const bad = data.deals.filter(d => !d.id || !d.url);
  if (bad.length > data.deals.length / 2) throw new Error('free-tokens.md 过半条目缺 id/领取链接，疑似结构改版');
  return data;
}

// ---------- 从模板提取 DATA（与 build-assets.js 同一口径） ----------
function extractDATA(tpl) {
  const a = tpl.indexOf('const DATA = [');
  const b = tpl.indexOf('\n];', a);
  if (a < 0 || b < 0) throw new Error('找不到 DATA 数组');
  const ctx = {};
  vm.createContext(ctx);
  vm.runInContext(tpl.slice(a, b + 3) + ';globalThis.__D=DATA;', ctx);
  return { DATA: ctx.__D, start: a, end: b + 3 };
}

// ---------- 去重 ----------
const TRACKING = new Set(['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'from', 'wxfrom', 'wx_lazy', 'tp', 'spm', 'ref', 'source']);
function normURL(u) {
  try {
    const x = new URL(u);
    x.hostname = x.hostname.toLowerCase().replace(/^www\./, '');
    x.hash = '';
    x.protocol = 'https:';
    [...x.searchParams.keys()].forEach(k => { if (TRACKING.has(k.toLowerCase())) x.searchParams.delete(k); });
    x.searchParams.sort();
    let s = x.toString();
    if (!x.search && s.endsWith('/')) s = s.slice(0, -1);
    return s;
  } catch (e) { return String(u || ''); }
}
const normText = s => String(s || '').toLowerCase().replace(/[^a-z0-9一-鿿]+/g, '');
const GENERIC_LATIN = new Set(['api', 'token', 'tokens', 'pro', 'free', 'ai', 'app', 'credits', 'credit', 'pu', 'ocr', 'pdf', 'http', 'https', 'www', 'com', 'cn', 'the', 'and', 'for', 'max', 'lite', 'flash', 'code', 'plan', 'daily', 'new', 'vip', 'gpu', 'cpu', 'llm', 'agent', 'ide', 'cli', 'sdk', 'web', 'win', 'mac', 'linux']);
const CJK_BRANDS = ['豆包', '小浣熊', '硅基流动', '魔搭', '百炼', '千帆', '火山方舟', '混元', '智谱', '阶跃', '书生', '蚂蚁百灵', '文心', '讯飞', '星火', '千问', '通义', '元宝', '码道', '超算互联网', '日日新', '云工开物', '搭子', '库库', '腾讯', '阿里', '百度', '华为', '商汤'];
// 厂商级品牌：同厂不同产品会共享厂商名，仅凭厂商重合不足以判定同一活动，启发式规则要求产品级品牌命中
const VENDOR_BRANDS = new Set(['腾讯', '阿里', '百度', '华为', '商汤']);
function brandsOf(text) {
  const t = String(text || '');
  const set = new Set();
  for (const m of t.toLowerCase().matchAll(/[a-z][a-z0-9]{2,}/g)) if (!GENERIC_LATIN.has(m[0])) set.add(m[0]);
  for (const b of CJK_BRANDS) if (t.includes(b)) set.add(b);
  return set;
}
const KEYWORDS = ['签到', '学生', '新用户', '新人', '新客', '注册', '实名', '限免', '限时免费', '月卡', '周活动', '邀请', '受邀', '体验', '赠金', '代金券', '抵扣金', '公测', 'globalbuild', 'qoduck', '双十一', '程序员节'];
// 强关键词本身足够独特，品牌命中即可去重；弱关键词还须周期词命中，避免同品牌不同活动误判
const STRONG_KEYWORDS = new Set(['globalbuild', 'qoduck', '双十一', '程序员节', '月卡', '周活动']);
function bigrams(s) {
  const set = new Set();
  for (let i = 0; i < s.length - 1; i++) set.add(s.slice(i, i + 2));
  return set;
}
function sim(a, b) {
  const A = bigrams(a), B = bigrams(b);
  if (!A.size || !B.size) return 0;
  let hit = 0;
  for (const x of A) if (B.has(x)) hit++;
  return hit / (A.size + B.size - hit);
}
const CADENCE = { daily: ['每天', '每日'], weekly: ['每周'], monthly: ['每月', '每个月'], once: ['新用户', '新人', '新客', '注册', '首次', '登录'], limited: ['限时', '限免'], free: ['长期', '永久'] };
// 去掉品牌词后再比相似度，避免同品牌不同活动被误判
function stripBrands(s, brands) {
  let out = String(s);
  for (const b of brands) out = out.split(b).join('');
  return normText(out);
}
function dedup(deal, DATA, claimedIds) {
  const url = normURL(deal.url);
  for (const d of DATA) {
    if (d.ai && d.ai === deal.id) return { action: 'update', entry: d };
  }
  // 官方会改 deal id（如 astudio-daily-100 → iflytek-astudio-daily-100）：
  // URL 或标题精确命中已有自动条目时视为同一活动，刷新并迁移 ai 标记，避免旧条目数据陈旧。
  // 同一落地页可能被多个活动共用（如面壁 OCR 与 V4.7 同链接）：
  // 已被本批其他活动按 id 精确认领的条目不得被迁移抢占，否则会覆盖掉另一活动的数据。
  for (const d of DATA) {
    if (!d.ai || d.s === 'dead') continue;
    if (claimedIds && claimedIds.has(d.ai) && d.ai !== deal.id) continue;
    if ((d.L || []).some(l => normURL(l[1]) === url)) return { action: 'update', entry: d, migrate: true };
    if (normText(d.n) === normText(deal.title)) return { action: 'update', entry: d, migrate: true };
  }
  for (const d of DATA) {
    if ((d.L || []).some(l => normURL(l[1]) === url)) return { action: 'skip', rule: 'URL 相同', entry: d };
  }
  const dealText = deal.title + ' ' + (deal.label || '') + ' ' + (deal.tags || []).join(' ');
  const dealNorm = normText(dealText);
  const dealBrands = brandsOf(deal.provider + ' ' + deal.title);
  const dealKeys = new Set(KEYWORDS.filter(k => dealNorm.includes(normText(k))));
  const dealNum = ((deal.label || deal.title).match(/\d[\d,.]*/) || [])[0];
  for (const d of DATA) {
    if (d.s === 'dead') continue;
    const existText = d.n + ' ' + d.q + ' ' + (d.l || '');
    const existNorm = normText(existText);
    const existBrands = brandsOf(d.n + ' ' + d.p + ' ' + existText);
    let productHit = false;
    for (const b of dealBrands) if (existBrands.has(b) && !VENDOR_BRANDS.has(b)) { productHit = true; break; }
    if (!productHit) continue;
    const cad = CADENCE[deal.kind] || [];
    const cadHit = cad.some(w => existNorm.includes(normText(w)));
    for (const k of dealKeys) {
      if (existNorm.includes(normText(k)) && (STRONG_KEYWORDS.has(k) || cadHit)) return { action: 'skip', rule: '同品牌同关键词「' + k + '」', entry: d };
    }
    if (sim(stripBrands(dealNorm, dealBrands), stripBrands(existNorm, existBrands)) >= 0.35) return { action: 'skip', rule: '同品牌文案相似', entry: d };
    if (dealNum && cadHit && new RegExp('(?<!\\d)' + dealNum.replace(/[.,]/g, '') + '(?!\\d)').test(existNorm.replace(/[.,]/g, ''))) {
      return { action: 'skip', rule: '同品牌同周期同额度', entry: d };
    }
  }
  return { action: 'add' };
}

// ---------- 字段映射：AIHOT deal → 本站 DATA ----------
const INTL = new Set(['cloudflare', 'elevenlabs', 'zed', 'fal', 'nace', 'opencode', 'huggingface', 'mistral', 'groq', 'cerebras']);
function mapDeal(deal) {
  const kind = deal.kind;
  const student = !!deal.studentOnly;
  const api = deal.apiSupport !== false; // 旧数据无该字段时按支持处理
  const c = student ? 'student' : (kind === 'daily' || kind === 'monthly' || kind === 'weekly') ? 'signin'
    : kind === 'limited' ? 'event' : kind === 'free' ? (api ? 'api' : 'chat') : (api ? 'api' : 'event');
  const t = student ? '学生' : { daily: '每日', weekly: '每周', monthly: '每月', once: '一次性', limited: '限时', free: '永久' }[kind] || '信息';
  const ends = deal.endsAt ? String(deal.endsAt).slice(0, 10) : null;
  // 清单仍在列但截止时间已过的，直接按已停处理（防御官方清单更新滞后）
  const expired = ends && ends < todayISO;
  const s = expired ? 'dead' : kind === 'limited' ? 'event' : 'active';
  const brands = brandsOf(deal.provider + ' ' + deal.title);
  let r = 'c';
  for (const b of brands) if (INTL.has(b)) r = 'i';
  const e = expired ? '已于 ' + ends + ' 截止（AIHOT 清单口径）'
    : ends ? '至 ' + ends + '（以厂商页面为准）' : (deal.validity || (kind === 'free' ? '长期有效' : '以厂商页面为准'));
  const tags = (deal.tags || []).length ? '限制：' + deal.tags.join('、') + '。' : '';
  const access = [deal.realName ? '需实名' : '', deal.clientOnly ? '仅限客户端' : '', student ? '学生认证' : ''].filter(Boolean).join(' + ') || '注册登录';
  return {
    n: deal.title, p: deal.provider, g: '', r, c: expired ? 'dead' : c,
    m: (deal.models || []).map(m => typeof m === 'string' ? m : (m && m.name) || '').filter(Boolean).join(' / '),
    q: deal.detail, t: expired ? '已停' : t,
    l: (deal.label || '以厂商页面为准') + (deal.validity ? '；' + deal.validity : ''),
    u: (deal.appliesTo ? deal.appliesTo + '。' : '') + '入口：' + deal.url,
    e, a: access,
    k: tags + 'AIHOT 自动收录（证据标注：' + (deal.evidence === 'official' ? '官方页面' : '客户端实测') + '）' + (deal.note ? '；' + deal.note : ''),
    s, v: '第三方',
    d: String(deal.verifiedAt || todayISO).slice(0, 10),
    L: [['AIHOT Token羊毛', 'https://aihot.news/free-tokens'], [deal.evidence === 'official' ? '厂商页面（经 AIHOT 核实）' : '来源页', deal.url]],
    ai: deal.id
  };
}

// ---------- 人工结论保护 ----------
// 已人工升级（v=官方/多方）的自动条目：刷新事实字段，但保留人工核实的可信度、核实日期、
// 来源链接、分类/区域/有效期/状态与复核备注，自动刷新永不回退人工结论。
const MANUAL_NOTE = /；\d{4}-\d{2}-\d{2}[^；]*复核[^；]*/g;
function mergeProtected(mapped, old) {
  const notes = (old.k || '').match(MANUAL_NOTE) || [];
  const out = Object.assign({}, mapped);
  out.k = mapped.k + notes.join('');
  if (old.v && old.v !== '第三方') {
    out.v = old.v;
    out.d = old.d;           // 人工直核日期
    out.L = old.L;           // 人工替换过的权威来源链接
    out.c = old.c; out.r = old.r; out.e = old.e; out.s = old.s;
    if (old.g) out.g = old.g;
  }
  return out;
}

// AIHOT 撤下/截止清单只有标题（无 deal id）：规范化后精确或包含匹配（短标题不做包含，防误伤）
function endedTitleMatcher(ended) {
  const titles = (ended || []).map(e => e && normText(e.title)).filter(Boolean);
  return n => {
    const x = normText(n);
    return titles.some(t => t === x || (t.length >= 8 && (x.includes(t) || t.includes(x))));
  };
}

// ---------- 每日十大 AI 新闻 ----------
async function buildNews() {
  const daily = await getJSON('https://aihot.news/api/v1/dailies/latest');
  const r = daily.report;
  if (!r || !r.date) throw new Error('日报结构异常');
  const items = [], seen = new Set();
  const push = it => {
    if (!it || !it.title) return;
    const key = (it.links && it.links.aihot) || it.title;
    if (seen.has(key)) return;
    seen.add(key);
    items.push({
      title: it.title, summary: it.summary || '',
      source: (it.source && it.source.name) || '',
      url: (it.links && it.links.aihot) || r.links.aihot,
      original: (it.links && it.links.original) || '',
      publishedAt: it.publishedAt || ''
    });
  };
  if (r.lead) push({ title: r.lead.title, summary: r.lead.leadParagraph, links: r.links });
  (r.highlights || []).forEach(push);
  (r.sections || []).forEach(s => (s.items || []).forEach(push));
  (r.flashes || []).forEach(push);
  let supplemented = 0;
  if (items.length < 10) {
    // 日报要闻不足十条时，用最近 7 天精选按发布时间补足（优先落在日报窗口内的）
    const extra = await getJSON('https://aihot.news/api/v1/items?limit=30&window=7d&by=published');
    const inWindow = [], older = [];
    for (const it of extra.items || []) {
      const t = Date.parse(it.publishedAt || 0);
      (t >= Date.parse(r.windowStart) && t < Date.parse(r.windowEnd) + 86400000 ? inWindow : older).push(it);
    }
    for (const it of [...inWindow, ...older]) {
      if (items.length >= 10) break;
      const before = items.length;
      push(it);
      if (items.length > before) supplemented++;
    }
  }
  return { news: { date: r.date, link: r.links.aihot, items: items.slice(0, 10) }, supplemented };
}

// ---------- 主流程 ----------
async function main() {
  const tpl = fs.readFileSync(TPL, 'utf8');
  const { DATA, start, end } = extractDATA(tpl);
  const report = ['# AIHOT 同步 ' + todayISO, '', '来源：https://aihot.news/free-tokens.md （官方开放接口，UA ' + UA + '）', ''];
  const warns = [];
  let dealsData = null, newsResult = null;

  try { dealsData = await fetchDeals(); } catch (e) { warns.push('Token羊毛抓取失败：' + e.message); }
  try { newsResult = await buildNews(); } catch (e) { warns.push('每日日报抓取失败：' + e.message); }

  const added = [], updated = [], skipped = [], ended = [], gone = [];
  let block = tpl.slice(start, end);
  if (dealsData) {
    const lines = block.split('\n');
    const activeIds = new Set(dealsData.deals.map(d => d.id).filter(Boolean));
    // 预认领：本批清单里按 id 精确对应已有条目的活动，其条目不得被其他活动经 URL/标题迁移抢占
    const claimedIds = new Set();
    for (const deal of dealsData.deals) {
      if (deal && deal.id && DATA.some(d => d.ai === deal.id)) claimedIds.add(deal.id);
    }
    for (const deal of dealsData.deals) {
      if (!deal || !deal.id || !deal.title || !deal.url) continue;
      const verdict = dedup(deal, DATA, claimedIds);
      if (verdict.action === 'update') {
        const old = verdict.entry;
        if (old.s === 'dead') { // 已入历史区的不自动复活（AIHOT 重新上架须人工确认）
          skipped.push('- 「' + deal.title + '」→ 已在历史区，不自动复活（如确已恢复请人工改回）');
          continue;
        }
        const mapped = mergeProtected(mapDeal(deal), old);
        const idx = lines.findIndex(l => l.includes('"ai":' + JSON.stringify(old.ai)));
        if (idx >= 0) {
          lines[idx] = JSON.stringify(mapped) + ',';
          updated.push(deal.title + (verdict.migrate ? '（deal id 迁移：' + old.ai + ' → ' + deal.id + '）' : ''));
        }
        continue;
      }
      if (verdict.action === 'skip') {
        skipped.push('- 「' + deal.title + '」→ 命中已有「' + verdict.entry.n + '」（' + verdict.rule + '）');
        continue;
      }
      added.push(deal);
    }
    // AIHOT 明确撤下/截止的活动 → 按标题匹配自动条目，移入已停用历史区
    const titleHit = endedTitleMatcher(dealsData.ended);
    for (const d of DATA) {
      if (!d.ai || d.s === 'dead') continue; // 已移入历史区的不再每日重复刷新
      if (!titleHit(d.n)) continue;
      const idx = lines.findIndex(l => l.includes('"ai":' + JSON.stringify(d.ai)));
      if (idx < 0) continue;
      const dead = Object.assign({}, d, { s: 'dead', c: 'dead', t: '已停', e: '已结束（AIHOT 下架）', d: todayISO, k: (d.k || '') + '；' + todayISO + ' AIHOT 下架，移入历史区' });
      lines[idx] = JSON.stringify(dead) + ',';
      ended.push(d.n);
    }
    // 不在活跃清单、也未列入撤下名单的自动条目：不自动改状态（官方可能只是整理清单），列出供人工复核
    for (const d of DATA) {
      if (!d.ai || d.s === 'dead' || activeIds.has(d.ai) || titleHit(d.n)) continue;
      if (dealsData.deals.some(x => dedup(x, [d]).action === 'update')) continue; // id 漂移已迁移的不再列
      gone.push('- ' + d.n + '（ai:' + d.ai + '，可信度 ' + d.v + '）');
    }
    if (added.length) {
      const insertAt = lines.length - 1; // 闭合 "];" 前
      // 手维护的末条可能不带行尾逗号，补上，否则与插入的首条连成非法语法
      const prev = lines[insertAt - 1].replace(/\s+$/, '');
      if (!prev.endsWith(',') && !prev.endsWith('[')) lines[insertAt - 1] = prev + ',';
      lines.splice(insertAt, 0, '/* ===== AIHOT 自动收录（第三方来源，ai 字段为来源 dealId） ===== */', ...added.map(d => JSON.stringify(mapDeal(d)) + ','));
    }
    block = lines.join('\n');
    report.push('## Token羊毛合并', '', '- 抓取 ' + dealsData.deals.length + ' 条；新增 ' + added.length + '，刷新 ' + updated.length + '，去重跳过 ' + skipped.length + '，下架 ' + ended.length, '');
    if (added.length) report.push('### 新增（可信度=第三方）', '', ...added.map(d => '- [' + d.provider + '] ' + d.title + ' — ' + d.url), '');
    if (updated.length) report.push('### 刷新（此前自动收录）', '', ...updated.map(t => '- ' + t), '');
    if (skipped.length) report.push('### 去重跳过（如属误判请人工入表）', '', ...skipped, '');
    if (ended.length) report.push('### 下架移入历史区', '', ...ended.map(t => '- ' + t), '');
    if (gone.length) report.push('### 已不在 AIHOT 活跃清单（未自动改状态，建议人工复核是否过期）', '', ...gone, '');
  }

  let out = tpl.slice(0, start) + block + tpl.slice(end);
  if (newsResult) {
    const newsJSON = JSON.stringify(newsResult.news);
    out = out.replace(/\/\*__NEWS_START__\*\/[\s\S]*?\/\*__NEWS_END__\*\//, '/*__NEWS_START__*/' + newsJSON + '/*__NEWS_END__*/');
    report.push('## 每日十大AI新闻', '', '- 日报日期：' + newsResult.news.date + '；展示 ' + newsResult.news.items.length + ' 条（精选补足 ' + newsResult.supplemented + ' 条）', '- 日报页：' + newsResult.news.link, '');
  }
  if (warns.length) report.push('## 警告', '', ...warns.map(w => '- ' + w), '');

  const reportPath = path.join(root, 'monitor', 'reports', todayISO + '-aihot.md');
  if (DRY) {
    console.log(report.join('\n'));
    console.log('DRY RUN：未写入任何文件');
  } else {
    fs.writeFileSync(TPL, out, 'utf8');
    fs.writeFileSync(reportPath, report.join('\n'), 'utf8');
    console.log(report.join('\n'));
    console.log('SYNC OK：模板已更新，报告 ' + path.relative(root, reportPath));
  }
  if (warns.length && !dealsData && !newsResult) process.exit(1); // 两路全挂才让 CI 失败开告警
}

if (require.main === module) {
  main().catch(e => { console.error('SYNC FAIL: ' + e.message); process.exit(1); });
}
module.exports = { parseFreeTokensMd, mapDeal, mergeProtected, dedup, endedTitleMatcher, normURL, normText, extractDATA, todayISO };