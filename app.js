
const storageKey = 'hsk_mn_v1';
const data = window.APP_DATA;

// ─── Supabase (cloud sync) ──────────────────────────────────────────────────
// Cloud sync is off for the Mongolian HSK version (separate Supabase project needed).
const SB_URL = '';
const SB_KEY = '';
const sbClient = (SB_URL && window.supabase && window.supabase.createClient)
  ? window.supabase.createClient(SB_URL, SB_KEY)
  : null;
let cloudUser = null;        // current logged-in user (or null)
let cloudPushTimer = null;   // debounce timer for pushes

// ─── State ────────────────────────────────────────────────────────────────────
const appState = {
  level: null,           // 'H1' | 'H2' | 'H3' | 'grp_…'
  currentUnit: 1,
  currentScreen: 'levelScreen',
  screenHistory: ['levelScreen'],
  settings: {
    showPinyinFront: false,
    reverseDirection: false,
    zhAudio: true,
    viAudio: false,        // Mongolian audio (only plays if the device has a mn voice)
    haptic: true,
    showRoman: false,      // show Latin letters under Mongolian Cyrillic
    trad: false,           // show Chinese in traditional characters (data is simplified)
  },
  hearts: {},
  practiced: {},
  streak: { count: 0, lastDate: '', best: 0 },
  daily: {},             // 'YYYY-MM-DD' -> { seconds, diamonds, newWords, reviewedWords, units, level }
  groups: [],            // custom word groups: [{ id:'grp_...', name, wordIds:[] }]
  placement: { done: false },  // placement-test result: { done, self, goal, months, recommended, dailyTarget }
  reviews: {},           // spaced-repetition per unit: 'level:unit' -> { firstDate, reviews:[dates], lastDate }
  levelEst: { idx: null, baseIdx: null, up: 0, down: 0 }, // estimated level: placement baseline + dynamic nudge
  today: initToday(),
  quotes: data.quotes,
  flash: {
    view: 'grid',
    gridWords: [],
    singleWords: [],
    singleIndex: 0,
    singleFlipped: false,
    singleDone: false,
    dragStartX: 0,
    currentTranslate: 0,
    lastSpokenKey: '',
    markedDone: false,
  },
  quiz: {
    duration: 120, remaining: 120, timer: null, queue: [], current: null, asked: 0, score: 0,
    wrongItems: [], onlyWrong: false, active: false, difficulty: 'normal',
    isReview: false, reviewWordCount: 0
  },
  match: {
    duration: 40, remaining: 40, timer: null, board: [], selected: null, matched: 0,
    active: false, roundHistory: [], pairCount: 9
  },
  study: { startedAt: Date.now(), lastTick: Date.now() },
};

const zhuyinRe = /[\u3105-\u3129\u02CA\u02C7\u02CB\u02D9\u02EA\u02EB]/g;
function normaliseZh(s) {
  return String(s || '').replace(/（[^）]*）/g, '').replace(/\([^)]*\)/g, '')
    .replace(zhuyinRe, '').replace(/\s+/g, '').trim();
}
function normaliseText(s) { return String(s || '').replace(/\s+/g, ' ').trim(); }
function regClass(r) { return {'口語':'spoken','書面':'written','文言':'classical','成語':'idiom','敬語':'honorific','俚語':'slang','方言':'dialect'}[r] || 'other'; }

// ─── HSK levels (data.levels from HSK1-3單字手冊) ─────────────────────────────
const STAGE_INFO = {
  H1: { label: 'HSK 1 入門', short: 'HSK1', color: '#7fb284', mn: 'HSK 1 · Анхан шат' },
  H2: { label: 'HSK 2 基礎', short: 'HSK2', color: '#f7a855', mn: 'HSK 2 · Суурь шат' },
  H3: { label: 'HSK 3 進階', short: 'HSK3', color: '#c56a4f', mn: 'HSK 3 · Дунд шат' },
};
function stageInfo(s) { return STAGE_INFO[s] || { label: s, short: s, color: '#999', mn: '' }; }
const UNIT_SIZE = 20;
const GROUP_COLOR = '#d98a3d';
const STAGES_IN_ORDER = ['H1', 'H2', 'H3'];

// Every level is a list of topic units already built in data.js.
const ALL_WORDS = [];
const RANGES = [];
let _cursor = 0;
(data.levels || []).forEach(L => {
  const si = stageInfo(L.key);
  const units = (L.units || []).map(u => {
    (u.words || []).forEach(w => {
      w.zh = normaliseZh(w.zh); w.pinyin = normaliseText(w.pinyin); w.vi = normaliseText(w.vi);
      w.stage = L.key; w.topic = u.topicZh; w.topicVi = u.topicVi;
      ALL_WORDS.push(w);
    });
    return {
      unit: u.unit, words: u.words, stage: L.key,
      topicZh: u.topicZh, topicVi: u.topicVi,
      labelZh: `${si.short}・${u.topicZh}`, labelVi: `${si.short}・${u.topicVi}`,
    };
  });
  const count = units.reduce((s, u) => s + u.words.length, 0);
  const from = _cursor + 1, to = _cursor + count; _cursor = to;
  RANGES.push({
    key: L.key, index: RANGES.length, from, to,
    label: `${si.label}（${count} 字）`, labelVi: si.mn,
    units, stages: [L.key], mainStage: L.key,
  });
});
const WORD_BY_ID = {};
ALL_WORDS.forEach(w => { WORD_BY_ID[w.id] = w; });
const RANGE_BY_KEY = {};
RANGES.forEach(r => { RANGE_BY_KEY[r.key] = r; });
const PREP_UNITS = [];

// ─── Data helpers ─────────────────────────────────────────────────────────────
function isGroupLevel(level) { return typeof level === 'string' && level.startsWith('grp_'); }
function unitsForLevel(level) {
  if (isGroupLevel(level)) return groupUnits(level);
  const r = RANGE_BY_KEY[level];
  return r ? r.units : (RANGES[0] ? RANGES[0].units : []);
}
function currentUnits() { return unitsForLevel(appState.level); }
function currentUnitObj() { return currentUnits().find(u => u.unit === appState.currentUnit); }
function currentWords() { return (currentUnitObj() || {}).words || []; }
function levelColor(level) {
  if (isGroupLevel(level)) return GROUP_COLOR;
  const r = RANGE_BY_KEY[level];
  return r ? stageInfo(r.mainStage).color : '#c56a4f';
}
function levelLabel(level) {
  if (isGroupLevel(level)) { const g = getGroup(level); return g ? ('📁 ' + g.name) : '我的群組'; }
  const r = RANGE_BY_KEY[level];
  return r ? r.label : '—';
}
function levelStages(level) {
  const r = RANGE_BY_KEY[level];
  return r ? r.stages : [...new Set(unitsForLevel(level).map(u => u.stage).filter(Boolean))];
}
function isValidLevel(level) { return isGroupLevel(level) ? !!getGroup(level) : !!RANGE_BY_KEY[level]; }

// Flash grid / match pair counts (capped to available words for small units/groups)
function flashGridCount() { return Math.min(16, currentWords().length || 16); }
function matchPairCount() { return Math.min(9, currentWords().length || 9); }

// ─── Custom word groups ───────────────────────────────────────────────────────
function getGroup(level) { return (appState.groups || []).find(g => g.id === level) || null; }
function groupUnits(level) {
  const g = getGroup(level);
  if (!g) return [];
  const words = (g.wordIds || []).map(id => WORD_BY_ID[id]).filter(Boolean);
  const units = [];
  for (let u = 0; u * UNIT_SIZE < words.length; u++) {
    const ws = words.slice(u * UNIT_SIZE, u * UNIT_SIZE + UNIT_SIZE);
    units.push({
      unit: u + 1, words: ws,
      stage: (ws[0] && ws[0].stage) || '',
      labelZh: `第 ${u + 1} 單元`, labelVi: `Хичээл ${u + 1}`,
    });
  }
  if (!units.length) units.push({ unit: 1, words: [], labelZh: '（尚無單字）', labelVi: '(үг алга)' });
  return units;
}
function createGroup(name) {
  const g = { id: 'grp_' + Date.now().toString(36) + Math.floor(Math.random() * 1000), name: name || '我的群組', wordIds: [] };
  appState.groups.push(g); saveState(); return g;
}
function deleteGroup(id) {
  appState.groups = (appState.groups || []).filter(g => g.id !== id);
  if (appState.level === id) { appState.level = null; applyLevelClass(); }
  saveState();
}
function renameGroup(id, name) { const g = getGroup(id); if (g) { g.name = name; saveState(); } }
function wordInGroup(id, wordId) { const g = getGroup(id); return !!g && (g.wordIds || []).includes(wordId); }
function toggleWordInGroup(id, wordId) {
  const g = getGroup(id); if (!g) return false;
  const i = g.wordIds.indexOf(wordId);
  if (i >= 0) g.wordIds.splice(i, 1); else g.wordIds.push(wordId);
  saveState();
  return g.wordIds.includes(wordId);
}
function wordInAnyGroup(wordId) { return (appState.groups || []).some(g => (g.wordIds || []).includes(wordId)); }

// ─── Group picker (add a word to your custom groups) ──────────────────────────
let gpWordId = null;
function openGroupPicker(wordId) {
  gpWordId = wordId;
  const w = WORD_BY_ID[wordId];
  const we = $('#gpWord');
  if (we) we.innerHTML = w ? `<b>${w.zh}</b> <span>${w.pinyin || ''}</span><br><small>${mnHtml(w.vi || '')}</small>` : '';
  renderGroupPicker();
  $('#groupPickerModal').classList.remove('hidden');
}
function closeGroupPicker() { $('#groupPickerModal').classList.add('hidden'); gpWordId = null; }
function renderGroupPicker() {
  const list = $('#gpList'); if (!list) return;
  const groups = appState.groups || [];
  if (!groups.length) {
    list.innerHTML = `<div class="gp-empty">Бүлэг алга байна — доороос шинээр үүсгээрэй / 還沒有群組，請在下方建立</div>`;
    return;
  }
  list.innerHTML = groups.map(g => {
    const inIt = (g.wordIds || []).includes(gpWordId);
    return `<button class="gp-item${inIt ? ' on' : ''}" data-gp="${g.id}">
      <span class="gp-check">${inIt ? '✓' : '＋'}</span>
      <span class="gp-name">${g.name}</span>
      <span class="gp-count">${(g.wordIds || []).length}</span>
    </button>`;
  }).join('');
  list.querySelectorAll('[data-gp]').forEach(btn => btn.onclick = () => {
    toggleWordInGroup(btn.dataset.gp, gpWordId);
    renderGroupPicker();
    if (appState.currentScreen === 'wordlistScreen') renderWordlist();
  });
}

// ─── Util ─────────────────────────────────────────────────────────────────────
const $ = sel => document.querySelector(sel);
const $$ = sel => [...document.querySelectorAll(sel)];
function shuffle(arr) { const a = [...arr]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; }
function sample(arr, n) { return shuffle(arr).slice(0, Math.min(n, arr.length)); }
function frontText(word) { return appState.settings.reverseDirection ? mnHtml(word.vi) : word.zh; }
function frontPinyin(word) { return (!appState.settings.reverseDirection && appState.settings.showPinyinFront) ? word.pinyin : ''; }
function answerText(word) { return appState.settings.reverseDirection ? word.zh : word.vi; }
function promptText(word) { return appState.settings.reverseDirection ? word.vi : word.zh; }

// ─── Mongolian Cyrillic → Latin letters (optional reading aid, 設定 toggle) ────
const MN_LATIN = {
  'а':'a','б':'b','в':'v','г':'g','д':'d','е':'ye','ё':'yo','ж':'j','з':'z','и':'i','й':'i',
  'к':'k','л':'l','м':'m','н':'n','о':'o','ө':'ö','п':'p','р':'r','с':'s','т':'t','у':'u',
  'ү':'ü','ф':'f','х':'kh','ц':'ts','ч':'ch','ш':'sh','щ':'sh','ъ':'','ы':'ii','ь':'i',
  'э':'e','ю':'yu','я':'ya',
};
const CYR_RE = /[\u0400-\u04FF]/;
function mnLatin(s) {
  return String(s || '').replace(/[\u0400-\u04FF]/g, ch => {
    const lo = ch.toLowerCase(); const r = MN_LATIN[lo];
    if (r == null) return ch;
    return (ch !== lo && r) ? r[0].toUpperCase() + r.slice(1) : r;
  });
}
// Mongolian text + (when the setting is on) a small Latin line underneath.
function mnHtml(s, inline) {
  const t = s == null ? '' : String(s);
  if (!appState.settings.showRoman || !CYR_RE.test(t)) return t;
  return `${t}<span class="mn-rom${inline ? ' inl' : ''}">${mnLatin(t)}</span>`;
}
// Sentence-game chip: hanzi, plus pinyin above it when 正面顯示拼音 is on.
function sentPyOn() { return !!appState.settings.showPinyinFront; }
function zhTokHtml(t, p) {
  return p ? `<span class="tok-py">${p}</span><span class="tok-zh">${t}</span>` : t;
}
// Sentence punctuation: s.pc = { tokenIndex: '，' } (mark goes after that token).
function sPunc(s, i) { return (s && s.pc && s.pc[i]) || ''; }
function punctTokHtml(s, i) {
  const p = sPunc(s, i);
  return p ? `<span class="foot-tok tok-punct"><span class="tok-py">&nbsp;</span><span class="tok-zh">${p}</span></span>` : '';
}
// Text for TTS: simplified form with the commas, so the voice pauses naturally.
function sentSpeakText(s) { return (s.zhs || s.zh).map((t, i) => t + sPunc(s, i)).join(''); }
function zhPy(zh, py) { return `${zh}${py ? `<span class="zh-py">${py}</span>` : ''}`; }
function zhOptHtml(w) { return `${w.zh}${w.pinyin ? `<span class="opt-py">${w.pinyin}</span>` : ''}`; }
function applySentPy() { document.body.classList.toggle('py-on', sentPyOn());  $$('.cg-reorder-pool, .cg-reorder-built, .cg-foot-sent').forEach(el => el.classList.toggle('py-on', sentPyOn())); }
// ─── 簡體 / 繁體 switch ────────────────────────────────────────────────────────
// data.js is simplified; words/sentences/quotes carry a `zht` traditional form.
// applyScript() swaps the displayed `zh` in place; the simplified original is
// kept in `zhs`. ZH_SPEAK maps traditional text back to simplified so the
// zh-CN voice always reads the simplified form.
const ZH_SPEAK = new Map();
function applyScript() {
  const t = !!appState.settings.trad;
  ALL_WORDS.forEach(w => {
    if (w.zhs == null) { w.zhs = w.zh; if (w.zht) { w.zht = normaliseZh(w.zht); ZH_SPEAK.set(w.zht, w.zhs); } }
    w.zh = (t && w.zht) ? w.zht : w.zhs;
  });
  (data.sentences || []).forEach(s => {
    if (s.zhs == null) { s.zhs = s.zh; s.targets = s.target; if (s.zht) ZH_SPEAK.set(s.zht.join(''), s.zhs.join('')); }
    s.zh = (t && s.zht) ? s.zht : s.zhs;
    s.target = (t && s.targett) ? s.targett : s.targets;
  });
  (data.quotes || []).forEach(q => {
    if (q.zhs == null) { q.zhs = q.zh; if (q.zht) ZH_SPEAK.set(q.zht, q.zhs); }
    q.zh = (t && q.zht) ? q.zht : q.zhs;
  });
}
function rerenderForRoman() {
  const s = appState.currentScreen;
  if (s === 'homeScreen') { const q = appState.quotes.find(x => x.vi === appState._quoteVi); renderMenu(); if (q) { $('#quoteVi').innerHTML = mnHtml(q.vi); $('#quoteZh').innerHTML = zhPy(q.zh, q.py); } }
  else if (s === 'wordlistScreen') renderWordlist();
  else if (s === 'flashScreen') renderFlash();
  else if (s === 'sentCardScreen') renderSentCard(false);
  else if (s === 'unitGridScreen') renderUnitGrid();
  else if (s === 'levelScreen') renderLevelScreen();
  else if (s === 'historyScreen') renderHistory();
  else if (s === 'achievementScreen') renderAchievement();
  if (!$('#reviewScreen').classList.contains('hidden')) openReviewScreen();
}

// ─── Persistence ──────────────────────────────────────────────────────────────
function initToday() {
  return {
    date: new Date().toISOString().slice(0, 10),
    seconds: 0, quizWins: 0, matchWins: 0, flashPlays: 0,
    perfectQuizDone: 0, goodQuizCount: 0, matchSuccesses: 0,
    sessionTitle: '', studiedUnits: [], wrongWordIds: [], milestoneShown: false,
    newWordIds: [], reviewedWordIds: [], reviewedUnits: [],
  };
}
function loadState() {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey) || '{}');
    if (saved.level) appState.level = saved.level;
    if (saved.currentUnit) appState.currentUnit = saved.currentUnit;
    if (saved.settings) Object.assign(appState.settings, saved.settings);
    if (saved.hearts) appState.hearts = saved.hearts;
    if (saved.practiced) appState.practiced = saved.practiced;
    if (saved.streak) appState.streak = saved.streak;
    if (saved.daily) appState.daily = saved.daily;
    if (Array.isArray(saved.groups)) appState.groups = saved.groups;
    if (saved.placement) appState.placement = saved.placement;
    if (saved.reviews) appState.reviews = saved.reviews;
    if (saved.levelEst) appState.levelEst = saved.levelEst;
    if (saved.today && saved.today.date === initToday().date) appState.today = saved.today;
  } catch (e) {}
}
// Snapshot of state used for both localStorage and cloud sync
function collectState() {
  return {
    level: appState.level,
    currentUnit: appState.currentUnit,
    settings: appState.settings,
    hearts: appState.hearts,
    practiced: appState.practiced,
    streak: appState.streak,
    groups: appState.groups,
    placement: appState.placement,
    reviews: appState.reviews,
    levelEst: appState.levelEst,
    today: appState.today,
  };
}
// Write today's snapshot into the daily history log
function updateDailyLog() {
  const t = appState.today;
  if (!t || !t.date) return;
  const d1 = Math.min(t.perfectQuizDone || 0, 1) >= 1 ? 1 : 0;
  const d2 = Math.min(t.goodQuizCount || 0, 3) >= 3 ? 1 : 0;
  const d3 = Math.min(t.matchSuccesses || 0, 3) >= 3 ? 1 : 0;
  if (!appState.daily) appState.daily = {};
  appState.daily[t.date] = {
    seconds: t.seconds || 0,
    diamonds: d1 + d2 + d3,
    newWords: (t.newWordIds || []).length,
    reviewedWords: (t.reviewedWordIds || []).length,
    units: (t.studiedUnits || []).slice(),
    level: appState.level,
  };
}
function saveState() {
  updateDailyLog();
  localStorage.setItem(storageKey, JSON.stringify({ ...collectState(), daily: appState.daily }));
  scheduleCloudPush();
}

// ─── Level selection ──────────────────────────────────────────────────────────
// Overall familiarity for a level (range or custom group)
function levelOverall(level) {
  let known = 0, total = 0;
  unitsForLevel(level).forEach(u => (u.words || []).forEach(w => {
    total++;
    if (appState.practiced[w.id] && (appState.hearts[w.id] || 0) === 0) known++;
  }));
  return { known, total, fam: total ? Math.round(known / total * 100) : 0 };
}

// ── Level estimation: placement-test baseline + dynamic adjustment ──────────────
// The displayed level starts at the placement recommendation and nudges up/down
// based on real quiz/match performance at (or above) the current level.
const LEVEL_LADDER  = ['HSK1−','HSK1','HSK1＋','HSK2−','HSK2','HSK2＋','HSK3−','HSK3','HSK3＋'];
const LADDER_STAGE  = ['H1','H1','H1','H2','H2','H2','H3','H3','H3'];
const STAGE_TO_LADDER = { H1: 1, H2: 4, H3: 7 };

// Seed index from evidence (used when there's no placement result yet)
function seedIdxFromEvidence() {
  const masteryOf = st => {
    const ws = Object.values(WORD_BY_ID).filter(w => w.stage === st);
    if (!ws.length) return 0;
    let k = 0; ws.forEach(w => { if (appState.practiced[w.id] && (appState.hearts[w.id] || 0) === 0) k++; });
    return k / ws.length;
  };
  let lastPass = -1;
  STAGE_ORDER_EST.forEach((st, i) => { if (masteryOf(st) >= 0.8) lastPass = i; });
  const stage = STAGE_ORDER_EST[Math.min(STAGE_ORDER_EST.length - 1, lastPass + 1)] || 'H1';
  return STAGE_TO_LADDER[stage] != null ? STAGE_TO_LADDER[stage] : 0;
}
const STAGE_ORDER_EST = ['H1', 'H2', 'H3'];

function currentLevelIdx() {
  const le = appState.levelEst || (appState.levelEst = { idx: null, baseIdx: null, up: 0, down: 0 });
  if (le.idx == null) {
    let seed;
    if (appState.placement && appState.placement.baseStage != null && STAGE_TO_LADDER[appState.placement.baseStage] != null) {
      seed = STAGE_TO_LADDER[appState.placement.baseStage];
    } else {
      seed = seedIdxFromEvidence();
    }
    le.idx = seed; le.baseIdx = seed; le.up = 0; le.down = 0;
  }
  return le.idx;
}

