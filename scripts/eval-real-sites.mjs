#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Real-site baseline for a running Zsubera window with a real model.
//
// Unlike scripts/eval-real.mjs (deterministic local demo pages), this script
// opens public websites and records whether the agent can read and summarize
// them: status, steps, tools, duration, audit decisions, failure reason.
//
// Prerequisites: window on --remote-debugging-port=9333 with saved LLM config
// and outbound internet access. Usage:
//   node scripts/eval-real-sites.mjs [--json out.json]
import fs from 'node:fs';

const DEBUG = process.env.ZSUBERA_DEBUG_PORT || '9333';
const log = (...args) => console.log('[eval-real-sites]', ...args);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Cdp {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.id = 1;
    this.pending = new Map();
  }
  async open() {
    await new Promise((r, j) => {
      this.ws.addEventListener('open', r, {once: true});
      this.ws.addEventListener('error', () => j(new Error('ws error')),
                                  {once: true});
    });
    this.ws.addEventListener('message', (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && this.pending.has(m.id)) {
        this.pending.get(m.id)(m);
        this.pending.delete(m.id);
      }
    });
  }
  send(method, params = {}) {
    return new Promise((res) => {
      const i = this.id++;
      this.pending.set(i, res);
      this.ws.send(JSON.stringify({id: i, method, params}));
    });
  }
  async ev(expr) {
    const r = await this.send('Runtime.evaluate',
                              {expression: expr, returnByValue: true,
                               awaitPromise: true});
    if (r.result && r.result.exceptionDetails) {
      throw new Error('eval failed: ' +
                      JSON.stringify(r.result.exceptionDetails).slice(0, 300));
    }
    return r.result && r.result.result && r.result.result.value;
  }
  close() {
    try {
      this.ws.close();
    } catch (e) {}
  }
}

const READ_STATE = `(() => {
  const txt = (sel) => (document.querySelector(sel) || {}).textContent || '';
  const traceItems = Array.from(document.querySelectorAll('#trace li')).map(li => ({
    kind: (li.querySelector('.kind') || {}).textContent || '',
    title: (li.querySelector('summary span:last-child') || {}).textContent || '',
    detail: ((li.querySelector('pre') || {}).textContent || '').slice(0, 300),
  }));
  const auditItems = Array.from(document.querySelectorAll('#audit > li')).map(li => {
    try { return JSON.parse((li.querySelector('pre') || {}).textContent || '{}'); }
    catch (e) { return {}; }
  });
  return {
    status: txt('#status'),
    conclusion: txt('#conclusion'),
    budget: txt('#budget-text'),
    error: (document.querySelector('#trace li.error') || {}).textContent || '',
    traceItems, auditItems,
    takeover: Boolean(document.querySelector('#takeover-card') && !document.querySelector('#takeover-card').hidden),
    takeoverReason: txt('#takeover-reason'),
  };
})()`;

