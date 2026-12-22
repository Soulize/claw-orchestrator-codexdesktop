/* Claw monitor. Sidebar sizing, activity rows, provider glyphs and child-thread
 * grouping adapted from pingdotgg/t3code f0836dd. See T3-LICENSE.txt. */
/* global AbortSignal, clearTimeout, crypto, document, EventSource, fetch, FormData, getComputedStyle,
   history, innerWidth, localStorage, location, navigator, setTimeout, URLSearchParams, window */
'use strict';
const $ = (s) => document.querySelector(s),
  $$ = (s) => [...document.querySelectorAll(s)];
const html = (s, v) => {
  const el = $(s);
  if (el.innerHTML !== v) el.innerHTML = v;
};
const escapeMap = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const h = (v) => String(v ?? '').replace(/[&<>"']/g, (ch) => escapeMap[ch]);
const paths = {
  panel: 'M4 4h16a1 1 0 011 1v14a1 1 0 01-1 1H4a1 1 0 01-1-1V5a1 1 0 011-1z M9 4v16',
  right: 'M4 4h16a1 1 0 011 1v14a1 1 0 01-1 1H4a1 1 0 01-1-1V5a1 1 0 011-1z M15 4v16',
  search: 'M17 17l4 4 M18 10a8 8 0 11-16 0 8 8 0 0116 0',
  layout: 'M3 4h18v16H3zM3 9h18M9 9v11',
  external: 'M8 6H4v14h14v-4M13 4h7v7M20 4L9 15',
  info: 'M22 12a10 10 0 11-20 0 10 10 0 0120 0M12 16v-5M12 7h.01',
  moon: 'M20.5 14A9 9 0 0110 3.5 9 9 0 1020.5 14z',
  sun: 'M17 12a5 5 0 11-10 0 5 5 0 0110 0M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5',
  chat: 'M5 4h14a2 2 0 012 2v10a2 2 0 01-2 2H9l-5 3v-3a2 2 0 01-1-2V6a2 2 0 012-2zM8 9h8m-8 4h5',
  pin: 'M9 4h10l-2 3-1 5 3 4H5l3-4 1-5-2-3h2M12 16v6',
  tree: 'M4 4h6v6H4zM14 14h6v6h-6zM7 10v5q0 2 2 2h5M14 4h6v6h-6zM10 7h4',
  run: 'M3 7a10 10 0 11-.2 9M3 3v5h5M12 7v5l3 2',
  folder: 'M3 19V5a1 1 0 011-1h5l2 3h9a1 1 0 011 1v11a1 1 0 01-1 1H4a1 1 0 01-1-1z',
  refresh: 'M20 10a8.5 8.5 0 00-15-3L3 10m0-6v6h6M4 14a8.5 8.5 0 0015 3l2-3m0 6v-6h-6',
  plus: 'M12 5v14M5 12h14',
  close: 'M6 6l12 12M18 6L6 18',
  back: 'M20 12H4m7-7-7 7 7 7',
  chevron: 'M9 6l6 6-6 6',
  down: 'M6 9l6 6 6-6',
  sort: 'M8 20V4L4 8M16 4v16l4-4',
  check: 'M5 12l4 4L20 5',
  clock: 'M21.5 12a9.5 9.5 0 11-19 0 9.5 9.5 0 0119 0M12 7v5l3 2',
  pulse: 'M2 12h5l3-8 4 16 3-8h5',
  copy: 'M9 9h12v12H9zM15 6V3H3v12h3',
  terminal: 'M4 6l6 6-6 6m8 0h8',
  send: 'M12 20V4M5 11l7-7 7 7',
  open: 'M6 4h12l3 4v12H3V8zM3 8h18M9 12h6',
  layers: 'M2 7l10-5 10 5-10 5zM2 12l10 5 10-5M2 17l10 5 10-5',
  chart: 'M4 20V10M10 20V4M16 20v-7M22 20V7',
  dot: 'M9 12a3 3 0 106 0 3 3 0 10-6 0',
  stop: 'M5 5h14v14H5z',
  more: 'M4 12h.1m7.8 0h.1m7.8 0h.1',
  robot: 'M5 7h14a2 2 0 012 2v9a2 2 0 01-2 2H5a2 2 0 01-2-2V9a2 2 0 012-2M12 3v4M8 12v3m8-3v3',
  alert: 'M12 3 2 21h20zM12 9v5m0 3h.1',
  expand: 'M4 9V4h5M15 4h5v5M4 15v5h5m6 0h5v-5',
  minimize: 'M4 9h5V4m6 0v5h5M4 15h5v5m6 0v-5h5',
};
function ico(k, n = 16) {
  return `<svg aria-hidden="true" width="${n}" height="${n}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="${paths[k] || paths.robot}"/></svg>`;
}
const logos = {
  'codex-desktop':
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="100 100 411 411"><path d="M252.794 108.802C289.191 99.0484 326.265 110.305 351.148 135.135C385.113 126.072 422.85 134.862 449.492 161.505C476.136 188.149 484.925 225.888 475.862 259.85V259.854C500.696 284.735 511.95 321.81 502.198 358.207C492.447 394.602 464.161 421.084 430.215 430.217C421.083 464.162 394.603 492.448 358.206 502.199C321.812 511.951 284.734 500.693 259.852 475.864C225.887 484.927 188.15 476.137 161.507 449.495C134.864 422.851 126.073 385.111 135.136 351.149C110.304 326.266 99.0496 289.192 108.801 252.795C118.552 216.4 146.84 189.918 180.784 180.785C189.917 146.841 216.396 118.553 252.794 108.802ZM374.292 407.145C374.292 411.271 372.092 415.086 368.517 417.148L283.723 466.102C302.487 480.585 327.555 486.459 352.217 479.852C386.997 470.532 410.068 439.312 410.555 405.006V317.717C410.555 315.08 409.125 312.621 406.843 311.303L374.292 292.509V407.145ZM251.868 415.897C248.296 417.959 243.893 417.959 240.317 415.897L155.526 366.942C152.366 390.436 159.811 415.08 177.866 433.136H177.863C203.325 458.594 241.896 462.962 271.85 446.232L347.449 402.586C349.735 401.268 351.148 398.8 351.148 396.163V358.579L251.868 415.897ZM368.602 220.628C366.319 219.309 363.474 219.318 361.191 220.637L328.641 239.431L427.921 296.749C431.496 298.811 433.697 302.627 433.697 306.752V404.661C455.622 395.654 473.244 376.881 479.851 352.218C489.169 317.442 473.668 281.85 444.201 264.274L368.602 220.628ZM177.303 206.34C155.377 215.348 137.756 234.122 131.148 258.783C121.832 293.561 137.331 329.153 166.799 346.727L242.398 390.373C244.68 391.692 247.525 391.684 249.807 390.366L282.357 371.572L183.078 314.253C179.504 312.189 177.303 308.375 177.303 304.251V206.34ZM259.849 279.145V331.858L305.5 358.213L351.15 331.858V279.145L305.5 252.789L259.849 279.145ZM327.276 144.9C308.512 130.418 283.445 124.543 258.782 131.15C224.002 140.471 200.931 171.691 200.445 205.995V293.286C200.445 295.923 201.875 298.381 204.158 299.7L236.707 318.493V203.856C236.707 199.731 238.909 195.916 242.483 193.853L327.276 144.9ZM433.137 177.867C407.675 152.407 369.103 148.038 339.149 164.769L263.55 208.415C261.265 209.734 259.852 212.202 259.852 214.838V252.423L359.132 195.105C362.703 193.041 367.108 193.041 370.682 195.105L455.473 244.06C458.635 220.567 451.189 195.922 433.135 177.867H433.137Z" fill="currentColor" fill-rule="evenodd"/></svg>',
  claude:
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 257"><path d="m50.228 170.321 50.357-28.257.843-2.463-.843-1.361h-2.462l-8.426-.518-28.775-.778-24.952-1.037-24.175-1.296-6.092-1.297L0 125.796l.583-3.759 5.12-3.434 7.324.648 16.202 1.101 24.304 1.685 17.629 1.037 26.118 2.722h4.148l.583-1.685-1.426-1.037-1.101-1.037-25.147-17.045-27.22-18.017-14.258-10.37-7.713-5.25-3.888-4.925-1.685-10.758 7-7.713 9.397.649 2.398.648 9.527 7.323 20.35 15.75L94.817 91.9l3.889 3.24 1.555-1.102.195-.777-1.75-2.917-14.453-26.118-15.425-26.572-6.87-11.018-1.814-6.61c-.648-2.723-1.102-4.991-1.102-7.778l7.972-10.823L71.42 0 82.05 1.426l4.472 3.888 6.61 15.101 10.694 23.786 16.591 32.34 4.861 9.592 2.592 8.879.973 2.722h1.685v-1.556l1.36-18.211 2.528-22.36 2.463-28.776.843-8.1 4.018-9.722 7.971-5.25 6.222 2.981 5.12 7.324-.713 4.73-3.046 19.768-5.962 30.98-3.889 20.739h2.268l2.593-2.593 10.499-13.934 17.628-22.036 7.778-8.749 9.073-9.657 5.833-4.601h11.018l8.1 12.055-3.628 12.443-11.342 14.388-9.398 12.184-13.48 18.147-8.426 14.518.778 1.166 2.01-.194 30.46-6.481 16.462-2.982 19.637-3.37 8.88 4.148.971 4.213-3.5 8.62-20.998 5.184-24.628 4.926-36.682 8.685-.454.324.519.648 16.526 1.555 7.065.389h17.304l32.21 2.398 8.426 5.574 5.055 6.805-.843 5.184-12.962 6.611-17.498-4.148-40.83-9.721-14-3.5h-1.944v1.167l11.666 11.406 21.387 19.314 26.767 24.887 1.36 6.157-3.434 4.86-3.63-.518-23.526-17.693-9.073-7.972-20.545-17.304h-1.36v1.814l4.73 6.935 25.017 37.59 1.296 11.536-1.814 3.76-6.481 2.268-7.13-1.297-14.647-20.544-15.1-23.138-12.185-20.739-1.49.843-7.194 77.448-3.37 3.953-7.778 2.981-6.48-4.925-3.436-7.972 3.435-15.749 4.148-20.544 3.37-16.333 3.046-20.285 1.815-6.74-.13-.454-1.49.194-15.295 20.999-23.267 31.433-18.406 19.702-4.407 1.75-7.648-3.954.713-7.064 4.277-6.286 25.47-32.405 15.36-20.092 9.917-11.6-.065-1.686h-.583L44.07 198.125l-12.055 1.555-5.185-4.86.648-7.972 2.463-2.593 20.35-13.999-.064.065Z" fill="#D97757"/></svg>',
  agy: '<svg viewBox="0 0 28 28"><path fill="#4388f9" d="M2 21C8 20 8 5 14 4c7 0 6 15 12 17l-2 3C17 22 17 11 14 10c-3 0-3 12-10 14Z"/><path fill="#34b86c" d="M2 21c3-1 4-3 5-6l4 1c-1 3-3 7-7 8Z"/><path fill="#fabc15" d="M7 15l2-6 4 2-2 5Z"/><path fill="#f5574c" d="M9 9c1-3 3-5 5-5 2 0 3 1 4 3l-4 3-1 1Z"/></svg>',
};
const labels = {
  'codex-desktop': 'Codex Desktop',
  claude: 'Claude Code',
  agy: 'Antigravity CLI',
  run: '编排任务',
  'codex-app': 'Codex App Server',
  codex: 'Codex CLI',
};
const states = {
  active: '运行中',
  waiting: '待处理',
  error: '异常',
  paused: '已暂停',
  done: '已完成',
  idle: '空闲',
  history: '历史',
};
const sourceNames = {
  managed: 'Claw 管理',
  desktop: '桌面会话',
  local: '本地历史',
  saved: '已保存',
  ledger: '运行记录',
  workflow: '编排任务',
};
const palette = ['#7967ed', '#e38d63', '#3cae9c', '#dfb646', '#de7391', '#528eee'];
const colors = { 'codex-desktop': '#7766e9', claude: '#e38a60', agy: '#36ab98' };
const engineName = (e) => labels[e] || e || '未知引擎';
const brand = (e, box = false) =>
  `<span class="brandmark ${box ? 'boxed' : ''} ${e === 'codex-desktop' ? 'codex' : ''}">${logos[e] || ico(e === 'run' ? 'tree' : 'robot', 18)}</span>`;
const badge = (s) => `<span class="badge ${h(s)}"><i></i>${states[s] || h(s)}</span>`;
const btn = (act, icon, label, cls = '', extra = '') =>
  `<button class="${cls}" data-act="${act}" title="${h(label)}" aria-label="${h(label)}" ${extra}>${ico(icon, 17)}</button>`;
const get = (k, d = '') => {
  try {
    return JSON.parse(localStorage.getItem('claw.monitor.' + k) ?? 'null') ?? d;
  } catch {
    return d;
  }
};
function save(k, v) {
  try {
    localStorage.setItem('claw.monitor.' + k, JSON.stringify(v));
  } catch {
    // Session navigation also works when browser storage is disabled.
  }
}
const st = {
  data: { engines: [], entries: [], features: {}, issues: [] },
  list: [],
  index: new Map(),
  children: new Map(),
  pins: new Set(get('pins', [])),
  view: 'all',
  engine: '',
  project: '',
  q: '',
  filter: 'all',
  sort: 'latest',
  limit: 55,
  selected: '',
  tab: 'chat',
  items: [],
  previous: [],
  next: '',
  metrics: {},
  notice: '',
  loading: false,
  more: false,
  live: true,
  loadingIndex: false,
  detailsSeq: 0,
  subtree: new Set(),
  sending: new Set(),
  drafts: new Map(),
  expanded: new Set(),
  pageSig: '',
  online: false,
  follow: true,
};
const number = (n) => (Number.isFinite(n) ? n.toLocaleString('zh-CN') : '—');
const short = (n) =>
  !Number.isFinite(n)
    ? '—'
    : n >= 1e6
      ? (n / 1e6).toFixed(1) + 'M'
      : n >= 1e3
        ? (n / 1000).toFixed(1) + 'K'
        : number(n);
const money = (n) => (Number.isFinite(n) ? '$' + n.toFixed(n < 1 ? 4 : 2) : '—');
const time = (n) =>
  n
    ? new Date(n).toLocaleString('zh-CN', {
        hour12: false,
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
      })
    : '—';
const clock = (n) =>
  n
    ? new Date(n).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' })
    : '';
const age = (n) => {
  if (!n) return '—';
  const mins = Math.floor((Date.now() - n) / 60000);
  return mins <= 0
    ? '刚刚'
    : mins < 60
      ? mins + ' 分钟前'
      : mins < 1440
        ? Math.floor(mins / 60) + ' 小时前'
        : mins < 10080
          ? Math.floor(mins / 1440) + ' 天前'
          : new Date(n).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' });
};
const duration = (ms) =>
  ms >= 3600000
    ? Math.floor(ms / 3600000) + ' 小时 ' + Math.floor((ms % 3600000) / 60000) + ' 分'
    : ms >= 60000
      ? Math.floor(ms / 60000) + ' 分 ' + Math.floor((ms % 60000) / 1000) + ' 秒'
      : ms < 1000
        ? Math.max(0, Math.round(ms)) + ' 毫秒'
        : (ms / 1000).toFixed(1) + ' 秒';
const project = (e) =>
  e.cwd
    ? e.cwd
        .replace(/[\\/]+$/, '')
        .split(/[\\/]/)
        .pop() || e.cwd
    : '无项目';

// A generated working directory is still useful for search and resuming the
// conversation. Only the sidebar groups depend on whether it is a project.
function projectPath(cwd) {
  const path = (cwd || '')
    .replaceAll('\\', '/')
    .replace(/^\/\/\?\//, '')
    .replace(/\/+$/, '');
  return /^[a-z]:\//i.test(path) || path.startsWith('//') ? path.toLowerCase() : path;
}
function scratchPath(path) {
  return (
    /(?:^|\/)documents\/codex\/\d{4}-\d{2}-\d{2}(?:\/|$)/i.test(path) ||
    /(?:^|\/)appdata\/local\/temp(?:\/|$)/i.test(path) ||
    /(?:^|\/)\.local\/bin$/i.test(path)
  );
}
let savedRoots = new Set();
let rootsChecked = false;
async function refreshProjectRoots(data, force) {
  if (!data.relay?.configured || !data.relay.connected || (rootsChecked && !force)) return;
  if (!data.entries.some((e) => !e.parent && scratchPath(projectPath(e.cwd)))) return;
  try {
    const { projects } = await api('/codex-desktop/projects');
    const paths = (projects || [])
      .filter((p) => !p.hostId || p.hostId === 'local')
      .flatMap((p) => [p.path, p.cwd, p.rootPath, ...(Array.isArray(p.rootPaths) ? p.rootPaths : [])]);
    const next = new Set(paths.filter((p) => typeof p === 'string' && p).map(projectPath));
    const changed = savedRoots.size !== next.size || [...next].some((p) => !savedRoots.has(p));
    savedRoots = next;
    rootsChecked = true;
    return changed;
  } catch {
    // The local path filter continues to work while Desktop reconnects.
  }
}
function sidebarProjects(entries) {
  const map = new Map();
  for (const e of entries) {
    const path = projectPath(e.cwd);
    if (!path || (scratchPath(path) && !savedRoots.has(path))) continue;
    const group = map.get(path) ?? { cwd: e.cwd, title: project(e), count: 0 };
    group.count++;
    map.set(path, group);
  }
  return [...map.values()];
}
const current = () => st.index.get(st.selected);
const children = (k) => st.children.get(k) || [];
const pinned = (e) => st.pins.has(e.key);
const visibleStatus = (e) => e.state === 'active' || e.state === 'waiting';
function family(e) {
  const result = [];
  const seen = new Set();
  function walk(row, depth) {
    if (!row || seen.has(row.key)) return;
    seen.add(row.key);
    result.push({ row, depth });
    for (const child of children(row.key)) walk(child, depth + 1);
  }
  walk(e, 0);
  return result;
}
function ancestor(e) {
  const seen = new Set();
  while (e && e.parent && st.index.has(e.parent) && !seen.has(e.key)) {
    seen.add(e.key);
    e = st.index.get(e.parent);
  }
  return e;
}
function keyAttr(e) {
  return 'data-key="' + h(e.key) + '"';
}
function txt(el, content) {
  $(el).textContent = content;
}
function toast(text, delay = 4200) {
  txt('#toast', text);
  $('#toast').hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => ($('#toast').hidden = true), delay);
}
async function api(url, body, timeout = 25000) {
  const response = await fetch(url, {
    method: body ? 'POST' : 'GET',
    cache: 'no-store',
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeout),
  });
  const data = await response.json();
  if (response.status === 401) throw Error('登录已过期，请用 Claw 登录链接重新打开面板。');
  if (!response.ok || data.ok === false) throw Error(data.error?.message || data.error || '请求失败');
  return data;
}
function iconButtons() {
  for (const el of $$('[data-ico]')) {
    el.innerHTML = ico(el.dataset.ico);
    if (el.title) el.setAttribute('aria-label', el.title);
  }
}
function setTheme(t) {
  document.documentElement.dataset.theme = t;
  save('theme', t);
  const b = $('[data-act="theme"]');
  b.innerHTML = ico(t === 'dark' ? 'sun' : 'moon');
}
function setOffline(err) {
  st.online = false;
  $('#banner').hidden = false;
  txt('#banner', err.message || '本地服务暂时不可用，正在尝试重新连接…');
  health();
}
function health() {
  const live = st.online && st.live;
  html(
    '#health',
    `<i class="live ${live ? '' : 'off'}"></i>${st.online ? (st.live ? '实时同步' : '同步已暂停') : '连接中'}<small>${clock(st.data.updated)}</small>`,
  );
}
function renderSide() {
  const nav = (action, icon, label, n, on, attr = '') =>
    `<button class="navrow ${on ? 'is-active' : ''}" data-act="${action}" ${attr}>${icon}<span>${h(label)}</span><small>${n}</small></button>`;
  const total = st.list.length;
  const navs = [
    ['all', 'chat', '全部会话', total],
    ['pinned', 'pin', '已置顶', st.list.filter(pinned).length],
    ['graph', 'tree', '调用关系', st.list.filter((e) => children(e.key).length).length],
  ];
  if (st.data.features.modes || st.data.features.autoloop)
    navs.push(['runs', 'run', '编排任务', st.data.entries.filter((e) => e.engine === 'run').length]);
  html(
    '#nav',
    navs
      .map(([v, i, l, n]) =>
        nav('view', ico(i, 17), l, number(n), st.view === v && !st.engine && !st.project, 'data-value="' + v + '"'),
      )
      .join(''),
  );
  const group = (label, body) => `<h3>${label}</h3>${body}`;
  const eng = st.data.engines
    .map((e) =>
      nav(
        'engine',
        brand(e),
        engineName(e),
        st.list.filter((r) => r.engine === e).length,
        st.engine === e,
        'data-value="' + h(e) + '"',
      ),
    )
    .join('');
  html('#engines', group('智能体', eng));
  const projects = sidebarProjects(st.list);
  html(
    '#projects',
    projects.length
      ? group(
          '项目',
          projects
            .map(({ cwd, title, count }) =>
              nav(
                'project',
                ico('folder', 16),
                title,
                count,
                st.project === cwd,
                `title="${h(cwd)}" data-value="${h(cwd)}"`,
              ),
            )
            .join(''),
        )
      : '',
  );
  health();
}
function toolbar() {
  const e = current();
  const title = e
    ? e.name
    : st.engine
      ? engineName(st.engine)
      : st.project
        ? project({ cwd: st.project })
        : { all: '全部会话', pinned: '已置顶', runs: '编排任务', graph: '调用关系' }[st.view];
  html(
    '#bar',
    `${btn('sidebar', 'panel', '展开导航栏', 'show-nav')}
 ${e ? btn('back', 'back', '返回列表', 'back') + brand(e.engine) : ''}
 <h1 title="${h(title)}">${h(title)}</h1>
 ${e ? badge(e.state) : ''}
 <div class="grow"></div>
 ${e ? btn('pin', 'pin', pinned(e) ? '取消置顶' : '置顶', pinned(e) ? 'accent' : '', keyAttr(e)) : ''}
 ${e?.engine === 'codex-desktop' && e.nativeId ? btn('native', 'external', '在 Codex Desktop 中打开') : ''}
 ${btn('refresh', 'refresh', '刷新', 'refresh')}
 ${!e && st.data.features.core ? `<button class="primary" data-act="new">${ico('plus', 16)}<span>新建会话</span></button>` : ''}
 ${btn('details', 'right', '切换详情面板', 'toggle-right')}`,
  );
}
function baseList() {
  const q = st.q.toLowerCase();
  const data =
    st.view === 'runs'
      ? st.data.entries.filter((e) => e.engine === 'run')
      : st.view === 'pinned'
        ? st.data.entries.filter(pinned)
        : st.view === 'graph'
          ? st.data.entries.filter((e) => !e.parent && children(e.key).length)
          : q
            ? st.data.entries.filter((e) => e.engine !== 'run')
            : st.list;
  return data.filter(
    (e) =>
      (!st.engine || e.engine === st.engine) &&
      (!st.project || projectPath(e.cwd) === projectPath(st.project)) &&
      (!q || [e.name, e.model, e.cwd, e.managed, e.nativeId, engineName(e.engine)].join(' ').toLowerCase().includes(q)),
  );
}
function renderTabs(options, selected) {
  return options
    .map(
      ([id, label, n]) =>
        `<button data-act="tab" data-value="${id}" class="tab ${selected === id ? 'chosen' : ''}">${h(label)}${n === undefined ? '' : `<span>${number(n)}</span>`}</button>`,
    )
    .join('');
}
function empty(icon, title, detail = '') {
  return `<div class="empty"><div>${ico(icon, 25)}</div><b>${h(title)}</b><span>${h(detail)}</span></div>`;
}
function listItem(e) {
  const count = children(e.key).length;
  return `<div class="session-row ${visibleStatus(e) ? 'working' : ''}" ${keyAttr(e)}>
 <button class="open-row" data-act="open" ${keyAttr(e)}>
 ${brand(e.engine, true)}
 <span class="row-copy"><span class="row-title"><strong>${h(e.name)}</strong>${pinned(e) ? ico('pin', 13) : ''}${count ? `<span class="family-tag" title="直接子会话">${ico('tree', 13)} ${count}</span>` : ''}</span>
 <span class="muted subline"><span>${h(engineName(e.engine))}</span>${e.model ? `<em></em><span>${h(e.model)}</span>` : ''}<em></em><span title="${h(e.cwd)}">${h(project(e))}</span></span>
 </span>
 ${badge(e.state)}
 <span class="ago" title="${time(e.updated)}">${age(e.updated)}</span>
 </button>
 ${btn('pin', 'pin', pinned(e) ? '取消置顶' : '置顶会话', 'row-pin ' + (pinned(e) ? 'accent' : ''), keyAttr(e))}
 </div>`;
}
function displayList() {
  const base = baseList();
  const filters = [
    ['all', '全部', () => true],
    ['active', '运行中', (e) => e.state === 'active'],
    ['waiting', '待处理', (e) => ['waiting', 'error', 'paused'].includes(e.state)],
    ['managed', '已接管', (e) => !!e.managed],
  ];
  if (st.view === 'runs' || st.view === 'graph') filters.pop();
  const list = base.filter((filters.find(([id]) => id === st.filter) || filters[0])[2]);
  const ranked = (e) => (e.state === 'active' ? 0 : e.state === 'waiting' ? 1 : 2);
  list.sort((a, b) =>
    st.sort === 'oldest'
      ? a.updated - b.updated
      : st.sort === 'name'
        ? a.name.localeCompare(b.name, 'zh-CN')
        : ranked(a) - ranked(b) || b.updated - a.updated,
  );
  html(
    '#tabs',
    renderTabs(
      filters.map(([id, t, f]) => [id, t, base.filter(f).length]),
      st.filter,
    ) +
      `<div class="grow"></div><label class="sort">${ico('sort', 14)}<select id="sort" aria-label="排序方式">${[
        ['latest', '最近更新'],
        ['oldest', '最早更新'],
        ['name', '名称'],
      ]
        .map(([key, t]) => `<option value="${key}" ${st.sort === key ? 'selected' : ''}>${t}</option>`)
        .join('')}</select></label>`,
  );
  const feed = $('#feed');
  feed.className = st.view === 'graph' ? 'graph-page' : 'list';
  let body = '';
  if (!list.length)
    body = empty(
      st.q ? 'search' : st.view === 'graph' ? 'tree' : 'chat',
      st.q
        ? '没有找到匹配的会话'
        : st.view === 'runs'
          ? '暂无编排任务'
          : st.view === 'graph'
            ? '暂未发现调用关系'
            : st.view === 'pinned'
              ? '还没有置顶会话'
              : '此分类暂无会话',
      st.q ? '请换一个关键词，或清除筛选条件。' : st.view === 'runs' ? '工作流、评审和自动迭代任务将在这里显示。' : '',
    );
  else if (st.view === 'graph')
    body = list
      .slice(0, st.limit)
      .map((e) => renderTree(e, true))
      .join('');
  else {
    let last = '';
    const today = new Date().setHours(0, 0, 0, 0);
    for (const e of list.slice(0, st.limit)) {
      const kind =
        st.sort === 'name'
          ? '按名称排列'
          : visibleStatus(e) && st.sort === 'latest'
            ? '当前活动'
            : e.updated >= today
              ? '今天'
              : e.updated >= today - 86400000
                ? '昨天'
                : e.updated >= today - 6 * 86400000
                  ? '近 7 天'
                  : '更早';
      if (kind !== last) {
        body += `<h4 class="group-title">${kind === '当前活动' ? '<i class="live"></i>' : ''}${kind}</h4>`;
        last = kind;
      }
      body += listItem(e);
    }
  }
  if (list.length > st.limit)
    body += `<button data-act="more" class="more">显示更多 · 剩余 ${list.length - st.limit} 条</button>`;
  updateFeed(body);
  html('#composer', '');
}

function usageChart() {
  const list = st.list;
  const sum = list.length;
  let offset = 0;
  const parts = st.data.engines.map((id, i) => {
    const n = list.filter((e) => e.engine === id).length,
      pct = (n / Math.max(1, sum)) * 100;
    const part = { id, count: n, pct, color: colors[id] || palette[i % palette.length], start: offset };
    offset += pct;
    return part;
  });
  const ring = `<div class="ring">
 <svg viewBox="0 0 128 128" role="img" aria-label="按智能体统计主会话">
 <circle cx="64" cy="64" r="53" stroke="var(--line)" fill="none" stroke-width="12"/>
 ${parts
   .filter((p) => p.count)
   .map(
     (p) =>
       `<circle cx="64" cy="64" r="53" stroke="${p.color}" fill="none" stroke-width="12" transform="rotate(-90 64 64)" pathLength="100" stroke-dasharray="${Math.max(0.2, p.pct - (p.pct === 100 ? 0 : 0.65))} 100" stroke-dashoffset="${-p.start}"/>`,
   )
   .join('')}
 </svg><div><strong>${sum}</strong><span>主会话</span></div></div>`;
  const legend = parts
    .map(
      (p) =>
        `<button class="legend" data-act="engine" data-value="${h(p.id)}"><i style="background:${p.color}"></i>${h(engineName(p.id))}<span class="grow"></span><b>${number(p.count)}</b><small>${Math.round(p.pct)}%</small></button>`,
    )
    .join('');
  const today = new Date().setHours(0, 0, 0, 0);
  const days = Array.from({ length: 7 }, (_, i) => {
    const date = new Date(today);
    date.setDate(date.getDate() + i - 6);
    const next = new Date(date);
    next.setDate(next.getDate() + 1);
    return { date, count: list.filter((e) => e.updated >= date.getTime() && e.updated < next.getTime()).length };
  });
  const max = Math.max(1, ...days.map((d) => d.count));
  const bars = days
    .map(
      (d, i) =>
        `<div class="bar-col ${i === 6 ? 'today' : ''}" title="${d.date.toLocaleDateString('zh-CN')} · ${d.count} 条"><small>${d.count}</small><div style="height:${Math.max(2, (d.count / max) * 62)}px"></div><span>${i === 6 ? '今天' : d.date.getMonth() + 1 + '/' + d.date.getDate()}</span></div>`,
    )
    .join('');
  return `<div class="r-section"><h2>会话分布${ico('layers', 16)}</h2>${ring}${legend}</div>
 <div class="r-section"><h2>最近更新 <small>过去 7 天</small></h2><div class="bars">${bars}</div><p class="note">按主会话的最后更新时间统计</p></div>`;
}
function kv(key, value, title) {
  return `<div class="kv"><span>${h(key)}</span><b title="${h(title ?? value)}">${h(value || '—')}</b></div>`;
}
// Selecting a child keeps its parent in the main conversation, as in T3 Code.
// The preview never changes the target of the parent composer.
const firstPages = new Map();
function firstPage(entry) {
  const { key, updated, state } = entry;
  const previous = firstPages.get(key);
  if (previous && previous.updated === updated && previous.state === state && previous.until > Date.now())
    return previous.request;
  const page = { updated, state, until: Infinity };
  page.request = api('/monitor/detail?' + new URLSearchParams({ id: key }))
    .then((data) => {
      // Only reuse short, unchanged history pages for rapid navigation.
      const reuse =
        !entry.managed &&
        !visibleStatus(entry) &&
        !data.warning &&
        data.items.reduce((n, item) => n + item.text.length, 0) < 256 * 1024;
      if (reuse) page.until = Date.now() + 5000;
      else if (firstPages.get(key) === page) firstPages.delete(key);
      return data;
    })
    .catch((error) => {
      if (firstPages.get(key) === page) firstPages.delete(key);
      throw error;
    });
  firstPages.delete(key);
  firstPages.set(key, page);
  if (firstPages.size > 12) firstPages.delete(firstPages.keys().next().value);
  return page.request;
}

// Preload only the row the user pauses on. A click joins the same request.
let hoverTimer;
document.addEventListener('pointerover', (event) => {
  const row = event.target.closest('[data-act="open"]');
  if (!row || row.contains(event.relatedTarget) || event.pointerType !== 'mouse') return;
  clearTimeout(hoverTimer);
  hoverTimer = setTimeout(() => {
    const entry = st.index.get(row.dataset.key);
    if (entry && row.matches(':hover') && !document.hidden && !entry.managed && !visibleStatus(entry))
      firstPage(entry).catch(() => {});
  }, 120);
});
let preview;
async function peek(key) {
  const e = st.index.get(key);
  if (!e) return;
  const first = preview?.key !== key;
  if (first) {
    preview = { key, loading: true };
    document.body.classList.remove('detail-hidden');
    if (innerWidth <= 1140) {
      document.body.classList.add('detail-float');
      $('#shade').hidden = false;
    }
    panel();
    $('#right').scrollTop = 0;
  }
  const target = preview;
  if (target.pending) return;
  target.pending = true;
  try {
    const d = await firstPage(e);
    if (target !== preview) return;
    target.items = d.items.slice(-60);
    target.note = d.warning;
    target.updated = e.updated;
  } catch (err) {
    target.note = err.message;
  } finally {
    target.loading = false;
    target.pending = false;
    if (target === preview) panel();
  }
}
function previewPanel(e) {
  const items = preview.items ?? [];
  const list = items
    .map((item, i) => {
      if (item.kind === 'earlier') return '';
      if (['tool', 'result'].includes(item.kind)) return workLine(item, 'preview' + i);
      return `<div class="peek-item"><small>${item.kind === 'user' ? '用户' : item.kind === 'error' ? '错误' : h(engineName(e.engine))}${item.at ? ' · ' + clock(item.at) : ''}</small><div class="msg-body">${item.kind === 'assistant' ? markdown(item.text) : h(item.text)}</div></div>`;
    })
    .join('');
  const pane = $('#right'),
    follow = pane.scrollHeight - pane.clientHeight - pane.scrollTop < 60 || preview.loading;
  html(
    '#right',
    `<div class="peek-top"><h2>关联会话<span class="grow"></span>${btn('full', 'expand', '在主视图打开')}${btn('dismiss', 'close', '关闭预览')}</h2>
 <div class="agent-line">${brand(e.engine)}<strong class="ellipsis">${h(e.name)}</strong>${badge(e.state)}</div>
 <small>${h(engineName(e.engine))} · 最近 60 项</small></div>
 ${preview.note ? '<p class="note">' + h(preview.note) + '</p>' : ''}
 ${list || empty('chat', preview.loading ? '读取中…' : '暂无内容')}<button class="more" data-act="full">打开完整会话 ${ico('external')}</button>`,
  );
  if (follow) pane.scrollTop = pane.scrollHeight;
}
// Desktop overrides belong to this browser and one thread. Leaving them blank
// preserves the session's native settings, including changes made in Desktop.
const desktopChoices = new Map();
let desktopCatalog,
  catalogRequest,
  catalogError = '';
const managedDesktop = (e) => e?.engine === 'codex-desktop' && !!e.managed;
function loadDesktopCatalog() {
  if (catalogRequest) return catalogRequest;
  catalogError = '';
  catalogRequest = api('/codex-desktop/models')
    .then(({ models }) => {
      if (!models?.length) throw Error('Desktop 暂未提供可用模型');
      desktopCatalog = models;
    })
    .catch((error) => {
      catalogError = error.message;
    })
    .finally(() => {
      catalogRequest = undefined;
      if (managedDesktop(current())) {
        renderComposer(current());
        panel();
      }
    });
  return catalogRequest;
}
function desktopChoice(e) {
  if (!desktopChoices.has(e.key)) {
    const saved = e.nativeId ? get('desktop.' + e.nativeId, {}) : {};
    desktopChoices.set(e.key, {
      model: typeof saved.model === 'string' ? saved.model : '',
      effort: typeof saved.effort === 'string' ? saved.effort : '',
    });
  }
  return desktopChoices.get(e.key);
}
function saveDesktopChoice(e, choice) {
  desktopChoices.set(e.key, choice);
  if (e.nativeId) save('desktop.' + e.nativeId, choice);
}
function desktopSelection(e) {
  const choice = desktopChoice(e);
  const model = choice.model || e.sendModel || e.model;
  const spec = desktopCatalog?.find((m) => m.id === model);
  const efforts = spec?.supportedReasoningEfforts ?? [];
  const base = e.sendEffort || e.effort;
  const defaultEffort = base && (!efforts.length || efforts.includes(base)) ? base : '';
  return { choice, model, spec, efforts, defaultEffort, effort: choice.effort || defaultEffort };
}
function desktopPicker(e, field, label) {
  const { choice, model, efforts, defaultEffort, effort } = desktopSelection(e);
  const isModel = field === 'model';
  const value = choice[field];
  const options = isModel ? (desktopCatalog?.map((m) => m.id) ?? []) : efforts;
  const inherited = isModel ? e.sendModel || e.model : defaultEffort;
  const caption = (isModel ? model : effort) || (isModel ? 'Desktop 默认' : '自动');
  const unavailable = value && desktopCatalog && !options.includes(value);
  const hint = unavailable ? '选项已不可用，请重新选择' : '从下一条面板消息生效';
  const disabled = !desktopCatalog || st.sending.has(e.key) || (!options.length && !value);
  return `<label class="desktop-picker ${isModel ? 'model' : 'effort'}${value ? ' chosen' : ''}" title="${h(label + ' · ' + caption + ' · ' + hint)}">
    <b class="ellipsis">${h(caption)}</b>${ico('down', 13)}
    <select aria-label="${h(label)}" data-desktop-setting="${field}" ${keyAttr(e)} ${disabled ? 'disabled' : ''}>
      <option value="">跟随会话${inherited ? '（' + h(inherited) + '）' : ''}</option>
      ${unavailable ? '<option selected disabled>' + h(value) + '（不可用）</option>' : ''}
      ${options.map((id) => `<option value="${h(id)}"${id === value ? ' selected' : ''}>${h(id)}</option>`).join('')}
    </select></label>`;
}
function desktopInfo(e) {
  if (!managedDesktop(e)) return kv('模型', e.model) + (e.effort ? kv('推理强度', e.effort) : '');
  const { model, effort } = desktopSelection(e);
  const differs = model !== e.model || effort !== e.effort;
  return `<div class="kv"><span>模型</span>${desktopPicker(e, 'model', '会话模型')}</div>
    <div class="kv"><span>推理强度</span>${desktopPicker(e, 'effort', '会话推理强度')}</div>
    ${differs && e.model ? `<div class="desktop-current">当前线程 · ${h([e.model, e.effort].filter(Boolean).join(' / '))}</div>` : ''}`;
}
function changeDesktopChoice(el) {
  const e = current();
  if (!managedDesktop(e) || e.key !== el.dataset.key || !desktopCatalog) return;
  const choice = { ...desktopChoice(e), [el.dataset.desktopSetting]: el.value };
  const target = desktopCatalog.find((m) => m.id === (choice.model || e.sendModel || e.model));
  if (!target?.supportedReasoningEfforts?.includes(choice.effort)) choice.effort = '';
  saveDesktopChoice(e, choice);
  renderComposer(e);
  panel();
  toast(choice.model || choice.effort ? '已选择，从下一条面板消息生效' : '已恢复跟随会话');
}
function desktopSendOptions(e) {
  const { choice, spec, efforts, defaultEffort } = desktopSelection(e);
  if (!choice.model && !choice.effort) return {};
  if (!spec || (choice.effort && !efforts.includes(choice.effort))) throw Error('模型或推理强度不可用，请重新选择');
  return {
    ...(choice.model && { model: choice.model }),
    effort: choice.effort || (choice.model && defaultEffort) || 'auto',
  };
}
function panel() {
  const child = preview && st.index.get(preview.key);
  $('#right').classList.toggle('peek', !!child);
  if (child) return previewPanel(child);
  const sel = current();
  const e = sel ? { ...sel, ...st.metrics } : null;
  let body = '';
  if (!e) {
    const agents = st.data.entries.filter((m) => m.parent);
    body =
      usageChart() +
      `<div class="r-section"><h2>运行概况${ico('pulse')}</h2>
   ${kv('运行中的主会话', number(st.list.filter((e) => e.state === 'active').length))}
   ${kv('Claw 已接管', number(st.data.entries.filter((e) => e.managed).length))}
   ${kv('子会话记录', number(agents.length))}
   ${st.data.relay ? kv('Desktop 连接', st.data.relay.connected ? '已连接' : st.data.relay.configured ? '未连接' : '未初始化') : ''}
   </div>`;
  } else {
    const first = ancestor(e);
    const cnt = family(first).length - 1;
    body = `<div class="r-section"><h2>会话信息${btn('copy-id', 'copy', '复制会话 ID')}</h2>
   <div class="agent-line">${brand(e.engine, true)}<div><strong>${h(engineName(e.engine))}</strong><small>${sourceNames[e.source]}</small></div></div>
   ${desktopInfo(e)}${kv('项目', project(e), e.cwd)}
   ${e.cwd ? `<button data-act="copy-path" class="path">${h(e.cwd)}${ico('copy', 14)}</button>` : ''}
   ${kv('更新时间', time(e.updated))}${e.created ? kv('创建时间', time(e.created)) : ''}
   ${e.started && e.state === 'active' ? kv('当前耗时', duration(Date.now() - e.started)) : ''}
   ${e.managed ? kv('会话名', e.managed) : ''}
   ${e.turns !== undefined ? kv('对话轮次', number(e.turns)) : ''}
   ${e.calls !== undefined ? kv('工具调用', number(e.calls)) : ''}
   ${e.errors ? kv('工具错误', number(e.errors)) : ''}</div>
   <div class="r-section"><h2>用量${e.estimated ? '<small>估算</small>' : ico('chart')}</h2>
   <div class="total"><strong title="${number(e.tokens)}">${short(e.tokens)}</strong> Tokens</div>
   ${e.input != null ? kv('输入', number(e.input)) : ''}${e.cached != null ? kv('缓存命中', number(e.cached)) : ''}${e.output != null ? kv('输出', number(e.output)) : ''}
   ${e.cost != null ? kv('费用', money(e.cost)) : ''}
   ${e.context != null ? kv('上下文占用', Math.round(e.context) + '%') + meter(e.context) : ''}
   ${e.tokens == null ? '<p class="note">当前来源未报告完整用量</p>' : ''}</div>
   <div class="r-section"><h2>关联会话 <small>${cnt}</small></h2>${cnt ? renderTree(first, false) : '<span class="note">暂无关联会话</span>'}</div>`;
  }
  if (st.data.features.core)
    body += `<div class="r-section"><button class="line-btn" data-act="quota">${ico('pulse')}查看引擎额度<span class="grow"></span>${ico('chevron')}</button></div>`;
  html('#right', body);
}
function meter(value) {
  return `<div class="meter"><span style="width:${Math.min(100, Math.max(0, value))}%"></span></div>`;
}
function renderTree(root, full) {
  const all = family(root);
  const token = (full ? 'all:' : 'mini:') + root.key;
  const isOpen = st.subtree.has(token);
  const count = all.length,
    limit = full ? 10 : 5;
  const nodes = isOpen ? all : all.slice(0, limit);
  return `<div class="tree ${full ? 'tree-card' : ''}">
 ${nodes
   .map(
     ({
       row,
       depth,
     }) => `<div class="branch ${depth ? 'child' : ''}" style="--depth:${Math.min(depth, full ? 7 : 3)}"><button data-act="open" ${keyAttr(row)} class="${row.key === st.selected ? 'selected-node' : ''}" title="${h(row.name)}">
 ${brand(row.engine)}<span class="node-label"><b>${h(row.name)}</b>${full ? `<small>${h(row.relation || '主会话')} · ${h(engineName(row.engine))} ${row.model ? '· ' + h(row.model) : ''}</small>` : ''}</span>${full ? badge(row.state) : `<i class="state-dot ${row.state}" title="${states[row.state]}"></i>`}
 </button></div>`,
   )
   .join('')}
 ${count > limit ? `<button class="text-btn" data-act="tree-more" data-value="${h(token)}">${isOpen ? '收起' : '展开其余 ' + (count - limit) + ' 条'}${ico(isOpen ? 'chevron' : 'down', 14)}</button>` : ''}</div>`;
}
function markdown(s) {
  // Keep external text inert. No raw HTML, remote images, auto-links or embedded content.
  function inline(s) {
    return h(s)
      .replace(/\x60([^\x60\n]{1,500})\x60/g, '<code>$1</code>')
      .replace(/\*\*([^*\n]{1,500})\*\*/g, '<b>$1</b>')
      .replace(/^#{1,5} (.+)$/gm, '<strong class="md-head">$1</strong>')
      .replace(/^- /gm, '• ');
  }
  return s
    .split(/\x60\x60\x60/)
    .map((block, i) => {
      if (i % 2 === 0) return inline(block);
      const cut = block.indexOf('\n'),
        hasTag = cut >= 0 && cut < 24;
      return `<section class="code-block"><div>${hasTag ? h(block.slice(0, cut)) : '代码'}${btn('copy-code', 'copy', '复制代码')}</div><pre>${h(hasTag ? block.slice(cut + 1) : block)}</pre></section>`;
    })
    .join('');
}
const toolNames = {
  commandExecution: '执行命令',
  fileChange: '编辑文件',
  mcpToolCall: 'MCP 调用',
  webSearch: '搜索网页',
  collabAgentToolCall: '调用智能体',
  imageView: '查看图片',
  imageGeneration: '生成图片',
  dynamicToolCall: '工具调用',
  shell_command: '执行命令',
  exec_command: '执行命令',
  Bash: '终端命令',
  Read: '读取文件',
  Edit: '编辑文件',
  Write: '写入文件',
  Grep: '搜索内容',
  Glob: '查找文件',
  Agent: '调用子智能体',
  apply_patch: '应用补丁',
};
function workLine(item, key) {
  const error = item.kind === 'error' || /error|fail|declined/i.test(item.status || '');
  const busy = /inProgress|active|running/i.test(item.status || '');
  const label = toolNames[item.label] || item.label || (item.kind === 'result' ? '返回结果' : error ? '错误' : '工具');
  const raw = item.text || '';
  return `<details class="workline" data-expand="${key}" ${st.expanded.has(key) ? 'open' : ''}>
 <summary>${ico(error ? 'alert' : 'terminal', 15)}<b class="${error ? 'error-text' : ''}">${h(label)}</b>
 <span>${h(raw.trim().slice(0, 120))}</span><small>${busy ? '运行中' : item.duration != null ? duration(item.duration) : clock(item.at)}</small>${ico('chevron', 14)}</summary>
 <div class="tool-body"><div class="flex">${h(item.label || label)}<span class="grow"></span>${h(clock(item.at))}${btn('copy-code', 'copy', '复制内容')}</div><pre>${h(raw || '未返回文本')}</pre></div></details>`;
}
function timeline(e) {
  const all = [...st.previous, ...st.items];
  let body =
    (st.next
      ? `<button class="more" data-act="older" ${st.more ? 'disabled' : ''}>${st.more ? '正在读取…' : '加载更早的记录'}</button>`
      : '') + (st.notice ? `<p class="hint">${h(st.notice)}</p>` : '');
  let stream = st.tab === 'activity' ? all.filter((x) => ['tool', 'result', 'error', 'earlier'].includes(x.kind)) : all;
  if (!stream.length)
    return (
      body +
      empty(
        st.loading ? 'refresh' : 'chat',
        st.loading ? '正在读取会话…' : st.tab === 'activity' ? '本页没有工具活动' : '暂无对话内容',
      )
    );
  let steps = [],
    slot = 0;
  const tools = st.tab === 'activity';
  const flush = () => {
    if (!steps.length) return;
    const key = 'group' + slot++,
      opened = st.expanded.has(key);
    const lines = steps.map((x) => workLine(x, 'step' + slot++)).join('');
    body += tools
      ? lines
      : `<details class="worklog" data-expand="${key}" ${opened ? 'open' : ''}><summary>${ico('chevron', 14)}已记录 ${steps.length} 项活动<span class="grow"></span><small>${clock(steps.at(-1).at)}</small></summary><div>${lines}</div></details>`;
    steps = [];
  };
  let last = '';
  for (const item of stream) {
    if (item.kind === 'earlier') {
      flush();
      body += '<button class="more" data-act="turn-page" data-value="' + h(item.id) + '">加载本轮更早的步骤</button>';
      continue;
    }
    if (item.kind === 'tool' || item.kind === 'result' || tools) {
      steps.push(item);
      last = '';
      continue;
    }
    flush();
    if (item.kind === 'error' || item.kind === 'notice') {
      body += `<p class="hint ${item.kind}">${h(item.text)}</p>`;
      continue;
    }
    const user = item.kind === 'user';
    body += `<article class="message ${user ? 'user' : 'assistant'}">
  ${!user && last !== 'assistant' ? `<div class="byline">${brand(e.engine)}<b>${h(engineName(e.engine))}</b><small>${clock(item.at)}</small></div>` : ''}
  <div class="msg-body">${user ? h(item.text) : markdown(item.text)}</div>
  <div class="msg-actions">${user ? h(clock(item.at)) : ''}${btn('copy-msg', 'copy', '复制消息')}</div></article>`;
    last = item.kind;
  }
  flush();
  if (e.state === 'active' && !tools)
    body += `<div class="thinking"><i class="live"></i>${h(e.current || '智能体正在工作')}<span>•••</span></div>`;
  return body;
}
function renderComposer(e) {
  const canManage =
    !!e.nativeId &&
    ['claude', 'agy', 'codex-desktop'].includes(e.engine) &&
    e.source !== 'ledger' &&
    !e.nativeId.includes('/') &&
    e.relation !== '子智能体' &&
    st.data.features.core;
  const node = $('#composer');
  const pending = st.sending.has(e.key);
  const type = e.managed ? 'send' : canManage ? 'import' : 'read';
  const desktop = managedDesktop(e);
  if (desktop && !desktopCatalog && !catalogError) void loadDesktopCatalog();
  const sig = JSON.stringify([
    e.key,
    type,
    pending,
    e.state,
    e.engine,
    !!e.cwd,
    e.model,
    e.effort,
    e.sendModel,
    e.sendEffort,
    desktop && [desktopChoice(e), desktopCatalog?.map((m) => m.id), desktopSelection(e).efforts, catalogError],
  ]);
  if (node.dataset.sig === sig && node.childElementCount) return;
  const focused = document.activeElement?.id === 'draft',
    pos = $('#draft')?.selectionStart;
  node.dataset.sig = sig;
  if (type === 'read') {
    node.innerHTML = '<div class="read-only">此记录仅供查看</div>';
    return;
  }
  if (type === 'import') {
    const desktop = e.engine === 'codex-desktop';
    node.innerHTML = `<div class="takeover"><div><b>${desktop ? 'Codex Desktop 原生会话' : '外部会话'}</b><small>${desktop ? '接管后可从这里发送消息' : '恢复到 Claw 后可继续对话，建议先结束原端的当前任务'}</small></div><button class="primary" data-act="import">${ico('open')}${desktop ? '导入会话' : '恢复会话'}</button></div>`;
    return;
  }
  const settings = desktop
    ? desktopPicker(e, 'model', '选择模型') +
      desktopPicker(e, 'effort', '选择推理强度') +
      (catalogError
        ? `<button class="text-btn" data-act="reload-models" title="${h(catalogError)}">重试加载模型</button>`
        : '')
    : `<span class="ellipsis">${h(e.model || engineName(e.engine))}</span>`;
  node.innerHTML = `<div class="compose-box"><textarea id="draft" rows="2" aria-label="消息" placeholder="向 ${h(engineName(e.engine))} 发送消息…" maxlength="120000">${h(st.drafts.get(e.key))}</textarea>
 <div class="flex">${brand(e.engine)}${settings}<div class="grow"></div>
 ${e.state === 'active' && e.engine !== 'codex-desktop' ? '<button class="line-btn" data-act="interrupt">' + ico('stop', 14) + '中断</button>' : ''}
 <small>${pending ? '等待回复' : 'Ctrl + Enter'}</small>${btn('send', 'send', '发送消息', 'primary send', pending ? 'disabled' : '')}</div></div>`;
  if (focused) {
    $('#draft').focus();
    $('#draft').setSelectionRange(pos, pos);
  }
}
function updateFeed(body) {
  if (body === st.pageSig) return;
  const feed = $('#feed');
  const old = feed.scrollTop;
  st.pageSig = body;
  feed.innerHTML = body;
  if (st.selected && st.follow && st.tab !== 'family') feed.scrollTop = feed.scrollHeight;
  else feed.scrollTop = old;
}
function displayDetail(e) {
  html(
    '#tabs',
    renderTabs(
      [
        ['chat', '对话'],
        ['activity', '活动日志'],
        ['family', '调用关系', family(ancestor(e)).length - 1],
      ],
      st.tab,
    ),
  );
  $('#feed').className = st.tab === 'family' ? 'graph-page' : st.tab;
  updateFeed(st.tab === 'family' ? renderTree(ancestor(e), true) : timeline(e));
  renderComposer(e);
}
function render() {
  if (st.selected && !current()) {
    st.selected = '';
    toast('会话已移出当前列表');
  }
  renderSide();
  toolbar();
  panel();
  if (current()) displayDetail(current());
  else displayList();
}

let snapshotSeq = 0;
async function refresh(force = false) {
  if (st.loadingIndex && !force) return;
  const seq = ++snapshotSeq;
  st.loadingIndex = true;
  if (force) {
    if (managedDesktop(current())) void loadDesktopCatalog();
    firstPages.clear();
    $('#app').classList.add('refreshing');
  }
  try {
    let data = await api('/monitor/overview' + (force ? '?refresh=1' : ''));
    if (seq !== snapshotSeq) return;
    if (data.refreshing) {
      const live = api('/monitor/overview?wait=1');
      if (!st.hydrated) applyOverview(data);
      data = await live;
    }
    if (seq !== snapshotSeq) return;
    const roots = refreshProjectRoots(data, force);
    applyOverview(data);
    const child = preview && st.index.get(preview.key);
    if (child && (force || visibleStatus(child) || child.updated !== preview.updated)) peek(child.key);
    if (
      current() &&
      !st.loading &&
      !st.more &&
      st.tab !== 'family' &&
      (force || visibleStatus(current()) || st.detailStamp !== current().updated)
    )
      void readEntry();
    if ((await roots) && seq === snapshotSeq) renderSide();
  } catch (err) {
    if (seq === snapshotSeq) setOffline(err);
  } finally {
    if (seq === snapshotSeq) {
      st.loadingIndex = false;
      $('#app').classList.remove('refreshing');
    }
  }
}
function applyOverview(data) {
  st.online = true;
  st.data = data;
  st.index = new Map(data.entries.map((e) => [e.key, e]));
  st.children = new Map();
  for (const e of data.entries) {
    if (!e.parent) continue;
    if (!st.children.has(e.parent)) st.children.set(e.parent, []);
    st.children.get(e.parent).push(e);
  }
  st.list = data.entries.filter((e) => !e.parent && e.engine !== 'run');
  if (st.project)
    st.project = sidebarProjects(st.list).find((p) => projectPath(p.cwd) === projectPath(st.project))?.cwd || '';
  if (st.selected && !current() && st.carryName)
    st.selected = data.entries.find((e) => e.managed === st.carryName)?.key || st.selected;
  if (current()) st.carryName = current().managed;
  $('#banner').hidden = !data.issues.length;
  if (data.issues.length)
    txt(
      '#banner',
      data.issues
        .map((x) => (x === 'relay' ? '桌面连接暂不可用，正在显示本地记录' : engineName(x) + ' 数据暂不可用'))
        .join(' · '),
    );
  if (!st.hydrated) {
    const key = location.hash.slice(1);
    const found = key && st.index.has(decodeURIComponent(key));
    st.hydrated = !key || !!found || !data.refreshing;
    if (found) openEntry(decodeURIComponent(key), false);
  }
  render();
}
async function readEntry(older = false) {
  const e = current();
  if (!e) return;
  const seq = ++st.detailsSeq;
  st.loading = true;
  if (older) {
    st.more = true;
    displayDetail(e);
  }
  const feed = $('#feed');
  try {
    const d = await (older
      ? api('/monitor/detail?' + new URLSearchParams({ id: e.key, cursor: st.next }))
      : firstPage(e));
    if (seq !== st.detailsSeq || e.key !== st.selected) return;
    const top = feed.scrollTop,
      height = feed.scrollHeight;
    if (older) {
      st.previous = [...d.items, ...st.previous];
      st.next = d.next || '';
      st.follow = false;
      st.expanded.clear();
    } else {
      if (!st.previous.length) st.next = d.next || '';
      st.items = d.items.flatMap((item) =>
        item.kind === 'earlier' && loadedSteps.has(item.id) ? loadedSteps.get(item.id) : [item],
      );
      st.metrics = d.metrics || {};
      st.detailStamp = e.updated;
    }
    st.notice = d.warning || '';
    st.loading = false;
    st.more = false;
    displayDetail(e);
    panel();
    if (older) feed.scrollTop = top + feed.scrollHeight - height;
  } catch (err) {
    if (seq === st.detailsSeq) {
      st.notice = err.message;
      st.loading = false;
      st.more = false;
      displayDetail(e);
    }
  }
}
const loadedSteps = new Map();
async function olderSteps(cursor, btn) {
  const key = st.selected,
    seq = st.detailsSeq;
  if (st.more || !key) return;
  btn.disabled = true;
  st.more = true;
  try {
    const d = await api('/monitor/detail?' + new URLSearchParams({ id: key, cursor }));
    if (st.selected !== key || seq !== st.detailsSeq) return;
    if (d.warning) throw Error(d.warning);
    const replace = (items) => items.flatMap((i) => (i.kind === 'earlier' && i.id === cursor ? d.items : [i]));
    const feed = $('#feed'),
      height = feed.scrollHeight,
      top = feed.scrollTop;
    for (const [id, part] of loadedSteps) loadedSteps.set(id, replace(part));
    loadedSteps.set(cursor, d.items);
    st.previous = replace(st.previous);
    st.items = replace(st.items);
    st.follow = false;
    st.expanded.clear();
    displayDetail(current());
    feed.scrollTop = top + feed.scrollHeight - height;
  } finally {
    btn.disabled = false;
    st.more = false;
  }
}
function hidePanels() {
  document.body.classList.remove('side-float', 'detail-float');
  $('#shade').hidden = true;
}
function closeEntry() {
  preview = undefined;
  $('#right').scrollTop = 0;
  loadedSteps.clear();
  st.detailsSeq++;
  st.selected = '';
  st.loading = false;
  st.more = false;
  st.previous = [];
  st.metrics = {};
  st.notice = '';
  st.carryName = '';
  st.pageSig = '';
  st.next = '';
  st.expanded.clear();
  $('#feed').scrollTop = 0;
}
function showHome(update = true) {
  const scroll = st.returnScroll || 0;
  closeEntry();
  hidePanels();
  if (update) history.replaceState({}, '', location.pathname + location.search);
  render();
  $('#feed').scrollTop = scroll;
}
function openEntry(key, update = true) {
  if (!st.index.has(key)) return;
  if (!st.selected) st.returnScroll = $('#feed').scrollTop;
  closeEntry();
  hidePanels();
  st.selected = key;
  st.tab = 'chat';
  st.items = [];
  st.follow = true;
  st.carryName = current()?.managed;
  st.loading = true;
  st.detailStamp = null;
  if (update) history.pushState({}, '', '#' + encodeURIComponent(key));
  render();
  readEntry();
}
function navTo(view, engine = '', proj = '') {
  st.returnScroll = 0;
  st.view = view;
  st.engine = engine;
  st.project = proj;
  st.filter = 'all';
  st.q = '';
  $('#search').value = '';
  st.limit = 55;
  showHome();
}
function dialog(label, body) {
  const host = $('#modal');
  host.innerHTML = `<div class="modal-head"><h2>${h(label)}</h2>${btn('close', 'close', '关闭')}</div><div class="modal-body">${body}</div>`;
  if (!host.open) host.showModal();
}
function confirmBox(label, body, action, fn) {
  dialog(
    label,
    `<p>${h(body)}</p><div class="footer-actions"><button class="line-btn" data-act="close">取消</button><button id="agree" class="primary">${h(action)}</button></div>`,
  );
  $('#agree').onclick = async (ev) => {
    ev.currentTarget.disabled = true;
    try {
      await fn();
      $('#modal').close();
    } catch (err) {
      toast(err.message);
      if ($('#agree')) $('#agree').disabled = false;
    }
  };
}
function explain() {
  dialog(
    'Claw 监控中心',
    `<p>侧栏统计主会话，子会话归到父会话下。只有明确记录了父子关系的会话才会连线。</p><p>本地记录来自当前设备。历史状态表示没有可确认的实时信号。查看会话不会发送消息，导入或恢复后才可从 Claw 继续交互。</p><p>Ctrl K 搜索 · Esc 返回 · Ctrl Enter 发送</p><p>界面与交互改编自 T3 Code。<a href="/dashboard/T3-LICENSE.txt" target="_blank" rel="noopener">MIT 许可声明</a></p>`,
  );
}
async function quota() {
  const host = $('#modal');
  dialog('引擎额度', '<p>正在读取各引擎的额度窗口…</p>');
  const body = $('.modal-body');
  try {
    const resp = await api('/tool/engine_quota', {}, 60000);
    if (!host.open || body !== $('.modal-body')) return;
    const quotas = resp.result?.quotas || [];
    body.innerHTML = st.data.engines
      .map((engine) => {
        const entry = quotas.find((q) => q.engine === engine);
        return `<section class="quota"><h2>${brand(engine)}${h(engineName(engine))}<span class="grow"></span><small>${h(entry?.plan)}</small></h2>
   ${
     entry?.windows?.length
       ? entry.windows
           .map((w) => {
             const available = w.remainingPercent ?? (w.usedPercent != null ? 100 - w.usedPercent : null);
             return `${kv(w.name, available == null ? '未报告' : '剩余 ' + Number(available.toFixed(1)) + '%')}${available != null ? meter(available) : ''}
    ${w.resetsAt ? `<p class="note">${time(Date.parse(w.resetsAt))} 重置</p>` : ''}`;
           })
           .join('')
       : '<p class="note">当前没有可用的额度读数</p>'
   }</section>`;
      })
      .join('');
  } catch (err) {
    body.textContent = err.message;
  }
}
async function start(data) {
  const r = await api('/session/start', data, 75000);
  $('#modal').close();
  await refresh(true);
  const e = st.data.entries.find((row) => row.managed === r.name);
  if (e) openEntry(e.key);
  else toast('会话已创建，请刷新列表。');
}
async function createSession() {
  const names = st.data.engines.filter((x) => !['a2a', 'acp', 'custom'].includes(x));
  const initial = names.includes('codex-desktop') ? 'codex-desktop' : names[0];
  dialog(
    '新建会话',
    `<form id="create"><label>智能体<select name="engine">${names.map((e) => `<option value="${h(e)}" ${initial === e ? 'selected' : ''}>${h(engineName(e))}</option>`).join('')}</select></label>
 <label>会话名称<input name="name" maxlength="90" placeholder="留空自动命名"></label>
 <label id="project-new">桌面项目<select name="desktop"><option>读取项目中…</option></select></label>
 <label id="path-new">工作目录<input name="cwd" placeholder="本机绝对路径" list="known-dirs" value="${h(st.project && st.project !== '-' ? st.project : '')}"><datalist id="known-dirs">${[...new Set(st.list.map((e) => e.cwd).filter(Boolean))].map((p) => `<option value="${h(p)}">`).join('')}</datalist></label>
 <label>模型<input name="model" placeholder="留空使用引擎默认模型"></label>
 <p class="note" id="form-note"></p>
 <div class="footer-actions"><button type="button" class="line-btn" data-act="close">取消</button><button type="submit" class="primary">创建会话</button></div></form>`,
  );
  const f = $('#create');
  const fields = f.elements;
  let projects = [],
    waiting = names.includes('codex-desktop');
  const update = () => {
    const native = fields.engine.value === 'codex-desktop';
    $('#project-new').hidden = !native;
    $('#path-new').hidden = native;
    fields.cwd.required = !native;
    f.querySelector('[type="submit"]').disabled = native && waiting;
    txt(
      '#form-note',
      native
        ? '创建原生 Codex Desktop 对话。选择不关联项目会使用独立会话。'
        : '启动所选引擎的会话，创建后可发送第一条消息。',
    );
  };
  fields.engine.onchange = update;
  update();
  f.onsubmit = async (event) => {
    event.preventDefault();
    const values = Object.fromEntries(new FormData(f));
    const data = { engine: values.engine };
    if (values.name.trim()) data.name = values.name.trim();
    if (values.model.trim()) data.model = values.model.trim();
    if (values.engine === 'codex-desktop') {
      const p = projects[Number(values.desktop)];
      if (!p && values.desktop !== '-1') return;
      if (p) {
        data.cwd = p.cwd || p.path || p.rootPath;
        data.desktopProjectId = p.id ?? p.projectId;
      } else data.desktopProjectless = true;
      if (data.name) data.desktopThreadTitle = data.name;
    } else data.cwd = values.cwd.trim();
    f.querySelector('[type="submit"]').disabled = true;
    try {
      await start(data);
    } catch (err) {
      update();
      txt('#form-note', err.message);
    }
  };
  if (waiting)
    try {
      const r = await api('/codex-desktop/projects');
      if (f !== $('#create')) return;
      projects = (r.projects || []).filter((p) => p.cwd || p.path || p.rootPath);
      fields.desktop.innerHTML =
        projects
          .map(
            (p, i) =>
              `<option value="${i}" ${st.project === (p.cwd || p.path) ? 'selected' : ''}>${h(p.label || p.name || p.displayName || p.title || p.cwd || p.path || p.rootPath)}</option>`,
          )
          .join('') + '<option value="-1">不关联项目</option>';
      waiting = false;
      update();
    } catch (err) {
      if (f === $('#create')) {
        fields.desktop.innerHTML = '<option>无法读取桌面项目</option>';
        txt('#form-note', err.message);
      }
    }
}
function importEntry(e) {
  if (e.engine === 'codex-desktop') {
    confirmBox(
      '导入原生会话',
      '将此对话关联到 Claw。原生对话保留在 Codex Desktop 中，不会重发已有消息。',
      '导入',
      async () => {
        const r = await api('/codex-desktop/import', { threadId: e.nativeId }, 60000);
        await refresh(true);
        const row = st.data.entries.find((x) => x.managed === r.name);
        if (row) openEntry(row.key);
        toast('已导入原生会话');
      },
    );
  } else {
    if (visibleStatus(e)) {
      toast('请先等待原会话完成当前任务');
      return;
    }
    confirmBox('恢复外部会话', 'Claw 会用原会话 ID 启动受管会话，请先确认原客户端已停止写入。', '恢复', () =>
      start({
        engine: e.engine,
        resumeSessionId: e.nativeId,
        ...(e.saved ? { name: e.saved } : {}),
        ...(e.cwd ? { cwd: e.cwd } : {}),
      }),
    );
  }
}
async function send() {
  const e = current(),
    el = $('#draft');
  if (!e?.managed || !el || st.sending.has(e.key)) return;
  const message = el.value.trim();
  if (!message) {
    el.focus();
    return;
  }
  const native = managedDesktop(e);
  let settings;
  if (native) {
    try {
      const choice = desktopChoice(e);
      if ((choice.model || choice.effort) && !desktopCatalog && catalogRequest) await catalogRequest;
      if (current()?.key !== e.key || st.sending.has(e.key) || $('#draft')?.value.trim() !== message) return;
      settings = desktopSendOptions(e);
    } catch (err) {
      toast(err.message);
      return;
    }
  }
  st.sending.add(e.key);
  st.drafts.delete(e.key);
  st.follow = true;
  renderComposer(e);
  try {
    const data = await api(
      native ? '/codex-desktop/submit' : '/session/send',
      { name: e.managed, message, ...(native ? { requestId: crypto.randomUUID(), ...settings } : {}) },
      native ? 90000 : 3600000,
    );
    if (data.error) throw Error(data.error);
    if (native && !e.nativeId && data.threadId) {
      saveDesktopChoice({ key: 'codex-desktop:' + data.threadId, nativeId: data.threadId }, desktopChoice(e));
      desktopChoices.delete(e.key);
    }
    toast(native ? '已提交给 Codex Desktop' : '已收到回复');
  } catch (err) {
    if (!st.drafts.has(e.key)) st.drafts.set(e.key, message);
    toast(err.message + ' · 请检查会话状态后再决定是否重发。', 7000);
  } finally {
    st.sending.delete(e.key);
    await refresh(true);
    if (current()?.key === e.key) renderComposer(current());
  }
}
async function copy(text) {
  if (!text) return;
  await navigator.clipboard.writeText(text);
  toast('已复制', 1600);
}
function togglePanel(side) {
  const float = innerWidth <= (side ? 820 : 1140);
  if (float) {
    const k = side ? 'side-float' : 'detail-float',
      open = !document.body.classList.contains(k);
    hidePanels();
    document.body.classList.toggle(k, open);
    $('#shade').hidden = !open;
  } else {
    const k = side ? 'side-hidden' : 'detail-hidden';
    document.body.classList.toggle(k);
    save(k, document.body.classList.contains(k));
  }
}
async function act(el) {
  const v = el.dataset.value,
    k = el.dataset.key,
    e = current();
  switch (el.dataset.act) {
    case 'reload-models':
      return loadDesktopCatalog();
    case 'view':
      return navTo(v);
    case 'project':
      return navTo('all', '', st.project === v ? '' : v);
    case 'engine':
      return navTo('all', st.engine === v ? '' : v);
    case 'open':
      if (e && el.closest('.tree') && e.key !== k && st.index.get(k)?.parent) return peek(k);
      return openEntry(k);
    case 'full':
      if (preview) return openEntry(preview.key);
      break;
    case 'dismiss':
      preview = undefined;
      hidePanels();
      panel();
      $('#right').scrollTop = 0;
      break;
    case 'back':
      return showHome();
    case 'tab':
      if (e) {
        st.tab = v;
        st.follow = v === 'chat';
        st.pageSig = '';
        displayDetail(e);
        if (v !== 'chat') $('#feed').scrollTop = 0;
      } else {
        st.filter = v;
        st.limit = 55;
        displayList();
        $('#feed').scrollTop = 0;
      }
      break;
    case 'pin':
      if (st.pins.has(k)) st.pins.delete(k);
      else st.pins.add(k);
      save('pins', [...st.pins]);
      render();
      break;
    case 'theme':
      return setTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
    case 'sidebar':
      return togglePanel(true);
    case 'details':
      return togglePanel(false);
    case 'info':
      return explain();
    case 'close':
      return $('#modal').close();
    case 'refresh':
      return refresh(true);
    case 'more':
      st.limit += 55;
      return displayList();
    case 'turn-page':
      return olderSteps(v, el);
    case 'older':
      return readEntry(true);
    case 'quota':
      return quota();
    case 'new':
      return createSession();
    case 'tree-more':
      if (st.subtree.has(v)) st.subtree.delete(v);
      else st.subtree.add(v);
      render();
      break;
    case 'copy-code':
      return copy(el.closest('.tool-body,.code-block').querySelector('pre').textContent);
    case 'copy-msg':
      return copy(el.closest('article').querySelector('.msg-body').innerText);
    case 'copy-path':
      return copy(e.cwd);
    case 'copy-id':
      return copy(e.nativeId || e.managed || e.key);
    case 'native':
      await api('/codex-desktop/open', { target: e.nativeId });
      toast('已请求在 Codex Desktop 打开');
      break;
    case 'import':
      return importEntry(e);
    case 'send':
      return send();
    case 'interrupt':
      return confirmBox('中断任务', '结束当前会话正在执行的任务，保留会话记录。', '中断', async () => {
        const r = await api('/session/interrupt', { name: e.managed });
        toast(r.interrupted ? '已中断' : '当前任务无法中断');
        await refresh(true);
      });
  }
}
document.addEventListener('click', (ev) => {
  const el = ev.target.closest('[data-act]');
  if (el?.dataset.act === 'open' && (ev.ctrlKey || ev.metaKey)) {
    window.open(location.pathname + '#' + encodeURIComponent(el.dataset.key), '_blank', 'noopener');
    return;
  }
  if (el) act(el).catch((err) => toast(err.message));
});
document.addEventListener('input', (ev) => {
  if (ev.target.id === 'draft') {
    st.drafts.set(st.selected, ev.target.value);
    return;
  }
  if (ev.target.id !== 'search') return;
  st.view = 'all';
  st.q = ev.target.value.trim();
  st.filter = 'all';
  st.engine = '';
  st.project = '';
  st.limit = 55;
  if (st.selected) {
    closeEntry();
    history.replaceState({}, '', location.pathname + location.search);
  }
  render();
  $('#feed').scrollTop = 0;
});
document.addEventListener('change', (ev) => {
  if (ev.target.dataset.desktopSetting) return changeDesktopChoice(ev.target);
  if (ev.target.id === 'sort') {
    st.sort = ev.target.value;
    displayList();
    $('#feed').scrollTop = 0;
  }
});
$('#feed').addEventListener(
  'toggle',
  (ev) => {
    const key = ev.target.dataset.expand;
    if (!key) return;
    if (ev.target.open) st.expanded.add(key);
    else st.expanded.delete(key);
  },
  true,
);
$('#feed').addEventListener('scroll', (ev) => {
  const f = ev.target;
  st.follow = f.scrollHeight - f.scrollTop - f.clientHeight < 75;
});
$('#shade').onclick = hidePanels;
document.addEventListener('keydown', (ev) => {
  if ($('#modal').open) return;
  if (ev.key === 'Escape') {
    if (!$('#shade').hidden) hidePanels();
    else if (st.selected) showHome();
    else navTo('all');
    return;
  }
  if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'k') {
    ev.preventDefault();
    if (innerWidth <= 820 && !document.body.classList.contains('side-float')) togglePanel(true);
    else document.body.classList.remove('side-hidden');
    $('#search').focus();
    $('#search').select();
  }
  if (ev.key === 'Enter' && ev.target.id === 'search') {
    hidePanels();
    $('#feed').focus();
  }
  if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey) && ev.target.id === 'draft') {
    ev.preventDefault();
    send();
  }
});
window.onpopstate = () => {
  const k = decodeURIComponent(location.hash.slice(1));
  if (st.index.has(k)) openEntry(k, false);
  else showHome(false);
};
// T3 Code threadSidebarWidth.ts. Respect the user's font size, brand width
// and main content minimum when restoring a saved sidebar width.
const divider = $('#divider');
function setWidth(w) {
  const font = parseFloat(getComputedStyle(document.documentElement).fontSize);
  const minimum = Math.max(208, 13 * font, Math.ceil($('.brand strong').scrollWidth) + 157);
  const maximum = Math.max(minimum, Math.min(440, Math.floor(innerWidth) - 640));
  const width = Math.min(maximum, Math.max(minimum, w));
  document.documentElement.style.setProperty('--nav', width + 'px');
  divider.setAttribute('aria-valuenow', width);
  divider.setAttribute('aria-valuemin', minimum);
  divider.setAttribute('aria-valuemax', maximum);
  return width;
}
divider.onpointerdown = (ev) => {
  divider.setPointerCapture(ev.pointerId);
  document.body.classList.add('resizing');
};
divider.onpointermove = (ev) => {
  if (divider.hasPointerCapture(ev.pointerId)) setWidth(ev.clientX);
};
divider.onlostpointercapture = () => {
  document.body.classList.remove('resizing');
  save('width', Number(divider.getAttribute('aria-valuenow')));
};
divider.ondblclick = () => save('width', setWidth(244));
divider.onkeydown = (ev) => {
  if (['ArrowLeft', 'ArrowRight'].includes(ev.key))
    save('width', setWidth(Number(divider.getAttribute('aria-valuenow')) + (ev.key === 'ArrowLeft' ? -12 : 12)));
};
window.onresize = () => {
  hidePanels();
  setWidth(get('width', 244));
};
iconButtons();
setTheme(get('theme', 'light'));
setWidth(get('width', 244));
for (const name of ['side-hidden', 'detail-hidden']) if (get(name, false)) document.body.classList.add(name);
$('#bar').innerHTML = `${btn('sidebar', 'panel', '展开导航栏', 'show-nav')}<h1>全部会话</h1>`;
function schedule() {
  clearTimeout(st.timer);
  if (document.hidden) return;
  const ms = st.selected && visibleStatus(current() || {}) ? 5500 : 15000;
  st.timer = setTimeout(async () => {
    await refresh();
    schedule();
  }, ms);
}
let source;
function stream() {
  source?.close();
  if (!st.data.features.core || document.hidden) return;
  source = new EventSource('/sessions/events');
  source.addEventListener('session-event', () => {
    if (st.sseTimer) return;
    st.sseTimer = setTimeout(() => {
      st.sseTimer = null;
      if (!document.hidden) refresh();
    }, 1300);
  });
  source.onopen = () => {
    st.live = true;
    health();
  };
  source.onerror = () => {
    st.live = false;
    health();
  };
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    clearTimeout(st.timer);
    source?.close();
  } else
    refresh().finally(() => {
      schedule();
      stream();
    });
});
refresh().finally(() => {
  schedule();
  stream();
});