// Nudge the estimate after a quiz/match, weighing the difficulty of what was practised
function adjustLevelFromSession(acc, sessionStage) {
  const idx = currentLevelIdx();
  const le = appState.levelEst;
  const curRank = STAGE_ORDER_EST.indexOf(LADDER_STAGE[idx]);
  const sesRank = STAGE_ORDER_EST.indexOf(sessionStage);
  if (acc >= 0.85 && sesRank >= 0 && sesRank >= curRank) {        // aced something at/above level → up
    le.up = (le.up || 0) + 1; le.down = 0;
    if (le.up >= 2) { le.idx = Math.min(LEVEL_LADDER.length - 1, idx + 1); le.up = 0; le.lastChange = 'up'; }
  } else if (acc < 0.5 && sesRank >= 0 && sesRank <= curRank) {   // struggled at/below level → down
    le.down = (le.down || 0) + 1; le.up = 0;
    if (le.down >= 2) { le.idx = Math.max(0, idx - 1); le.down = 0; le.lastChange = 'down'; }
  } else {
    le.up = 0; le.down = 0; le.lastChange = '';
  }
  saveState();
}

function estimateLevel() {
  const idx = currentLevelIdx();
  const le = appState.levelEst;
  const started = Object.keys(appState.practiced || {}).length > 0 || (appState.placement && appState.placement.done);
  return {
    label: LEVEL_LADDER[idx], idx, baseIdx: le.baseIdx != null ? le.baseIdx : idx,
    moved: le.baseIdx != null && idx !== le.baseIdx ? (idx > le.baseIdx ? 'up' : 'down') : '',
    fromTest: !!(appState.placement && appState.placement.done), started,
  };
}

function stageChips(stages) {
  return `<div class="rc-stages">${(stages || []).map(s =>
    `<span class="stage-chip" style="background:${stageInfo(s).color}">${stageInfo(s).short}</span>`).join('')}</div>`;
}
function renderLevelScreen() {
  const wrap = $('#levelCards');
  if (!wrap) return;
  let html = '<div class="level-section-label">📚 程度 / Түвшин</div>';
  RANGES.forEach(r => {
    const o = levelOverall(r.key);
    const color = levelColor(r.key);
    html += `
      <button class="range-card" data-level="${r.key}">
        <div class="rc-badge" style="background:${color}">${r.index + 1}</div>
        <div class="rc-body">
          <div class="rc-title">${r.label}</div>
          <div class="rc-sub">${r.labelVi}${appState.settings.showRoman ? ` <span class="mn-rom inl">${mnLatin(r.labelVi)}</span>` : ''} ｜ ${r.units.length} хичээл · ${r.to - r.from + 1} үг ｜ ${o.fam}% эзэмшсэн</div>
          ${stageChips(r.stages)}
          <div class="rc-bar"><div class="rc-fill" style="width:${o.fam}%;background:${color}"></div></div>
        </div>
        <div class="rc-arrow">›</div>
      </button>`;
  });
  html += '<div class="level-section-label">📁 我的群組 / Миний бүлэг</div>';
  (appState.groups || []).forEach(g => {
    const o = levelOverall(g.id);
    html += `
      <button class="range-card group-card" data-level="${g.id}">
        <div class="rc-badge" style="background:${GROUP_COLOR}">📁</div>
        <div class="rc-body">
          <div class="rc-title">${g.name}</div>
          <div class="rc-sub">${(g.wordIds || []).length} үг ｜ ${o.fam}% эзэмшсэн</div>
          <div class="rc-bar"><div class="rc-fill" style="width:${o.fam}%;background:${GROUP_COLOR}"></div></div>
        </div>
        <span class="rc-del" data-del-group="${g.id}" role="button">🗑</span>
      </button>`;
  });
  html += `<button class="range-card create-group-card" id="createGroupBtn">➕ 建立新群組 / Шинэ бүлэг үүсгэх</button>`;
  wrap.innerHTML = html;

  wrap.querySelectorAll('[data-level]').forEach(btn => btn.onclick = (e) => {
    if (e.target.closest('[data-del-group]')) return;
    selectLevel(btn.dataset.level);
  });
  wrap.querySelectorAll('[data-del-group]').forEach(el => el.onclick = (e) => {
    e.stopPropagation();
    const id = el.dataset.delGroup, g = getGroup(id);
    if (g && confirm(`刪除群組「${g.name}」？\nЭнэ бүлгийг устгах уу?`)) { deleteGroup(id); renderLevelScreen(); }
  });
  const cg = $('#createGroupBtn');
  if (cg) cg.onclick = () => {
    const name = (prompt('群組名稱 / Бүлгийн нэр:', '') || '').trim();
    if (name) { createGroup(name); renderLevelScreen(); }
  };
}

function selectLevel(level) {
  appState.level = level;
  const units = currentUnits();
  appState.currentUnit = (units[0] && units[0].unit) || 1;
  saveState();
  applyLevelClass();
  showScreen('unitGridScreen');
  renderUnitGrid();
}

function applyLevelClass() {
  if (appState.level && isValidLevel(appState.level)) {
    document.body.style.setProperty('--accent', levelColor(appState.level));
  } else {
    document.body.style.removeProperty('--accent');
  }
}

// ─── Screen management ────────────────────────────────────────────────────────
function showScreen(id, push = true) {
  stopSpeech();
  // Close player if navigating away from wordlist while player is active in wordlist context
  if (playerState.context === 'wordlist' && !$('#playerBar').classList.contains('hidden')) {
    if (id !== 'wordlistScreen') closePlayer();
  }
  $$('.screen').forEach(s => s.classList.remove('active'));
  $('#' + id).classList.add('active');
  if (push && appState.screenHistory[appState.screenHistory.length - 1] !== id)
    appState.screenHistory.push(id);
  appState.currentScreen = id;
  updateDock(id);
  if (id === 'achievementScreen') renderAchievement();
  if (id === 'historyScreen') renderHistory();
  if (id === 'unitGridScreen') renderUnitGrid();
  if (id === 'homeScreen') renderHome();
}
function updateDock(id) {
  const map = { homeScreen: 'home', achievementScreen: 'achievement', helpScreen: 'help', historyScreen: 'history' };
  const active = map[id];
  $$('.dock-btn').forEach(btn => btn.classList.toggle('active', btn.dataset.dock === active));
}
function goBack() {
  closeSettings();
  if (appState.currentScreen === 'levelScreen') return;
  if (appState.currentScreen === 'homeScreen') { showScreen('levelScreen', false); return; }
  if (appState.currentScreen === 'quizScreen') stopQuiz();
  if (appState.currentScreen === 'matchScreen') stopMatch();
  const prev = appState.screenHistory[appState.screenHistory.length - 2] || 'homeScreen';
  appState.screenHistory.pop();
  showScreen(prev, false);
}

// ─── Home ─────────────────────────────────────────────────────────────────────
function renderHome() {
  const q = appState.quotes[Math.floor(Math.random() * appState.quotes.length)];
  $('#quoteZh').innerHTML = zhPy(q.zh, q.py);
  appState._quoteVi = q.vi;
  $('#quoteVi').innerHTML = mnHtml(q.vi);
  renderMenu();
  renderLevelIndicator();
}

function renderMenu() {
  const u = currentUnitObj();
  const el = $('#menuTitle');
  if (!el) return;
  if (!u) { el.textContent = ''; return; }
  if (u.topicZh) el.innerHTML = `${u.labelZh}<span class="menu-unit-vi">${mnHtml(u.topicVi || '')}</span>`;
  else el.textContent = u.labelZh || ('單元 ' + u.unit);
}

function renderLevelIndicator() {
  const btn = $('#levelIndicatorBtn');
  if (!btn) return;
  btn.innerHTML = `<span class="lv-name"><span class="level-dot" style="background:${levelColor(appState.level)}"></span>${levelLabel(appState.level)}</span><span class="lv-change">換程度 / Түвшин ›</span>`;
}

// ─── Unit grid (visual unit picker) ───────────────────────────────────────────
function unitFamLevel(units, unitNum) {
  const u = units.find(x => x.unit === unitNum);
  if (!u || !u.words.length) return { fam: 0, seen: 0, total: 0 };
  let known = 0, seen = 0;
  u.words.forEach(w => {
    const p = !!appState.practiced[w.id];
    if (p) seen++;
    if (p && (appState.hearts[w.id] || 0) === 0) known++;
  });
  return { fam: Math.round(known / u.words.length * 100), seen, total: u.words.length };
}
function renderUnitGrid() {
  const titleEl = $('#unitGridTitle');
  if (titleEl) titleEl.innerHTML = `<span class="level-dot" style="background:${levelColor(appState.level)}"></span>${levelLabel(appState.level)}`;
  const units = currentUnits();
  // Stage legend (which proficiency stages appear in this level)
  const stagesPresent = [...new Set(units.map(u => u.stage).filter(s => s && STAGE_INFO[s]))];
  const legendEl = $('#unitGridLegend');
  if (legendEl) {
    legendEl.innerHTML =
      stagesPresent.map(s => `<span class="ugl-stage"><i style="background:${stageInfo(s).color}"></i>${stageInfo(s).short}</span>`).join('') +
      `<span class="ugl-note">顏色 = 程度 · Өнгө = түвшин, дүүргэлт = эзэмшил</span>`;
  }
  const wrap = $('#unitGrid');
  if (!wrap) return;
  wrap.innerHTML = units.map(u => {
    const s = unitFamLevel(units, u.unit);
    let famCls = 'ug-new';
    if (s.fam >= 80) famCls = 'ug-mastered';
    else if (s.seen > 0) famCls = 'ug-progress';
    const cur = u.unit === appState.currentUnit ? ' current' : '';
    const hasStage = u.stage && STAGE_INFO[u.stage];
    const col = hasStage ? STAGE_INFO[u.stage].color : 'var(--accent)';
    const isTopic = !!u.topicZh;
    const main = isTopic
      ? `<div class="ut-topic">${u.topicZh}<span class="ut-topic-vi">${mnHtml(u.topicVi || '')}</span></div>`
      : `<div class="ut-num">${u.labelZh || u.unit}</div>`;
    return `
      <button class="unit-tile ${famCls}${cur}${isTopic ? ' ut-topic-tile' : ''}" data-unit="${u.unit}" style="--stage:${col}" title="${(u.labelZh || '').replace(/"/g, '')}">
        <div class="ut-top">${hasStage ? `<span class="ut-stage">${stageInfo(u.stage).short}</span>` : ''}<span class="ut-pct">${u.words.length ? s.fam + '%' : '—'}</span></div>
        ${main}
        <div class="ut-bar"><div class="ut-fill" style="width:${s.fam}%"></div></div>
        ${reviewDots(appState.level, u.unit)}
      </button>`;
  }).join('');
  wrap.querySelectorAll('[data-unit]').forEach(btn => btn.onclick = () => {
    appState.currentUnit = Number(btn.dataset.unit);
    saveState();
    showScreen('homeScreen');
    renderHome();
  });
}

// ─── Help ─────────────────────────────────────────────────────────────────────
function renderHelp() {
  const units = currentUnits();
  const total = units.reduce((s, u) => s + u.words.length, 0);
  const levelName = levelLabel(appState.level);
  $('#helpArticle').innerHTML = `
    <h2>📘 Заавар / 使用說明</h2>
    <h3>📚 Хичээлийн тухай / 關於課程</h3>
    <p>Одоогийн түвшин: <b>${levelName}</b><br/>
    Нийт <b>${total}</b> үг, <b>${units.length}</b> сэдэвт хичээлд хуваагдсан.<br/>
    目前程度：<b>${levelName}</b>，共 <b>${total}</b> 個單字，分成 <b>${units.length}</b> 個主題單元。</p>
    <p>💡 Өдөр бүр <b>15 минут</b> давтах нь нэг дор удаан сурахаас илүү үр дүнтэй.<br/>
    每天花 <b>15 分鐘</b> 練習，比一次學很久更有效。</p>
    <h3>🔁 Дасгалын төрөл / 練習方式</h3>
    <p><b>🔊 Үгийн жагсаалт / 單字表</b><br/>
    Үгэн дээр дарж дуудлагыг сонсоно. ➕ дарж өөрийн бүлэгт нэмнэ.<br/>
    按單字播放發音；按 ➕ 可加入自建群組。</p>
    <p><b>🃏 Карт эргүүлэх / 翻卡</b><br/>
    Олон карт: хурдан харж давтана. Нэг карт: зүүн/баруун тийш шударна.<br/>
    多張練習瀏覽；單張可左右滑動。</p>
    <p><b>📖 Уншлага / 閱讀</b><br/>
    Хугацаатай дөрвөн сонголттой тест.<br/>
    限時四選一測驗。</p>
    <p><b>🧩 Хослуулах / 配對</b><br/>
    40 секундэд хятад үгийг монгол утгатай нь холбоно.<br/>
    40秒內配對中文和蒙古文。</p>
    <p><b>👂 Сонсгол / 聽力</b> · <b>🔀 Өгүүлбэр эвлүүлэх / 句子重組</b><br/>
    Хятад дуудлагыг сонсож утгыг нь олно; монгол өгүүлбэрийг харж хятад өгүүлбэр эвлүүлнэ.<br/>
    聽中文選意思；看蒙古文把中文句子排好。</p>
    <p><b>📝 Өгүүлбэр карт / 句子學習卡</b> · <b>✏️ Хоосон зай нөхөх / 填空</b><br/>
    Хичээлийн жишээ өгүүлбэрүүдийг сонсож, утга, үг бүрийн тайлбарыг үзнэ; дараа нь өгүүлбэрийн хоосон зайд тохирох үгийг сонгоно.<br/>
    一句一句學這個單元的例句（可聽、可看意思和逐字講解）；再做填空，從四個詞選出正確的。</p>
    <p><b>🏆 Холимог сорил / 綜合挑戰</b><br/>
    Нэг удаад 10 асуулт: өгүүлбэр эвлүүлэх, хоосон зай нөхөх, өгүүлбэр сонсох, үг сонсох холилдоно.<br/>
    一回 10 題，句子重組、填空、聽句子、聽單字混在一起，適合當單元小考。</p>
    <p><b>💔 Алдсан үгс / 錯題加強</b><br/>
    Доод цэсний 💔 товчийг дарна.<br/>
    按下方 💔 按鈕進入錯題練習。</p>
    <hr style="border:none;border-top:1px solid var(--line);margin:16px 0"/>
    <p style="font-size:12px;color:var(--sub);line-height:1.8">
      🐗 Бүтээсэн: <a href="https://www.instagram.com/dajiangshan999" target="_blank" rel="noopener" style="color:var(--accent);font-weight:700">@dajiangshan999</a><br/>
      © 2026 dajiangshan999 · <a href="mailto:jiang.universe999@gmail.com" style="color:var(--accent)">jiang.universe999@gmail.com</a>
    </p>
  `;
}

// ─── Hearts ───────────────────────────────────────────────────────────────────
function heartCount(id) { return appState.hearts[id] || 0; }
function heartMarkup(id) { const n = heartCount(id); return n ? `<span class="hearts">${'💔'.repeat(Math.min(n, 5))}</span>` : ''; }
function changeHeart(id, delta) { appState.hearts[id] = Math.max(0, (appState.hearts[id] || 0) + delta); saveState(); }

// ─── Wordlist ─────────────────────────────────────────────────────────────────
function renderWordlist() {
  const words = currentWords();
  const countEl = $('#wordlistCount');
  if (countEl) countEl.textContent = words.length + ' 個單字 / үг';
  $('#wordlistContainer').innerHTML = words.map((w, i) => `
    <button class="word-item card" data-speak-word="${w.id}" data-player-idx="${i}">
      <div class="word-head">
        <div>
          <div class="word-main">${w.zh} <span class="word-voice">🔊</span></div>
          <div class="word-pinyin">${(w.pinyin || '').trim()}</div>
          <div class="word-vi">${mnHtml(w.vi)}</div>
          ${(w.pos || w.register) ? `<div class="word-meta">${w.pos ? `<span class="pos-badge">${w.pos}</span>` : ''}${w.register ? `<span class="reg-badge reg-${regClass(w.register)}">${w.register}</span>` : ''}</div>` : ''}
        </div>
        <div class="word-right">
          ${heartMarkup(w.id)}
          <span class="word-add${wordInAnyGroup(w.id) ? ' active' : ''}" data-add-group="${w.id}" role="button" aria-label="加入群組">＋</span>
        </div>
      </div>
    </button>
  `).join('');
  // Re-apply active highlight if player is running on this wordlist
  if (!$('#playerBar').classList.contains('hidden') && playerState.context === 'wordlist') {
    const el = $('#wordlistContainer').querySelector(`[data-player-idx="${playerState.index}"]`);
    if (el) el.classList.add('player-active');
  }
}

// ─── Flash ────────────────────────────────────────────────────────────────────
function buildFlashGrid() {
  appState.flash.gridWords = sample(currentWords(), flashGridCount());
}
function renderFlash() {
  $$('.seg-btn').forEach(btn => btn.classList.toggle('active', btn.dataset.flashView === appState.flash.view));
  $('#flashGridWrap').classList.toggle('active', appState.flash.view === 'grid');
  $('#flashSingleWrap').classList.toggle('active', appState.flash.view === 'single');
  $('#shuffleFlashBtn').classList.toggle('hidden', appState.flash.view !== 'grid');
  if (appState.flash.view === 'grid') {
    trackStudiedUnit();
    if (!appState.flash.gridWords.length) buildFlashGrid();
    const isChinese = !appState.settings.reverseDirection;
    $('#flashGrid').innerHTML = appState.flash.gridWords.map(w => `
      <button class="flash-card" data-flash-id="${w.id}">
        <div class="flash-card-inner">
          <div class="flash-face front">
            <div>
              <div class="flash-main">${frontText(w)}</div>
              <div class="flash-sub">${frontPinyin(w) || '&nbsp;'}</div>
            </div>
          </div>
          <div class="flash-face back">
            <div>
              <div class="flash-main">${w.zh}</div>
              <div class="flash-sub">${w.pinyin || ''}</div>
              <div class="flash-sub">${mnHtml(w.vi)}</div>
              ${(w.pos || w.register) ? `<div class="card-meta">${w.pos ? `<span class="pos-badge">${w.pos}</span>` : ''}${w.register ? `<span class="reg-badge reg-${regClass(w.register)}">${w.register}</span>` : ''}</div>` : ''}
            </div>
          </div>
        </div>
      </button>
    `).join('');
  } else {
    trackStudiedUnit();
    if (!appState.flash.singleWords.length || appState.flash.singleDone) {
      appState.flash.singleWords = shuffle(currentWords());
      appState.flash.singleIndex = 0;
      appState.flash.singleFlipped = false;
      appState.flash.singleDone = false;
      appState.flash.markedDone = false;
      appState.today.flashPlays += 1; saveState();
    }
    renderFlashSingle();
  }
}
function renderFlashSingle() {
  const total = appState.flash.singleWords.length;
  const i = appState.flash.singleIndex;
  const w = appState.flash.singleWords[i];
  if (!w) {
    if (!appState.flash.markedDone) {
      appState.today.flashSingleCompletions = (appState.today.flashSingleCompletions || 0) + 1;
      appState.flash.markedDone = true; saveState(); checkTaskRewards('flash');
    }
    appState.flash.singleDone = true;
    $('#flashReplayBtn').classList.remove('hidden');
    $('#flashProgress').textContent = '完成 / Дууслаа';
    $('#flashSingleCard').innerHTML = `<div class="front"><div class="single-main">完成了！</div><div class="single-sub">再一次 / Дахин</div></div><div class="back"></div>`;
    return;
  }
  $('#flashReplayBtn').classList.add('hidden');
  $('#flashProgress').textContent = `${i + 1} / ${total}`;
  const card = $('#flashSingleCard');
  card.classList.toggle('flipped', appState.flash.singleFlipped);
  card.style.transform = `translateX(${appState.flash.currentTranslate}px) rotate(${appState.flash.currentTranslate / 18}deg)`;
  card.innerHTML = `
    <div class="front">
      <div class="single-main">${frontText(w)}</div>
      <div class="single-sub">${frontPinyin(w) || '&nbsp;'}</div>
    </div>
    <div class="back">
      <div class="single-main">${w.zh}</div>
      <div class="single-sub">${w.pinyin || ''}</div>
      <div class="single-sub">${mnHtml(w.vi)}</div>
      ${(w.pos || w.register) ? `<div class="card-meta">${w.pos ? `<span class="pos-badge">${w.pos}</span>` : ''}${w.register ? `<span class="reg-badge reg-${regClass(w.register)}">${w.register}</span>` : ''}</div>` : ''}
    </div>
  `;
  const sideKey = `${w.id}-${appState.flash.singleFlipped ? 'back' : 'front'}-${appState.settings.reverseDirection ? 'vi' : 'zh'}`;
  if (appState.flash.lastSpokenKey !== sideKey) {
    appState.flash.lastSpokenKey = sideKey;
    setTimeout(() => {
      if (appState.flash.singleFlipped) maybeSpeakFlashBack(w);
      else maybeSpeakFlashFront(w);
    }, 140);
  }
}
function resetFlashSingle() {
  appState.flash.singleWords = shuffle(currentWords());
  appState.flash.singleIndex = 0;
  appState.flash.singleFlipped = false;
  appState.flash.singleDone = false;
  appState.flash.currentTranslate = 0;
  appState.flash.lastSpokenKey = '';
  renderFlashSingle();
}
function stepFlash(known) {
  const w = appState.flash.singleWords[appState.flash.singleIndex];
  if (w) markPracticed(w.id);
  if (known && w) changeHeart(w.id, -1);
  appState.flash.singleIndex += 1;
  appState.flash.singleFlipped = false;
  appState.flash.currentTranslate = 0;
  appState.flash.lastSpokenKey = '';
  renderFlashSingle();
}
function toggleSingleFlip() {
  const w = appState.flash.singleWords[appState.flash.singleIndex];
  if (!w) return;
  appState.flash.singleFlipped = !appState.flash.singleFlipped;
  vibrate(15);
  renderFlashSingle();
}