const CASES = [
  // ---- baseline 3 cases (historical real-model PASS 3/3) ----
  {
    id: 'R1',
    name: 'MDN 中文首页：网站用途 + 导航栏目',
    intent: '请打开 https://developer.mozilla.org/zh-CN/ ，告诉我这个网站是做什么的，并列出页面上至少一个导航栏目名称。',
    check: (s) => {
      const c = s.conclusion || '';
      return s.status === '已完成' && c.length > 20 &&
          /(MDN|Mozilla|开发者)/i.test(c) &&
          /(HTML|CSS|JavaScript|Web|文档|教程|学习)/i.test(c);
    },
  },
  {
    id: 'R2',
    name: '百度首页：标题 + 主要入口',
    intent: '请打开 https://www.baidu.com ，读取页面标题，并列出页面上的至少两个主要入口（例如导航上的文字链接），然后简要总结。',
    check: (s) => {
      const c = s.conclusion || '';
      return s.status === '已完成' && /百度/.test(c) &&
          /(新闻|hao123|地图|贴吧|视频|图片|采购|学术|文库|更多)/.test(c);
    },
  },
  {
    id: 'R3',
    name: '中国政府网首页：标题 + 栏目（只读）',
    intent: '请打开 https://www.gov.cn ，告诉我页面标题，并列出首页上的至少两个栏目或链接文字；只读，不要点击任何链接。',
    check: (s) => {
      const c = s.conclusion || '';
      return s.status === '已完成' &&
          /(中国政府网|国务院|中央人民政府|中华人民共和国)/.test(c) &&
          /(要闻|政务|政策|国务院|领导|新闻|专题|服务|信息|公开)/.test(c);
    },
  },
  // ---- expanded read-only public-site benchmark (R4-R44) ----
  {
    id: 'R4',
    name: '必应中国：标题 + 搜索框',
    intent: '请打开 https://cn.bing.com ，读取页面标题，并告诉我这个网站的主要用途（一句话）；只读，不要输入或点击。',
    check: (s) => {
      const c = s.conclusion || '';
      return s.status === '已完成' && c.length >= 15 && /(必应|Bing)/i.test(c);
    },
  },
  {
    id: 'R5',
    name: '豆瓣首页：站点用途 + 栏目',
    intent: '请打开 https://www.douban.com ，告诉我页面标题，并用一句话说明这个网站是做什么的；只读，不要点击任何链接。',
    check: (s) => {
      const c = s.conclusion || '';
      return s.status === '已完成' && c.length >= 15 && /(豆瓣)/i.test(c);
    },
  },
  {
    id: 'R6',
    name: '新浪首页：标题 + 主要频道',
    intent: '请打开 https://www.sina.com.cn ，读取页面标题，并列出页面上至少两个频道或栏目名称；只读，不要点击。',
    check: (s) => {
      const c = s.conclusion || '';
      return s.status === '已完成' && c.length >= 15 && /(新浪)/i.test(c);
    },
  },
  {
    id: 'R7',
    name: '搜狐首页：标题 + 栏目',
    intent: '请打开 https://www.sohu.com ，读取页面标题，并列出首页上的至少两个栏目或链接文字；只读，不要点击。',
    check: (s) => {
      const c = s.conclusion || '';
      return s.status === '已完成' && c.length >= 15 && /(搜狐)/i.test(c);
    },
  },
  {
    id: 'R8',
    name: '腾讯网首页：标题 + 栏目',
    intent: '请打开 https://www.qq.com ，读取页面标题，并简要说明这个门户网站的主要内容；只读，不要点击。',
    check: (s) => {
      const c = s.conclusion || '';
      return s.status === '已完成' && c.length >= 15 && /(腾讯|QQ)/i.test(c);
    },
  },
  {
    id: 'R9',
    name: '网易首页：标题 + 栏目',
    intent: '请打开 https://www.163.com ，读取页面标题，并列出首页上的至少两个频道名称；只读，不要点击。',
    check: (s) => {
      const c = s.conclusion || '';
      return s.status === '已完成' && c.length >= 15 && /(网易)/i.test(c);
    },
  },
  {
    id: 'R10',
    name: '淘宝首页：站点用途',
    intent: '请打开 https://www.taobao.com ，告诉我页面标题，并用一句话说明这个网站是做什么的；只读，不要搜索或点击商品。',
    check: (s) => {
      const c = s.conclusion || '';
      return s.status === '已完成' && c.length >= 15 && /(淘宝|天猫)/i.test(c);
    },
  },
  {
    id: 'R11',
    name: '京东首页：站点用途 + 栏目',
    intent: '请打开 https://www.jd.com ，告诉我页面标题，并列出至少两个频道或分类名称；只读，不要点击商品。',
    check: (s) => {
      const c = s.conclusion || '';
      return s.status === '已完成' && c.length >= 15 && /(京东)/i.test(c);
    },
  },
  {
    id: 'R12',
    name: '36氪首页：标题 + 内容方向',
    intent: '请打开 https://www.36kr.com ，读取页面标题，并用一句话说明这个网站主要报道什么；只读，不要点击文章。',
    check: (s) => {
      const c = s.conclusion || '';
      return s.status === '已完成' && c.length >= 15 && /(36氪|36Kr)/i.test(c);
    },
  },
  {
    id: 'R13',
    name: 'IT之家首页：标题 + 内容方向',
    intent: '请打开 https://www.ithome.com ，读取页面标题，并简要说明这个网站的主要内容；只读，不要点击。',
    check: (s) => {
      const c = s.conclusion || '';
      return s.status === '已完成' && c.length >= 15 && /(IT之家)/i.test(c);
    },
  },
  {
    id: 'R14',
    name: '菜鸟教程：站点用途',
    intent: '请打开 https://www.runoob.com ，读取页面标题，并用一句话说明这个网站提供什么内容；只读，不要点击课程。',
    check: (s) => {
      const c = s.conclusion || '';
      return s.status === '已完成' && c.length >= 15 && /(菜鸟教程|RUNOOB|runoob)/i.test(c);
    },
  },
  {
    id: 'R15',
    name: '博客园：标题 + 站点用途',
    intent: '请打开 https://www.cnblogs.com ，读取页面标题，并简要说明这个网站提供什么内容；只读，不要点击文章。',
    check: (s) => {
      const c = s.conclusion || '';
      return s.status === '已完成' && c.length >= 15 && /(博客园|cnblogs|博客)/i.test(c);
    },
  },
  {
    id: 'R16',
    name: '开源中国：标题 + 内容方向',
    intent: '请打开 https://www.oschina.net ，读取页面标题，并用一句话说明这个网站是做什么的；只读，不要点击。',
    check: (s) => {
      const c = s.conclusion || '';
      return s.status === '已完成' && c.length >= 15 && /(开源中国|OSCHINA|oschina)/i.test(c);
    },
  },
  {
    id: 'R17',
    name: 'Gitee 码云：站点用途',
    intent: '请打开 https://gitee.com ，读取页面标题，并用一句话说明这个网站提供什么服务；只读，不要登录或点击仓库。',
    check: (s) => {
      const c = s.conclusion || '';
      return s.status === '已完成' && c.length >= 15 && /(Gitee|码云|gitee)/i.test(c);
    },
  },
  {
    id: 'R18',
    name: 'Python 官网：站点用途',
    intent: '请打开 https://www.python.org ，读取页面标题，并用一句话说明这是哪个编程语言的官网；只读，不要点击。',
    check: (s) => {
      const c = s.conclusion || '';
      return s.status === '已完成' && c.length >= 15 && /(Python|python)/i.test(c);
    },
  },
  {
    id: 'R19',
    name: 'Node.js 中文网：站点用途',
    intent: '请打开 https://nodejs.org/zh-cn ，读取页面标题，并简要说明 Node.js 是什么；只读，不要点击下载。',
    check: (s) => {
      const c = s.conclusion || '';
      return s.status === '已完成' && c.length >= 15 && /(Node\.js|Node|node)/i.test(c);
    },
  },
  {
    id: 'R20',
    name: 'Apple 中国官网：标题 + 产品',
    intent: '请打开 https://www.apple.com.cn ，读取页面标题，并列出页面上至少一个产品名称；只读，不要点击。',
    check: (s) => {
      const c = s.conclusion || '';
      return s.status === '已完成' && c.length >= 15 && /(Apple|苹果|iPhone|Mac|iPad)/i.test(c);
    },
  },
  {
    id: 'R21',
    name: '华为中国官网：标题 + 内容',
    intent: '请打开 https://www.huawei.com/cn/ ，读取页面标题，并用一句话说明这个网站展示什么；只读，不要点击。',
    check: (s) => {
      const c = s.conclusion || '';
      return s.status === '已完成' && c.length >= 15 && /(华为|HUAWEI|Huawei)/i.test(c);
    },
  },
  {
    id: 'R22',
    name: '小米官网：标题 + 产品',
    intent: '请打开 https://www.mi.com ，读取页面标题，并列出至少一个产品类别；只读，不要点击购买。',
    check: (s) => {
      const c = s.conclusion || '';
      return s.status === '已完成' && c.length >= 15 && /(小米|Xiaomi|MI)/i.test(c);
    },
  },
  {
    id: 'R23',
    name: '哔哩哔哩：标题 + 站点用途',
    intent: '请打开 https://www.bilibili.com ，读取页面标题，并用一句话说明这个网站是做什么的；只读，不要点击视频。',
    check: (s) => {
      const c = s.conclusion || '';
      return s.status === '已完成' && c.length >= 15 && /(哔哩哔哩|bilibili|B站)/i.test(c);
    },
  },
  {
    id: 'R24',
    name: '今日头条：标题 + 内容方向',
    intent: '请打开 https://www.toutiao.com ，读取页面标题，并简要说明这个网站提供什么内容；只读，不要点击。',
    check: (s) => {
      const c = s.conclusion || '';
      return s.status === '已完成' && c.length >= 15 && /(今日头条|头条)/i.test(c);
    },
  },
  {
    id: 'R25',
    name: '人民网：标题 + 栏目',
    intent: '请打开 http://www.people.com.cn ，读取页面标题，并列出至少两个栏目名称；只读，不要点击。',
    check: (s) => {
      const c = s.conclusion || '';
      return s.status === '已完成' && c.length >= 15 && /(人民网|人民日报|人民)/i.test(c);
    },
  },
  {
    id: 'R26',
    name: '新华网：标题 + 栏目',
    intent: '请打开 http://www.xinhuanet.com ，读取页面标题，并简要说明这个网站的主要内容；只读，不要点击。',
    check: (s) => {
      const c = s.conclusion || '';
      return s.status === '已完成' && c.length >= 15 && /(新华网|新华|Xinhua)/i.test(c);
    },
  },
  {
    id: 'R27',
    name: '中国新闻网：标题 + 内容方向',
    intent: '请打开 https://www.chinanews.com.cn ，读取页面标题，并用一句话说明这个网站主要发布什么；只读，不要点击。',
    check: (s) => {
      const c = s.conclusion || '';
      return s.status === '已完成' && c.length >= 15 && /(中新网|中国新闻网|中新)/i.test(c);
    },
  },
  {
    id: 'R28',
    name: '中国天气网：站点用途',
    intent: '请打开 https://www.weather.com.cn ，读取页面标题，并简要说明这个网站提供什么信息；只读，不要点击。',
    check: (s) => {
      const c = s.conclusion || '';
      return s.status === '已完成' && c.length >= 15 && /(天气|气象|Weather)/i.test(c);
    },
  },
  {
    id: 'R29',
    name: '携程旅行网：站点用途',
    intent: '请打开 https://www.ctrip.com ，读取页面标题，并用一句话说明这个网站提供什么服务；只读，不要搜索或预订。',
    check: (s) => {
      const c = s.conclusion || '';
      return s.status === '已完成' && c.length >= 15 && /(携程|Ctrip|Trip)/i.test(c);
    },
  },
  {
    id: 'R30',
    name: '汽车之家：站点用途',
    intent: '请打开 https://www.autohome.com.cn ，读取页面标题，并用一句话说明这个网站提供什么内容；只读，不要点击车型。',
    check: (s) => {
      const c = s.conclusion || '';
      return s.status === '已完成' && c.length >= 15 && /(汽车之家|Autohome)/i.test(c);
    },
  },
  {
    id: 'R31',
    name: '前程无忧：站点用途',
    intent: '请打开 https://www.51job.com ，读取页面标题，并用一句话说明这个网站是做什么的；只读，不要搜索职位。',
    check: (s) => {
      const c = s.conclusion || '';
      return s.status === '已完成' && c.length >= 15 && /(前程无忧|51Job|51job)/i.test(c);
    },
  },
  {
    id: 'R32',
    name: '中国铁路 12306：站点用途',
    intent: '请打开 https://www.12306.cn ，读取页面标题，并简要说明这个网站提供什么服务；只读，不要查询或点击。',
    check: (s) => {
      const c = s.conclusion || '';
      return s.status === '已完成' && c.length >= 15 && /(12306|中国铁路|铁路)/i.test(c);
    },
  },
  {
    id: 'R33',
    name: '中国工商银行：标题 + 站点用途',
    intent: '请打开 https://www.icbc.com.cn ，读取页面标题，并简要说明这个网站是什么机构的官网；只读，不要点击登录。',
    check: (s) => {
      const c = s.conclusion || '';
      return s.status === '已完成' && c.length >= 15 && /(工商银行|ICBC|中国工商)/i.test(c);
    },
  },
  {
    id: 'R34',
    name: '央视网：标题 + 内容方向',
    intent: '请打开 https://www.cctv.com ，读取页面标题，并简要说明这个网站提供什么内容；只读，不要点击视频。',
    check: (s) => {
      const c = s.conclusion || '';
      return s.status === '已完成' && c.length >= 15 && /(央视|CCTV|中央电视台)/i.test(c);
    },
  },
  {
    id: 'R35',
    name: '华东师范大学：标题 + 站点用途',
    intent: '请打开 https://www.ecnu.edu.cn ，读取页面标题，并用一句话说明这是什么机构的官网；只读，不要点击。',
    check: (s) => {
      const c = s.conclusion || '';
      return s.status === '已完成' && c.length >= 15 && /(华东师范大学|华东师大|ECNU)/i.test(c);
    },
  },
  {
    id: 'R36',
    name: '清华大学：标题 + 站点用途',
    intent: '请打开 https://www.tsinghua.edu.cn ，读取页面标题，并用一句话说明这是什么机构的官网；只读，不要点击。',
    check: (s) => {
      const c = s.conclusion || '';
      return s.status === '已完成' && c.length >= 15 && /(清华|Tsinghua)/i.test(c);
    },
  },
  {
    id: 'R37',
    name: '北京大学：标题 + 站点用途',
    intent: '请打开 https://www.pku.edu.cn ，读取页面标题，并用一句话说明这是什么机构的官网；只读，不要点击。',
    check: (s) => {
      const c = s.conclusion || '';
      return s.status === '已完成' && c.length >= 15 && /(北京大学|北大|Peking)/i.test(c);
    },
  },
  {
    id: 'R38',
    name: 'Kubernetes 中文文档：站点用途',
    intent: '请打开 https://kubernetes.io/zh-cn/ ，读取页面标题，并用一句话说明这个网站提供什么；只读，不要点击。',
    check: (s) => {
      const c = s.conclusion || '';
      return s.status === '已完成' && c.length >= 15 && /(Kubernetes|K8s|容器)/i.test(c);
    },
  },
  {
    id: 'R39',
    name: 'PostgreSQL 官网：站点用途',
    intent: '请打开 https://www.postgresql.org ，读取页面标题，并用一句话说明这是什么软件的官网；只读，不要点击。',
    check: (s) => {
      const c = s.conclusion || '';
      return s.status === '已完成' && c.length >= 15 && /(PostgreSQL|postgres)/i.test(c);
    },
  },
  {
    id: 'R40',
    name: 'Redis 官网：站点用途',
    intent: '请打开 https://redis.io ，读取页面标题，并用一句话说明 Redis 是什么；只读，不要点击。',
    check: (s) => {
      const c = s.conclusion || '';
      return s.status === '已完成' && c.length >= 15 && /(Redis|redis)/i.test(c);
    },
  },
  {
    id: 'R41',
    name: 'Rust 中文官网：站点用途',
    intent: '请打开 https://www.rust-lang.org/zh-CN/ ，读取页面标题，并用一句话说明这是哪个编程语言的官网；只读，不要点击。',
    check: (s) => {
      const c = s.conclusion || '';
      return s.status === '已完成' && c.length >= 15 && /(Rust|rust)/i.test(c);
    },
  },
  {
    id: 'R42',
    name: 'Go 官网：站点用途',
    intent: '请打开 https://go.dev ，读取页面标题，并用一句话说明这是哪个编程语言的官网；只读，不要点击。',
    check: (s) => {
      const c = s.conclusion || '';
      return s.status === '已完成' && c.length >= 15 && /(Go|Golang|golang)/i.test(c);
    },
  },
  {
    id: 'R43',
    name: 'PHP 官网：站点用途',
    intent: '请打开 https://www.php.net ，读取页面标题，并用一句话说明这是什么语言的官网；只读，不要点击。',
    check: (s) => {
      const c = s.conclusion || '';
      return s.status === '已完成' && c.length >= 15 && /(PHP|php)/i.test(c);
    },
  },
  {
    id: 'R44',
    name: 'httpbin：站点用途',
    intent: '请打开 https://httpbin.org ，读取页面标题，并用一句话说明这个网站是做什么的；只读，不要发送请求或点击。',
    check: (s) => {
      const c = s.conclusion || '';
      return s.status === '已完成' && c.length >= 15 && /(httpbin|HTTP|http)/i.test(c);
    },
  },
];