// ─── Speech ───────────────────────────────────────────────────────────────────
let _voices = [];
if ('speechSynthesis' in window) {
  _voices = window.speechSynthesis.getVoices();
  window.speechSynthesis.onvoiceschanged = () => { _voices = window.speechSynthesis.getVoices(); };
  setInterval(() => { try { if (window.speechSynthesis.speaking && window.speechSynthesis.paused) window.speechSynthesis.resume(); } catch (e) {} }, 5000);
  // iPhone / iPad: speech only works after it was started once *inside* a tap.
  // Speak a silent utterance on the first touch so later auto-play (after a
  // short delay) is allowed too.
  let _ttsUnlocked = false;
  const unlockTts = () => {
    if (_ttsUnlocked) return; _ttsUnlocked = true;
    try {
      const u = new SpeechSynthesisUtterance(' '); u.volume = 0; u.lang = 'zh-CN';
      window.speechSynthesis.speak(u);
      _voices = window.speechSynthesis.getVoices();
    } catch (e) {}
    ['touchend', 'click', 'keydown'].forEach(ev => document.removeEventListener(ev, unlockTts, true));
  };
  ['touchend', 'click', 'keydown'].forEach(ev => document.addEventListener(ev, unlockTts, true));
}
function getBestVoice(lang) {
  return _voices.find(v => v.lang === lang) || _voices.find(v => v.lang.startsWith(lang.split('-')[0])) || null;
}
let _speakSession = 0;
// Apps like LINE / Messenger / Facebook / Instagram / WeChat open links in their
// own built-in browser, which often has no text-to-speech.
const IN_APP_BROWSER = /Line\/|FBAN|FBAV|FB_IAB|Instagram|Messenger|MicroMessenger|KAKAOTALK|Twitter/i.test(navigator.userAgent);
const IS_ANDROID = /Android/i.test(navigator.userAgent);

// ── Online fallback voice ──
// When the browser has no built-in Chinese voice, play Google Translate's
// Chinese voice through one reusable <audio> element (needs internet).
const NET_TTS_URL = t => 'https://translate.google.com/translate_tts?ie=UTF-8&client=tw-ob&tl=zh-CN&q=' + encodeURIComponent(t);
const SILENT_WAV = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=';
let _netAudio = null, _forceNet = false, _netWarned = false;
function netAudio() { if (!_netAudio) { _netAudio = new Audio(); _netAudio.preload = 'auto'; } return _netAudio; }
// iPhone: an <audio> element may only play later (e.g. auto-play after a short
// delay) if it was started once inside a tap — do that with a silent sound.
(() => {
  let done = false;
  const unlock = () => {
    if (done) return; done = true;
    try { const a = netAudio(); a.src = SILENT_WAV; const pr = a.play(); if (pr && pr.catch) pr.catch(() => {}); } catch (e) {}
    ['touchend', 'click', 'keydown'].forEach(ev => document.removeEventListener(ev, unlock, true));
  };
  ['touchend', 'click', 'keydown'].forEach(ev => document.addEventListener(ev, unlock, true));
})();
function hasLocalZhVoice() {
  if (_forceNet || !('speechSynthesis' in window)) return false;
  if (IN_APP_BROWSER && IS_ANDROID) return false;          // Android app browsers: speech is unreliable
  if (!_voices.length) _voices = window.speechSynthesis.getVoices();
  return !!getBestVoice('zh-CN');
}
function usingNetVoice() { return !hasLocalZhVoice(); }
function netSpeak(list, session, rate, onComplete) {
  const a = netAudio();
  const r = Math.max(0.6, Math.min(1, (rate != null ? rate : 0.9) / 0.85));
  let idx = 0;
  const next = () => {
    if (session !== _speakSession) return;
    if (idx >= list.length) { if (onComplete) onComplete(); return; }
    const text = String(list[idx++].text).replace(/\s*\/\s*/g, '，');
    a.onended = () => setTimeout(next, 200);
    a.onerror = () => {
      if (!_netWarned) { _netWarned = true; showNote('需要網路才能播放中文聲音\nХятад дуу сонсохын тулд интернэт хэрэгтэй'); }
      setTimeout(next, 200);
    };
    a.src = NET_TTS_URL(text);
    a.defaultPlaybackRate = r; a.playbackRate = r;
    const pr = a.play(); if (pr && pr.catch) pr.catch(() => {});
  };
  next();
}
function speakSequence(items, onComplete, rate) {
  // Traditional text → simplified for the voice.
  items = items.map(i => (i && /^zh/.test(i.lang) && ZH_SPEAK.has(i.text)) ? { ...i, text: ZH_SPEAK.get(i.text) } : i);
  // Mongolian is never spoken (user decision); Chinese only.
  const filtered = items.filter(i => i.text && !/^mn/.test(i.lang));
  if (!filtered.length) { if (onComplete) setTimeout(onComplete, 300); return; }
  const session = ++_speakSession;
  if (_netAudio) { try { _netAudio.pause(); } catch (e) {} }
  if (!hasLocalZhVoice()) {
    if ('speechSynthesis' in window) { try { window.speechSynthesis.cancel(); } catch (e) {} }
    netSpeak(filtered, session, rate, onComplete);
    return;
  }
  const ss = window.speechSynthesis;
  if (ss.speaking || ss.pending) ss.cancel();
  try { ss.resume(); } catch (e) {}
  let idx = 0;
  function speakNext() {
    if (session !== _speakSession) return; // cancelled — do NOT call onComplete
    if (idx >= filtered.length) { if (onComplete) onComplete(); return; }
    const item = filtered[idx++];
    const u = new SpeechSynthesisUtterance(item.text);
    u.lang = item.lang; u.rate = rate != null ? rate : 0.9;
    const v = getBestVoice(item.lang); if (v) u.voice = v;
    u.onend = () => setTimeout(speakNext, 240);
    u.onerror = (e) => {
      // The built-in voice failed (not just interrupted): switch to the online voice.
      if (e && e.error && !/interrupted|canceled/.test(e.error) && session === _speakSession) {
        _forceNet = true; netSpeak(filtered.slice(idx - 1), session, rate, onComplete); return;
      }
      setTimeout(speakNext, 240);
    };
    ss.speak(u);
  }
  speakNext();
}
function stopSpeech() {
  _speakSession++;
  if ('speechSynthesis' in window) { try { window.speechSynthesis.cancel(); } catch (e) {} }
  if (_netAudio) { try { _netAudio.pause(); } catch (e) {} }
}
function maybeSpeakFlashFront(word) {
  if (appState.settings.reverseDirection) { if (appState.settings.viAudio) speakSequence([{ text: word.vi, lang: 'mn-MN' }]); }
  else { if (appState.settings.zhAudio) speakSequence([{ text: word.zh, lang: 'zh-CN' }]); }
}
function maybeSpeakFlashBack(word) {
  if (appState.settings.reverseDirection) { if (appState.settings.zhAudio) speakSequence([{ text: word.zh, lang: 'zh-CN' }]); }
  else { if (appState.settings.viAudio) speakSequence([{ text: word.vi, lang: 'mn-MN' }]); }
}
function speakFlashPair(word) {
  const items = [];
  if (appState.settings.viAudio) items.push({ text: word.vi, lang: 'mn-MN' });
  if (appState.settings.zhAudio) items.push({ text: word.zh, lang: 'zh-CN' });
  speakSequence(items);
}
function speakWordlist(word) {
  const items = [];
  if (appState.settings.viAudio) items.push({ text: word.vi, lang: 'mn-MN' });
  if (appState.settings.zhAudio) items.push({ text: word.zh, lang: 'zh-CN' });
  speakSequence(items);
}
function speakPromptForCurrent(word) {
  if (appState.settings.reverseDirection) { if (appState.settings.viAudio) speakSequence([{ text: word.vi, lang: 'mn-MN' }]); }
  else { if (appState.settings.zhAudio) speakSequence([{ text: word.zh, lang: 'zh-CN' }]); }
}

// ─── Quiz ─────────────────────────────────────────────────────────────────────
function getQuizDuration(level) { return ({ easy: 180, normal: 120, hard: 90 })[level] || 120; }
function getQuizDifficultyLabel(level) { return ({ easy: '簡單\nАмархан · 3:00', normal: '普通\nДунд · 2:00', hard: '困難\nХэцүү · 1:30' })[level] || '普通\nДунд · 2:00'; }
function getQuizFeedbackDelay(level) { return ({ easy: 1200, normal: 900, hard: 600 })[level] || 900; }

function openQuizDifficulty() { $('#quizDifficultySheet').classList.remove('hidden'); }
function closeQuizDifficulty() { $('#quizDifficultySheet').classList.add('hidden'); }

function buildQuizQueue(onlyWrong = false) {
  appState.quiz.queue = shuffle(onlyWrong ? currentWords().filter(w => heartCount(w.id) > 0) : currentWords());
  if (!appState.quiz.queue.length) appState.quiz.queue = shuffle(currentWords());
  appState.quiz.current = null;
  appState.quiz.asked = 0; appState.quiz.score = 0; appState.quiz.wrongItems = []; appState.quiz.onlyWrong = onlyWrong;
}
function startQuiz(onlyWrong = false, difficulty = appState.quiz.difficulty || 'normal') {
  stopMatch(); stopSpeech();
  trackStudiedUnit();
  appState.quiz.difficulty = difficulty;
  appState.quiz.duration = getQuizDuration(difficulty);
  appState.quiz.isReview = false;
  buildQuizQueue(onlyWrong);
  appState.quiz.remaining = appState.quiz.duration;
  appState.quiz.active = false;
  $('#quizResultSheet').classList.add('hidden');
  $('#quizCountdown').classList.remove('hidden');
  $('#quizTimerBox').classList.remove('hidden');
  $('#quizTitle').textContent = '📖 閱讀';
  showScreen('quizScreen');
  countdown($('#quizCountdown'), () => {
    appState.quiz.active = true;
    nextQuizQuestion();
    tickQuiz();
    appState.quiz.timer = setInterval(tickQuiz, 1000);
  });
}
function tickQuiz() {
  if (appState.quiz.isReview) return;
  const pct = Math.max(0, appState.quiz.remaining / appState.quiz.duration);
  $('#quizTimerText').textContent = `${Math.floor(appState.quiz.remaining / 60)}:${String(appState.quiz.remaining % 60).padStart(2, '0')}`;
  $('#quizTimerFill').style.width = `${pct * 100}%`;
  $('#quizTimerFill').classList.toggle('warn', appState.quiz.remaining <= 15);
  $('#quizTimerFill').classList.toggle('danger', appState.quiz.remaining <= 5);
  $('#quizTimerFill').classList.toggle('blink', appState.quiz.remaining <= 5);
  if (appState.quiz.remaining <= 0) return finishQuiz(true);
  appState.quiz.remaining -= 1;
}
function nextQuizQuestion() {
  if (!appState.quiz.queue.length) return appState.quiz.isReview ? finishReviewQuiz() : finishQuiz();
  appState.quiz.current = appState.quiz.queue.shift();
  appState.quiz.asked += 1;
  const current = appState.quiz.current;
  // Alternate direction every 3 questions to give both prompt styles equal
  // time: q1-3 ZH→VN, q4-6 VN→ZH, q7-9 ZH→VN, … This overrides the global
  // reverseDirection setting for the quiz round.
  const blockIdx = Math.floor((appState.quiz.asked - 1) / 3);
  const reversed = (blockIdx % 2) === 1;
  appState.quiz.reversedNow = reversed;
  $('#quizProgressText').textContent = appState.quiz.isReview
    ? `${appState.quiz.asked} / ${appState.quiz.reviewWordCount}`
    : `${appState.quiz.asked} / ${currentWords().length}`;
  $('#quizPrompt').innerHTML = reversed ? mnHtml(current.vi) : current.zh;
  $('#quizPromptPinyin').textContent = (!reversed && appState.settings.showPinyinFront) ? current.pinyin : '';
  $('#quizFeedback').innerHTML = '';
  // Pool: for review use all units of current level; normal uses current unit
  const allWords = appState.quiz.isReview ? currentUnits().flatMap(u => u.words) : currentWords();
  const options = shuffle([current, ...sample(allWords.filter(w => w.id !== current.id), 3)]);
  $('#quizOptions').innerHTML = options.map(w =>
    `<button class="quiz-option" data-quiz="${w.id}">${reversed ? zhOptHtml(w) : mnHtml(w.vi)}</button>`
  ).join('');
  // Speak the prompt: Chinese for ZH→VN questions, Vietnamese for VN→ZH.
  if (!reversed) { if (appState.settings.zhAudio) speakSequence([{ text: current.zh, lang: 'zh-CN' }]); }
  else { if (appState.settings.viAudio) speakSequence([{ text: current.vi, lang: 'mn-MN' }]); }
}
function handleQuizAnswer(id) {
  if (!appState.quiz.active || !appState.quiz.current) return;
  appState.quiz.active = false;
  const word = appState.quiz.current;
  const correct = id === word.id;
  $$('.quiz-option').forEach(btn => {
    if (btn.dataset.quiz === word.id) btn.classList.add('correct');
    if (btn.dataset.quiz === id && id !== word.id) btn.classList.add('wrong');
    btn.disabled = true;
  });
  markPracticed(word.id);
  if (correct) {
    appState.quiz.score += 1; changeHeart(word.id, -1); vibrate(18);
    $('#quizFeedback').innerHTML = `<div>答對了 / Зөв байна</div>`;
  } else {
    changeHeart(word.id, +1); appState.quiz.wrongItems.push(word);
    if (!appState.today.wrongWordIds) appState.today.wrongWordIds = [];
    if (!appState.today.wrongWordIds.includes(word.id)) appState.today.wrongWordIds.push(word.id);
    vibrate([30, 30, 30]);
    $('#quizFeedback').innerHTML = `<div>答錯了 / Буруу байна</div><div>${word.zh}｜${word.pinyin}｜${mnHtml(word.vi, true)}</div>`;
  }
  renderWordlist();
  const delay = getQuizFeedbackDelay(appState.quiz.difficulty);
  setTimeout(() => { appState.quiz.active = true; nextQuizQuestion(); }, delay);
}
function stopQuiz() { if (appState.quiz.timer) { clearInterval(appState.quiz.timer); appState.quiz.timer = null; } appState.quiz.active = false; }
function triggerBoarPop(imgEl) { imgEl.classList.remove('boar-pop'); void imgEl.offsetWidth; imgEl.classList.add('boar-pop'); }
function finishQuiz(timeUp = false) {
  if (appState.quiz.isReview) return finishReviewQuiz();
  stopQuiz();
  const asked = appState.quiz.asked, score = appState.quiz.score;
  const accuracy = asked > 0 ? score / asked : 0;
  if (!timeUp && asked > 0 && appState.quiz.wrongItems.length === 0) appState.today.perfectQuizDone = (appState.today.perfectQuizDone || 0) + 1;
  if (!timeUp && asked > 0 && accuracy >= 0.8) appState.today.goodQuizCount = (appState.today.goodQuizCount || 0) + 1;
  let title, boarSrc;
  if (timeUp) { title = '時間到！還不夠熟悉喔 @@\nЦаг дууслаа! Дахиад давтаарай!'; boarSrc = 'assets/boar_confused_think.png'; }
  else if (accuracy === 1 && asked > 0) { title = '太完美了！🌟\nТөгс гүйцэтгэлээ!'; boarSrc = 'assets/boar_study_victory.png'; }
  else if (accuracy >= 0.8) { title = '很棒喔！🎉\nГайхалтай!'; boarSrc = 'assets/boar_rich_eyes.png'; }
  else if (accuracy >= 0.5) { title = '哎呀！再一次一定可以的！💪\nХичээгээрэй! Дараагийн удаа заавал чадна!'; boarSrc = 'assets/boar_confused_think.png'; }
  else { title = '先回翻卡區練習一下再回來吧，慢慢來 🐗\nЭхлээд карт эргүүлж давтаад дахин оролдоорой!'; boarSrc = 'assets/boar_angry_cry_locked.png'; }
  $('#quizBoar').src = boarSrc; triggerBoarPop($('#quizBoar'));
  $('#quizResultTitle').textContent = title;
  $('#quizResultText').textContent = `${score}／${asked} 題 (${Math.round(accuracy * 100)}%)｜${getQuizDifficultyLabel(appState.quiz.difficulty)}`;
  $('#quizResultSheet').classList.remove('hidden');
  const hasWrong = (appState.quiz.wrongItems || []).length > 0;
  $('#quizWrongBtn').classList.toggle('hidden', !hasWrong);
  appState.today.quizWins += 1; saveState(); checkTaskRewards('quiz');
  if (asked > 0) adjustLevelFromSession(accuracy, (currentUnitObj() || {}).stage);
}
function startReviewQuiz() {
  const wrongIds = new Set(appState.today.wrongWordIds || []);
  let wrongWords = [];
  currentUnits().forEach(u => u.words.forEach(w => { if (wrongIds.has(w.id)) wrongWords.push(w); }));
  if (!wrongWords.length) {
    openBoarModal('assets/boar_rich_eyes.png', '🐗 山豬大王', '今天還沒有錯題！\n繼續練習來挑戰看看吧！🎉\n\nӨнөөдөр алдсан үг алга!\nДасгал хийгээд сорьж үзээрэй!');
    return;
  }
  stopMatch(); stopSpeech();
  appState.quiz.isReview = true; appState.quiz.difficulty = 'review'; appState.quiz.duration = 9999;
  appState.quiz.queue = shuffle(wrongWords); appState.quiz.reviewWordCount = wrongWords.length;
  appState.quiz.current = null; appState.quiz.asked = 0; appState.quiz.score = 0;
  appState.quiz.wrongItems = []; appState.quiz.onlyWrong = false; appState.quiz.remaining = 9999;
  appState.quiz.active = false;
  $('#quizResultSheet').classList.add('hidden');
  $('#quizCountdown').classList.remove('hidden');
  $('#quizTimerBox').classList.add('hidden');
  $('#quizTitle').textContent = '💔 錯題加強';
  showScreen('quizScreen');
  countdown($('#quizCountdown'), () => { appState.quiz.active = true; nextQuizQuestion(); });
}
function finishReviewQuiz() {
  stopQuiz();
  const asked = appState.quiz.asked, score = appState.quiz.score;
  $('#quizBoar').src = 'assets/boar_boba.png'; triggerBoarPop($('#quizBoar'));
  $('#quizResultTitle').textContent = '辛苦了！🧋';
  $('#quizResultText').textContent = `今天學會了很多新單字！\nИх хичээлээ!\n✅ ${score}／${asked} 題`;
  $('#quizResultSheet').classList.remove('hidden');
  $('#quizTimerBox').classList.remove('hidden');
  $('#quizTitle').textContent = '📖 閱讀';
  appState.quiz.isReview = false;
}

// ─── Match ────────────────────────────────────────────────────────────────────
function selectMatchWords(pairCount = 9) {
  const words = currentWords();
  const wrongs = words.filter(w => heartCount(w.id) > 0).sort((a, b) => heartCount(b.id) - heartCount(a.id));
  const recent = new Set(appState.match.roundHistory.slice(-2).flat());
  let picked = [...wrongs.slice(0, pairCount)];
  if (picked.length < pairCount) picked.push(...sample(words.filter(w => !picked.some(p => p.id === w.id) && !recent.has(w.id)), pairCount - picked.length));
  if (picked.length < pairCount) picked.push(...sample(words.filter(w => !picked.some(p => p.id === w.id)), pairCount - picked.length));
  return picked.slice(0, pairCount);
}
function buildMatchBoard() {
  const pc = matchPairCount();
  appState.match.pairCount = pc;
  const words = selectMatchWords(pc);
  appState.match.roundHistory.push(words.map(w => w.id));
  const zh = words.map(w => ({ key: w.id + '_zh', pair: w.id, text: zhPy(w.zh, w.pinyin), type: 'zh' }));
  const vi = shuffle(words).map(w => ({ key: w.id + '_vi', pair: w.id, text: mnHtml(w.vi), type: 'vi' }));
  appState.match.board = shuffle([...zh, ...vi]);
  appState.match.selected = null;
  appState.match.matched = 0;
}
function renderMatch() {
  const pc = appState.match.pairCount || 9;
  $('#matchBoard').innerHTML = appState.match.board.map(card => `
    <button class="match-card ${card.type} ${card.selected ? 'selected' : ''} ${card.matched ? 'correct' : ''}" data-match="${card.key}">${card.text}</button>
  `).join('');
  $('#matchProgressText').textContent = `${appState.match.matched} / ${pc}`;
}
function startMatch() {
  stopQuiz(); trackStudiedUnit(); buildMatchBoard(); renderMatch();
  appState.match.remaining = appState.match.duration;
  appState.match.active = false;
  $('#matchResultSheet').classList.add('hidden');
  showScreen('matchScreen');
  $('#matchCountdown').classList.remove('hidden');
  countdown($('#matchCountdown'), () => {
    appState.match.active = true; tickMatch();
    appState.match.timer = setInterval(tickMatch, 1000);
  });
}
function tickMatch() {
  const pct = Math.max(0, appState.match.remaining / appState.match.duration);
  $('#matchTimerText').textContent = `0:${String(appState.match.remaining).padStart(2, '0')}`;
  $('#matchTimerFill').style.width = `${pct * 100}%`;
  $('#matchTimerFill').classList.toggle('warn', appState.match.remaining <= 15);
  $('#matchTimerFill').classList.toggle('danger', appState.match.remaining <= 5);
  $('#matchTimerFill').classList.toggle('blink', appState.match.remaining <= 5);
  if (appState.match.remaining <= 0) return finishMatch(false, true);
  appState.match.remaining -= 1;
}
function stopMatch() { if (appState.match.timer) { clearInterval(appState.match.timer); appState.match.timer = null; } appState.match.active = false; }
function handleMatch(key) {
  if (!appState.match.active) return;
  const card = appState.match.board.find(c => c.key === key);
  if (!card || card.matched) return;
  if (!appState.match.selected) {
    appState.match.selected = card.key; card.selected = true; vibrate(12); renderMatch(); return;
  }
  const first = appState.match.board.find(c => c.key === appState.match.selected);
  if (!first || first.key === card.key) return;
  first.selected = false;
  if (first.pair === card.pair && first.type !== card.type) {
    markPracticed(card.pair); changeHeart(card.pair, -1);
    first.matched = true; card.matched = true; appState.match.matched += 1; vibrate(18);
    if (appState.match.matched === appState.match.pairCount) { renderMatch(); return finishMatch(true, false); }
  } else {
    if (!appState.today.wrongWordIds) appState.today.wrongWordIds = [];
    [first.pair, card.pair].forEach(id => { if (!appState.today.wrongWordIds.includes(id)) appState.today.wrongWordIds.push(id); });
    changeHeart(first.pair, +1); changeHeart(card.pair, +1); vibrate([30, 30, 30]);
  }
  appState.match.selected = null; renderMatch(); renderWordlist();
}
function finishMatch(success, timeout) {
  stopMatch(); triggerBoarPop($('#matchBoar'));
  if (success) {
    $('#matchBoar').src = 'assets/boar_rich_eyes.png';
    $('#matchResultTitle').textContent = '成功 / Амжилттай';
    $('#matchResultText').textContent = '山豬大王得到肉肉了！\nХаан мах авлаа!';
  } else if (timeout) {
    $('#matchBoar').src = 'assets/boar_confused_think.png';
    $('#matchResultTitle').textContent = '時間到 / Цаг дууслаа';
    $('#matchResultText').textContent = '差一點！再試一次！\nБараг л болчихлоо!';
  } else {
    $('#matchBoar').src = 'assets/boar_angry_cry_locked.png';
    $('#matchResultTitle').textContent = '失敗 / Бүтэлгүйтлээ';
    $('#matchResultText').textContent = '沒關係，再試一次！\nЗүгээр, дахин оролдоорой!';
  }
  $('#matchResultSheet').classList.remove('hidden');
  appState.today.matchWins += 1;
  if (success) appState.today.matchSuccesses = (appState.today.matchSuccesses || 0) + 1;
  saveState(); checkTaskRewards('match');
  if (!timeout) adjustLevelFromSession(success ? 1 : 0.3, (currentUnitObj() || {}).stage);
}

// ─── Choice games: 👂 聽力 (listen) & 🔀 句子重組 (sense) ─────────────────────────
// listen has two variants: text-options (default) and audio-options (tap each
// answer button to hear the Vietnamese TTS). sense has three variants:
// text-options (the original), sentence-reorder (drag Chinese tokens to match
// the Vietnamese), and cloze (pick the missing word from a Chinese sentence).
// Sentence variants pull from SENSE_SENTENCES — currently a starter library for
// A1+A2 only ("我先看看方向對不對"). Items targeting words outside the active
// segment are filtered out.
const cgState = {
  mode: 'listen', queue: [], current: null, currentItem: null,
  asked: 0, score: 0, total: 0, active: false, reorderPicked: [],
};
const CG_ROUND = 20;
const SENSE_ROUND = 10;
const SENSE_SENTENCES = (data.sentences || []);

function _cgSegHasBeginner() {
  // True if the active pool includes beginner vocabulary (prep / A1 / A2) so
  // the SENSE_SENTENCES targets can be found. We don't enforce a strict
  // segment match because grp_ / custom groups may mix stages.
  try {
    const ws = currentWords() || [];
    return ws.some(w => w.stage === 'H1' || w.stage === 'H2');
  } catch { return false; }
}
function _cgMatchZh(w, zh) {
  // data.js stores variants slash-combined (e.g.「爸爸/爸」「他/她」). Match the
  // target token against any variant.
  if (w.zh === zh) return true;
  if (w.zh && w.zh.indexOf('/') >= 0) return w.zh.split(/[/／]/).includes(zh);
  return false;
}
function _cgFindWordByZh(zh) {
  const words = currentWords() || [];
  return words.find(w => _cgMatchZh(w, zh)) || ALL_WORDS.find(w => _cgMatchZh(w, zh));
}

// Which sentences a player already had, per mode (sense / cloze): { key: timestamp }.
const SENT_SEEN_KEY = 'boarHskMnSentSeen';
let _sentSeen = null;
function _sentKey(s) { return s.wid + '|' + (s.zhs || s.zh).join(''); }
function _sentSeenMap(mode) {
  if (!_sentSeen) { try { _sentSeen = JSON.parse(localStorage.getItem(SENT_SEEN_KEY)) || {}; } catch (e) { _sentSeen = {}; } }
  return (_sentSeen[mode] = _sentSeen[mode] || {});
}
function _markSentSeen(mode, s) {
  _sentSeenMap(mode)[_sentKey(s)] = Date.now();
  try { localStorage.setItem(SENT_SEEN_KEY, JSON.stringify(_sentSeen)); } catch (e) {}
}
function startChoiceGame(mode) {
  stopQuiz(); stopMatch(); stopSpeech();
  const words = currentWords();
  if (words.length < 4) {
    openBoarModal('assets/boar_confused_think.png', '🐗 山豬大王', '這個單元單字太少，先換一個單元吧！\nЭнэ хичээлд үг цөөн байна, өөр хичээл сонгоорой!');
    return;
  }
  trackStudiedUnit();
  cgState.mode = mode;

  let queue = [];
  if (mode === 'sense' || mode === 'cloze' || mode === 'challenge') {
    // Sense = sentence-reorder using hand-crafted SENSE_SENTENCES whose
    // target word lives in the current unit. No procedural / template
    // sentences — every sentence is author-written for natural phrasing.
    const ids = new Set(words.map(w => w.id));
    SENSE_SENTENCES.forEach(s => {
      const w = s.wid && ids.has(s.wid) ? WORD_BY_ID[s.wid] : null;
      if (w) queue.push({ word: w, sentence: s, variant: mode === 'cloze' ? 'sense_cloze' : 'sense_reorder' });
    });
    if (!queue.length) {
      openBoarModal('assets/boar_confused_think.png', '🐗 山豬大王', '這個單元目前還沒有例句喔！\nЭнэ хичээлд жишээ өгүүлбэр алга байна!');
      return;
    }
    // Each round: 10 sentences. First choice = sentences this player has not had
    // yet in this mode (after that, the ones seen longest ago), and within that,
    // as many DIFFERENT words as possible. So 再玩一次 gives new sentences until the
    // unit's whole set has been played, then it cycles from the oldest.
    const seen = _sentSeenMap(mode);
    const items = shuffle(queue).map(it => ({ it, ts: seen[_sentKey(it.sentence)] || 0 }));
    const perWord = {};
    const picked = [];
    while (picked.length < SENSE_ROUND && items.length) {
      let best = 0;
      for (let k = 1; k < items.length; k++) {
        const x = items[k], y = items[best];
        const wx = perWord[x.it.word.id] || 0, wy = perWord[y.it.word.id] || 0;
        if (x.ts < y.ts || (x.ts === y.ts && wx < wy)) best = k;
      }
      const [got] = items.splice(best, 1);
      perWord[got.it.word.id] = (perWord[got.it.word.id] || 0) + 1;
      picked.push(got.it);
    }
    queue = picked;
    if (mode === 'challenge') {
      // 🏆 綜合挑戰: mix every question type in one round —
      // 3 句子重組 + 3 填空 + 2 聽句子 + 2 聽單字 (still one word per question).
      const kinds = shuffle(['sense_reorder', 'sense_reorder', 'sense_reorder', 'sense_cloze', 'sense_cloze', 'sense_cloze',
                             'listen_sent', 'listen_sent', 'listen_text', 'listen_text']);
      queue = queue.map((it, i) => kinds[i] === 'listen_text'
        ? { word: it.word, sentence: null, variant: 'listen_text' }
        : { ...it, variant: kinds[i] });
    }
  } else {
    // Listen — alternate two Chinese-listening variants every 3 questions:
    //   q1-3 listen_text  (🔊 Chinese audio → 4 Vietnamese text options)
    //   q4-6 listen_audio (Vietnamese text → 4 🎧 Chinese audio options)
    //   q7-9 listen_text, q10-12 listen_audio, … ⇒ roughly 1:1 ratio.
    const round = Math.min(CG_ROUND, words.length);
    const picked = shuffle(words).slice(0, round);
    queue = picked.map((word, i) => ({
      word,
      variant: (Math.floor(i / 3) % 2 === 0) ? 'listen_text' : 'listen_audio',
      sentence: null,
    }));
  }
  cgState.queue = shuffle(queue);
  cgState.total = cgState.queue.length;
  cgState.asked = 0; cgState.score = 0; cgState.active = false;
  cgState.currentItem = null; cgState.reorderPicked = [];
  cgState.lastAudioOpts = null;
  $('#cgTitle').textContent = ({ listen: '👂 聽力 / Сонсгол', cloze: '✏️ 填空 / Хоосон зай нөхөх',
    challenge: '🏆 綜合挑戰 / Холимог сорил' })[mode] || '🔀 句子重組 / Өгүүлбэр эвлүүлэх';
  cgState.byType = {};
  $('#cgResultSheet').classList.add('hidden');
  showScreen('choiceGameScreen');
  cgNext();
}
function cgSpeak() {
  const it = cgState.currentItem;
  if (it && it.variant === 'listen_sent' && it.sentence) { speakSequence([{ text: sentSpeakText(it.sentence), lang: 'zh-CN' }], null, 0.85); return; }
  const c = cgState.current; if (c) speakSequence([{ text: c.zh, lang: 'zh-CN' }], null, 0.85);
}

// Small self-hiding note at the bottom of the screen.
function showNote(msg) {
  let el = document.getElementById('appNote');
  if (!el) { el = document.createElement('div'); el.id = 'appNote'; el.className = 'app-note'; document.body.appendChild(el); }
  el.textContent = msg; el.classList.add('show');
  clearTimeout(showNote._t); showNote._t = setTimeout(() => el.classList.remove('show'), 2600);
}
function cgNext() {
  if (!cgState.queue.length) return cgFinish();
  const item = cgState.queue.shift();
  cgState.current = item.word;
  cgState.currentItem = item;
  cgState.asked += 1;
  cgState.active = true;
  cgState.reorderPicked = [];
  $('#cgProgress').textContent = `${cgState.asked} / ${cgState.total}`;
  $('#cgReveal').innerHTML = '';
  const oldFoot = $('#cgFooterReveal'); if (oldFoot) oldFoot.remove();

  const cur = item.word;
  const pool = currentWords().filter(w => w.id !== cur.id);
  if (item.sentence && /^(sense_reorder|sense_cloze|listen_sent)$/.test(item.variant)) _markSentSeen(cgState.mode, item.sentence);

  switch (item.variant) {
    case 'listen_audio': _cgRenderListenAudio(cur, pool); break;
    case 'listen_text':  _cgRenderListenText(cur, pool);  break;
    case 'sense_reorder':_cgRenderSenseReorder(item);     break;
    case 'sense_cloze':  _cgRenderSenseCloze(item, pool); break;
    case 'listen_sent':  _cgRenderListenSent(item);       break;
    case 'sense_text':
    default:             _cgRenderSenseText(cur, pool);   break;
  }
}

function _cgRenderListenText(cur, pool) {
  $('#cgPrompt').innerHTML = `<button class="cg-audio-btn" id="cgAudioBtn">🔊</button><div class="cg-hint">聽中文發音，選出正確意思<br>Хятад дуудлагыг сонсоод зөв утгыг сонго</div>`;
  const opts = shuffle([cur, ...sample(pool, 3)]);
  $('#cgOptions').innerHTML = opts.map(w => `<button class="quiz-option" data-cg="${w.id}">${mnHtml(w.vi)}</button>`).join('');
  $('#cgReplayBtn').classList.remove('hidden');
  const ab = $('#cgAudioBtn'); if (ab) ab.onclick = cgSpeak;
  setTimeout(cgSpeak, 250);
}
function _cgRenderListenSent(item) {
  // 聽句子: hear a Chinese sentence → pick its Mongolian meaning from four
  // sentences of this unit (each distractor practises a different word).
  const s = item.sentence;
  $('#cgPrompt').innerHTML = `<button class="cg-audio-btn" id="cgAudioBtn">🔊</button><div class="cg-hint">聽中文句子，選出正確意思<br>Хятад өгүүлбэрийг сонсоод зөв утгыг сонго</div>`;
  const ids = new Set(currentWords().map(w => w.id));
  const byWord = {};
  shuffle(SENSE_SENTENCES.filter(x => ids.has(x.wid) && x.wid !== s.wid && x.vi !== s.vi))
    .forEach(x => { if (!byWord[x.wid]) byWord[x.wid] = x; });
  const opts = shuffle([s, ...shuffle(Object.values(byWord)).slice(0, 3)]);
  $('#cgOptions').innerHTML = opts.map(x => `<button class="quiz-option cg-sent-opt" data-cg="${x.wid}">${mnHtml(x.vi)}</button>`).join('');
  $('#cgReplayBtn').classList.remove('hidden');
  $('#cgAudioBtn').onclick = cgSpeak;
  setTimeout(cgSpeak, 250);
}
function _cgRenderListenAudio(cur, pool) {
  // Reverse listening: show the Vietnamese MEANING as the prompt; the four
  // answer choices are each a 🎧 button that speaks a *Chinese* TTS sample.
  // User listens to each option and picks the Chinese word that matches the
  // displayed meaning. Tests Chinese pronunciation discrimination.
  $('#cgPrompt').innerHTML = `<div class="cg-meaning">${mnHtml(cur.vi)}</div><div class="cg-hint">聽四個中文發音，選出意思對的那個<br>Дөрвөн хятад дуудлагыг сонсоод утга нь таарахыг сонго</div>`;
  const opts = shuffle([cur, ...sample(pool, 3)]);
  cgState.lastAudioOpts = opts; // remember for wrong-answer reveal
  const letters = ['A', 'B', 'C', 'D'];
  $('#cgOptions').innerHTML = opts.map((w, i) =>
    `<div class="cg-audio-row" data-cg-row="${w.id}">
       <button class="cg-audio-play" data-cg-play="${i}">🎧 ${letters[i]}</button>
       <button class="quiz-option cg-audio-pick" data-cg="${w.id}">選 ${letters[i]} / Сонгох ${letters[i]}</button>
     </div>`
  ).join('');
  $$('#cgOptions .cg-audio-play').forEach((btn, i) => {
    btn.onclick = (e) => { e.preventDefault(); e.stopPropagation(); speakSequence([{ text: opts[i].zh, lang: 'zh-CN' }], null, 0.85); };
  });
  $('#cgReplayBtn').classList.add('hidden');
}
function _cgRenderSenseText(cur, pool) {
  $('#cgPrompt').innerHTML = `<div class="cg-meaning">${mnHtml(cur.vi)}</div><div class="cg-hint">選出對應的中文詞<br>Утгад нь тохирох хятад үгийг сонго</div>`;
  let distract = sample(pool.filter(w => w.pos && w.pos === cur.pos), 3);
  if (distract.length < 3) distract = distract.concat(sample(pool.filter(w => !distract.includes(w)), 3 - distract.length));
  const opts = shuffle([cur, ...distract]);
  $('#cgOptions').innerHTML = opts.map(w => `<button class="quiz-option cg-zh-opt" data-cg="${w.id}">${zhOptHtml(w)}</button>`).join('');
  $('#cgReplayBtn').classList.add('hidden');
}
function _cgRenderSenseReorder(item) {
  // Duolingo-style sentence reorder. Layout:
  //   ┌─ green card ────────────────────────────┐
  //   │  🔊   Зөв өгүүлбэр болгож эмхэл:           │
  //   │       <Vietnamese sentence>             │
  //   └─────────────────────────────────────────┘
  //   ┌─ dashed area ─ (picked tokens build up)─┐
  //   ┌─ green area  ─ (pool: remaining tokens)─┐
  //   [ 檢查 / Шалгах ]
  // After the user submits, this view replaces the submit row with a
  // success/fail footer + 繼續 / ҮРГЭЛЖЛҮҮЛЭХ button (no auto-advance).
  const s = item.sentence;
  $('#cgPrompt').innerHTML =
    `<div class="cg-sent-card">
       <div class="cg-sent-vi">
         <div class="cg-sent-label">排成正確的句子 / Зөв өгүүлбэр болгож эмхэл:</div>
         <div class="cg-sent-text">${mnHtml(s.vi)}</div>
       </div>
     </div>`;

  const tokens = shuffle(s.zh.slice().map((t, i) => ({ t, p: (s.py || [])[i] || '', key: 'k' + i })));
  $('#cgOptions').innerHTML =
    `<div class="cg-reorder-built${sentPyOn() ? ' py-on' : ''}" id="cgReorderBuilt" data-empty="點下方詞按順序組句 / Доорх үгсийг дарна уу"></div>
     <div class="cg-reorder-pool${sentPyOn() ? ' py-on' : ''}" id="cgReorderPool">
       ${tokens.map(tt => `<button class="cg-reorder-tok" data-tok-key="${tt.key}" data-tok="${tt.t}">${zhTokHtml(tt.t, tt.p)}</button>`).join('')}
     </div>
     <button class="cg-reorder-submit" id="cgReorderSubmit" disabled>檢查 / Шалгах</button>`;
  $('#cgReplayBtn').classList.add('hidden');

  const built = $('#cgReorderBuilt');
  $$('#cgReorderPool .cg-reorder-tok').forEach(srcBtn => {
    srcBtn.onclick = (e) => {
      e.preventDefault();
      if (!cgState.active || srcBtn.classList.contains('cg-tok-hidden')) return;
      // Move into built area: hide pool tile, create a matching built tile.
      srcBtn.classList.add('cg-tok-hidden');
      cgState.reorderPicked.push(srcBtn.dataset.tok);
      const builtTok = document.createElement('button');
      builtTok.type = 'button';
      builtTok.className = 'cg-reorder-tok cg-reorder-built-tok';
      builtTok.dataset.tok = srcBtn.dataset.tok;
      builtTok.dataset.tokKey = srcBtn.dataset.tokKey;
      builtTok.innerHTML = srcBtn.innerHTML;
      builtTok.onclick = (ev) => {
        ev.preventDefault();
        if (!cgState.active) return;
        // Return to pool: remove built tile, un-hide source.
        const idx = cgState.reorderPicked.indexOf(builtTok.dataset.tok);
        if (idx >= 0) cgState.reorderPicked.splice(idx, 1);
        builtTok.remove();
        srcBtn.classList.remove('cg-tok-hidden');
        $('#cgReorderSubmit').disabled = cgState.reorderPicked.length !== s.zh.length;
      };
      built.appendChild(builtTok);
      $('#cgReorderSubmit').disabled = cgState.reorderPicked.length !== s.zh.length;
    };
  });
  $('#cgReorderSubmit').onclick = () => {
    if (!cgState.active) return;
    const target = s.zh.join(' ');
    const got = cgState.reorderPicked.join(' ');
    cgAnswer(got === target || _cgTimeSwapOk(cgState.reorderPicked, s) ? '__reorder_ok__' : '__reorder_bad__');
  };
}
// 「今天我很忙」and「我今天很忙」are both correct: accept the answer when it only
// differs from the model sentence by swapping the first two tokens and one of
// them is a time word.
const TIME_WORDS = new Set(['今天','明天','昨天','今年','明年','去年','早上','上午','中午','下午','晚上','白天',
  '现在','星期日','星期天','星期六','周末','下个月','上个星期','后天','前天','平时','最近','以后','刚才','每天','明天早上']);
function _cgTimeSwapOk(picked, s) {
  const tgt = s.zh, simp = s.zhs || s.zh;
  if (picked.length !== tgt.length || picked.length < 3) return false;
  if (picked[0] !== tgt[1] || picked[1] !== tgt[0]) return false;
  if (picked.slice(2).join(' ') !== tgt.slice(2).join(' ')) return false;
  return TIME_WORDS.has(simp[0]) || TIME_WORDS.has(simp[1]);
}
function _cgRenderSenseCloze(item, pool) {
  // 填空: Mongolian sentence card (with 🔊) → Chinese sentence with the target
  // word blanked → four word tiles. The right tile shows the word exactly as it
  // appears in the sentence; distractors are other words (same part of speech
  // first) that are not already in the sentence and don't look the same.
  const s = item.sentence;
  const ti = s.zh.indexOf(s.target);
  cgState.clozeIdx = ti;
  const clozeZh = s.zh.map((t, i) => i === ti
    ? `<span class="foot-tok cg-cloze-slot"><span class="tok-py">&nbsp;</span><span class="cg-cloze-blank">＿＿</span></span>${punctTokHtml(s, i)}`
    : `<span class="foot-tok">${zhTokHtml(t, (s.py || [])[i])}</span>${punctTokHtml(s, i)}`).join('');
  $('#cgPrompt').innerHTML =
    `<div class="cg-sent-card">
       <div class="cg-sent-vi">
         <div class="cg-sent-label">選出正確的詞填入空格 / Хоосон зайд тохирох үгийг сонго:</div>
         <div class="cg-sent-text">${mnHtml(s.vi)}</div>
       </div>
     </div>
     <div class="cg-cloze-sentence">${clozeZh}</div>`;

  const cur = item.word;
  const first = (x) => String(x || '').split('/')[0].trim();
  const inSent = new Set(s.zh.concat(s.zhs || []));
  // skip near-synonyms: any distractor sharing a Mongolian meaning with the answer
  const senses = (v) => String(v || '').toLowerCase().split(/[,;，；/()（）]+/).map(x => x.trim()).filter(x => x.length > 1);
  const curSenses = new Set(senses(cur.vi));
  const ok = (w) => w.id !== cur.id && first(w.zh) !== s.target && !inSent.has(first(w.zh)) &&
    !cur.zh.split('/').map(x => x.trim()).includes(first(w.zh)) &&
    !senses(w.vi).some(x => curSenses.has(x));
  const unitPool = pool.filter(ok);
  let distract = sample(unitPool.filter(w => w.pos && w.pos === cur.pos), 3);
  const seen = new Set(distract.map(w => first(w.zh)));
  const addFrom = (arr) => shuffle(arr).forEach(w => {
    if (distract.length < 3 && !seen.has(first(w.zh))) { distract.push(w); seen.add(first(w.zh)); }
  });
  addFrom(unitPool);
  if (distract.length < 3) addFrom(ALL_WORDS.filter(ok));
  const opts = shuffle([
    { id: cur.id, zh: s.target, py: (s.py || [])[ti] || first(cur.pinyin) },
    ...distract.map(w => ({ id: w.id, zh: first(w.zh), py: first(w.pinyin) })),
  ]);
  $('#cgOptions').innerHTML = opts.map(o =>
    `<button class="quiz-option cg-zh-opt" data-cg="${o.id}">${o.zh}${o.py ? `<span class="opt-py">${o.py}</span>` : ''}</button>`).join('');
  $('#cgReplayBtn').classList.add('hidden');
}