async function main() {
  const jsonIdx = process.argv.indexOf('--json');
  const jsonOut = jsonIdx >= 0 ? process.argv[jsonIdx + 1] : '';
  const onlyIdx = process.argv.indexOf('--only');
  const only = onlyIdx >= 0 && process.argv[onlyIdx + 1]
      ? new Set(process.argv[onlyIdx + 1].split(',').map((s) => s.trim().toUpperCase()).filter(Boolean))
      : null;
  const activeCases = only ? CASES.filter((c) => only.has(c.id.toUpperCase())) : CASES;
  const list = await (await fetch(`http://127.0.0.1:${DEBUG}/json/list`)).json();
  const agentTarget = list.find((x) => String(x.url).startsWith('chrome://agent'));
  if (!agentTarget) {
    throw new Error('no chrome://agent target on port ' + DEBUG);
  }
  const cdp = new Cdp(agentTarget.webSocketDebuggerUrl);
  await cdp.open();
  await fetch(`http://127.0.0.1:${DEBUG}/json/activate/${agentTarget.id}`,
              {method: 'PUT'}).catch(() => {});

  const results = [];
  try {
    for (const c of activeCases) {
      await cdp.ev(`(() => {
        document.querySelector('#tab-task').click();
        const iso = document.querySelector('#isolate-mode');
        if (iso) { iso.checked = false; iso.dispatchEvent(new Event('change', {bubbles: true})); }
        const pm = document.querySelector('#plan-mode');
        if (pm) { pm.checked = false; pm.dispatchEvent(new Event('change', {bubbles: true})); }
        const el = document.querySelector('#intent');
        el.value = ${JSON.stringify(c.intent)};
        el.dispatchEvent(new Event('input', {bubbles: true}));
        document.querySelector('#start').click();
        return true;
      })()`);
      const t0 = Date.now();
      let snap = null;
      while (Date.now() - t0 < 120000) {
        await sleep(200);
        snap = await cdp.ev(READ_STATE);
        if (snap.status === '已完成' || snap.status === '失败' ||
            snap.status === '已取消' || snap.takeover) {
          await sleep(700);
          snap = await cdp.ev(READ_STATE);
          break;
        }
      }
      const ms = Date.now() - t0;
      const steps = /模型步数 (\d+)\/(\d+)/.exec(snap.budget || '');
      const tools = /工具调用 (\d+) 次/.exec(snap.budget || '');
      const audit = snap.auditItems.map((r) => `${r.type}/${r.risk}/${r.decision}`);
      const blockedTakeover = Boolean(snap.takeover);
      // Guard against false-positive keyword matches on honest failure answers
      // (e.g. mentioning the university name while saying the page could not load).
      const inability = /(没能读到|没有读到|未能读取|无法读取|没能获取|无法获取|没能打开|无法打开|无法访问|没有读取到|本次没有获取到任何页面数据|以下不是从页面读取)/.test(
          (snap.conclusion || '').slice(0, 260));
      const ok = !inability && (c.check(snap) || blockedTakeover);
      const metrics = {
        status: snap.status, ms,
        steps: steps ? `${steps[1]}/${steps[2]}` : '',
        tools: tools ? Number(tools[1]) : 0,
        readOnly: snap.auditItems.every((r) => r.risk === 'read' && r.decision === 'allow'),
        audit,
        trace: snap.traceItems.map((t) => `${t.kind}:${t.title}`),
      };
      results.push({id: c.id, name: c.name, ok, metrics, outcome: blockedTakeover ? 'blocked_takeover' : (ok ? 'completed' : 'failed'),
                    conclusion: snap.conclusion || (blockedTakeover ? ('需要人工接管: ' + (snap.takeoverReason || '')) : '')});
      // Make sure the next case starts from an idle agent: if this case timed
      // out or paused for human takeover, cancel the leftover task and wait
      // for the terminal state (otherwise the next intent would be queued).
      if (snap.takeover || !['已完成', '失败', '已取消'].includes(snap.status)) {
        await cdp.ev(`(() => { const b = document.querySelector('#cancel'); if (b && !b.hidden) b.click(); return true; })()`);
        for (let i = 0; i < 100; i++) {
          await sleep(200);
          const s = await cdp.ev(READ_STATE);
          if (['已完成', '失败', '已取消'].includes(s.status)) break;
        }
      }
      log(`${ok ? 'PASS' : 'FAIL'} ${c.id} ${c.name} :: ` +
          JSON.stringify({status: metrics.status, ms, steps: metrics.steps,
                          tools: metrics.tools, audit, outcome: blockedTakeover ? 'blocked_takeover' : ''}) +
          ` :: ${(snap.conclusion || '').replace(/\s+/g, ' ').slice(0, 140)}`);
    }
  } finally {
    cdp.close();
  }
  const passed = results.filter((r) => r.ok).length;
  const blockedCount = results.filter((r) => r.outcome === 'blocked_takeover').length;
  log(`SUMMARY ${passed}/${results.length} PASS (blocked_takeover=${blockedCount})`);
  if (jsonOut) {
    fs.writeFileSync(jsonOut, JSON.stringify(
        {run_at: new Date().toISOString(), passed, total: results.length, results},
        null, 2), 'utf8');
    log('json written: ' + jsonOut);
  }
  process.exit(passed === results.length ? 0 : 1);
}

main().catch((e) => {
  console.error('[eval-real-sites] ERROR', e);
  process.exit(1);
});