function cgAnswer(id) {
  if (!cgState.active || !cgState.current) return;
  cgState.active = false;
  const word = cgState.current;
  const item = cgState.currentItem || { variant: cgState.mode };

  let correct;
  if (item.variant === 'sense_reorder') {
    correct = id === '__reorder_ok__';
  } else {
    correct = id === word.id;
    $$('#cgOptions .quiz-option').forEach(btn => {
      if (btn.dataset.cg === word.id) btn.classList.add('correct');
      if (btn.dataset.cg === id && !correct) btn.classList.add('wrong');
      btn.disabled = true;
    });
  }
  markPracticed(word.id);
  const tally = (cgState.byType = cgState.byType || {});
  tally[item.variant] = tally[item.variant] || [0, 0];
  tally[item.variant][1] += 1; if (correct) tally[item.variant][0] += 1;
  if (correct) { cgState.score += 1; changeHeart(word.id, -1); vibrate(18); }
  else {
    changeHeart(word.id, +1);
    if (!appState.today.wrongWordIds) appState.today.wrongWordIds = [];
    if (!appState.today.wrongWordIds.includes(word.id)) appState.today.wrongWordIds.push(word.id);
    vibrate([30, 30, 30]);
  }
  $('#cgReplayBtn').classList.add('hidden');
  saveState();

  // Sentence games — Duolingo-style footer (sentence + 逐字講解) + 繼續 button.
  if (item.variant === 'sense_cloze') {
    const slot = $('#cgPrompt .cg-cloze-slot');
    const s = item.sentence, ti = cgState.clozeIdx;
    if (slot && s) { slot.classList.add(correct ? 'filled-ok' : 'filled-bad'); slot.innerHTML = zhTokHtml(s.zh[ti], (s.py || [])[ti] || '&nbsp;'); }
  }
  if (item.variant === 'sense_reorder' || item.variant === 'sense_cloze' || item.variant === 'listen_sent') {
    _cgShowSentenceFooter(correct, item, word);
    return;
  }
  // Listen audio + wrong — show detailed reveal of all 4 options.
  if (item.variant === 'listen_audio' && !correct) {
    _cgShowListenAudioReveal(item, word, id);
    return;
  }
  // Other variants — keep the inline reveal + auto-advance.
  let revealHtml = `<div class="cg-rev-zh">${word.zh}</div><div class="cg-rev-py">${word.pinyin || ''}</div><div class="cg-rev-vi">${mnHtml(word.vi)}</div>`;
  $('#cgReveal').innerHTML = revealHtml;
  setTimeout(cgNext, 1300);
}

function _cgShowSentenceFooter(correct, item, word) {
  // Hide the submit button; show the sticky Duolingo-style footer with:
  //   ✓/✗ message + correct Chinese sentence + word's vi/pinyin
  //   🔊 button (plays the FULL Chinese sentence on tap)
  //   繼續 / ҮРГЭЛЖЛҮҮЛЭХ button
  // We do NOT auto-speak Chinese on reveal — only on explicit tap.
  const submit = $('#cgReorderSubmit');
  if (submit) submit.style.display = 'none';
  const sentZhJoined = item.sentence ? item.sentence.zh.join(' ') : '';
  const sentVi = item.sentence ? item.sentence.vi : '';
  const msgLine = correct
    ? '<span class="cg-foot-icon">✓</span> 答對了 / Зөв байна!'
    : '<span class="cg-foot-icon">✗</span> 正確答案 / Зөв хариулт';
  const html =
    `<div class="cg-foot-msg">${msgLine}</div>` +
    (sentZhJoined ? `<div class="cg-foot-sent${sentPyOn() ? ' py-on' : ''}">${item.sentence.zh.map((t, i) => `<span class="foot-tok">${zhTokHtml(t, (item.sentence.py || [])[i])}</span>${punctTokHtml(item.sentence, i)}`).join('')}</div>` : '') +
    (sentVi ? `<div class="cg-foot-meta">${mnHtml(sentVi)}</div>` : '') +
    `<div class="cg-foot-actions">
       <button class="cg-foot-listen" id="cgFootListen" type="button">🔊 聽中文句子 / Өгүүлбэр сонсох</button>
       <button class="cg-continue-btn" id="cgContinueBtn" type="button">繼續 / ҮРГЭЛЖЛҮҮЛЭХ</button>
     </div>` +
    // 逐字講解: every word of the sentence with pinyin + Mongolian (tap a row to hear it)
    (item.sentence && item.sentence.mn
      ? `<div class="cg-gloss"><div class="cg-gloss-title">逐字講解 / Үг бүрийн тайлбар</div>${
          item.sentence.zh.map((t, i) => `<button type="button" class="cg-gloss-row" data-gi="${i}">
            <span class="g-zh">${t}</span><span class="g-py">${(item.sentence.py || [])[i] || ''}</span>
            <span class="g-mn">${mnHtml(item.sentence.mn[i] || '', true)}</span></button>`).join('')}</div>`
      : '');
  let foot = $('#cgFooterReveal');
  if (!foot) {
    foot = document.createElement('div');
    foot.id = 'cgFooterReveal';
    const opts = $('#cgOptions');
    if (opts && opts.parentNode) opts.parentNode.appendChild(foot);
  }
  foot.className = 'cg-foot ' + (correct ? 'ok' : 'bad');
  foot.innerHTML = html;
  $('#cgFootListen').onclick = () => {
    // Speak the full Chinese sentence (joined without spaces for natural TTS).
    if (item.sentence) speakSequence([{ text: sentSpeakText(item.sentence), lang: 'zh-CN' }], null, 0.85);
  };
  $$('#cgFooterReveal .cg-gloss-row').forEach(b => {
    b.onclick = () => {
      const src = item.sentence.zhs || item.sentence.zh;   // speak the simplified form
      speakSequence([{ text: src[+b.dataset.gi], lang: 'zh-CN' }], null, 0.85);
    };
  });
  $('#cgContinueBtn').onclick = () => { stopSpeech(); foot.remove(); cgNext(); };
  requestAnimationFrame(() => { const act = foot.querySelector('.cg-foot-actions'); if (act) act.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); });
}

function _cgShowListenAudioReveal(item, word, pickedId) {
  // Wrong answer on listen_audio — replace the options panel with a detailed
  // reveal showing each of the 4 options' Chinese / pinyin / Vietnamese, plus
  // a 🎧 button per row so the user can re-listen. Adds a ҮРГЭЛЖЛҮҮЛЭХ button.
  const opts = cgState.lastAudioOpts || [word];
  const letters = ['A', 'B', 'C', 'D'];
  $('#cgOptions').innerHTML = opts.map((w, i) => {
    const klass = (w.id === word.id) ? 'is-correct' : (w.id === pickedId ? 'is-picked' : '');
    return `<div class="cg-audio-rev ${klass}">
              <button class="cg-audio-play" data-i="${i}" type="button">🎧 ${letters[i]}</button>
              <div class="cg-audio-rev-info">
                <div class="cg-audio-rev-zh">${w.zh} ${w.id === word.id ? '✓' : (w.id === pickedId ? '✗' : '')}</div>
                <div class="cg-audio-rev-py">${w.pinyin || ''}</div>
                <div class="cg-audio-rev-vi">${mnHtml(w.vi)}</div>
              </div>
            </div>`;
  }).join('') +
  `<button class="cg-continue-btn cg-continue-bad" id="cgContinueBtn" type="button">繼續 / ҮРГЭЛЖЛҮҮЛЭХ</button>`;
  // Re-wire 🎧 buttons to speak Chinese
  $$('#cgOptions .cg-audio-play').forEach((btn, i) => {
    btn.onclick = (e) => { e.preventDefault(); speakSequence([{ text: opts[i].zh, lang: 'zh-CN' }], null, 0.85); };
  });
  $('#cgContinueBtn').onclick = () => { stopSpeech(); cgNext(); };
}
function cgFinish() {
  cgState.active = false;
  const acc = cgState.total ? cgState.score / cgState.total : 0;
  const pct = Math.round(acc * 100);
  let title, boar;
  if (acc === 1) { title = '太完美了！🌟\nТөгс!'; boar = 'assets/boar_study_victory.png'; }
  else if (acc >= 0.8) { title = '很棒喔！🎉\nГайхалтай!'; boar = 'assets/boar_rich_eyes.png'; }
  else if (acc >= 0.5) { title = '再加油！💪\nХичээгээрэй!'; boar = 'assets/boar_confused_think.png'; }
  else { title = '多練習會更好 🐗\nДахиад давтаарай!'; boar = 'assets/boar_angry_cry_locked.png'; }
  $('#cgBoar').src = boar; triggerBoarPop($('#cgBoar'));
  $('#cgResultTitle').textContent = title;
  $('#cgResultText').textContent = `${cgState.score}／${cgState.total} 題 (${pct}%)`;
  if (cgState.mode === 'challenge') {
    const names = { sense_reorder: '🔀 句子重組', sense_cloze: '✏️ 填空', listen_sent: '👂 聽句子', listen_text: '🔊 聽單字' };
    const rows = Object.keys(names).filter(k => cgState.byType[k])
      .map(k => `<div class="cg-type-row"><span>${names[k]}</span><b>${cgState.byType[k][0]} / ${cgState.byType[k][1]}</b></div>`).join('');
    $('#cgResultText').innerHTML += `<div class="cg-type-sum">${rows}</div>`;
  }
  $('#cgResultSheet').classList.remove('hidden');
  saveState();
  adjustLevelFromSession(acc, (currentUnitObj() || {}).stage);
}
function stopChoiceGame() { cgState.active = false; stopSpeech(); }

// ─── 📝 句子學習卡: browse the unit's example sentences (study, no scoring) ────
// Each card: target word chip, the Chinese sentence (pinyin above when 顯示拼音
// is on, target word highlighted), 🔊 normal / 🐢 slow audio, and a 👀 button
// that reveals the Mongolian meaning + 逐字講解. Default order follows the
// unit's word order; 🔀 switches to a random order.
const scState = { list: [], idx: 0, random: false, shown: false };
function _scBuildList() {
  const words = currentWords();
  const order = {}; words.forEach((w, i) => { order[w.id] = i; });
  let list = SENSE_SENTENCES.filter(s => s.wid && order[s.wid] != null);
  list = scState.random ? shuffle(list) : list.slice().sort((a, b) => order[a.wid] - order[b.wid]);
  scState.list = list;
}
function startSentCards() {
  stopQuiz(); stopMatch(); stopSpeech();
  scState.random = false;
  _scBuildList();
  if (!scState.list.length) {
    openBoarModal('assets/boar_confused_think.png', '🐗 山豬大王', '這個單元目前還沒有例句喔！\nЭнэ хичээлд жишээ өгүүлбэр алга байна!');
    return;
  }
  trackStudiedUnit();
  scState.idx = 0; scState.shown = false;
  showScreen('sentCardScreen');
  document.body.scrollTop = 0; document.documentElement.scrollTop = 0;
  renderSentCard(true);
}
function _scSpeak(rate) {
  const s = scState.list[scState.idx]; if (!s) return;
  speakSequence([{ text: sentSpeakText(s), lang: 'zh-CN' }], null, rate);
}
function renderSentCard(autoSpeak) {
  const s = scState.list[scState.idx]; if (!s) return;
  const w = WORD_BY_ID[s.wid] || {};
  const ti = s.zh.indexOf(s.target);
  $('#scProgress').textContent = `${scState.idx + 1} / ${scState.list.length}`;
  $('#scShuffleBtn').textContent = scState.random ? '🔢 依順序 / Дарааллаар' : '🔀 隨機 / Холих';
  $('#scPyBtn').classList.toggle('on', sentPyOn());
  const sent = s.zh.map((t, i) =>
    `<span class="foot-tok${i === ti ? ' sc-target' : ''}">${zhTokHtml(t, (s.py || [])[i])}</span>${punctTokHtml(s, i)}`).join('');
  const gloss = s.mn
    ? `<div class="cg-gloss"><div class="cg-gloss-title">逐字講解 / Үг бүрийн тайлбар</div>${
        s.zh.map((t, i) => `<button type="button" class="cg-gloss-row" data-gi="${i}">
          <span class="g-zh">${t}</span><span class="g-py">${(s.py || [])[i] || ''}</span>
          <span class="g-mn">${mnHtml(s.mn[i] || '', true)}</span></button>`).join('')}</div>`
    : '';
  $('#scCard').innerHTML =
    `<div class="sc-word">🎯 <b>${(w.zh || s.target)}</b><span class="sc-word-py">${w.pinyin || ''}</span><span class="sc-word-mn">${mnHtml(w.vi || '', true)}</span></div>
     <div class="sc-sent">${sent}</div>
     <div class="sc-audio">
       <button class="sc-audio-btn" id="scPlay" type="button">🔊 聽 / Сонсох</button>
       <button class="sc-audio-btn" id="scSlow" type="button">🐢 慢速 / Удаан</button>
     </div>
     <button class="sc-reveal-btn${scState.shown ? ' hidden' : ''}" id="scReveal" type="button">👀 看意思 / Утгыг харах</button>
     <div class="sc-meaning${scState.shown ? '' : ' hidden'}" id="scMeaning">
       <div class="sc-mn">${mnHtml(s.vi)}</div>
       ${gloss}
     </div>`;
  $('#scPlay').onclick = () => _scSpeak(0.85);
  $('#scSlow').onclick = () => _scSpeak(0.55);
  $('#scReveal').onclick = () => {
    scState.shown = true;
    $('#scReveal').classList.add('hidden'); $('#scMeaning').classList.remove('hidden');
  };
  $$('#scCard .cg-gloss-row').forEach(b => {
    b.onclick = () => speakSequence([{ text: (s.zhs || s.zh)[+b.dataset.gi], lang: 'zh-CN' }], null, 0.85);
  });
  $('#scPrevBtn').disabled = scState.idx === 0;
  $('#scNextBtn').textContent = scState.idx === scState.list.length - 1 ? '完成 / Дууслаа ✓' : '下一句 / Дараах ›';
  $('#scCard').scrollTop = 0;
  if (autoSpeak && appState.settings.zhAudio) setTimeout(() => _scSpeak(0.85), 250);
}
function scGo(delta) {
  const n = scState.idx + delta;
  if (n < 0) return;
  if (n >= scState.list.length) {
    stopSpeech();
    openBoarModal('assets/boar_study_victory.png', '🐗 山豬大王',
      `這個單元的 ${scState.list.length} 個句子都看完了！\nЭнэ хичээлийн ${scState.list.length} өгүүлбэрийг бүгдийг нь үзлээ!`);
    scState.idx = 0; scState.shown = false; renderSentCard(false);
    return;
  }
  scState.idx = n; scState.shown = false;
  renderSentCard(true);
}

// ─── Modals ───────────────────────────────────────────────────────────────────
function openWrongModal() {
  const wrongs = appState.quiz.wrongItems;
  $('#wrongList').innerHTML = wrongs.length
    ? wrongs.map(w => `<div class="word-item card"><div class="word-main">${w.zh}</div><div class="word-pinyin">${w.pinyin}</div><div class="word-vi">${mnHtml(w.vi)}</div></div>`).join('')
    : '<p>沒有錯題</p>';
  $('#wrongModal').classList.remove('hidden');
}
function closeWrongModal() { $('#wrongModal').classList.add('hidden'); }
function openBoarModal(img, title, text, btnText = '好 / OK') {
  $('#boarModalImg').src = img;
  $('#boarModalTitle').textContent = title || 'Зэрлэг гахайн хаан\n山豬大王';
  $('#boarModalText').textContent = text;
  $('#closeBoarBtn').textContent = btnText;
  $('#boarModal').classList.remove('hidden');
}
function closeBoarModal() { $('#boarModal').classList.add('hidden'); }
function openSettings() {
  $('#pinyinToggle').checked = appState.settings.showPinyinFront;
  $('#directionToggle').checked = appState.settings.reverseDirection;
  $('#zhAudioToggle').checked = appState.settings.zhAudio;
  $('#viAudioToggle').checked = appState.settings.viAudio;
  $('#romanToggle').checked = !!appState.settings.showRoman;
  $('#tradToggle').checked = !!appState.settings.trad;
  $('#hapticToggle').checked = appState.settings.haptic;
  $('#settingsSheet').classList.remove('hidden');
}
function closeSettings() { $('#settingsSheet').classList.add('hidden'); }

// ─── Progress / streak ────────────────────────────────────────────────────────
function markPracticed(id) {
  const t = appState.today;
  if (!t.newWordIds) t.newWordIds = [];
  if (!t.reviewedWordIds) t.reviewedWordIds = [];
  if (!t.reviewedUnits) t.reviewedUnits = [];
  if (!t.newWordIds.includes(id) && !t.reviewedWordIds.includes(id)) {
    if (appState.practiced[id]) {
      // Already learned before today → counts as a review
      t.reviewedWordIds.push(id);
      if (!t.reviewedUnits.includes(appState.currentUnit)) t.reviewedUnits.push(appState.currentUnit);
    } else {
      // First time ever → a newly learned word
      appState.practiced[id] = true;
      t.newWordIds.push(id);
    }
    saveState();
  }
}
function trackStudiedUnit() {
  if (!appState.today.studiedUnits) appState.today.studiedUnits = [];
  if (!appState.today.studiedUnits.includes(appState.currentUnit)) {
    appState.today.studiedUnits.push(appState.currentUnit); saveState();
  }
  noteUnitStudied(appState.level, appState.currentUnit);
}

// ─── Spaced repetition (記憶曲線間隔複習，每單元複習 6 次) ──────────────────────
const SRS_INTERVALS = [1, 2, 4, 7, 15, 30]; // days after first learn; 6 reviews
const SRS_MAX = SRS_INTERVALS.length;
function srsKey(level, unit) { return level + ':' + unit; }
function dateAddDays(dateStr, n) { const d = new Date(dateStr + 'T00:00:00'); d.setDate(d.getDate() + n); return fmtDateStr(d); }
function srsNextDue(rec) {
  const done = (rec.reviews || []).length;
  return done >= SRS_MAX ? null : dateAddDays(rec.firstDate, SRS_INTERVALS[done]);
}
function srsStatus(level, unit) {
  const rec = (appState.reviews || {})[srsKey(level, unit)];
  if (!rec) return { learned: false, count: 0, due: false, complete: false };
  const due = srsNextDue(rec);
  const today = initToday().date;
  return {
    learned: true, count: (rec.reviews || []).length,
    complete: (rec.reviews || []).length >= SRS_MAX,
    due: !!due && today >= due,
  };
}
function noteUnitStudied(level, unit) {
  if (level == null || unit == null) return;
  if (!appState.reviews) appState.reviews = {};
  const key = srsKey(level, unit);
  const today = initToday().date;
  let rec = appState.reviews[key];
  if (!rec) {                                  // first time → "learned" (review 0)
    appState.reviews[key] = { firstDate: today, reviews: [], lastDate: today };
    saveState();
    return;
  }
  if ((rec.reviews || []).length < SRS_MAX && rec.lastDate !== today) {
    const due = srsNextDue(rec);               // only count a review once it's due (keeps spacing)
    if (due && today >= due) { rec.reviews.push(today); rec.lastDate = today; saveState(); }
  }
}
// Units due for review today (across everything the learner has started)
function dueReviewsToday() {
  const today = initToday().date;
  let n = 0;
  Object.values(appState.reviews || {}).forEach(rec => {
    if ((rec.reviews || []).length >= SRS_MAX) return;
    const due = srsNextDue(rec);
    if (due && today >= due) n++;
  });
  return n;
}
function unitFamiliarity(unitId) {
  const unit = currentUnits().find(u => u.unit === unitId);
  if (!unit) return 0;
  const known = unit.words.filter(w => appState.practiced[w.id] && (appState.hearts[w.id] || 0) === 0).length;
  return Math.round((known / unit.words.length) * 100);
}
function updateStreak() {
  const today = initToday().date;
  if (appState.streak.lastDate === today) return;
  const yesterday = new Date(); yesterday.setDate(yesterday.getDate() - 1);
  const yDate = yesterday.toISOString().slice(0, 10);
  appState.streak.count = appState.streak.lastDate === yDate ? appState.streak.count + 1 : 1;
  appState.streak.lastDate = today;
  appState.streak.best = Math.max(appState.streak.best || 0, appState.streak.count);
  saveState();
}
function updateStudyTime() {
  const now = Date.now();
  const todayDate = initToday().date;
  if (appState.today.date !== todayDate) { appState.today = initToday(); saveState(); }
  const delta = Math.min(5, Math.floor((now - appState.study.lastTick) / 1000));
  if (delta > 0) { appState.today.seconds += delta; appState.study.lastTick = now; updateStreak(); saveState(); }
  const mins = Math.floor(appState.today.seconds / 60);
  if (appState.currentScreen === 'achievementScreen') renderAchievement();
  if (mins >= 15 && !appState.today.milestoneShown) {
    appState.today.milestoneShown = true;
    const opts = ['我會繼續加油的！💪\nБи цаашид хичээнэ!', '我是最棒的！🌟\nБи хамгийн шилдэг нь!', '繼續衝！🔥\nҮргэлжлүүлье!'];
    openBoarModal('assets/boar_study_victory.png', '🐗 山豬大王說', '今天學習了15分鐘！你好棒喔！🌟\n\nӨнөөдөр чи 15 минут хичээллэлээ!\nЧи үнэхээр гайхалтай!', opts[Math.floor(Math.random() * opts.length)]);
  }
}
function checkTaskRewards(source) {
  const messages = [];
  if (source === 'quiz') {
    if ((appState.today.perfectQuizDone || 0) === 1) messages.push('💎 Уншлагын даалгаврыг төгс биелүүллээ!');
    if ((appState.today.goodQuizCount || 0) === 3) messages.push('💎 Уншлага ≥80% даалгавар биелэв!');
  }
  if (source === 'match' && (appState.today.matchSuccesses || 0) === 3) messages.push('💎 Хослуулах даалгавар биелэв!');
  if (messages.length) openBoarModal('assets/boar_study_victory.png', 'Зэрлэг гахайн хаан\n山豬大王', '眼睛發亮！拿到鑽石了！\n' + messages.join('\n'));
}

// ─── Achievement ──────────────────────────────────────────────────────────────
function formatDate() {
  const now = new Date();
  const viDays = ['Ням', 'Даваа', 'Мягмар', 'Лхагва', 'Пүрэв', 'Баасан', 'Бямба'];
  return `${viDays[now.getDay()]}, ${now.getDate()}/${now.getMonth() + 1}`;
}
function renderEmojiProgress(containerId, emoji, done, goal) {
  const el = document.getElementById(containerId); if (!el) return;
  let html = '';
  for (let i = 0; i < goal; i++) html += `<span class="emoji-prog${i < done ? ' earned' : ''}">${emoji}</span>`;
  el.innerHTML = html;
}
function renderUnitProgress() {
  const studied = (appState.today.studiedUnits || []).slice(-2);
  const section = document.getElementById('unitProgressSection');
  if (!section) return;
  if (!studied.length) { section.innerHTML = ''; return; }
  section.innerHTML = `<div class="unit-prog-title">📚 Өнөөдөр үзсэн хичээл</div>` + studied.map(uid => {
    const unit = currentUnits().find(u => u.unit === uid);
    const fam = unitFamiliarity(uid);
    const label = unit ? mnHtml(unit.labelVi, true) : 'Бүлэг ' + uid;
    return `<div class="unit-prog-item">
      <div class="unit-prog-label">
        <button class="unit-prog-link" data-goto-unit="${uid}">${label} ↗</button>
        <span>${fam}%</span>
      </div>
      <div class="unit-prog-track"><div class="unit-prog-fill" style="width:${fam}%"></div></div>
    </div>`;
  }).join('');
  // bind click after render
  section.querySelectorAll('[data-goto-unit]').forEach(btn => {
    btn.onclick = () => {
      appState.currentUnit = Number(btn.dataset.gotoUnit);
      saveState();
      showScreen('homeScreen');
      renderHome();
    };
  });
}
function renderAchievement() {
  const mins = Math.floor(appState.today.seconds / 60);
  const t1 = Math.min(appState.today.perfectQuizDone || 0, 1);
  const t2 = Math.min(appState.today.goodQuizCount || 0, 3);
  const t3 = Math.min(appState.today.matchSuccesses || 0, 3);
  const diamonds = (t1 >= 1 ? 1 : 0) + (t2 >= 3 ? 1 : 0) + (t3 >= 3 ? 1 : 0);
  $('#todayStudyText').innerHTML = `⏱ <b>${mins}</b> минут`;
  if ($('#diamondRow')) $('#diamondRow').innerHTML = '<span>💎</span>'.repeat(diamonds) + '<span style="filter:grayscale(1) opacity(0.25)">💎</span>'.repeat(3 - diamonds);
  renderEmojiProgress('missionTask1Emojis', '🍗', t1, 1);
  renderEmojiProgress('missionTask2Emojis', '🥩', t2, 3);
  renderEmojiProgress('missionTask3Emojis', '🍖', t3, 3);
  document.getElementById('missionTask1').classList.toggle('done', t1 >= 1);
  document.getElementById('missionTask2').classList.toggle('done', t2 >= 3);
  document.getElementById('missionTask3').classList.toggle('done', t3 >= 3);
  $('#achievementBoar').src = diamonds >= 3 ? 'assets/boar_study_victory.png' : diamonds >= 1 ? 'assets/boar_rich_eyes.png' : 'assets/boar_confused_think.png';
  const streakEl = document.getElementById('streakRow');
  if (streakEl) {
    const s = appState.streak.count || 0;
    streakEl.innerHTML = s >= 2 ? `🔥 <b>${s}</b> өдөр дараалан / 連續 <b>${s}</b> 天` : `🌱 Эхний өдөр / 第一天`;
  }
  document.getElementById('achieveDate').textContent = formatDate();
  const titleEl = document.getElementById('achieveTitle');
  if (titleEl && document.activeElement !== titleEl) titleEl.value = appState.today.sessionTitle || '';
  renderUnitProgress();
}

// ─── Countdown ────────────────────────────────────────────────────────────────
function countdown(target, done) {
  let n = 3; target.textContent = '3';
  const t = setInterval(() => {
    n -= 1;
    if (n === 0) { target.innerHTML = '<div class="cd-start">開始<small>Эхэлье!</small></div>'; return; }
    if (n < 0) { clearInterval(t); target.classList.add('hidden'); done(); return; }
    target.textContent = String(n);
  }, 700);
}

// ─── Vibrate ──────────────────────────────────────────────────────────────────
function vibrate(pattern) { if (appState.settings.haptic && navigator.vibrate) navigator.vibrate(pattern); }

// ─── Bind events ─────────────────────────────────────────────────────────────
function bindEvents() {
  // Level cards are generated dynamically in renderLevelScreen (each binds its own click).
  // Level indicator (go back to level select)
  $('#levelIndicatorBtn').onclick = () => { showScreen('levelScreen'); renderLevelScreen(); };

  // Unit change → open visual unit grid
  $('#unitChangeBtn').onclick = () => { showScreen('unitGridScreen'); renderUnitGrid(); };

  // Dock
  $$('.dock-btn').forEach(btn => btn.onclick = () => {
    const dock = btn.dataset.dock;
    if (dock === 'review') { openReviewScreen(); return; }
    const map = { home: 'homeScreen', achievement: 'achievementScreen', help: 'helpScreen', history: 'historyScreen' };
    if (dock === 'help') renderHelp();
    if (dock === 'history') renderHistory();
    showScreen(map[dock]);
  });

  $$('[data-action="back"]').forEach(b => b.onclick = goBack);
  $$('[data-action="menu"]').forEach(b => b.onclick = () => { stopQuiz(); stopMatch(); stopChoiceGame(); showScreen('homeScreen'); });
  $$('[data-action="settings"]').forEach(b => b.onclick = openSettings);

  $('#closeSettingsBtn').onclick = $('#settingsBackdrop').onclick = closeSettings;
  $('#goHomeBtn').onclick = () => { closeSettings(); showScreen('homeScreen'); };
  $('#goBackBtn').onclick = () => { closeSettings(); goBack(); };
  $('#resetHeartsBtn').onclick = () => { appState.hearts = {}; saveState(); renderWordlist(); closeSettings(); };

  $('#pinyinToggle').onchange = e => { appState.settings.showPinyinFront = e.target.checked; saveState(); renderFlash(); applySentPy(); };
  $('#directionToggle').onchange = e => { appState.settings.reverseDirection = e.target.checked; saveState(); renderFlash(); renderWordlist(); };
  $('#zhAudioToggle').onchange = e => { appState.settings.zhAudio = e.target.checked; saveState(); };
  $('#viAudioToggle').onchange = e => { appState.settings.viAudio = e.target.checked; saveState(); };
  $('#ttsTestBtn').onclick = () => {
    const out = $('#ttsTestResult');
    if ('speechSynthesis' in window) _voices = window.speechSynthesis.getVoices();
    speakSequence([{ text: '你好，我是山豬大王', lang: 'zh-CN' }], null, 0.9);
    const v = hasLocalZhVoice() && getBestVoice('zh-CN');
    out.textContent = v
      ? `✅ 使用手機內建中文語音：${v.name}\n如果聽不到，請檢查音量和 iPhone 側邊的靜音開關。\nДуу сонсогдохгүй бол дууны хэмжээ болон чимээгүй горимыг шалгана уу.`
      : `🌐 這個瀏覽器沒有內建中文語音，改用網路語音（需要網路）。\nОнлайн дуу хоолой ашиглаж байна (интернэт хэрэгтэй).\n如果聽不到，請檢查網路、音量和 iPhone 側邊的靜音開關。`;
  };
  $('#romanToggle').onchange = e => { appState.settings.showRoman = e.target.checked; saveState(); rerenderForRoman(); };
  $('#tradToggle').onchange = e => { appState.settings.trad = e.target.checked; saveState(); applyScript(); rerenderForRoman(); };
  $('#hapticToggle').onchange = e => { appState.settings.haptic = e.target.checked; saveState(); };

  // Menu buttons
  $$('.menu-btn').forEach(btn => btn.onclick = () => {
    const mode = btn.dataset.mode;
    if (mode === 'wordlist') { renderWordlist(); showScreen('wordlistScreen'); }
    if (mode === 'flash') { appState.flash.gridWords = []; renderFlash(); showScreen('flashScreen'); }
    if (mode === 'quiz') { openQuizDifficulty(); }
    if (mode === 'match') { startMatch(); }
    if (mode === 'listen') { startChoiceGame('listen'); }
    if (mode === 'sense') { startChoiceGame('sense'); }
    if (mode === 'cloze') { startChoiceGame('cloze'); }
    if (mode === 'challenge') { startChoiceGame('challenge'); }
    if (mode === 'sentcards') { startSentCards(); }
  });

  // Choice game (聽力 / 句子重組) interactions
  $('#cgOptions').addEventListener('click', e => {
    const opt = e.target.closest('[data-cg]'); if (!opt) return;
    cgAnswer(opt.dataset.cg);
  });
  $('#cgReplayBtn').onclick = cgSpeak;
  $('#cgRestartBtn').onclick = () => startChoiceGame(cgState.mode);
  $('#cgMenuBtn').onclick = () => { stopChoiceGame(); showScreen('homeScreen'); };

  // 句子學習卡 controls (buttons + left/right swipe on the card)
  $('#scPrevBtn').onclick = () => scGo(-1);
  $('#scNextBtn').onclick = () => scGo(1);
  $('#scShuffleBtn').onclick = () => {
    const cur = scState.list[scState.idx];
    scState.random = !scState.random; _scBuildList();
    scState.idx = scState.random ? 0 : Math.max(0, scState.list.indexOf(cur));
    scState.shown = false; renderSentCard(false);
  };
  $('#scPyBtn').onclick = () => {
    appState.settings.showPinyinFront = !appState.settings.showPinyinFront;
    saveState(); applySentPy(); renderFlash(); renderSentCard(false);
  };
  (() => {
    let x0 = null, y0 = null;
    const card = $('#scCard');
    card.addEventListener('touchstart', e => { x0 = e.touches[0].clientX; y0 = e.touches[0].clientY; }, { passive: true });
    card.addEventListener('touchend', e => {
      if (x0 == null) return;
      const dx = e.changedTouches[0].clientX - x0, dy = e.changedTouches[0].clientY - y0;
      x0 = null;
      if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5) scGo(dx < 0 ? 1 : -1);
    });
  })();

  // Wordlist speak — if player is open, jump to that word and keep playing
  $('#wordlistContainer').addEventListener('click', e => {
    const addBtn = e.target.closest('[data-add-group]');
    if (addBtn) { e.preventDefault(); e.stopPropagation(); openGroupPicker(addBtn.dataset.addGroup); return; }
    const btn = e.target.closest('[data-speak-word]'); if (!btn) return;
    const playerVisible = !$('#playerBar').classList.contains('hidden');
    if (playerVisible && playerState.context === 'wordlist') {
      const idx = parseInt(btn.dataset.playerIdx, 10);
      if (!isNaN(idx)) { playerGoto(idx); return; }
    }
    const word = currentWords().find(w => w.id === btn.dataset.speakWord);
    if (word) speakWordlist(word);
  });

  // Flash grid
  $$('.seg-btn').forEach(btn => btn.onclick = () => { appState.flash.view = btn.dataset.flashView; renderFlash(); });
  $('#shuffleFlashBtn').onclick = () => { buildFlashGrid(); renderFlash(); };
  $('#flashGrid').addEventListener('click', e => {
    const card = e.target.closest('.flash-card'); if (!card) return;
    card.classList.toggle('flipped');
    const word = appState.flash.gridWords.find(w => w.id === card.dataset.flashId);
    if (card.classList.contains('flipped') && word) { speakFlashPair(word); vibrate(12); }
  });

  // Flash single drag
  let dragging = false;
  const fsc = $('#flashSingleCard');
  fsc.addEventListener('pointerdown', e => { dragging = true; appState.flash.dragStartX = e.clientX; appState.flash.currentTranslate = 0; fsc.setPointerCapture(e.pointerId); });
  fsc.addEventListener('pointermove', e => {
    if (!dragging || appState.flash.singleDone) return;
    appState.flash.currentTranslate = e.clientX - appState.flash.dragStartX;
    renderFlashSingle();
  });
  fsc.addEventListener('pointerup', () => {
    if (!dragging) return; dragging = false;
    const dx = appState.flash.currentTranslate;
    if (Math.abs(dx) > 90) { vibrate(20); stepFlash(dx > 0); }
    else if (Math.abs(dx) < 10) { toggleSingleFlip(); }
    else { appState.flash.currentTranslate = 0; renderFlashSingle(); }
  });
  $('#swipeLeftBtn').onclick = () => { vibrate(20); stepFlash(false); };
  $('#swipeRightBtn').onclick = () => { vibrate(20); stepFlash(true); };
  $('#flashReplayBtn').onclick = resetFlashSingle;
  $('#flashInfoBtn').onclick = () => $('#flashInfoModal').classList.remove('hidden');
  $('#closeFlashInfoBtn').onclick = $('#flashInfoBackdrop').onclick = () => $('#flashInfoModal').classList.add('hidden');

  // Keyboard flash
  document.addEventListener('keydown', e => {
    if (appState.currentScreen !== 'flashScreen' || appState.flash.view !== 'single') return;
    if (appState.flash.singleDone) return;
    if (e.key === 'ArrowLeft') { e.preventDefault(); vibrate(20); stepFlash(false); }
    if (e.key === 'ArrowRight') { e.preventDefault(); vibrate(20); stepFlash(true); }
    if (e.key === ' ') { e.preventDefault(); toggleSingleFlip(); }
  });

  // Quiz options
  document.addEventListener('click', e => {
    const opt = e.target.closest('.quiz-option'); if (!opt) return;
    handleQuizAnswer(opt.dataset.quiz);
  });
  // Quiz difficulty
  $$('[data-quiz-difficulty]').forEach(btn => btn.onclick = () => {
    closeQuizDifficulty(); startQuiz(false, btn.dataset.quizDifficulty);
  });
  $('#closeQuizDifficultyBtn').onclick = $('#quizDifficultyBackdrop').onclick = closeQuizDifficulty;

  // Quiz result buttons
  $('#quizRestartBtn').onclick = () => startQuiz(false, appState.quiz.difficulty);
  $('#quizWrongBtn').onclick = openWrongModal;
  $('#quizAchievBtn').onclick = () => { stopQuiz(); showScreen('achievementScreen'); };
  $('#quizMenuBtn').onclick = () => { stopQuiz(); showScreen('homeScreen'); };
  $('#closeWrongBtn').onclick = $('#wrongBackdrop').onclick = closeWrongModal;
  $('#retryWrongBtn').onclick = () => { closeWrongModal(); startQuiz(true, appState.quiz.difficulty); };

  // Match board
  $('#matchBoard').addEventListener('click', e => {
    const card = e.target.closest('[data-match]'); if (!card) return;
    handleMatch(card.dataset.match);
  });
  $('#matchRestartBtn').onclick = startMatch;
  $('#matchAchievBtn').onclick = () => { stopMatch(); showScreen('achievementScreen'); };
  $('#matchMenuBtn').onclick = () => { stopMatch(); showScreen('homeScreen'); };

  // Boar modal
  $('#closeBoarBtn').onclick = $('#boarBackdrop').onclick = closeBoarModal;

  // Achievement editable title
  const titleEl = document.getElementById('achieveTitle');
  if (titleEl) titleEl.oninput = e => { appState.today.sessionTitle = e.target.value; saveState(); };

  // Inline Player Bar
  $('#openPlayerBtn').onclick = () => openPlayer(null, 'wordlist');
  $('#pbCloseBtn').onclick = closePlayer;
  $('#pbPlayBtn').onclick = togglePlayerPlay;
  $('#pbPrevBtn').onclick = () => playerStep(-1);
  $('#pbNextBtn').onclick = () => playerStep(1);
  $('#pbLoopBtn').onclick = togglePlayerLoop;
  $('#pbSpeedBtn').onclick = togglePlayerSpeed;

  // Review Screen
  $('#closeReviewBtn').onclick = () => { closeReviewScreen(); };
  $('#reviewQuizBtn').onclick = () => { closeReviewScreen(); startReviewQuiz(); };
  $('#reviewPlayerBtn').onclick = () => openPlayer(getWrongWords(), 'review');

  // Study timer
  setInterval(updateStudyTime, 30000);
}

// ─── Word Player ──────────────────────────────────────────────────────────────

const playerState = {
  words: [],
  index: 0,
  playing: false,
  loop: true,       // true = 無限次播放, false = 只播放一輪
  context: 'wordlist', // 'wordlist' | 'review'
  rate: 1.0,
  speedOptions: [0.8, 1.0, 1.2, 1.5],
};

// Get the scroll container for the current player context
function playerScrollContainer() {
  return playerState.context === 'review' ? $('#reviewWordList') : $('#wordlistContainer');
}

// Open inline player — highlights words in the existing visible list
function openPlayer(words, context) {
  playerState.context = context || 'wordlist';
  playerState.words = words ? [...words] : [...currentWords()];
  if (!playerState.words.length) return;
  playerState.index = 0;
  playerState.playing = false;
  clearInterval(playerState.timer);
  stopSpeech();

  // Show player bar, add padding class
  document.body.classList.add('has-player-bar');
  $('#playerBar').classList.remove('hidden');

  // Hide the bottom action bar for the relevant context
  if (playerState.context === 'wordlist') {
    $('#wordlistContainer').closest('.safe').querySelector('.wordlist-actions')?.classList.add('hidden');
  } else {
    $('#reviewActions')?.classList.add('hidden');
  }

  highlightPlayerRow(0);
  updatePlayerUI();
  playerPlay();
}

function closePlayer() {
  playerPause();
  stopSpeech();
  $('#playerBar').classList.add('hidden');
  document.body.classList.remove('has-player-bar');

  // Remove all highlights
  $$('[data-player-idx]').forEach(el => el.classList.remove('player-active'));

  // Restore bottom action bars
  const wa = $('#wordlistContainer')?.closest('.safe')?.querySelector('.wordlist-actions');
  if (wa) wa.classList.remove('hidden');
  $('#reviewActions')?.classList.remove('hidden');
}

// Highlight a word in the existing word list and scroll to it
function highlightPlayerRow(idx) {
  const container = playerScrollContainer();
  if (!container) return;

  container.querySelectorAll('[data-player-idx]').forEach(el =>
    el.classList.toggle('player-active', Number(el.dataset.playerIdx) === idx)
  );
  const active = container.querySelector(`[data-player-idx="${idx}"]`);
  if (active) active.scrollIntoView({ behavior: 'smooth', block: 'center' });

  const total = playerState.words.length;
  $('#pbProgress').textContent = `${idx + 1} / ${total}`;
  $('#pbProgressBar').style.width = `${((idx + 1) / total) * 100}%`;
}

function updatePlayerUI() {
  const playing = playerState.playing;
  $('#pbPlayBtn').textContent = playing ? '⏸' : '▶';
  $('#pbPlayBtn').classList.toggle('playing', playing);
  $('#pbLoopBtn').textContent = playerState.loop ? '∞' : '1回';
  $('#pbLoopBtn').classList.toggle('active', playerState.loop);
  $('#pbSpeedBtn').textContent = '×' + playerState.rate.toFixed(1);
}

function togglePlayerSpeed() {
  const opts = playerState.speedOptions;
  const cur = opts.indexOf(playerState.rate);
  playerState.rate = opts[(cur + 1) % opts.length];
  updatePlayerUI();
}

// Speak a word then call onComplete when all audio finishes.
// If no audio is enabled, waits 500ms then calls onComplete.
function speakPlayerWord(w, onComplete) {
  const items = [];
  if (appState.settings.zhAudio) items.push({ text: w.zh, lang: 'zh-CN' });
  if (appState.settings.viAudio) items.push({ text: w.vi, lang: 'mn-MN' });
  if (items.length) speakSequence(items, onComplete, playerState.rate);
  else { stopSpeech(); if (onComplete) setTimeout(onComplete, 500); }
}

// Internal: speak current word, then auto-advance when speech ends
function playCurrentWord() {
  if (!playerState.playing) return;
  const w = playerState.words[playerState.index];
  if (!w) return;
  speakPlayerWord(w, () => {
    if (!playerState.playing) return;
    // Short pause between words so student has time to process
    setTimeout(() => {
      if (!playerState.playing) return;
      const next = playerState.index + 1;
      if (next >= playerState.words.length) {
        if (playerState.loop) { playerState.index = 0; highlightPlayerRow(0); playCurrentWord(); }
        else { playerState.playing = false; updatePlayerUI(); }
      } else {
        playerState.index = next;
        highlightPlayerRow(next);
        playCurrentWord();
      }
    }, 800);
  });
}

function playerGoto(idx) {
  playerState.index = Math.max(0, Math.min(idx, playerState.words.length - 1));
  stopSpeech();
  highlightPlayerRow(playerState.index);
  if (playerState.playing) playCurrentWord();
  else speakPlayerWord(playerState.words[playerState.index]);
}

function playerStep(delta) {
  const next = playerState.index + delta;
  if (next < 0) { playerGoto(0); return; }
  if (next >= playerState.words.length) {
    if (playerState.loop) { playerGoto(0); } else { playerPause(); }
    return;
  }
  playerGoto(next);
}

function playerPlay() {
  if (playerState.playing) return;
  playerState.playing = true;
  if (playerState.index >= playerState.words.length) playerState.index = 0;
  highlightPlayerRow(playerState.index);
  updatePlayerUI();
  playCurrentWord();
}

function playerPause() {
  playerState.playing = false;
  stopSpeech();
  updatePlayerUI();
}

function togglePlayerPlay() {
  if (playerState.playing) playerPause(); else playerPlay();
}

function togglePlayerLoop() {
  playerState.loop = !playerState.loop;
  updatePlayerUI();
}


// ─── Review Screen (錯題) ─────────────────────────────────────────────────────

function getWrongWords() {
  const wrongIds = new Set(appState.today.wrongWordIds || []);
  const words = [];
  currentUnits().forEach(u => u.words.forEach(w => { if (wrongIds.has(w.id)) words.push(w); }));
  return words;
}

function openReviewScreen() {
  const words = getWrongWords();
  const hasWords = words.length > 0;

  $('#reviewEmpty').classList.toggle('hidden', hasWords);
  $('#reviewWordList').classList.toggle('hidden', !hasWords);
  $('#reviewActions').classList.toggle('hidden', !hasWords);

  if (hasWords) {
    const container = $('#reviewWordList');
    container.innerHTML = words.map((w, i) =>
      `<div class="word-item card" data-player-idx="${i}">
        <div class="word-head">
          <div class="word-main"><span>${w.zh}</span> <span class="word-voice">🔊</span></div>
          <div></div>
        </div>
        <div class="word-pinyin">${w.pinyin}</div>
        <div class="word-vi">${mnHtml(w.vi)}</div>
      </div>`
    ).join('');
    container.querySelectorAll('.word-item').forEach((el, i) => {
      el.onclick = () => speakWordlist(words[i]);
    });
  }

  $('#reviewScreen').classList.remove('hidden');
}

function closeReviewScreen() {
  if (playerState.context === 'review') closePlayer();
  $('#reviewScreen').classList.add('hidden');
}

// ─── Cloud auth & sync ──────────────────────────────────────────────────────
function scheduleCloudPush() {
  if (!sbClient || !cloudUser) return;
  clearTimeout(cloudPushTimer);
  setSyncStatus('saving');
  cloudPushTimer = setTimeout(pushCloud, 1500);
}

async function pushCloud() {
  if (!sbClient || !cloudUser) return;
  try {
    const { error } = await sbClient.from('user_progress').upsert({
      user_id: cloudUser.id,
      state: collectState(),
      daily: appState.daily || {},
      updated_at: new Date().toISOString(),
    });
    setSyncStatus(error ? 'error' : 'saved');
  } catch (e) { setSyncStatus('error'); }
}

async function pullCloud() {
  if (!sbClient || !cloudUser) return;
  try {
    const { data: row, error } = await sbClient
      .from('user_progress').select('state, daily').eq('user_id', cloudUser.id).maybeSingle();
    if (error || !row) return;
    mergeCloud(row.state || {}, row.daily || {});
  } catch (e) {}
}

// Union-merge cloud data into local state so no progress is ever lost
function mergeCloud(state, daily) {
  appState.practiced = { ...(state.practiced || {}), ...appState.practiced };

  const hearts = { ...(state.hearts || {}) };
  Object.keys(appState.hearts || {}).forEach(k => { hearts[k] = Math.max(hearts[k] || 0, appState.hearts[k] || 0); });
  appState.hearts = hearts;

  const cs = state.streak || {};
  appState.streak = {
    count: Math.max(cs.count || 0, appState.streak.count || 0),
    best:  Math.max(cs.best || 0, appState.streak.best || 0, cs.count || 0, appState.streak.count || 0),
    lastDate: (cs.lastDate || '') > (appState.streak.lastDate || '') ? cs.lastDate : (appState.streak.lastDate || ''),
  };

  const mergedDaily = { ...(daily || {}) };
  Object.keys(appState.daily || {}).forEach(date => {
    const a = appState.daily[date], b = mergedDaily[date];
    if (!b) { mergedDaily[date] = a; return; }
    mergedDaily[date] = {
      seconds: Math.max(a.seconds || 0, b.seconds || 0),
      diamonds: Math.max(a.diamonds || 0, b.diamonds || 0),
      newWords: Math.max(a.newWords || 0, b.newWords || 0),
      reviewedWords: Math.max(a.reviewedWords || 0, b.reviewedWords || 0),
      units: ((a.units || []).length >= (b.units || []).length) ? a.units : b.units,
      level: a.level || b.level,
    };
  });
  appState.daily = mergedDaily;

  const ct = state.today;
  if (ct && ct.date === appState.today.date) {
    const T = appState.today;
    T.seconds = Math.max(T.seconds || 0, ct.seconds || 0);
    T.perfectQuizDone = Math.max(T.perfectQuizDone || 0, ct.perfectQuizDone || 0);
    T.goodQuizCount = Math.max(T.goodQuizCount || 0, ct.goodQuizCount || 0);
    T.matchSuccesses = Math.max(T.matchSuccesses || 0, ct.matchSuccesses || 0);
    T.studiedUnits = [...new Set([...(T.studiedUnits || []), ...(ct.studiedUnits || [])])];
    T.newWordIds = [...new Set([...(T.newWordIds || []), ...(ct.newWordIds || [])])];
    T.reviewedWordIds = [...new Set([...(T.reviewedWordIds || []), ...(ct.reviewedWordIds || [])])];
    T.reviewedUnits = [...new Set([...(T.reviewedUnits || []), ...(ct.reviewedUnits || [])])];
    if (!T.sessionTitle && ct.sessionTitle) T.sessionTitle = ct.sessionTitle;
  }

  if (!appState.level && state.level) { appState.level = state.level; applyLevelClass(); }
  if (state.currentUnit && appState.currentUnit == null) appState.currentUnit = state.currentUnit;

  // groups: merge by id, union word ids (keep local names)
  if (Array.isArray(state.groups)) {
    const byId = {};
    state.groups.forEach(g => { byId[g.id] = { id: g.id, name: g.name, wordIds: [...(g.wordIds || [])] }; });
    (appState.groups || []).forEach(g => {
      if (!byId[g.id]) byId[g.id] = { id: g.id, name: g.name, wordIds: [...(g.wordIds || [])] };
      else { byId[g.id].name = g.name; byId[g.id].wordIds = [...new Set([...byId[g.id].wordIds, ...(g.wordIds || [])])]; }
    });
    appState.groups = Object.values(byId);
  }

  // placement: adopt cloud result if local hasn't done the test
  if (state.placement && state.placement.done && !(appState.placement && appState.placement.done)) {
    appState.placement = state.placement;
  }
  // estimated level: adopt cloud if local not yet initialised
  if (state.levelEst && state.levelEst.idx != null && !(appState.levelEst && appState.levelEst.idx != null)) {
    appState.levelEst = state.levelEst;
  }

  // reviews: per unit keep the record with more reviews done (and earliest firstDate)
  if (state.reviews) {
    const merged = { ...(state.reviews || {}) };
    Object.keys(appState.reviews || {}).forEach(k => {
      const a = appState.reviews[k], b = merged[k];
      if (!b) { merged[k] = a; return; }
      merged[k] = {
        firstDate: (a.firstDate < b.firstDate) ? a.firstDate : b.firstDate,
        reviews: (a.reviews || []).length >= (b.reviews || []).length ? a.reviews : b.reviews,
        lastDate: (a.lastDate > b.lastDate) ? a.lastDate : b.lastDate,
      };
    });
    appState.reviews = merged;
  }

  saveState();
  if (appState.currentScreen === 'historyScreen') renderHistory();
  if (appState.currentScreen === 'achievementScreen') renderAchievement();
  if (appState.currentScreen === 'homeScreen') renderHome();
}

function validatePassword(pw) {
  if (pw.length < 8) return 'Нууц үг дор хаяж 8 тэмдэгт / 密碼至少 8 個字元';
  if (!/^[A-Za-z0-9]+$/.test(pw)) return 'Зөвхөн үсэг, тоо (тусгай тэмдэгтгүй) / 只能英文與數字，不能有特殊符號';
  return '';
}
function validateEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? '' : 'Имэйл буруу байна / Email 格式不正確';
}
function validateAuthInput(email, pw) { return validateEmail(email) || validatePassword(pw); }

let authMode = 'login';   // 'login' | 'signup' | 'reset' | 'newpw'
function openAuthModal(mode) {
  authMode = mode || 'login';
  const errEl = $('#authError'); errEl.textContent = '';
  $('#authEmail').value = '';
  $('#authPassword').value = '';
  const p2 = $('#authPassword2'); if (p2) p2.value = '';
  applyAuthMode();
  $('#authModal').classList.remove('hidden');
}
function closeAuthModal() { $('#authModal').classList.add('hidden'); }
function applyAuthMode() {
  const m = authMode;
  const set = (sel, hidden) => { const el = $(sel); if (el) el.classList.toggle('hidden', hidden); };
  set('#authTabs', m === 'reset' || m === 'newpw');
  set('#authEmailField', m === 'newpw');
  set('#authPwField', m === 'reset');
  set('#authConfirmField', m !== 'newpw');
  set('#authSignupFields', m !== 'signup');
  set('#authHint', m === 'reset');
  set('#authForgotBtn', m !== 'login');
  set('#authBackLoginBtn', m !== 'reset' && m !== 'newpw');
  $('#authTabLogin').classList.toggle('active', m === 'login');
  $('#authTabSignup').classList.toggle('active', m === 'signup');
  const titleEl = $('#authModeTitle');
  if (titleEl) {
    const titles = { reset: '🔑 Нууц үг сэргээх / 重設密碼', newpw: '🔑 Шинэ нууц үг / 設定新密碼' };
    titleEl.textContent = titles[m] || '';
    titleEl.classList.toggle('hidden', !titles[m]);
  }
  const labels = {
    login: 'Нэвтрэх / 登入', signup: 'Бүртгүүлэх / 註冊',
    reset: 'Сэргээх имэйл илгээх / 寄送重設信', newpw: 'Нууц үг шинэчлэх / 更新密碼',
  };
  $('#authSubmitBtn').textContent = labels[m];
  $('#authPassword').setAttribute('autocomplete', (m === 'signup' || m === 'newpw') ? 'new-password' : 'current-password');
}

function translateAuthError(msg) {
  if (/Invalid login credentials/i.test(msg)) return 'Имэйл эсвэл нууц үг буруу / 帳號或密碼錯誤';
  if (/already registered|already been registered|User already/i.test(msg)) return 'Энэ имэйл бүртгэлтэй байна / 此 Email 已註冊';
  if (/Email not confirmed/i.test(msg)) return 'Имэйл баталгаажаагүй, шуудангаа шалгана уу / Email 尚未確認，請收信';
  if (/after \d+ seconds|rate limit|For security purposes/i.test(msg)) return 'Хэдэн минутын дараа дахин оролдоно уу / 請稍候幾分鐘再試';
  if (/New password should be different/i.test(msg)) return 'Шинэ нууц үг хуучнаасаа өөр байх ёстой / 新密碼不能和舊的相同';
  if (/Auth session missing|session_not_found|expired/i.test(msg)) return 'Холбоосны хугацаа дууссан, дахин илгээнэ үү / 連結已失效，請重新寄送重設信';
  return msg || 'Алдаа / 發生錯誤';
}

async function submitAuth() {
  const errEl = $('#authError');
  if (!sbClient) { errEl.style.color = 'var(--bad)'; errEl.textContent = 'Үүлэн хадгалалт бэлэн биш / 雲端尚未就緒'; return; }
  if (authMode === 'reset') return submitReset();
  if (authMode === 'newpw') return submitNewPassword();
  const email = $('#authEmail').value.trim();
  const pw = $('#authPassword').value;
  const err = validateAuthInput(email, pw);
  errEl.style.color = 'var(--bad)';
  if (err) { errEl.textContent = err; return; }
  const btn = $('#authSubmitBtn');
  btn.disabled = true; errEl.textContent = '';
  try {
    if (authMode === 'signup') {
      const meta = {
        full_name: ($('#authName').value || '').trim(),
        gender: $('#authGender').value || '',
        birthday: $('#authBirthday').value || '',
      };
      const { data: res, error } = await sbClient.auth.signUp({ email, password: pw, options: { data: meta } });
      if (error) throw error;
      if (!res.session) {
        errEl.style.color = 'var(--good)';
        errEl.textContent = '✅ Баталгаажуулах имэйл илгээлээ, шалгаад нэвтэрнэ үү / 確認信已寄出，請收信後再登入';
        btn.disabled = false;
        return;
      }
      await onLoggedIn(res.user);
    } else {
      const { data: res, error } = await sbClient.auth.signInWithPassword({ email, password: pw });
      if (error) throw error;
      await onLoggedIn(res.user);
    }
    closeAuthModal();
  } catch (e) {
    errEl.style.color = 'var(--bad)';
    errEl.textContent = translateAuthError((e && e.message) || '');
  } finally {
    btn.disabled = false;
  }
}

// Send a password-reset email. The link returns to this app URL where the
// PASSWORD_RECOVERY event opens the "set new password" view.
async function submitReset() {
  const errEl = $('#authError'); errEl.style.color = 'var(--bad)';
  const email = $('#authEmail').value.trim();
  const err = validateEmail(email);
  if (err) { errEl.textContent = err; return; }
  const btn = $('#authSubmitBtn'); btn.disabled = true; errEl.textContent = '';
  try {
    const redirectTo = window.location.origin + window.location.pathname;
    const { error } = await sbClient.auth.resetPasswordForEmail(email, { redirectTo });
    if (error) throw error;
    errEl.style.color = 'var(--good)';
    errEl.textContent = '✅ Нууц үг сэргээх имэйл илгээлээ, шуудангаа шалгана уу / 重設信已寄出，請收信並點連結';
  } catch (e) {
    errEl.textContent = translateAuthError((e && e.message) || '');
  } finally { btn.disabled = false; }
}

// Set a new password (after returning via the recovery link / PASSWORD_RECOVERY)
async function submitNewPassword() {
  const errEl = $('#authError'); errEl.style.color = 'var(--bad)';
  const pw = $('#authPassword').value;
  const pw2 = ($('#authPassword2') || {}).value || '';
  const err = validatePassword(pw);
  if (err) { errEl.textContent = err; return; }
  if (pw !== pw2) { errEl.textContent = 'Нууц үг таарахгүй байна / 兩次輸入的密碼不一致'; return; }
  const btn = $('#authSubmitBtn'); btn.disabled = true; errEl.textContent = '';
  try {
    const { data, error } = await sbClient.auth.updateUser({ password: pw });
    if (error) throw error;
    errEl.style.color = 'var(--good)';
    errEl.textContent = '✅ Нууц үг шинэчлэгдлээ! / 密碼已更新！';
    if (data && data.user) { cloudUser = data.user; renderAccountBar(); await pullCloud(); }
    setTimeout(closeAuthModal, 1400);
  } catch (e) {
    errEl.textContent = translateAuthError((e && e.message) || '');
  } finally { btn.disabled = false; }
}

async function onLoggedIn(user) {
  cloudUser = user;
  renderAccountBar();
  await pullCloud();
  await pushCloud();
}

async function cloudSignOut() {
  if (sbClient) { try { await sbClient.auth.signOut(); } catch (e) {} }
  cloudUser = null;
  renderAccountBar();
}

function setSyncStatus(state) {
  const el = $('#accountSyncStatus');
  if (!el) return;
  if (state === 'saved') el.textContent = '☁️ Синк хийгдсэн / 已同步';
  else if (state === 'error') el.textContent = '⚠️ Синкийн алдаа / 同步失敗';
  else el.textContent = '⏳ Синк хийж байна… / 同步中…';
}

function renderAccountBar() {
  const bar = $('#accountBar');
  if (!bar) return;
  if (!sbClient) { bar.style.display = 'none'; return; }
  if (cloudUser) {
    bar.innerHTML = `
      <div class="acct-info">
        <span class="acct-email">👤 ${cloudUser.email || ''}</span>
        <span class="acct-sync" id="accountSyncStatus">☁️ Синк хийгдсэн / 已同步</span>
      </div>
      <button class="acct-btn" id="accountLogoutBtn">Гарах / 登出</button>`;
    $('#accountLogoutBtn').onclick = cloudSignOut;
  } else {
    bar.innerHTML = `
      <div class="acct-info">
        <span class="acct-email">🔓 Нэвтрээгүй / 尚未登入</span>
        <span class="acct-sync">Нэвтэрвэл ахицаа хадгална / 登入即可雲端同步</span>
      </div>
      <button class="acct-btn primary" id="accountLoginBtn">Нэвтрэх / 登入</button>`;
    $('#accountLoginBtn').onclick = () => openAuthModal('login');
  }
}

async function cloudInit() {
  renderAccountBar();
  if (!sbClient) return;
  try {
    const { data } = await sbClient.auth.getSession();
    if (data && data.session) {
      cloudUser = data.session.user;
      renderAccountBar();
      await pullCloud();
      await pushCloud();
    }
  } catch (e) {}
  sbClient.auth.onAuthStateChange((evt, session) => {
    if (evt === 'PASSWORD_RECOVERY') {
      cloudUser = session ? session.user : null;
      openAuthModal('newpw');
      return;
    }
    cloudUser = session ? session.user : null;
    renderAccountBar();
  });
}

function bindAuthEvents() {
  $('#closeAuthBtn').onclick = closeAuthModal;
  $('#authBackdrop').onclick = closeAuthModal;
  $('#authTabLogin').onclick = () => { authMode = 'login'; $('#authError').textContent = ''; applyAuthMode(); };
  $('#authTabSignup').onclick = () => { authMode = 'signup'; $('#authError').textContent = ''; applyAuthMode(); };
  $('#authForgotBtn').onclick = () => { authMode = 'reset'; $('#authError').textContent = ''; applyAuthMode(); };
  $('#authBackLoginBtn').onclick = () => { authMode = 'login'; $('#authError').textContent = ''; applyAuthMode(); };
  $('#authSubmitBtn').onclick = submitAuth;
  $('#authPassword').addEventListener('keydown', e => { if (e.key === 'Enter') submitAuth(); });
  $('#authPassword2').addEventListener('keydown', e => { if (e.key === 'Enter') submitAuth(); });
  $('#authEmail').addEventListener('keydown', e => { if (e.key === 'Enter' && authMode === 'reset') submitAuth(); });

  // Group picker
  $('#closeGroupPickerBtn').onclick = closeGroupPicker;
  $('#groupPickerBackdrop').onclick = closeGroupPicker;
  $('#gpCreateBtn').onclick = () => {
    const name = ($('#gpNewName').value || '').trim();
    if (!name) return;
    const g = createGroup(name);
    $('#gpNewName').value = '';
    if (gpWordId) toggleWordInGroup(g.id, gpWordId);
    renderGroupPicker();
    if (appState.currentScreen === 'wordlistScreen') renderWordlist();
  };
  $('#gpNewName').addEventListener('keydown', e => { if (e.key === 'Enter') $('#gpCreateBtn').click(); });
}

// ─── Learning History (學習歷程) ─────────────────────────────────────────────
let histCalDate = new Date();

function fmtDateStr(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function unitLabel(level, unitNum) {
  const u = unitsForLevel(level).find(x => x.unit === unitNum);
  return u ? (u.labelZh || ('單元 ' + unitNum)) : ('單元 ' + unitNum);
}
function tenSegBar(pct) {
  const filled = Math.max(0, Math.min(10, Math.round(pct / 10)));
  let cells = '';
  for (let i = 0; i < 10; i++) cells += `<span class="seg-cell${i < filled ? ' on' : ''}"></span>`;
  return `<div class="seg-bar">${cells}</div>`;
}
function fmtDuration(totalSec) {
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  return h > 0 ? `${h} цаг ${m} мин / ${h} 小時 ${m} 分` : `${m} мин / ${m} 分`;
}
function levelUnitStats(level) {
  return unitsForLevel(level).map(u => {
    const total = u.words.length;
    let known = 0, seen = 0, wrong = 0;
    u.words.forEach(w => {
      const p = !!appState.practiced[w.id];
      const h = appState.hearts[w.id] || 0;
      if (p) seen++;
      if (p && h === 0) known++;
      if (h > 0) wrong++;
    });
    return {
      unit: u.unit, label: u.labelVi, total, known, seen, wrong,
      nameZh: u.topicZh || u.labelZh, nameVi: u.topicVi || '',
      fam: total ? Math.round((known / total) * 100) : 0,
    };
  });
}

// Review-progress dots for a unit (記憶曲線複習注記)
function reviewDots(level, unit) {
  const st = srsStatus(level, unit);
  let dots = '';
  for (let i = 0; i < SRS_MAX; i++) dots += `<span class="rv-dot${i < st.count ? ' on' : ''}"></span>`;
  return `<span class="rv-dots${st.due ? ' due' : ''}${st.complete ? ' done' : ''}" title="複習 ${st.count}/${SRS_MAX}${st.due ? ' · 今天該複習' : ''}">${dots}${st.due ? '<span class="rv-due">🔁</span>' : ''}</span>`;
}

function renderHistory() {
  renderAccountBar();
  const body = $('#histBody');
  if (!body) return;
  if (!appState.level) {
    body.innerHTML = `<div class="hist-empty">🐗 Эхлээд түвшнээ сонгоорой / 請先選擇程度</div>`;
    return;
  }
  const level = appState.level;
  const stats = levelUnitStats(level);
  const totalWords = stats.reduce((s, u) => s + u.total, 0);
  const knownWords = stats.reduce((s, u) => s + u.known, 0);
  const overallPct = totalWords ? Math.round(knownWords / totalWords * 100) : 0;

  const allSec = Object.values(appState.daily || {}).reduce((s, d) => s + (d.seconds || 0), 0);
  const todaySec = appState.today.seconds || 0;

  const t = appState.today;
  const studiedToday = (t.studiedUnits || []).map(u => unitLabel(level, u));
  const reviewedToday = (t.reviewedUnits || []).map(u => unitLabel(level, u));

  const est = estimateLevel();
  const dueUnits = dueReviewsToday();
  const pl = appState.placement || {};
  const planCard = pl.done
    ? `<div class="card hist-card hist-plan">
         <div class="hist-card-title">📌 每日計劃 / Өдрийн төлөвлөгөө</div>
         <div class="hist-plan-grid">
           <div class="hist-plan-item"><b>${pl.dailyTarget || 0}</b><span>шинэ үг/өдөр<br>每天新單字</span></div>
           <div class="hist-plan-item${dueUnits ? ' hot' : ''}"><b>${dueUnits}</b><span>давтах хичээл<br>今天該複習單元</span></div>
         </div>
         <div class="hist-sub">目標 ${stageInfo(pl.goal).short} ｜ ${pl.months} 個月內完成 / Зорилго ${stageInfo(pl.goal).short} — ${pl.months} сард</div>
       </div>`
    : `<div class="card hist-card hist-plan">
         <div class="hist-card-title">📌 每日計劃 / Өдрийн төлөвлөгөө</div>
         <div class="hist-sub">今天該複習 <b>${dueUnits}</b> 個單元。做一次程度測驗就能算出每天該背幾個新字 🎯<br>Түвшин тогтоох шалгалт өгвөл өдөрт цээжлэх үгийн тоог тооцоолно.</div>
       </div>`;
  body.innerHTML = `
    <div class="card hist-card hist-est">
      <div class="hist-est-cap">🎯 推算目前程度 / Тооцоолсон түвшин</div>
      <div class="hist-est-badge">${est.label}${est.moved === 'up' ? ' <span class="est-arrow up">▲</span>' : est.moved === 'down' ? ' <span class="est-arrow down">▼</span>' : ''}</div>
      <div class="hist-sub">${est.fromTest ? '依程度測驗推算，再隨練習表現自動微調' : '做一次程度測驗會更準 🎯'}${est.moved === 'up' ? '　·　表現不錯，已升級！' : est.moved === 'down' ? '　·　最近較吃力，已降一級' : ''}<br>Шалгалт болон дасгалын дүнд үндэслэв</div>
    </div>
    ${planCard}
    <div class="card hist-card">
      <div class="hist-row-between">
        <div>
          <div class="hist-label">Одоо үзэж буй / 目前查看</div>
          <div class="hist-level"><span class="level-dot" style="background:${levelColor(level)}"></span>${levelLabel(level)}</div>
        </div>
        <div class="hist-overall-num">${overallPct}%</div>
      </div>
      ${tenSegBar(overallPct)}
      <div class="hist-sub">${knownWords} / ${totalWords} үг цээжилсэн / 已掌握單字</div>
    </div>

    <div class="hist-tiles">
      <div class="card hist-tile"><div class="hist-tile-ic">🔥</div><div class="hist-tile-num">${appState.streak.count || 0}</div><div class="hist-tile-cap">өдөр дараалан<br>連續打卡</div></div>
      <div class="card hist-tile"><div class="hist-tile-ic">🏅</div><div class="hist-tile-num">${appState.streak.best || 0}</div><div class="hist-tile-cap">дээд амжилт<br>最佳紀錄</div></div>
      <div class="card hist-tile"><div class="hist-tile-ic">⏱</div><div class="hist-tile-num">${Math.floor(allSec / 60)}</div><div class="hist-tile-cap">нийт минут<br>總分鐘</div></div>
    </div>
    <div class="hist-time-line">⏱ Өнөөдөр / 今天 <b>${Math.floor(todaySec / 60)}</b> мин ｜ Нийт / 總計 <b>${fmtDuration(allSec)}</b></div>

    <div class="card hist-card">
      <div class="hist-card-title">📅 Өнөөдөр сурсан нь / 今天的學習</div>
      <div class="hist-today-grid">
        <div class="hist-today-stat"><b>${(t.newWordIds || []).length}</b><span>шинэ үг<br>新單字</span></div>
        <div class="hist-today-stat"><b>${(t.reviewedWordIds || []).length}</b><span>давтсан<br>複習單字</span></div>
        <div class="hist-today-stat"><b>${(t.studiedUnits || []).length}</b><span>хичээл<br>學習單元</span></div>
      </div>
      <div class="hist-mini-label">📖 Өнөөдөр үзсэн хичээл / 今天學的單元</div>
      <div class="hist-chips">${studiedToday.length ? studiedToday.map(l => `<span class="hist-chip">${l}</span>`).join('') : '<span class="hist-chip muted">—</span>'}</div>
      <div class="hist-mini-label">🔁 Давтсан хичээл / 複習的單元</div>
      <div class="hist-chips">${reviewedToday.length ? reviewedToday.map(l => `<span class="hist-chip review">${l}</span>`).join('') : '<span class="hist-chip muted">—</span>'}</div>
    </div>

    <div class="card hist-card">
      <div class="hist-cal-head">
        <button class="hist-cal-nav" id="histCalPrev">‹</button>
        <div class="hist-card-title" id="histCalTitle"></div>
        <button class="hist-cal-nav" id="histCalNext">›</button>
      </div>
      <div id="histCalWrap"></div>
      <div class="hist-cal-legend">
        <span><i class="cal-dot some"></i>Хичээллэсэн / 有學習</span>
        <span><i class="cal-dot mid"></i>1–2 💎</span>
        <span><i class="cal-dot full"></i>Бүрэн биелсэн / 全完成</span>
      </div>
    </div>

    <div class="card hist-card">
      <div class="hist-card-title">📊 Сүүлийн 7 хоног / 最近 7 天</div>
      <div class="hist-week" id="histWeek"></div>
      <div class="hist-week-legend">
        <span><i class="wk-key new"></i>新單字 / Шинэ үг</span>
        <span><i class="wk-key rev"></i>複習 / Давталт</span>
      </div>
    </div>

    <div class="card hist-card">
      <div class="hist-card-title">📚 Хичээл бүрийн эзэмшил / 各單元熟悉度</div>
      <div class="hist-sub" style="margin:0 0 8px">點點＝複習進度（共 6 次）🔁＝今天該複習 / Цэг = давталтын тоо (6 удаа)</div>
      <div class="hist-units">
        ${stats.map(u => `
          <button class="hist-unit-row2${u.wrong ? ' has-wrong' : ''}" data-goto-hist-unit="${u.unit}" title="${u.known}/${u.total} 字${u.wrong ? ` · 💔${u.wrong}` : ''}">
            <div class="hur2-top">
              <span class="hur2-name">${u.nameZh}${u.nameVi ? ` <small>${mnHtml(u.nameVi, true)}</small>` : ''}</span>
              <span class="hur2-pct">${u.fam}%</span>
            </div>
            <div class="hur2-mid">
              <span class="hur2-bar">${tenSegBar(u.fam)}</span>
              ${reviewDots(level, u.unit)}
            </div>
          </button>`).join('')}
      </div>
    </div>
  `;

  renderHistoryCalendar();
  renderWeekChart();

  $$('[data-goto-hist-unit]').forEach(btn => btn.onclick = () => {
    appState.currentUnit = Number(btn.dataset.gotoHistUnit);
    saveState(); showScreen('homeScreen'); renderHome();
  });
  $('#histCalPrev').onclick = () => { histCalDate.setMonth(histCalDate.getMonth() - 1); renderHistoryCalendar(); };
  $('#histCalNext').onclick = () => { histCalDate.setMonth(histCalDate.getMonth() + 1); renderHistoryCalendar(); };
}

function renderHistoryCalendar() {
  const wrap = $('#histCalWrap'); if (!wrap) return;
  const VI_MONTHS = ['1-р сар','2-р сар','3-р сар','4-р сар','5-р сар','6-р сар','7-р сар','8-р сар','9-р сар','10-р сар','11-р сар','12-р сар'];
  const year = histCalDate.getFullYear(), month = histCalDate.getMonth();
  const titleEl = $('#histCalTitle'); if (titleEl) titleEl.textContent = `${VI_MONTHS[month]} ${year}`;
  const first = new Date(year, month, 1);
  const startOffset = (first.getDay() + 6) % 7;
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const todayStr = fmtDateStr(new Date());
  const WEEK = ['T2','T3','T4','T5','T6','T7','CN'];
  let html = '<div class="hist-cal-grid">' + WEEK.map(w => `<div class="hist-cal-th">${w}</div>`).join('');
  for (let i = 0; i < startOffset; i++) html += '<div class="hist-cal-cell empty"></div>';
  for (let d = 1; d <= daysInMonth; d++) {
    const dateStr = `${year}-${String(month + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    const log = (appState.daily || {})[dateStr];
    let cls = '';
    if (log) {
      if ((log.diamonds || 0) >= 3) cls = 'full';
      else if ((log.diamonds || 0) >= 1) cls = 'mid';
      else if ((log.seconds || 0) > 0) cls = 'some';
    }
    html += `<div class="hist-cal-cell ${cls}${dateStr === todayStr ? ' today' : ''}">${d}</div>`;
  }
  html += '</div>';
  wrap.innerHTML = html;
}

function renderWeekChart() {
  const el = $('#histWeek'); if (!el) return;
  const VI_DOW = ['CN','T2','T3','T4','T5','T6','T7'];
  const days = [];
  for (let i = 6; i >= 0; i--) {
    const d = new Date(); d.setDate(d.getDate() - i);
    const log = (appState.daily || {})[fmtDateStr(d)] || {};
    days.push({ label: VI_DOW[d.getDay()], nw: log.newWords || 0, rv: log.reviewedWords || 0, isToday: i === 0 });
  }
  const max = Math.max(5, ...days.map(d => Math.max(d.nw, d.rv)));
  el.innerHTML = days.map(d => `
    <div class="week-col${d.isToday ? ' today' : ''}">
      <div class="week-bars">
        <div class="week-bar2 new" style="height:${Math.round(d.nw / max * 100)}%" title="新單字 ${d.nw}"></div>
        <div class="week-bar2 rev" style="height:${Math.round(d.rv / max * 100)}%" title="複習 ${d.rv}"></div>
      </div>
      <div class="week-min">${(d.nw || d.rv) ? `${d.nw}/${d.rv}` : ''}</div>
      <div class="week-dow">${d.label}</div>
    </div>`).join('');
}

// ─── Placement test (程度測驗) ────────────────────────────────────────────────
const STAGE_ORDER = ['H1', 'H2', 'H3'];
const PLACEMENT_SELF = [
  { stage: 'H0', label: '完全新手 / Шинэхэн эхлэгч' },
  { stage: 'H1', label: 'HSK 1' }, { stage: 'H2', label: 'HSK 2' }, { stage: 'H3', label: 'HSK 3' },
];
let placeState = { self: null, goal: null, months: null, shown: [], known: new Set(), recommended: null, dailyTarget: 0 };

function segmentForStage(stage) {
  if (RANGE_BY_KEY[stage]) return stage;
  // Find the first segment whose stages array contains this CEFR stage
  const found = RANGES.find(r => (r.stages || []).includes(stage));
  return found ? found.key : RANGES[0].key;
}
function levelWordCount(key) {
  if (key === 'prep') return PREP_UNITS.reduce((s, u) => s + u.words.length, 0);
  const r = RANGE_BY_KEY[key];
  return r ? (r.to - r.from + 1) : 0;
}
function orderedLevelKeys() { return RANGES.map(r => r.key); }
function computeDailyTarget(startKey, goalStage, months) {
  const order = orderedLevelKeys();
  const goalKey = segmentForStage(goalStage);
  let si = order.indexOf(startKey), gi = order.indexOf(goalKey);
  if (si < 0) si = 0; if (gi < si) gi = si;
  let total = 0;
  for (let i = si; i <= gi; i++) total += levelWordCount(order[i]);
  const days = Math.max(1, (months || 1) * 30);
  return { total, perDay: Math.max(1, Math.ceil(total / days)) };
}

function showPlacementStep(n) { [1, 2, 3, 4].forEach(i => $('#plStep' + i).classList.toggle('hidden', i !== n)); }
function openPlacement() {
  placeState = { self: null, goal: null, months: null, shown: [], known: new Set(), recommended: null, dailyTarget: 0 };
  $('#plSelfOpts').innerHTML = PLACEMENT_SELF.map(s => `<button class="pl-opt" data-self="${s.stage}">${s.label}</button>`).join('');
  $('#plGoalOpts').innerHTML = PLACEMENT_SELF.slice(1).map(s => `<button class="pl-opt" data-goal="${s.stage}">${s.label}</button>`).join('');
  $('#plTimeOpts').innerHTML = [[1, '1 個月 / 1 сар'], [3, '3 個月 / 3 сар'], [6, '6 個月 / 6 сар'], [12, '1 年 / 1 жил']]
    .map(([m, l]) => `<button class="pl-opt" data-months="${m}">${l}</button>`).join('');
  showPlacementStep(1);
  showScreen('placementScreen');
}
function plMarkActive(container, btn) { container.querySelectorAll('.pl-opt').forEach(x => x.classList.remove('active')); btn.classList.add('active'); }
function buildPlacementTest() {
  const idx = Math.max(0, STAGE_ORDER.indexOf(placeState.self));
  const lo = Math.max(0, idx - 2), hi = Math.min(STAGE_ORDER.length - 1, idx + 2);
  const numStages = hi - lo + 1;
  const per = Math.max(3, Math.round(20 / numStages)); // aim for ~20 words total
  const all = Object.values(WORD_BY_ID);
  const shown = [];
  for (let i = lo; i <= hi; i++) {
    const st = STAGE_ORDER[i];
    sample(all.filter(w => w.stage === st), per).forEach(w => shown.push({ id: w.id, zh: w.zh, pinyin: w.pinyin, stage: st }));
  }
  placeState.shown = shuffle(shown).slice(0, 20); // only show 漢字, no pinyin
  placeState.known = new Set();
  $('#plTestGrid').innerHTML = placeState.shown.map(w =>
    `<button class="pl-word" data-wid="${w.id}"><span class="plw-zh">${zhPy(w.zh, w.pinyin)}</span></button>`).join('');
}
function scorePlacement() {
  const shownByStage = {}, knownByStage = {};
  placeState.shown.forEach(w => {
    shownByStage[w.stage] = (shownByStage[w.stage] || 0) + 1;
    if (placeState.known.has(w.id)) knownByStage[w.stage] = (knownByStage[w.stage] || 0) + 1;
  });
  const tested = Object.keys(shownByStage).sort((a, b) => STAGE_ORDER.indexOf(a) - STAGE_ORDER.indexOf(b));
  let highestKnown = -1;
  const rows = tested.map(st => {
    const rate = (knownByStage[st] || 0) / shownByStage[st];
    if (rate >= 0.6) highestKnown = Math.max(highestKnown, STAGE_ORDER.indexOf(st));
    return { st, rate, known: knownByStage[st] || 0, shown: shownByStage[st] };
  });
  const recIdx = highestKnown < 0 ? STAGE_ORDER.indexOf(tested[0]) : Math.min(STAGE_ORDER.length - 1, highestKnown + 1);
  const recStage = STAGE_ORDER[recIdx];
  const recKey = segmentForStage(recStage);
  placeState.recommended = recKey;
  placeState.recStage = recStage;
  const dt = computeDailyTarget(recKey, placeState.goal, placeState.months);
  placeState.dailyTarget = dt.perDay;
  $('#plResult').innerHTML = `
    <div class="pl-rec-cap">建議從這裡開始 / Эндээс эхлэхийг зөвлөж байна</div>
    <div class="pl-rec-level"><span class="level-dot" style="background:${levelColor(recKey)}"></span>${levelLabel(recKey)}</div>
    <div class="pl-rec-daily">🎯 建議每天背 <b>${dt.perDay}</b> 個字<br><small>${placeState.months} сарын дотор ${stageInfo(placeState.goal).short} хүрэхийн тулд（共約 ${dt.total} 字）</small></div>
    <div class="pl-rates">${rows.map(r => `
      <div class="pl-rate-row">
        <span class="pl-rate-st" style="color:${stageInfo(r.st).color}">${stageInfo(r.st).short}</span>
        <span class="pl-rate-bar"><span style="width:${Math.round(r.rate * 100)}%;background:${stageInfo(r.st).color}"></span></span>
        <span class="pl-rate-pct">${Math.round(r.rate * 100)}%</span>
      </div>`).join('')}</div>`;
  showPlacementStep(4);
}
function applyPlacementResult() {
  appState.placement = {
    done: true, self: placeState.self, goal: placeState.goal,
    months: placeState.months, recommended: placeState.recommended,
    baseStage: placeState.recStage, dailyTarget: placeState.dailyTarget,
  };
  const seed = STAGE_TO_LADDER[placeState.recStage] != null ? STAGE_TO_LADDER[placeState.recStage] : 0;
  appState.levelEst = { idx: seed, baseIdx: seed, up: 0, down: 0 };
  saveState();
  selectLevel(placeState.recommended);
}
function bindPlacementEvents() {
  const cta = $('#placementCta'); if (cta) cta.onclick = openPlacement;
  $('#plSelfOpts').addEventListener('click', e => { const b = e.target.closest('[data-self]'); if (!b) return; placeState.self = b.dataset.self; plMarkActive($('#plSelfOpts'), b); showPlacementStep(2); });
  $('#plGoalOpts').addEventListener('click', e => { const b = e.target.closest('[data-goal]'); if (!b) return; placeState.goal = b.dataset.goal; plMarkActive($('#plGoalOpts'), b); });
  $('#plTimeOpts').addEventListener('click', e => { const b = e.target.closest('[data-months]'); if (!b) return; placeState.months = Number(b.dataset.months); plMarkActive($('#plTimeOpts'), b); });
  $('#plToTestBtn').onclick = () => {
    if (!placeState.goal || !placeState.months) { openBoarModal('assets/boar_confused_think.png', '🐗 山豬大王說', '請先選好目標程度和時間喔！\nЗорилго болон хугацаагаа сонгоорой!'); return; }
    buildPlacementTest(); showPlacementStep(3);
  };
  $('#plTestGrid').addEventListener('click', e => {
    const b = e.target.closest('[data-wid]'); if (!b) return;
    const id = b.dataset.wid;
    if (placeState.known.has(id)) { placeState.known.delete(id); b.classList.remove('known'); }
    else { placeState.known.add(id); b.classList.add('known'); }
  });
  $('#plFinishBtn').onclick = scorePlacement;
  $('#plStartBtn').onclick = applyPlacementResult;
  $('#plRetryBtn').onclick = openPlacement;
}

// ─── Init ─────────────────────────────────────────────────────────────────────
loadState();
applyScript();
applySentPy();
// Migrate any old level key (e.g. 'b1m') from before the range restructure
if (appState.level && !isValidLevel(appState.level)) { appState.level = null; appState.currentUnit = 1; }
// Clamp current unit to the current level's range
if (appState.level && !currentUnits().some(u => u.unit === appState.currentUnit)) {
  appState.currentUnit = (currentUnits()[0] && currentUnits()[0].unit) || 1;
}
applyLevelClass();
renderLevelScreen();
bindEvents();
bindAuthEvents();
bindPlacementEvents();
cloudInit();

if (appState.level) {
  showScreen('homeScreen', false);
  renderHome();
} else if (!appState.placement || !appState.placement.done) {
  // First-time visitor → start with the placement test
  openPlacement();
} else {
  showScreen('levelScreen', false);
}

// Hide loading screen after a short delay
setTimeout(() => {
  const ls = document.getElementById('loadingScreen');
  if (ls) {
    ls.classList.add('fade-out');
    setTimeout(() => { ls.style.display = 'none'; }, 500);
  }
}, 700);

// Service worker
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('service-worker.js').catch(() => {});
}
