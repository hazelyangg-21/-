/* 대련 2박 3일 여행 플래너 — 앱 로직
 * - 별점(★1~5) 평가만 사용: 현서/은서 각자 별점, ★4~5 = 필수
 * - 저장: 브라우저 localStorage (Storage.adapter 로 분리 → 나중에 클라우드 어댑터로 교체 가능)
 * - 공유: 상태를 delta JSON → LZW → base64url 로 URL 해시(#data=...)에 담아 링크로 주고받음
 * - 지도: Leaflet + CartoDB Positron 타일 (실패 시 fallback 안내)
 */
(function () {
  'use strict';

  var DATA = window.SEED_DATA;
  var STORAGE_KEY = 'dalian-trip-state-v1';
  var PREFS_KEY = 'dalian-trip-prefs-v1';
  var SEED_MERGE_VER = (DATA.seedMerge && DATA.seedMerge.version) || 2;

  var CAT_LABEL = {};
  DATA.categories.forEach(function (c) { CAT_LABEL[c.id] = c.label; });
  var DATE_LABEL = {};
  DATA.dates.forEach(function (d) { DATE_LABEL[d.id] = d.label; });
  var SLOT_LABEL = {};
  DATA.slots.forEach(function (s) { SLOT_LABEL[s.id] = s.label; });
  var DATE_RANK = { '1/12': 0, '1/13': 1, '1/14': 2, '': 3 };
  var ROUTE_DAYS = [
    { id: '1/12', label: 'Day 1 (1/12)' },
    { id: '1/13', label: 'Day 2 (1/13)' },
    { id: '1/14', label: 'Day 3 (1/14)' },
    { id: '', label: '미정' }
  ];
  var PIN_COLOR = { food: '#ff5d7d', cafe: '#ff5d7d', sight: '#8b5cf6', shop: '#8b5cf6', beauty: '#3b82f6' };

  // ─────────────────────────────────────────────
  // 저장 어댑터 (나중에 Google 시트 웹앱 / Supabase 어댑터로 바꿔 끼우면 됨)
  // ─────────────────────────────────────────────
  var Storage = {
    adapter: {
      name: 'localStorage',
      load: function () {
        try {
          var raw = localStorage.getItem(STORAGE_KEY);
          if (!raw) return null;
          var s = JSON.parse(raw);
          if (!s || !Array.isArray(s.places) || !Array.isArray(s.shops)) return null;
          return s;
        } catch (e) { return null; }
      },
      save: function (state) {
        try { localStorage.setItem(STORAGE_KEY, JSON.stringify(state)); return true; } catch (e) { return false; }
      },
      clear: function () {
        try { localStorage.removeItem(STORAGE_KEY); } catch (e) {}
      }
    }
  };

  // ─────────────────────────────────────────────
  // 작은 도우미
  // ─────────────────────────────────────────────
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c];
    });
  }
  function pad2(n) { return n < 10 ? '0' + n : '' + n; }
  function formatDateTime(ts) {
    var d = new Date(ts);
    return (d.getMonth() + 1) + '/' + d.getDate() + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }
  function starVal(v) { var n = Math.round(Number(v)); return (n >= 1 && n <= 5) ? n : 0; }
  function coordOrNull(v) {
    if (v === null || v === undefined || v === '') return null;
    var n = Number(v);
    return isFinite(n) ? n : null;
  }
  function hasCoord(p) { return p && p.lat !== null && p.lng !== null && isFinite(p.lat) && isFinite(p.lng); }

  var idSeq = 0;
  function newId(prefix) {
    idSeq += 1;
    return prefix + Date.now().toString(36) + idSeq.toString(36) + Math.random().toString(36).slice(2,8);
  }

  function normPlace(o) {
    o = o || {};
    var date = (typeof o.date === 'string' && Object.prototype.hasOwnProperty.call(DATE_LABEL, o.date)) ? o.date : '';
    var ord = Number(o.order);
    return {
      id: String(o.id || newId('p')),
      name: String(o.name || '이름 없음'),
      zh: String(o.zh || ''),
      cat: CAT_LABEL[o.cat] ? o.cat : 'sight',
      area: String(o.area || ''),
      date: date,
      time: String(o.time || ''),
      slot: SLOT_LABEL[o.slot] ? o.slot : 'free',
      note: String(o.note || ''),
      lat: coordOrNull(o.lat),
      lng: coordOrNull(o.lng),
      order: isFinite(ord) ? ord : 0,
      rh: starVal(o.rh),
      re: starVal(o.re)
    };
  }
  function normShop(o) {
    o = o || {};
    var st = DATA.shopStatuses.indexOf(o.status) >= 0 ? o.status : '확인 전';
    var ch = DATA.shopChannels.indexOf(o.channel) >= 0 ? o.channel : '미정';
    return {
      id: String(o.id || newId('s')),
      name: String(o.name || '이름 없음'),
      zh: String(o.zh || ''),
      area: String(o.area || ''),
      price: String(o.price || ''),
      status: st,
      channel: ch,
      contact: String(o.contact || ''),
      lat: coordOrNull(o.lat),
      lng: coordOrNull(o.lng),
      rh: starVal(o.rh),
      re: starVal(o.re),
      note: String(o.note || '')
    };
  }

  function defaultState() {
    return {
      places: DATA.places.map(function (x) { return normPlace(x); }),
      shops: DATA.shops.map(function (x) { return normShop(x); }),
      deletedPlaceIds: [],
      deletedShopIds: [],
      seedMergeVer: SEED_MERGE_VER,
      updatedAt: null
    };
  }

  // ─────────────────────────────────────────────
  // 새 기본 항목 안전 자동 병합 (버전당 1회 · 별점·날짜·슬롯·삭제는 절대 건드리지 않음)
  // ─────────────────────────────────────────────
  function findInList(list, id) {
    for (var i = 0; i < list.length; i++) if (list[i].id === id) return list[i];
    return null;
  }
  function hasDeletedId(list, id) { return Array.isArray(list) && list.indexOf(id) >= 0; }
  function applySeedMerge(st) {
    if (!st || (st.seedMergeVer || 0) >= SEED_MERGE_VER) return false;
    var cfg = DATA.seedMerge || {};
    if (!Array.isArray(st.deletedPlaceIds)) st.deletedPlaceIds = [];
    if (!Array.isArray(st.deletedShopIds)) st.deletedShopIds = [];
    // ① 새로 추가된 기본 항목: 현재 상태에 id가 없고, 삭제한 기록에도 없을 때만 자동 추가
    (cfg.newPlaceIds || []).forEach(function (id) {
      var seed = findInList(DATA.places, id);
      if (seed && !findInList(st.places, id) && !hasDeletedId(st.deletedPlaceIds, id)) st.places.push(normPlace(seed));
    });
    (cfg.newShopIds || []).forEach(function (id) {
      var seed = findInList(DATA.shops, id);
      if (seed && !findInList(st.shops, id) && !hasDeletedId(st.deletedShopIds, id)) st.shops.push(normShop(seed));
    });
    // ② 기존 항목: 아직 옛 문구일 때만 최소한으로 보강 (별점 rh/re·날짜·시간·순서·슬롯은 그대로)
    var placeRule = {
      p02: function (cur) { return (String(cur.name) + String(cur.zh) + String(cur.note)).indexOf('星冉') === -1; },
      p15: function (cur) { return String(cur.note).indexOf('브레이크타임') === -1; }
    };
    (cfg.enrichPlaceIds || []).forEach(function (id) {
      var cur = findInList(st.places, id), seed = findInList(DATA.places, id), rule = placeRule[id];
      if (!cur || !seed || !rule || !rule(cur)) return;
      if (seed.name) cur.name = seed.name;
      if (seed.zh) cur.zh = seed.zh;
      if (seed.note) cur.note = seed.note;
    });
    var shopRule = {
      s07: function (cur) { return (String(cur.name) + String(cur.zh) + String(cur.note)).indexOf('星冉') === -1; }
    };
    (cfg.enrichShopIds || []).forEach(function (id) {
      var cur = findInList(st.shops, id), seed = findInList(DATA.shops, id), rule = shopRule[id];
      if (!cur || !seed || !rule || !rule(cur)) return;
      if (seed.name) cur.name = seed.name;
      if (seed.zh) cur.zh = seed.zh;
      if (seed.price) cur.price = seed.price;
      if (seed.status) cur.status = seed.status;
      if (seed.note) cur.note = seed.note;
    });
    st.seedMergeVer = SEED_MERGE_VER;
    return true;
  }

  // ─────────────────────────────────────────────
  // 앱 상태
  // ─────────────────────────────────────────────
  var state = null;
  var prefs = { sender: '현서' };
  var ui = {
    tab: 'places',
    cat: 'all',
    mustOnly: false,
    sort: 'default',
    query: '',
    shopQuery: '',
    routeDate: '1/12',
    selectedId: null,
    shareLink: '',
    jsonIn: '',
    jsonOut: ''
  };

  var els = {
    tabs: document.getElementById('tabs'),
    views: {
      places: document.getElementById('view-places'),
      route: document.getElementById('view-route'),
      shops: document.getElementById('view-shops'),
      share: document.getElementById('view-share')
    },
    modalRoot: document.getElementById('modal-root'),
    toast: document.getElementById('toast')
  };

  var toastTimer = null;
  function toast(msg) {
    if (!els.toast) return;
    els.toast.textContent = msg;
    els.toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { els.toast.classList.remove('show'); }, 2600);
  }

  function savePrefs() { try { localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)); } catch (e) {} }
  function saveState() {
    state.updatedAt = Date.now();
    var ok = Storage.adapter.save(state);
    if (!ok) toast('이 브라우저에 저장하지 못했어요 (저장 공간 확인)');
    saveCloudChange();
  }

  function loadAll() {
    try {
      var raw = localStorage.getItem(PREFS_KEY);
      if (raw) {
        var p = JSON.parse(raw);
        if (p && (p.sender === '현서' || p.sender === '은서')) prefs.sender = p.sender;
      }
    } catch (e) {}
    var saved = Storage.adapter.load();
    if (saved) {
      state = {
        places: saved.places.map(normPlace),
        shops: saved.shops.map(normShop),
        deletedPlaceIds: Array.isArray(saved.deletedPlaceIds) ? saved.deletedPlaceIds.slice() : [],
        deletedShopIds: Array.isArray(saved.deletedShopIds) ? saved.deletedShopIds.slice() : [],
        seedMergeVer: saved.seedMergeVer || 0,
        updatedAt: saved.updatedAt || null
      };
      if (applySeedMerge(state)) Storage.adapter.save(state);
    } else {
      state = defaultState();
    }
  }

  function findPlace(id) {
    for (var i = 0; i < state.places.length; i++) if (state.places[i].id === id) return state.places[i];
    return null;
  }
  function findShop(id) {
    for (var i = 0; i < state.shops.length; i++) if (state.shops[i].id === id) return state.shops[i];
    return null;
  }

  function avgRating(p) {
    var r = [];
    if (p.rh > 0) r.push(p.rh);
    if (p.re > 0) r.push(p.re);
    if (!r.length) return 0;
    var s = 0; for (var i = 0; i < r.length; i++) s += r[i];
    return s / r.length;
  }
  // 별 4~5점을 준 사람이 있으면 '필수 코스'
  function isMust(p) { return (p.rh >= 4) || (p.re >= 4); }

  function nextOrder(date) {
    var max = 0;
    state.places.forEach(function (x) { if (x.date === date && x.order > max) max = x.order; });
    return max + 10;
  }

  function amapUrl(q) { return 'https://uri.amap.com/search?keyword=' + encodeURIComponent(q || ''); }

  function orderCmp(a, b) {
    if (a.order !== b.order) return a.order - b.order;
    return String(a.time).localeCompare(String(b.time));
  }
  function haversine(aLat, aLng, bLat, bLng) {
    var R = 6371, rad = Math.PI / 180;
    var dLat = (bLat - aLat) * rad, dLng = (bLng - aLng) * rad;
    var s1 = Math.sin(dLat / 2), s2 = Math.sin(dLng / 2);
    var h = s1 * s1 + Math.cos(aLat * rad) * Math.cos(bLat * rad) * s2 * s2;
    return 2 * R * Math.asin(Math.sqrt(h));
  }

  function slotBadge(slot) {
    var id = SLOT_LABEL[slot] ? slot : 'free';
    return '<span class="slot-badge" data-slot="' + id + '">' + SLOT_LABEL[id] + '</span>';
  }

  // ─────────────────────────────────────────────
  // 클립보드
  // ─────────────────────────────────────────────
  function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) {
      return navigator.clipboard.writeText(text).then(function () { return true; }).catch(function () { return fallbackCopy(text); });
    }
    return Promise.resolve(fallbackCopy(text));
  }
  function fallbackCopy(text) {
    try {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.top = '-1000px';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      ta.setSelectionRange(0, text.length);
      var ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return ok;
    } catch (e) { return false; }
  }

  // ─────────────────────────────────────────────
  // 렌더 — 탭/뷰 전환
  // ─────────────────────────────────────────────
  function render() {
    Array.prototype.forEach.call(els.tabs.children, function (b) {
      var on = b.getAttribute('data-tab') === ui.tab;
      b.classList.toggle('active', on);
      if (on) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
    });
    Object.keys(els.views).forEach(function (k) {
      var on = k === ui.tab;
      els.views[k].classList.toggle('active', on);
      els.views[k].setAttribute('aria-hidden', on ? 'false' : 'true');
    });
    if (ui.tab === 'places') renderPlaces();
    else if (ui.tab === 'route') renderRoute();
    else if (ui.tab === 'shops') renderShops();
    else if (ui.tab === 'prep') renderPrep();
    else renderShare();
  }

  // ─────────────────────────────────────────────
  // ① 투표(장소) — 별점 평가
  // ─────────────────────────────────────────────
  function catChip(val, label, count) {
    var on = ui.cat === val;
    return '<button type="button" class="chip' + (on ? ' active' : '') + '" data-act="set-cat" data-val="' + val + '" aria-pressed="' + (on ? 'true' : 'false') + '">' +
      esc(label) + '<span class="n">' + count + '</span></button>';
  }

  function starRow(item, who, label, act) {
    var cur = who === 'h' ? (item.rh || 0) : (item.re || 0);
    var btns = '';
    for (var i = 1; i <= 5; i++) {
      var on = i <= cur;
      btns += '<button type="button" class="star-btn' + (on ? ' on' : '') + '" data-act="' + act + '" data-id="' + item.id + '" data-who="' + who + '" data-val="' + i + '" aria-pressed="' + (cur === i ? 'true' : 'false') + '" aria-label="' + label + ' 별 ' + i + '점">★</button>';
    }
    return '<div class="star-line"><span class="vote-name">' + label + '</span><div class="stars" role="group" aria-label="' + label + ' 별점">' + btns + '</div>' +
      (who === 'h' ? '<span class="star-avg">' + (avgRating(item) ? '평균 ★' + avgRating(item).toFixed(1) : '') + '</span>' : '') + '</div>';
  }

  function zhButton(item) {
    if (!item.zh) return '';
    return '<button type="button" class="zh-btn" data-act="copy-zh" data-id="' + item.id + '" aria-label="중국어 이름 복사: ' + esc(item.zh) + '">' +
      '<span class="zh-text">' + esc(item.zh) + '</span><span class="zh-copy">복사</span></button>';
  }

  function badgeHtml(item) {
    var html = '';
    if (isMust(item)) html += '<span class="badge b-must">★ 필수</span>';
    var a = avgRating(item);
    if (a) html += '<span class="avg-badge">★ ' + a.toFixed(1) + '</span>';
    if (!a) html += '<span class="badge b-none">별점 전</span>';
    return html;
  }

  function slotSelect(item) {
    return '<select data-act="slot" data-id="' + item.id + '" aria-label="' + esc(item.name) + ' 슬롯">' +
      DATA.slots.map(function (s) { return '<option value="' + s.id + '"' + (item.slot === s.id ? ' selected' : '') + '>' + s.label + '</option>'; }).join('') +
      '</select>';
  }
  function dateSelect(item) {
    return '<select data-act="date" data-id="' + item.id + '" aria-label="' + esc(item.name) + ' 날짜">' +
      DATA.dates.map(function (d) { return '<option value="' + d.id + '"' + (item.date === d.id ? ' selected' : '') + '>' + d.label + '</option>'; }).join('') +
      '</select>';
  }

  function placeCard(p) {
    var must = isMust(p);
    var noteHtml = '';
    if (p.time || p.note) {
      noteHtml = '<p class="note">' + (p.time ? '<span class="time">' + esc(p.time) + '</span>' : '') + esc(p.note) + '</p>';
    }
    return '<article class="card place-card' + (must ? ' st-must' : '') + '" data-id="' + p.id + '">' +
      '<div class="card-head">' +
        '<div class="badges">' + badgeHtml(p) + '<span class="tag tag-cat" data-cat="' + p.cat + '">' + CAT_LABEL[p.cat] + '</span></div>' +
        '<button type="button" class="icon-btn" data-act="edit-place" data-id="' + p.id + '" aria-label="' + esc(p.name) + ' 수정">수정</button>' +
      '</div>' +
      '<div class="pc-top">' + photoSlotHtml(p) +
        '<div class="pc-main">' +
          '<h3 class="place-name">' + esc(p.name) + '</h3>' +
          zhButton(p) +
        '</div>' +
      '</div>' +
      '<div class="meta-row">' +
        '<span class="area-pill">' + esc(p.area || '구역 미정') + '</span>' +
        '<div class="meta-selects">' + slotSelect(p) + dateSelect(p) + '</div>' +
      '</div>' +
      photoHtml(p,false) + noteHtml + orderHtml(p) +
      (p.rh>=4&&p.re>=4?'<span class="dp-consensus">♥ 둘 다 ★4+</span>':p.rh&&p.re&&Math.abs(p.rh-p.re)>=3?'<span class="dp-consensus">별점 차이 있음 · 이야기해 보기</span>':'') +
      '<div class="vote-box">' +
        starRow(p, 'h', '현서', 'rate') +
        starRow(p, 'e', '은서', 'rate') +
      '</div>' +
      '<div class="card-foot">' +
        '<a class="map-link" href="' + amapUrl(p.zh || p.name) + '" target="_blank" rel="noopener">고덕지도에서 보기 ↗</a>' +
        '<button type="button" class="link-danger" data-act="del-place" data-id="' + p.id + '">삭제</button>' +
      '</div>' +
    '</article>';
  }

  function normQuery(s) { return String(s == null ? '' : s).toLowerCase().replace(/\s+/g, ' ').trim(); }
  function matchQuery(hay, q) {
    if (!q) return true;
    var tokens = q.split(' ');
    for (var i = 0; i < tokens.length; i++) if (tokens[i] && hay.indexOf(tokens[i]) === -1) return false;
    return true;
  }
  function placeHay(p) {
    return normQuery([p.name, p.zh, p.area, p.note, CAT_LABEL[p.cat] || '', SLOT_LABEL[p.slot] || '', DATE_LABEL[p.date] || '', p.time].join(' '));
  }
  function shopHay(s) {
    return normQuery([s.name, s.zh, s.area, s.price, s.note, s.status, s.channel, s.contact].join(' '));
  }
  function searchBoxHtml(id, value, placeholder, clearAct) {
    var has = !!String(value || '').trim();
    return '<div class="search-box" role="search">' +
      '<span class="search-ico" aria-hidden="true">🔎</span>' +
      '<input id="' + id + '" class="search-input" type="text" inputmode="search" enterkeyhint="search" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" placeholder="' + esc(placeholder) + '" value="' + esc(value || '') + '" aria-label="' + esc(placeholder) + '">' +
      '<button type="button" class="search-clear" id="' + id + 'Clear" data-act="' + clearAct + '" aria-label="검색어 지우기"' + (has ? '' : ' hidden') + '>×</button>' +
    '</div>';
  }
  function placesFiltered() {
    var q = normQuery(ui.query);
    var list = state.places.filter(function (p) {
      if (ui.cat !== 'all' && p.cat !== ui.cat) return false;
      if (ui.mustOnly && !isMust(p)) return false;
      if (!matchQuery(placeHay(p), q)) return false;
      return true;
    });
    if (ui.sort === 'rating') {
      list.sort(function (a, b) {
        var d = avgRating(b) - avgRating(a);
        if (d) return d;
        var ts = ((b.rh || 0) + (b.re || 0)) - ((a.rh || 0) + (a.re || 0));
        if (ts) return ts;
        return (DATE_RANK[a.date] - DATE_RANK[b.date]) || orderCmp(a, b) || a.name.localeCompare(b.name);
      });
    } else {
      list.sort(function (a, b) {
        return (DATE_RANK[a.date] - DATE_RANK[b.date]) || orderCmp(a, b) || a.name.localeCompare(b.name);
      });
    }
    return list;
  }
  function placesListHtml(list) {
    if (list.length) return '<div class="card-grid">' + list.map(placeCard).join('') + '</div>';
    if (normQuery(ui.query)) {
      return '<div class="empty">🔎 <b>‘' + esc(ui.query.trim()) + '’</b> 검색 결과가 없어요.<br>다른 검색어를 입력하거나 필터를 바꿔 보세요.<br><button type="button" class="chip clear-chip" data-act="clear-search">검색어 지우기</button></div>';
    }
    return '<div class="empty">조건에 맞는 장소가 없어요.<br>필터를 바꾸거나 오른쪽 아래 <b>+ 추가</b>로 새로 넣어 보세요.</div>';
  }
  function placeResultText(list) {
    var mustN = list.filter(isMust).length;
    if (normQuery(ui.query)) {
      return '‘<b>' + esc(ui.query.trim()) + '</b>’ 검색 결과 <b>' + list.length + '</b>곳' + (list.length ? ' · ★4+ 필수 ' + mustN + '곳' : '');
    }
    return '지금 <b>' + list.length + '</b>곳 보는 중 · <b>★4+ 필수 ' + mustN + '</b>곳';
  }
  function applyPlaceSearch() {
    var list = placesFiltered();
    var listEl = document.getElementById('placeList');
    if (listEl) listEl.innerHTML = placesListHtml(list);
    var rt = document.getElementById('placeResultText');
    if (rt) rt.innerHTML = placeResultText(list);
    var cb = document.getElementById('placeSearchClear');
    if (cb) cb.hidden = !normQuery(ui.query);
  }
  function clearPlaceSearch() {
    ui.query = '';
    var inp = document.getElementById('placeSearch');
    if (inp) { inp.value = ''; try { inp.focus(); } catch (e) {} }
    applyPlaceSearch();
  }

  function renderPlaces() {
    var counts = { all: state.places.length };
    DATA.categories.forEach(function (c) { counts[c.id] = 0; });
    var mustCount = 0;
    state.places.forEach(function (p) {
      counts[p.cat] = (counts[p.cat] || 0) + 1;
      if (isMust(p)) mustCount += 1;
    });

    var catChips = catChip('all', '전체', counts.all) +
      DATA.categories.map(function (c) { return catChip(c.id, c.label, counts[c.id] || 0); }).join('') +
      '<button type="button" class="chip chip-must' + (ui.mustOnly ? ' active' : '') + '" data-act="toggle-must" aria-pressed="' + (ui.mustOnly ? 'true' : 'false') + '">★4+ 필수만 보기<span class="n">' + mustCount + '</span></button>';

    var list = placesFiltered();

    var sortSel = '<label class="sort-line"><span>정렬</span><select data-act="sort" aria-label="정렬 기준">' +
      '<option value="default"' + (ui.sort === 'default' ? ' selected' : '') + '>기본(날짜·순서)</option>' +
      '<option value="rating"' + (ui.sort === 'rating' ? ' selected' : '') + '>별점 높은 순</option>' +
      '</select></label>';

    els.views.places.innerHTML =
      '<div class="filter-block">' +
        searchBoxHtml('placeSearch', ui.query, '장소·중국어·지역·메모 검색...', 'clear-search') +
        '<div class="chip-row" role="group" aria-label="카테고리·필수 필터">' + catChips + '</div>' +
        '<div class="result-line">' +
          '<span class="result-text" id="placeResultText">' + placeResultText(list) + '</span>' +
          sortSel +
        '</div>' +
      '</div>' +
      '<div id="placeList">' + placesListHtml(list) + '</div>' +
      '<button type="button" class="fab" data-act="add-place" aria-label="장소 추가">+ 추가</button>';
  }

  // ─────────────────────────────────────────────
  // ② 동선 + 지도
  // ─────────────────────────────────────────────
  var ROUTE_SKELETON =
    '<div class="map-wrap" id="mapWrap">' +
      '<div id="tripMap" class="trip-map" role="application" aria-label="날짜별 동선 지도"></div>' +
      '<button type="button" class="map-fit-btn" data-act="map-fit">⤢ 전체 맞춤</button>' +
      '<div class="map-fallback" id="mapFallback" hidden>지도를 불러오지 못했어요. 인터넷 연결을 확인해 주세요 — 아래 동선 목록과 고덕지도 링크는 그대로 쓸 수 있어요.</div>' +
    '</div>' +
    '<div id="routeDynamic"></div>';

  var mapState = { map: null, layer: null, bounds: null, autoFit: true, initTried: false, tileErrors: 0, markers: [] };

  function showMapFallback(msg) {
    var fb = document.getElementById('mapFallback');
    var wrap = document.getElementById('mapWrap');
    if (fb) { if (msg) fb.innerHTML = msg; fb.hidden = false; }
    if (wrap) wrap.classList.add('no-map');
  }

  function ensureMap() {
    if (mapState.map) return true;
    if (typeof window.L === 'undefined' || !window.L || !window.L.map) {
      if (!mapState.initTried) { mapState.initTried = true; showMapFallback(); }
      return false;
    }
    mapState.initTried = true;
    var L = window.L;
    var map = L.map('tripMap', { zoomControl: false, attributionControl: true, minZoom: 10, maxZoom: 18 });
    var tiles = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors'
    });
    tiles.on('tileerror', function () {
      mapState.tileErrors += 1;
      if (mapState.tileErrors === 5) showMapFallback('지도 타일을 불러오지 못했어요. 아래 동선 목록과 고덕지도 링크는 그대로 쓸 수 있어요.');
    });
    tiles.addTo(map);
    L.control.zoom({ position: 'bottomright' }).addTo(map);
    map.setView([DATA.hotel.lat, DATA.hotel.lng], 13);
    mapState.map = map;
    mapState.layer = L.layerGroup().addTo(map);
    setTimeout(function () { try { map.invalidateSize(); } catch (e) {} }, 80);
    return true;
  }

  function fitMapToBounds() {
    if (!mapState.map || !mapState.bounds) return;
    var b = mapState.bounds;
    if (!b.isValid()) return;
    try {
      mapState.map.invalidateSize();
      if (b.getNorthEast().equals(b.getSouthWest())) mapState.map.setView(b.getCenter(), 15);
      else mapState.map.fitBounds(b, { padding: [44, 44], maxZoom: 16 });
    } catch (e) {}
    mapState.autoFit = false;
  }

  function hotelPopupHtml() {
    return '<div class="map-pop"><strong>🏨 한팅 호텔 다롄 칭니와 상업거리점</strong>' +
      '<div class="mp-zh">汉庭酒店 大连青泥洼商业街店 · 中山路110号</div>' +
      '<div class="mp-meta">지하철 칭니와교역 도보 210m · 일정의 시작·끝 지점</div></div>';
  }
  function placePopupHtml(p, idx, numbered) {
    var a = avgRating(p);
    return '<div class="map-pop">' +
      '<strong>' + (numbered ? (idx + 1) + '. ' : '') + esc(p.name) + '</strong>' +
      (p.zh ? '<div class="mp-zh">' + esc(p.zh) + '</div>' : '') +
      '<div class="mp-meta">' + slotBadge(p.slot) + ' ' + CAT_LABEL[p.cat] + ' · ' + esc(p.area || '구역 미정') + (p.time ? ' · ' + esc(p.time) : '') + '</div>' +
      '<div class="mp-votes">현서 ★' + (p.rh || '-') + ' · 은서 ★' + (p.re || '-') + (a ? ' · 평균 ★' + a.toFixed(1) : '') + (isMust(p) ? ' · ★ 필수' : '') + '</div>' +
      '<a class="mp-link" href="' + amapUrl(p.zh || p.name) + '" target="_blank" rel="noopener">고덕지도 길찾기 ↗</a>' +
    '</div>';
  }

  function routeList() {
    return state.places.filter(function (p) { return p.date === ui.routeDate; }).sort(orderCmp);
  }

  function updateMap() {
    if (!ensureMap()) return;
    var L = window.L;
    var map = mapState.map;
    mapState.layer.clearLayers();
    mapState.markers = [];
    var bounds = L.latLngBounds();
    var hotelLL = [DATA.hotel.lat, DATA.hotel.lng];
    bounds.extend(hotelLL);
    var hotelIcon = L.divIcon({ className: 'map-div-icon', html: '<div class="map-pin hotel">H</div>', iconSize: [34, 34], iconAnchor: [17, 17], popupAnchor: [0, -18] });
    L.marker(hotelLL, { icon: hotelIcon, zIndexOffset: 1200, title: '한팅 호텔 상업거리점' }).bindPopup(hotelPopupHtml()).addTo(mapState.layer);

    var shown = routeList();
    var numbered = ui.routeDate !== '';
    var pts = shown.filter(hasCoord);

    if (numbered && pts.length > 1) {
      var latlngs = pts.map(function (p) { return [p.lat, p.lng]; });
      // 트리플 느낌: 밝은 케이싱 + 짙은 회색 점선
      L.polyline(latlngs, { color: '#ffffff', weight: 7, opacity: 0.9, lineCap: 'round', lineJoin: 'round' }).addTo(mapState.layer);
      L.polyline(latlngs, { color: '#3f4756', weight: 2.6, opacity: 0.9, dashArray: '6, 8', lineCap: 'round', lineJoin: 'round' }).addTo(mapState.layer);
    }

    pts.forEach(function (p) {
      var i = shown.indexOf(p);
      var must = isMust(p);
      var size = must ? 34 : 32;
      var cls = 'map-pin cat-' + p.cat + (must ? ' must' : '') + (numbered ? '' : ' dot');
      if (p.id === ui.selectedId) cls += ' picked';
      var html = '<div class="' + cls + '">' + (numbered ? (i + 1) : '') + '</div>';
      var icon = L.divIcon({ className: 'map-div-icon', html: html, iconSize: [size, size], iconAnchor: [size / 2, size / 2], popupAnchor: [0, -size / 2 - 2] });
      var marker = L.marker([p.lat, p.lng], { icon: icon, zIndexOffset: must ? 600 : 100 });
      marker.bindPopup(placePopupHtml(p, i, numbered));
      marker.on('click', function () { selectPlace(p.id); });
      marker.addTo(mapState.layer);
      mapState.markers.push({ id: p.id, marker: marker });
      bounds.extend([p.lat, p.lng]);
    });

    mapState.bounds = bounds;
    if (mapState.autoFit) fitMapToBounds();
  }

  function selectPlace(id) {
    ui.selectedId = id;
    mapState.markers.forEach(function (m) {
      try {
        var el = m.marker.getElement();
        if (!el) return;
        var pin = el.querySelector ? el.querySelector('.map-pin') : null;
        if (pin) pin.classList.toggle('picked', m.id === id);
      } catch (e) {}
    });
    var mc = document.getElementById('miniCard');
    if (mc) mc.innerHTML = miniCardHtml();
    var items = document.querySelectorAll('.route-item');
    Array.prototype.forEach.call(items, function (li) {
      li.classList.toggle('is-selected', li.getAttribute('data-id') === id);
    });
  }

  function miniCardHtml() {
    var shown = routeList();
    var p = null;
    for (var i = 0; i < shown.length; i++) if (shown[i].id === ui.selectedId) { p = shown[i]; break; }
    if (!p) p = shown.length ? shown[0] : null;
    if (!p) return '<div class="mini-card"><div class="mini-main"><div class="mini-sub">지도에 표시할 장소가 없어요.</div></div></div>';
    var idx = shown.indexOf(p);
    var counted = ui.routeDate !== '';
    var a = avgRating(p);
    return '<div class="mini-card">' +
      '<span class="mini-num" style="background:' + (PIN_COLOR[p.cat] || '#8b5cf6') + '">' + (counted ? (idx + 1) : '·') + '</span>' +
      '<div class="mini-main">' +
        '<div class="mini-title">' + esc(p.name) + ' ' + badgeHtml(p) + '</div>' +
        '<div class="mini-sub">' + slotBadge(p.slot) + ' ' + CAT_LABEL[p.cat] + ' · ' + esc(p.area || '구역 미정') + (p.time ? ' · ' + esc(p.time) : '') + '</div>' +
        '<div class="mini-meta">현서 ★' + (p.rh || '-') + ' · 은서 ★' + (p.re || '-') + ' · <span class="st">' + (a ? '평균 ★' + a.toFixed(1) : '별점 전') + '</span></div>' + photoHtml(p,true) +
      '</div>' +
      '<a class="mini-go" href="' + amapUrl(p.zh || p.name) + '" target="_blank" rel="noopener" aria-label="' + esc(p.name) + ' 고덕지도 길찾기">↗</a>' +
    '</div>';
  }

  function mustBoxHtml() {
    var list = state.places.filter(function (p) { return isMust(p) && p.date === ''; });
    if (!list.length) return '';
    return '<div class="must-box">' +
      '<div class="must-title">★ 필수 미배정 ' + list.length + '곳! 어느 날에 넣을까요?</div>' +
      list.map(function (p) {
        return '<div class="must-row">' +
          '<div class="must-name"><span class="must-star">★</span> ' + esc(p.name) + '<span class="must-sub">' + esc(p.area || '구역 미정') + ' · ★' + avgRating(p).toFixed(1) + '</span></div>' +
          '<div class="must-btns">' + ['1/12', '1/13', '1/14'].map(function (d) {
            return '<button type="button" class="quick-btn" data-act="quick-assign" data-id="' + p.id + '" data-val="' + d + '">' + d + '+</button>';
          }).join('') + '</div>' +
        '</div>';
      }).join('') +
    '</div>';
  }

  function renderRoute() {
    var shown = routeList();
    var hasSel = false;
    for (var si = 0; si < shown.length; si++) if (shown[si].id === ui.selectedId) { hasSel = true; break; }
    if (!hasSel) ui.selectedId = shown.length ? shown[0].id : null;

    var dayTabs = ROUTE_DAYS.map(function (d) {
      var n = state.places.filter(function (p) { return p.date === d.id; }).length;
      return '<button type="button" class="day-pill' + (ui.routeDate === d.id ? ' active' : '') + '" data-act="route-date" data-val="' + d.id + '" aria-pressed="' + (ui.routeDate === d.id ? 'true' : 'false') + '">' +
        d.label + '<span class="n"> ' + n + '</span></button>';
    }).join('');

    var areas = [];
    shown.forEach(function (p) {
      var a = p.area || '구역 미정';
      if (!areas.length || areas[areas.length - 1] !== a) areas.push(a);
    });
    var flowHtml = areas.length
      ? areas.map(function (a) { return '<span>' + esc(a) + '</span>'; }).join('<span class="arrow">→</span>')
      : '<span style="color:var(--muted);font-weight:700">아직 배정된 장소가 없어요</span>';

    var listHtml = '';
    if (shown.length) {
      var rows = [];
      shown.forEach(function (p, i) {
        if (i > 0) { rows.push('<li class="route-connector" aria-hidden="true"><span></span></li>'); rows.push(gapHtml(shown[i-1],p)); }
        rows.push(
          '<li class="route-item' + (p.id === ui.selectedId ? ' is-selected' : '') + '" data-id="' + p.id + '">' +
            '<div class="ri-time">' + (p.time ? esc(p.time) : '—') + '</div>' +
            '<div class="ri-main">' +
              '<div class="ri-title">' + slotBadge(p.slot) + '<button type="button" class="ri-name" data-act="select-place" data-id="' + p.id + '">' + esc(p.name) + '</button>' + badgeHtml(p) + '</div>' +
              '<div class="ri-sub">' + esc(p.area || '구역 미정') + ' · ' + CAT_LABEL[p.cat] + (p.note ? ' · ' + esc(p.note) : '') + '</div>' +
              '<div class="ri-links">' +
                '<a class="map-link" href="' + amapUrl(p.zh || p.name) + '" target="_blank" rel="noopener">고덕지도 위치 ↗</a>' +
                '<button type="button" class="map-link" style="border:0;background:transparent" data-act="edit-place" data-id="' + p.id + '">메모 수정</button>' +
              '</div>' +
            '</div>' +
            '<div class="ri-btns">' +
              '<button type="button" class="move-btn" data-act="move" data-id="' + p.id + '" data-dir="-1" aria-label="' + esc(p.name) + ' 위로"' + (i === 0 ? ' disabled' : '') + '>▲</button>' +
              '<button type="button" class="move-btn" data-act="move" data-id="' + p.id + '" data-dir="1" aria-label="' + esc(p.name) + ' 아래로"' + (i === shown.length - 1 ? ' disabled' : '') + '>▼</button>' +
            '</div>' +
          '</li>'
        );
      });
      listHtml = '<ol class="route-list">' + rows.join('') + '</ol>';
    } else {
      listHtml = '<div class="empty">이 날짜에 아직 장소가 없어요.<br>‘투표’ 탭에서 카드의 날짜를 바꾸거나 <b>✨ 동선 자동 추천</b>을 눌러 보세요.</div>';
    }

    var dyn = document.getElementById('routeDynamic');
    if (!dyn) return;
    dyn.innerHTML =
      '<div class="day-tabs" role="group" aria-label="날짜 선택">' + dayTabs + '</div>' +
      '<div id="miniCard">' + miniCardHtml() + '</div>' +
      '<div class="route-tools">' +
        '<button type="button" class="btn btn-primary reco-btn" data-act="reco-open">✨ 동선 자동 추천</button>' +
      '</div>' +
      mustBoxHtml() +
      '<div class="route-flow-box">' +
        '<div class="route-flow-label">' + DATE_LABEL[ui.routeDate] + ' 구역 흐름</div>' +
        '<div class="route-flow">' + flowHtml + '</div>' +
      '</div>' +
      listHtml;

    updateMap();
  }

  // ─────────────────────────────────────────────
  // 동선 자동 추천 (구역 클러스터링 + 최근접 이웃)
  // ─────────────────────────────────────────────
  function buildRecommendation() {
    var hotel = [DATA.hotel.lat, DATA.hotel.lng];
    // 날짜별 권역 중심: 1/12 도착일=동강/동방수성 쪽, 1/13 풀타임=성해광장/연화산/더캐슬 쪽, 1/14 귀국일=호텔·중산광장 근처
    var centers = {
      '1/12': [38.9285, 121.6750],
      '1/13': [38.8800, 121.5920],
      '1/14': [38.9214, 121.6449]
    };
    var days = ['1/12', '1/13', '1/14'];
    var targets = state.places.filter(function (p) { return isMust(p) && hasCoord(p); });
    var buckets = { '1/12': [], '1/13': [], '1/14': [] };

    targets.forEach(function (p) {
      var nearHotel = haversine(p.lat, p.lng, hotel[0], hotel[1]);
      var pick = null, best = Infinity;
      days.forEach(function (d) {
        if (d === '1/14' && nearHotel > 2.5) return; // 귀국일은 호텔 반경 2.5km 안만
        var dd = haversine(p.lat, p.lng, centers[d][0], centers[d][1]);
        if (dd < best) { best = dd; pick = d; }
      });
      if (!pick) pick = buckets['1/12'].length <= buckets['1/13'].length ? '1/12' : '1/13';
      buckets[pick].push(p);
    });

    var plan = {};
    var total = 0;
    days.forEach(function (d) {
      var remaining = buckets[d].slice();
      var ordered = [];
      var cur = hotel;
      var dist = 0;
      while (remaining.length) {
        var bi = 0, bd = Infinity;
        for (var i = 0; i < remaining.length; i++) {
          var dd = haversine(cur[0], cur[1], remaining[i].lat, remaining[i].lng);
          if (dd < bd) { bd = dd; bi = i; }
        }
        var pickP = remaining.splice(bi, 1)[0];
        dist += bd;
        ordered.push(pickP);
        cur = [pickP.lat, pickP.lng];
      }
      plan[d] = { places: ordered, dist: dist };
      total += dist;
    });
    return { plan: plan, total: total, count: targets.length };
  }

  function openRecoModal() {
    var result = buildRecommendation();
    if (!result.count) {
      toast('먼저 ★4~5 별점을 매겨 주세요 — 필수 장소만 추천해요');
      return;
    }
    var days = ['1/12', '1/13', '1/14'];
    var daysHtml = days.map(function (d) {
      var day = result.plan[d];
      var rows = day.places.length
        ? '<ol class="reco-list">' + day.places.map(function (p, i) {
            return '<li><span class="reco-num" style="background:' + (PIN_COLOR[p.cat] || '#8b5cf6') + '">' + (i + 1) + '</span>' +
              '<span>' + esc(p.name) + ' <span class="reco-sub">' + SLOT_LABEL[p.slot] + ' · ' + esc(p.area || '구역 미정') + '</span></span></li>';
          }).join('') + '</ol>'
        : '<p class="reco-sub">배정할 필수 장소가 없어요.</p>';
      return '<div class="reco-day">' +
        '<div class="reco-day-head"><span>' + DATE_LABEL[d] + ' · ' + day.places.length + '곳</span><span class="dist">호텔 출발 직선 약 ' + day.dist.toFixed(1) + 'km</span></div>' +
        rows +
      '</div>';
    }).join('');

    openModal(
      '<div class="modal-head"><h2>✨ 추천 동선 미리보기</h2><button type="button" class="modal-close" data-act="modal-close" aria-label="닫기">✕</button></div>' +
      '<div class="modal-body">' +
        '<p class="modal-msg">★4~5 필수 장소 <b>' + result.count + '곳</b>을 실제 위치 기준으로 3일에 나눠 봤어요.<br>· 1/12(도착일)는 동강 쪽, 1/13(풀타임)은 성해광장·연화산 쪽, 1/14(귀국일)는 호텔 반경 2.5km 안 오전 위주.<br>· 각 날짜 순서는 한팅 호텔 출발 → 가까운 곳부터(직선거리). 총 직선 약 <b>' + result.total.toFixed(1) + 'km</b>.</p>' +
        daysHtml +
        '<p class="modal-msg" style="font-size:12.5px;color:var(--muted)">적용하면 위 장소들의 날짜·순서가 추천대로 바뀌어요. 나머지 장소는 그대로예요.</p>' +
        '<div class="modal-foot">' +
          '<button type="button" class="btn" data-act="modal-close">취소</button>' +
          '<button type="button" class="btn btn-primary" id="recoApply">이 동선 적용하기</button>' +
        '</div>' +
      '</div>'
    );
    var yes = document.getElementById('recoApply');
    if (yes) yes.addEventListener('click', function () { applyRecommendation(result); });
  }

  function applyRecommendation(result) {
    var days = ['1/12', '1/13', '1/14'];
    var targetIds = {};
    days.forEach(function (d) { result.plan[d].places.forEach(function (p) { targetIds[p.id] = true; }); });
    days.forEach(function (d) {
      var list = result.plan[d].places.slice();
      var rest = state.places.filter(function (p) { return p.date === d && !targetIds[p.id]; }).sort(orderCmp);
      rest.forEach(function (p) { list.push(p); });
      list.forEach(function (p, i) { p.date = d; p.order = (i + 1) * 10; });
    });
    saveState();
    closeModal();
    mapState.autoFit = true;
    ui.selectedId = null;
    render();
    toast('추천 동선을 적용했어요 — 지도에 번호 핀으로 보여요');
  }

  // ─────────────────────────────────────────────
  // ③ 네일·뷰티
  // ─────────────────────────────────────────────
  function shopCard(s) {
    var statusOpts = DATA.shopStatuses.map(function (x) {
      return '<option value="' + x + '"' + (s.status === x ? ' selected' : '') + '>' + x + '</option>';
    }).join('');
    var chanOpts = DATA.shopChannels.map(function (x) {
      return '<option value="' + x + '"' + (s.channel === x ? ' selected' : '') + '>' + x + '</option>';
    }).join('');
    var contactHtml = s.contact
      ? (/^https?:\/\//i.test(s.contact)
          ? '<a href="' + esc(s.contact) + '" target="_blank" rel="noopener">' + esc(s.contact) + '</a>'
          : esc(s.contact))
      : '—';
    return '<article class="card shop-card' + (isMust(s) ? ' st-must' : '') + '" data-id="' + s.id + '">' +
      '<div class="card-head">' +
        '<div class="badges"><span class="status-pill" data-status="' + esc(s.status) + '">' + esc(s.status) + '</span>' + badgeHtml(s) + '</div>' +
        '<button type="button" class="icon-btn" data-act="edit-shop" data-id="' + s.id + '" aria-label="' + esc(s.name) + ' 수정">수정</button>' +
      '</div>' +
      '<div class="pc-top">' + photoSlotHtml(s) +
        '<div class="pc-main">' +
          '<h3 class="place-name">' + esc(s.name) + '</h3>' +
          zhButton(s) +
        '</div>' +
      '</div>' +
      '<dl class="shop-info">' +
        '<div><dt>위치/구역</dt><dd>' + esc(s.area || '—') + '</dd></div>' +
        '<div><dt>가격</dt><dd>' + esc(s.price || '—') + '</dd></div>' +
        '<div><dt>예약 상태</dt><dd><select class="field-select" data-act="shop-status" data-id="' + s.id + '" aria-label="' + esc(s.name) + ' 예약 상태">' + statusOpts + '</select></dd></div>' +
        '<div><dt>예약 채널</dt><dd><select class="field-select" data-act="shop-channel" data-id="' + s.id + '" aria-label="' + esc(s.name) + ' 예약 채널">' + chanOpts + '</select></dd></div>' +
        '<div><dt>연락처/링크</dt><dd>' + contactHtml + '</dd></div>' +
      '</dl>' +
      '<div class="vote-box">' +
        starRow(s, 'h', '현서', 'rate-shop') +
        starRow(s, 'e', '은서', 'rate-shop') +
      '</div>' +
      (s.note ? '<p class="note">' + esc(s.note) + '</p>' : '') +
      '<div class="card-foot">' +
        '<a class="map-link" href="' + amapUrl(s.zh || s.name) + '" target="_blank" rel="noopener">고덕지도에서 보기 ↗</a>' +
        '<button type="button" class="link-danger" data-act="del-shop" data-id="' + s.id + '">삭제</button>' +
      '</div>' +
    '</article>';
  }

  function shopsFiltered() {
    var q = normQuery(ui.shopQuery);
    var list = state.shops.filter(function (s) { return matchQuery(shopHay(s), q); });
    list.sort(function (a, b) {
      var ra = DATA.shopStatuses.indexOf(a.status), rb = DATA.shopStatuses.indexOf(b.status);
      if (rb !== ra) return rb - ra;
      return avgRating(b) - avgRating(a);
    });
    return list;
  }
  function shopsListHtml(list) {
    if (list.length) return '<div class="card-grid shop-grid">' + list.map(shopCard).join('') + '</div>';
    if (normQuery(ui.shopQuery)) {
      return '<div class="empty">🔎 <b>‘' + esc(ui.shopQuery.trim()) + '’</b> 검색 결과가 없어요.<br>다른 검색어를 입력해 보세요.<br><button type="button" class="chip clear-chip" data-act="clear-shop-search">검색어 지우기</button></div>';
    }
    return '<div class="empty">아직 비교할 샵이 없어요.<br><b>+ 네일샵/뷰티샵 추가</b>로 시작해 보세요.</div>';
  }
  function applyShopSearch() {
    var listEl = document.getElementById('shopList');
    if (listEl) listEl.innerHTML = shopsListHtml(shopsFiltered());
    var cb = document.getElementById('shopSearchClear');
    if (cb) cb.hidden = !normQuery(ui.shopQuery);
  }
  function clearShopSearch() {
    ui.shopQuery = '';
    var inp = document.getElementById('shopSearch');
    if (inp) { inp.value = ''; try { inp.focus(); } catch (e) {} }
    applyShopSearch();
  }
  function renderShops() {
    var list = shopsFiltered();
    var html = '<div class="section-intro">' +
      '<p>네일·헤드스파·발마사지 샵을 나란히 비교해요. 예약 상태·채널을 바꾸고, 별점(★)으로 같이 골라요.</p>' +
      '<button type="button" class="btn btn-primary" data-act="add-shop">+ 네일샵/뷰티샵 추가</button>' +
    '</div>' +
      searchBoxHtml('shopSearch', ui.shopQuery, '샵 이름·지역·가격·메모 검색...', 'clear-shop-search') +
      '<div id="shopList">' + shopsListHtml(list) + '</div>';
    els.views.shops.innerHTML = html;
  }

  // ─────────────────────────────────────────────
  // ④ 공유
  // ─────────────────────────────────────────────
  function renderShare() {
    var saved=state.updatedAt ? formatDateTime(state.updatedAt) : '기본 데이터';
    els.views.share.innerHTML=
      '<section class="share-card"><h2>실시간 공동 여행 플래너</h2>'+
      '<p>같은 링크로 로그인하면 별점, 장소, 날짜, 동선, 뷰티샵 정보가 자동으로 함께 저장돼요.</p>'+
      '<div class="status-row" id="cloudInlineStatus">'+esc(cloud.status)+'</div>'+
      '<div class="status-row">마지막 변경: '+esc(saved)+' · 장소 '+state.places.length+'곳 · 샵 '+state.shops.length+'개</div>'+
      '<div class="share-actions"><button type="button" class="btn btn-primary btn-block" data-act="make-link">공동 플래너 링크 복사</button></div>'+
      '<textarea class="share-text" id="shareLinkOut" readonly placeholder="공동 플래너 링크">'+esc(ui.shareLink)+'</textarea></section>'+
      '<section class="share-card"><h2>JSON 백업 / 복원</h2><p>기존 플래너에서 복사한 백업이 있다면 여기에 붙여넣을 수 있어요. 복원 시 공동 일정이 변경돼요.</p>'+
      '<div class="share-actions"><button type="button" class="btn btn-block" data-act="json-copy">JSON 백업 복사</button></div>'+
      '<textarea class="share-text" id="jsonOut" readonly>'+esc(ui.jsonOut)+'</textarea>'+
      '<textarea class="share-text" id="jsonIn" placeholder="백업 JSON을 여기에 붙여넣어 주세요">'+esc(ui.jsonIn)+'</textarea>'+
      '<div class="share-actions"><button type="button" class="btn btn-block" data-act="json-load">공동 데이터 복원</button></div></section>'+
      '<section class="share-card danger"><h2>모두 초기화</h2><p>허용된 모든 계정의 공동 별점과 수정 사항을 기본 데이터로 되돌려요.</p>'+
      '<button type="button" class="btn btn-danger btn-block" data-act="reset">공동 데이터 초기화</button></section>';
  }

  // ─────────────────────────────────────────────
  // 상태 변경 동작
  // ─────────────────────────────────────────────
  function toggleRate(list, id, who, val) {
    var item = null;
    for (var i = 0; i < list.length; i++) if (list[i].id === id) { item = list[i]; break; }
    if (!item) return;
    var key = who === 'h' ? 'rh' : 're';
    var v = starVal(val);
    item[key] = (item[key] === v) ? 0 : v;
  }

  function setPlaceDate(id, date) {
    var p = findPlace(id);
    if (!p || p.date === date) return;
    p.date = date;
    p.order = nextOrder(date);
    saveState();
    mapState.autoFit = true;
    render();
  }

  function moveInDate(id, dir) {
    var p = findPlace(id);
    if (!p) return;
    var list = state.places.filter(function (x) { return x.date === p.date; }).sort(orderCmp);
    var i = list.indexOf(p);
    var j = i + dir;
    if (i < 0 || j < 0 || j >= list.length) return;
    var tmp = list[i]; list[i] = list[j]; list[j] = tmp;
    list.forEach(function (x, k) { x.order = (k + 1) * 10; });
    saveState();
    renderRoute();
  }

  function deletePlace(id) {
    var p = findPlace(id);
    if (!p) return;
    if (!window.confirm('“' + p.name + '” 장소를 삭제할까요?')) return;
    state.places = state.places.filter(function (x) { return x.id !== id; });
    if (Array.isArray(state.deletedPlaceIds) && state.deletedPlaceIds.indexOf(id) === -1) state.deletedPlaceIds.push(id);
    saveState();
    render();
    toast('장소를 삭제했어요');
  }
  function deleteShop(id) {
    var s = findShop(id);
    if (!s) return;
    if (!window.confirm('“' + s.name + '” 샵을 삭제할까요?')) return;
    state.shops = state.shops.filter(function (x) { return x.id !== id; });
    if (Array.isArray(state.deletedShopIds) && state.deletedShopIds.indexOf(id) === -1) state.deletedShopIds.push(id);
    saveState();
    render();
    toast('샵을 삭제했어요');
  }
  function copyZh(id) {
    var item = findPlace(id) || findShop(id);
    if (!item || !item.zh) return;
    copyText(item.zh).then(function (ok) {
      toast(ok ? ('복사됨: ' + item.zh) : ('복사가 안 됐어요 — ' + item.zh));
    });
  }

  // ─────────────────────────────────────────────
  // 모달
  // ─────────────────────────────────────────────
  function openModal(html) {
    els.modalRoot.innerHTML = '<div class="modal-backdrop" data-act="modal-backdrop"><div class="modal" role="dialog" aria-modal="true">' + html + '</div></div>';
    document.body.style.overflow = 'hidden';
  }
  function closeModal() {
    els.modalRoot.innerHTML = '';
    document.body.style.overflow = '';
    if (location.hash && location.hash.indexOf('#data=') === 0) {
      history.replaceState(null, '', location.pathname + location.search);
    }
  }

  function areaOptions(selected) {
    var keys = Object.keys(DATA.areaCoords);
    var list = [''].concat(keys);
    if (selected && list.indexOf(selected) === -1) list.push(selected);
    return list.map(function (k) {
      return '<option value="' + esc(k) + '"' + (selected === k ? ' selected' : '') + '>' + (k === '' ? '구역 미정' : k) + '</option>';
    }).join('');
  }

  function jitterAround(lat, lng) {
    return [lat + (Math.random() - 0.5) * 0.0011, lng + (Math.random() - 0.5) * 0.0011];
  }

  function openPlaceModal(place) {
    var isEdit = !!place;
    var v = place || { name: '', zh: '', cat: 'food', area: '', date: '', time: '', slot: 'free', note: '', lat: null, lng: null };
    var catOpts = DATA.categories.map(function (c) {
      return '<option value="' + c.id + '"' + (v.cat === c.id ? ' selected' : '') + '>' + c.label + '</option>';
    }).join('');
    var slotOpts = DATA.slots.map(function (sl) {
      return '<option value="' + sl.id + '"' + (v.slot === sl.id ? ' selected' : '') + '>' + sl.label + '</option>';
    }).join('');
    var dateOpts = DATA.dates.map(function (d) {
      return '<option value="' + d.id + '"' + (v.date === d.id ? ' selected' : '') + '>' + d.label + '</option>';
    }).join('');
    openModal(
      '<div class="modal-head"><h2>' + (isEdit ? '장소 수정' : '장소 추가') + '</h2><button type="button" class="modal-close" data-act="modal-close" aria-label="닫기">✕</button></div>' +
      '<form class="modal-body" id="placeForm" novalidate>' +
        '<div class="field"><label for="f-name">한글 이름 *</label><input id="f-name" name="name" required maxlength="60" value="' + esc(v.name) + '" placeholder="예: 만스시"></div>' +
        '<div class="field"><label for="f-zh">중국어 이름 (복사·고덕지도 검색용)</label><input id="f-zh" name="zh" maxlength="80" value="' + esc(v.zh) + '" placeholder="예: 鳗寿司 人民路店"></div>' +
        '<div class="field-row">' +
          '<div class="field"><label for="f-cat">카테고리</label><select id="f-cat" name="cat">' + catOpts + '</select></div>' +
          '<div class="field"><label for="f-area">구역 (지도 기본 위치)</label><select id="f-area" name="area">' + areaOptions(v.area) + '</select></div>' +
        '</div>' +
        '<div class="field-row">' +
          '<div class="field"><label for="f-date">날짜</label><select id="f-date" name="date">' + dateOpts + '</select></div>' +
          '<div class="field"><label for="f-time">시간</label><input id="f-time" name="time" maxlength="10" value="' + esc(v.time) + '" placeholder="예: 11:30"></div>' +
        '</div>' +
        '<div class="field"><label for="f-slot">슬롯 (무엇 하는 시간?)</label><select id="f-slot" name="slot">' + slotOpts + '</select></div>' +
        '<div class="field-row">' +
          '<div class="field"><label for="f-lat">위도 (선택)</label><input id="f-lat" name="lat" type="number" step="any" inputmode="decimal" value="' + (v.lat !== null && v.lat !== undefined ? v.lat : '') + '" placeholder="비우면 구역 기본 좌표"></div>' +
          '<div class="field"><label for="f-lng">경도 (선택)</label><input id="f-lng" name="lng" type="number" step="any" inputmode="decimal" value="' + (v.lng !== null && v.lng !== undefined ? v.lng : '') + '" placeholder="비우면 구역 기본 좌표"></div>' +
        '</div>' +
        '<div class="field"><span class="hint">위·경도를 비워 두면 고른 구역의 기본 좌표 근처에 자동으로 찍혀요.</span></div>' +
        '<div class="field"><label for="f-note">메모</label><textarea id="f-note" name="note" maxlength="500" placeholder="메뉴·가격·영업시간·팁">' + esc(v.note) + '</textarea></div>' +
        '<div class="modal-foot">' +
          '<button type="button" class="btn" data-act="modal-close">취소</button>' +
          '<button type="submit" class="btn btn-primary">' + (isEdit ? '저장' : '추가') + '</button>' +
        '</div>' +
      '</form>'
    );
    var form = document.getElementById('placeForm');
    form.addEventListener('submit', function (ev) {
      ev.preventDefault();
      var fd = new FormData(form);
      var name = String(fd.get('name') || '').trim();
      if (!name) { toast('한글 이름을 입력해 주세요'); var f = document.getElementById('f-name'); if (f) f.focus(); return; }
      var data = {
        name: name,
        zh: String(fd.get('zh') || '').trim(),
        cat: String(fd.get('cat') || 'food'),
        area: String(fd.get('area') || '').trim(),
        date: String(fd.get('date') || ''),
        time: String(fd.get('time') || '').trim(),
        slot: SLOT_LABEL[String(fd.get('slot') || '')] ? String(fd.get('slot')) : 'free',
        note: String(fd.get('note') || '').trim()
      };
      var latV = coordOrNull(fd.get('lat'));
      var lngV = coordOrNull(fd.get('lng'));
      var coordsOk = latV !== null && lngV !== null && Math.abs(latV) <= 90 && Math.abs(lngV) <= 180;
      var preset = data.area && DATA.areaCoords[data.area] ? DATA.areaCoords[data.area] : null;

      if (isEdit) {
        var p = findPlace(place.id);
        if (!p) return;
        var dateChanged = p.date !== data.date;
        var areaChanged = p.area !== data.area;
        p.name = data.name; p.zh = data.zh; p.cat = data.cat; p.area = data.area;
        p.date = data.date; p.time = data.time; p.slot = data.slot; p.note = data.note;
        if (dateChanged) p.order = nextOrder(data.date);
        if (coordsOk) { p.lat = latV; p.lng = lngV; }
        else if (!hasCoord(p) && preset) { var j = jitterAround(preset[0], preset[1]); p.lat = j[0]; p.lng = j[1]; }
        else if (areaChanged && preset) { var j2 = jitterAround(preset[0], preset[1]); p.lat = j2[0]; p.lng = j2[1]; }
        saveState(); closeModal(); mapState.autoFit = true; render(); toast('장소를 수정했어요');
      } else {
        var lat = null, lng = null;
        if (coordsOk) { lat = latV; lng = lngV; }
        else if (preset) { var j3 = jitterAround(preset[0], preset[1]); lat = j3[0]; lng = j3[1]; }
        state.places.push(normPlace({
          id: newId('p'), name: data.name, zh: data.zh, cat: data.cat, area: data.area,
          date: data.date, time: data.time, slot: data.slot, note: data.note,
          lat: lat, lng: lng, order: nextOrder(data.date), rh: 0, re: 0
        }));
        saveState(); closeModal(); mapState.autoFit = true; render(); toast('장소를 추가했어요');
      }
    });
    var first = document.getElementById('f-name');
    if (first) setTimeout(function () { try { first.focus(); } catch (e) {} }, 60);
  }

  function openShopModal(shop) {
    var isEdit = !!shop;
    var v = shop || { name: '', zh: '', area: '', price: '', status: '확인 전', channel: '미정', contact: '', note: '' };
    var statusOpts = DATA.shopStatuses.map(function (x) {
      return '<option value="' + x + '"' + (v.status === x ? ' selected' : '') + '>' + x + '</option>';
    }).join('');
    var chanOpts = DATA.shopChannels.map(function (x) {
      return '<option value="' + x + '"' + (v.channel === x ? ' selected' : '') + '>' + x + '</option>';
    }).join('');
    openModal(
      '<div class="modal-head"><h2>' + (isEdit ? '샵 수정' : '네일샵/뷰티샵 추가') + '</h2><button type="button" class="modal-close" data-act="modal-close" aria-label="닫기">✕</button></div>' +
      '<form class="modal-body" id="shopForm" novalidate>' +
        '<div class="field"><label for="s-name">샵 이름 *</label><input id="s-name" name="name" required maxlength="60" value="' + esc(v.name) + '" placeholder="예: 七喵美甲"></div>' +
        '<div class="field"><label for="s-zh">중국어 이름 (복사·고덕지도 검색용)</label><input id="s-zh" name="zh" maxlength="80" value="' + esc(v.zh) + '" placeholder="예: 七喵美甲"></div>' +
        '<div class="field"><label for="s-area">위치 / 구역</label><input id="s-area" name="area" maxlength="80" value="' + esc(v.area) + '" placeholder="예: 파빌리온 · 大连中心·裕景 38층"></div>' +
        '<div class="field"><label for="s-price">가격</label><input id="s-price" name="price" maxlength="60" value="' + esc(v.price) + '" placeholder="예: 제거+자석젤 약 2만 원"></div>' +
        '<div class="field-row">' +
          '<div class="field"><label for="s-status">예약 상태</label><select id="s-status" name="status">' + statusOpts + '</select></div>' +
          '<div class="field"><label for="s-channel">예약 채널</label><select id="s-channel" name="channel">' + chanOpts + '</select></div>' +
        '</div>' +
        '<div class="field"><label for="s-contact">연락처 / 링크</label><input id="s-contact" name="contact" maxlength="120" value="' + esc(v.contact) + '" placeholder="전화번호 또는 https:// 링크"></div>' +
        '<div class="field"><label for="s-note">메모</label><textarea id="s-note" name="note" maxlength="500" placeholder="영업시간·예약 팁·후기">' + esc(v.note) + '</textarea></div>' +
        '<div class="modal-foot">' +
          '<button type="button" class="btn" data-act="modal-close">취소</button>' +
          '<button type="submit" class="btn btn-primary">' + (isEdit ? '저장' : '추가') + '</button>' +
        '</div>' +
      '</form>'
    );
    var form = document.getElementById('shopForm');
    form.addEventListener('submit', function (ev) {
      ev.preventDefault();
      var fd = new FormData(form);
      var name = String(fd.get('name') || '').trim();
      if (!name) { toast('샵 이름을 입력해 주세요'); var f = document.getElementById('s-name'); if (f) f.focus(); return; }
      var data = {
        name: name,
        zh: String(fd.get('zh') || '').trim(),
        area: String(fd.get('area') || '').trim(),
        price: String(fd.get('price') || '').trim(),
        status: String(fd.get('status') || '확인 전'),
        channel: String(fd.get('channel') || '미정'),
        contact: String(fd.get('contact') || '').trim(),
        note: String(fd.get('note') || '').trim()
      };
      if (isEdit) {
        var s = findShop(shop.id);
        if (!s) return;
        s.name = data.name; s.zh = data.zh; s.area = data.area; s.price = data.price;
        s.status = data.status; s.channel = data.channel; s.contact = data.contact; s.note = data.note;
        saveState(); closeModal(); render(); toast('샵 정보를 수정했어요');
      } else {
        state.shops.push(normShop({
          id: newId('s'), name: data.name, zh: data.zh, area: data.area, price: data.price,
          status: data.status, channel: data.channel, contact: data.contact, rh: 0, re: 0, note: data.note
        }));
        saveState(); closeModal(); render(); toast('샵을 추가했어요');
      }
    });
    var first = document.getElementById('s-name');
    if (first) setTimeout(function () { try { first.focus(); } catch (e) {} }, 60);
  }

  function openImportModal(payload) {
    var incoming;
    try { incoming = applyDelta(payload); } catch (e) { toast('공유 링크를 읽을 수 없어요'); return; }
    var by = payload.by === '은서' ? '은서' : '현서';
    var when = payload.at ? formatDateTime(payload.at) : '시간 정보 없음';
    var changed = (payload.p ? payload.p.length : 0) + (payload.s ? payload.s.length : 0) +
      (payload.pd ? payload.pd.length : 0) + (payload.sd ? payload.sd.length : 0);
    openModal(
      '<div class="modal-head"><h2>공유받은 플랜</h2><button type="button" class="modal-close" data-act="modal-close" aria-label="닫기">✕</button></div>' +
      '<div class="modal-body">' +
        '<p class="modal-msg"><b>' + esc(by) + '님이 보낸 최신 플랜을 불러올까요?</b></p>' +
        '<span class="hl">저장 시각 ' + esc(when) + ' · 바뀐 항목 ' + changed + '개 · 장소 ' + incoming.places.length + '곳 · 샵 ' + incoming.shops.length + '개</span>' +
        '<p class="modal-msg" style="color:var(--muted);font-size:13px">불러오면 지금 이 화면의 내용은 공유받은 내용으로 바뀌어요. 지금 화면을 남기고 싶으면 먼저 ‘공유’ 탭에서 JSON 백업을 떠 두세요.</p>' +
        '<div class="modal-foot">' +
          '<button type="button" class="btn" data-act="modal-close">지금 화면 유지</button>' +
          '<button type="button" class="btn btn-primary" id="importYes">불러오기</button>' +
        '</div>' +
      '</div>'
    );
    var yes = document.getElementById('importYes');
    if (yes) yes.addEventListener('click', function () {
      state = incoming;
      saveState();
      closeModal();
      mapState.autoFit = true;
      render();
      toast('공유받은 플랜을 불러왔어요');
    });
  }

  // ─────────────────────────────────────────────
  // 공유 링크: delta → LZW → base64url
  // ─────────────────────────────────────────────
  function canonPlace(p) {
    return [p.id, p.name, p.zh, p.cat, p.area, p.date, p.time, p.slot, p.note, p.lat, p.lng, p.order, p.rh || 0, p.re || 0].join('\u0001');
  }
  function canonShop(s) {
    return [s.id, s.name, s.zh, s.area, s.price, s.status, s.channel, s.contact, s.lat, s.lng, s.rh || 0, s.re || 0, s.note].join('\u0001');
  }

  function makePayload() {
    var seed = defaultState();
    var seedP = {};
    seed.places.forEach(function (x) { seedP[x.id] = canonPlace(x); });
    var p = [], pd = [], curP = {};
    state.places.forEach(function (x) {
      curP[x.id] = true;
      if (seedP[x.id] !== canonPlace(x)) p.push(x);
    });
    seed.places.forEach(function (x) { if (!curP[x.id]) pd.push(x.id); });

    var seedS = {};
    seed.shops.forEach(function (x) { seedS[x.id] = canonShop(x); });
    var s = [], sd = [], curS = {};
    state.shops.forEach(function (x) {
      curS[x.id] = true;
      if (seedS[x.id] !== canonShop(x)) s.push(x);
    });
    seed.shops.forEach(function (x) { if (!curS[x.id]) sd.push(x.id); });

    return { v: 1, by: prefs.sender, at: Date.now(), p: p, s: s, pd: pd, sd: sd };
  }

  function applyDelta(payload) {
    var base = defaultState();
    if (Array.isArray(payload.pd)) {
      var dropP = {};
      payload.pd.forEach(function (id) { dropP[id] = true; });
      base.places = base.places.filter(function (x) { return !dropP[x.id]; });
    }
    if (Array.isArray(payload.p)) {
      payload.p.forEach(function (o) {
        var n = normPlace(o);
        var hit = -1;
        for (var i = 0; i < base.places.length; i++) if (base.places[i].id === n.id) { hit = i; break; }
        if (hit >= 0) base.places[hit] = n; else base.places.push(n);
      });
    }
    if (Array.isArray(payload.sd)) {
      var dropS = {};
      payload.sd.forEach(function (id) { dropS[id] = true; });
      base.shops = base.shops.filter(function (x) { return !dropS[x.id]; });
    }
    if (Array.isArray(payload.s)) {
      payload.s.forEach(function (o) {
        var n = normShop(o);
        var hit = -1;
        for (var i = 0; i < base.shops.length; i++) if (base.shops[i].id === n.id) { hit = i; break; }
        if (hit >= 0) base.shops[hit] = n; else base.shops.push(n);
      });
    }
    return base;
  }

  // LZW-START — 바이트 LZW(12비트 코드, CLEAR=256, END=257)
  function lzwCompress(bytes) {
    var CLEAR = 256, END = 257;
    var dict = null, next = 0;
    function reset() {
      dict = new Map();
      for (var i = 0; i < 256; i++) dict.set(String.fromCharCode(i), i);
      next = 258;
    }
    reset();
    var bitBuf = 0, bits = 0, out = [];
    function emit(code) {
      bitBuf = bitBuf * 4096 + code;
      bits += 12;
      while (bits >= 8) {
        bits -= 8;
        var pow = Math.pow(2, bits);
        out.push(Math.floor(bitBuf / pow) & 255);
        bitBuf = bitBuf % pow;
      }
    }
    var w = '';
    for (var i = 0; i < bytes.length; i++) {
      var c = String.fromCharCode(bytes[i]);
      var wc = w + c;
      if (dict.has(wc)) { w = wc; continue; }
      if (w !== '') emit(dict.get(w));
      if (next >= 4096) { emit(CLEAR); reset(); w = c; continue; }
      dict.set(wc, next++);
      w = c;
    }
    if (w !== '') emit(dict.get(w));
    emit(END);
    if (bits > 0) out.push((bitBuf * Math.pow(2, 8 - bits)) & 255);
    return Uint8Array.from(out);
  }

  function lzwDecompress(bytes) {
    var CLEAR = 256, END = 257;
    var dict = null, next = 0;
    function reset() {
      dict = [];
      for (var i = 0; i < 256; i++) dict[i] = String.fromCharCode(i);
      dict.length = 258;
      next = 258;
    }
    reset();
    var pos = 0, bitBuf = 0, bits = 0;
    function readCode() {
      while (bits < 12 && pos < bytes.length) {
        bitBuf = bitBuf * 256 + bytes[pos++];
        bits += 8;
      }
      if (bits < 12) return END;
      bits -= 12;
      var pow = Math.pow(2, bits);
      var code = Math.floor(bitBuf / pow);
      bitBuf = bitBuf % pow;
      return code;
    }
    var out = [];
    var prev = null;
    while (true) {
      var code = readCode();
      if (code === END) break;
      if (code === CLEAR) { reset(); prev = null; continue; }
      var entry;
      if (code < dict.length && dict[code] !== undefined) entry = dict[code];
      else if (prev !== null && code === next) entry = prev + prev.charAt(0);
      else throw new Error('LZW: bad code ' + code);
      out.push(entry);
      if (prev !== null && next < 4096) dict[next++] = prev + entry.charAt(0);
      prev = entry;
    }
    var s = out.join('');
    var res = new Uint8Array(s.length);
    for (var i = 0; i < s.length; i++) res[i] = s.charCodeAt(i);
    return res;
  }
  // LZW-END

  function bytesToB64url(bytes) {
    var bin = '';
    for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  function b64urlToBytes(str) {
    str = str.replace(/-/g, '+').replace(/_/g, '/');
    var pad = str.length % 4 ? new Array(4 - (str.length % 4) + 1).join('=') : '';
    var bin = atob(str + pad);
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function buildShareLink() {
    var json = JSON.stringify(makePayload());
    var utf8 = new TextEncoder().encode(json);
    var comp = lzwCompress(utf8);
    var base = location.href.split('#')[0];
    return base + '#data=' + bytesToB64url(comp);
  }

  function readHashPayload() {
    var h = location.hash || '';
    if (h.indexOf('#data=') !== 0) return null;
    try {
      var bytes = b64urlToBytes(h.slice(6));
      var comp = lzwDecompress(bytes);
      var json = new TextDecoder().decode(comp);
      var payload = JSON.parse(json);
      if (!payload || payload.v !== 1 || !Array.isArray(payload.p)) return null;
      return payload;
    } catch (e) { return null; }
  }

  function makeShareLink() {
    var link=location.origin+location.pathname;
    ui.shareLink=link;renderShare();
    copyText(link).then(function(ok){toast(ok?'공동 플래너 링크를 복사했어요':'링크를 길게 눌러 복사해 주세요');});
  }

  function copyJson() {
    var json = JSON.stringify({
      app: 'dalian-trip', version: 1, savedAt: new Date().toISOString(),
      places: state.places, shops: state.shops
    }, null, 1);
    ui.jsonOut = json;
    renderShare();
    copyText(json).then(function (ok) {
      toast(ok ? 'JSON 백업을 복사했어요' : '자동 복사가 안 돼요 — 아래 JSON을 직접 복사해 주세요');
    });
  }

  function loadJsonFromText() {
    var raw = (ui.jsonIn || '').trim();
    if (!raw) { toast('붙여넣은 JSON이 없어요'); return; }
    if (!window.confirm('현재 공동 일정을 백업 내용으로 바꿀까요? 모든 사용자에게 반영됩니다.')) return;
    try {
      var obj = JSON.parse(raw);
      if (!obj || !Array.isArray(obj.places) || !Array.isArray(obj.shops)) throw new Error('shape');
      state = { places: obj.places.map(normPlace), shops: obj.shops.map(normShop), deletedPlaceIds: [], deletedShopIds: [], seedMergeVer: SEED_MERGE_VER, updatedAt: Date.now() };
      saveState();
      ui.jsonIn = '';
      mapState.autoFit = true;
      render();
      toast('붙여넣은 JSON을 불러왔어요');
    } catch (e) {
      toast('JSON을 읽지 못했어요 — 백업 내용을 그대로 붙여넣어 주세요');
    }
  }

  function resetAll() {
    if (!window.confirm('모든 계정의 공동 별점·추가·수정이 사라지고 기본 데이터로 돌아가요. 계속할까요?')) return;
    state = defaultState();
    saveState();
    ui.shareLink = '';
    ui.jsonOut = '';
    ui.jsonIn = '';
    ui.selectedId = null;
    mapState.autoFit = true;
    render();
    toast('기본 데이터로 되돌렸어요');
  }

  // ─────────────────────────────────────────────
  // 이벤트
  // ─────────────────────────────────────────────
  function onViewClick(e) {
    var el = e.target.closest ? e.target.closest('[data-act]') : null;
    if (!el) return;
    var act = el.getAttribute('data-act');
    var id = el.getAttribute('data-id');

    switch (act) {
      case 'dp-copy':
        copyText(el.getAttribute('data-text')||'').then(function(ok){toast(ok?'중국어 복사했어요':'복사하지 못했어요');});break;
      case 'dp-edit-photo':
      case 'open-photo':
        if(id) openPhotoModal(id); break;
      case 'clear-search':
        clearPlaceSearch(); break;
      case 'clear-shop-search':
        clearShopSearch(); break;
      case 'wish-filter':
        var fv = el.getAttribute('data-val');
        wishFilter = (fv === '현서' || fv === '은서') ? fv : 'all';
        renderPrep(); break;
      case 'wish-add':
        openWishModal(null); break;
      case 'wish-edit': {
        var wItem = null;
        wishItems().forEach(function (x) { if (x.id === id) wItem = x; });
        if (wItem && wItem.custom) openWishModal(wItem);
        break;
      }
      case 'wish-del':
        deleteWishItem(id); break;
      case 'wish-restore':
        restoreDefaultWish(); break;
      case 'set-cat':
        ui.cat = el.getAttribute('data-val'); renderPlaces(); break;
      case 'toggle-must':
        ui.mustOnly = !ui.mustOnly; renderPlaces(); break;
      case 'rate':
        toggleRate(state.places, id, el.getAttribute('data-who'), el.getAttribute('data-val'));
        saveState(); renderPlaces(); break;
      case 'rate-shop':
        toggleRate(state.shops, id, el.getAttribute('data-who'), el.getAttribute('data-val'));
        saveState(); renderShops(); break;
      case 'copy-zh':
        copyZh(id); break;
      case 'add-place':
        openPlaceModal(null); break;
      case 'edit-place': {
        var p = findPlace(id);
        if (p) openPlaceModal(p);
        break;
      }
      case 'del-place':
        deletePlace(id); break;
      case 'route-date':
        ui.routeDate = el.getAttribute('data-val');
        ui.selectedId = null;
        mapState.autoFit = true;
        renderRoute();
        break;
      case 'move':
        moveInDate(id, Number(el.getAttribute('data-dir'))); break;
      case 'quick-assign':
        setPlaceDate(id, el.getAttribute('data-val')); break;
      case 'select-place':
        if (id) {
          selectPlace(id);
          var m = null;
          for (var mi = 0; mi < mapState.markers.length; mi++) if (mapState.markers[mi].id === id) m = mapState.markers[mi].marker;
          if (m) { try { m.openPopup(); } catch (e) {} }
        }
        break;
      case 'map-fit':
        mapState.autoFit = false;
        fitMapToBounds();
        if (mapState.map) { try { mapState.map.invalidateSize(); } catch (e) {} }
        break;
      case 'reco-open':
        openRecoModal(); break;
      case 'add-shop':
        openShopModal(null); break;
      case 'edit-shop': {
        var s = findShop(id);
        if (s) openShopModal(s);
        break;
      }
      case 'del-shop':
        deleteShop(id); break;
      case 'who':
        prefs.sender = el.getAttribute('data-who') === '은서' ? '은서' : '현서';
        savePrefs(); renderShare(); break;
      case 'make-link':
        makeShareLink(); break;
      case 'json-copy':
        copyJson(); break;
      case 'json-load':
        loadJsonFromText(); break;
      case 'reset':
        resetAll(); break;
      default:
        break;
    }
  }

  function onViewChange(e) {
    var el = e.target;
    if (!el || !el.getAttribute) return;
    var act = el.getAttribute('data-act');
    if (!act) return;
    var id = el.getAttribute('data-id');
    if (act === 'dp-check') {
      writePrep(el.getAttribute('data-key'),el.checked);
    } else if (act === 'wish-check') {
      toggleWishCheck(el.getAttribute('data-who'), el.getAttribute('data-id'), el.checked);
    } else if (act === 'date') {
      setPlaceDate(id, el.value);
    } else if (act === 'slot') {
      var p = findPlace(id);
      if (p) { p.slot = SLOT_LABEL[el.value] ? el.value : 'free'; saveState(); render(); }
    } else if (act === 'shop-status') {
      var s = findShop(id);
      if (s) { s.status = el.value; saveState(); renderShops(); }
    } else if (act === 'shop-channel') {
      var s2 = findShop(id);
      if (s2) { s2.channel = el.value; saveState(); renderShops(); }
    } else if (act === 'sort') {
      ui.sort = el.value === 'rating' ? 'rating' : 'default';
      renderPlaces();
    }
  }

  function onDocClick(e) {
    var el = e.target.closest ? e.target.closest('[data-act]') : null;
    if (!el) return;
    var act = el.getAttribute('data-act');
    if (act === 'modal-close') closeModal();
    else if (act === 'modal-backdrop' && e.target === el) closeModal();
  }

  function onDocInput(e) {
    if (!e.target) return;
    if (e.target.id === 'jsonIn') ui.jsonIn = e.target.value;
    else if (e.target.id === 'placeSearch') { ui.query = e.target.value; applyPlaceSearch(); }
    else if (e.target.id === 'shopSearch') { ui.shopQuery = e.target.value; applyShopSearch(); }
  }


  // ── Firebase: shared state, Google sign-in, field-level concurrent merge ──
  var CLOUD_OUTBOX_KEY = 'dalian-trip-cloud-outbox-v1';
  var cloud = { ready:false, user:null, status:'연결 준비 중', base:null, queue:[], busy:false, latest:null, unsubscribe:null };
  var fb = {};
  function clone(obj) { return JSON.parse(JSON.stringify(obj)); }
  function stateData(s) {
    return {
      places:s.places.map(normPlace), shops:s.shops.map(normShop),
      deletedPlaceIds:Array.isArray(s.deletedPlaceIds)?s.deletedPlaceIds.slice():[],
      deletedShopIds:Array.isArray(s.deletedShopIds)?s.deletedShopIds.slice():[],
      seedMergeVer:s.seedMergeVer || 0,
      updatedAt:s.updatedAt || null
    };
  }
  function makeCloudPatch(before, after) {
    var patch = {};
    ['places','shops'].forEach(function (key) {
      var old = new Map(before[key].map(function (x) { return [x.id,x]; }));
      var newer = new Map(after[key].map(function (x) { return [x.id,x]; }));
      var changes = [];
      old.forEach(function (x,id) { if (!newer.has(id)) changes.push({id:id,remove:true}); });
      newer.forEach(function (x,id) {
        var prior=old.get(id);
        if (!prior) { changes.push({id:id,add:clone(x)}); return; }
        var fields = {};
        Object.keys(x).forEach(function (k) { if(k!=='id' && JSON.stringify(prior[k])!==JSON.stringify(x[k])) fields[k]=x[k]; });
        if (Object.keys(fields).length) changes.push({id:id,fields:fields});
      });
      patch[key] = changes;
    });
    ['deletedPlaceIds','deletedShopIds'].forEach(function (k) {
      var a = Array.isArray(after[k]) ? after[k] : [], b = Array.isArray(before[k]) ? before[k] : [];
      var extra = a.filter(function (id) { return b.indexOf(id) === -1; });
      if (extra.length) patch[k] = extra;
    });
    if ((after.seedMergeVer || 0) !== (before.seedMergeVer || 0)) patch.seedMergeVer = after.seedMergeVer || 0;
    return patch;
  }
  function patchHasChanges(patch) {
    return !!((patch.places && patch.places.length) || (patch.shops && patch.shops.length) ||
      (patch.deletedPlaceIds && patch.deletedPlaceIds.length) || (patch.deletedShopIds && patch.deletedShopIds.length) ||
      typeof patch.seedMergeVer === 'number');
  }
  function applyCloudPatch(current, patch) {
    var result=clone(current);
    ['places','shops'].forEach(function (key) {
      (patch[key] || []).forEach(function (c) {
        var i=result[key].findIndex(function (x) { return x.id===c.id; });
        if (c.remove) { if(i>=0) result[key].splice(i,1); }
        else if(c.add) { if(i<0) result[key].push(clone(c.add)); else Object.assign(result[key][i],c.add); }
        else if(c.fields && i>=0) Object.assign(result[key][i],c.fields);
      });
    });
    ['deletedPlaceIds','deletedShopIds'].forEach(function (k) {
      var cur = Array.isArray(result[k]) ? result[k].slice() : [];
      (Array.isArray(patch[k]) ? patch[k] : []).forEach(function (id) { if (cur.indexOf(id) === -1) cur.push(id); });
      result[k] = cur;
    });
    if (typeof patch.seedMergeVer === 'number') result.seedMergeVer = Math.max(result.seedMergeVer || 0, patch.seedMergeVer);
    result.updatedAt=Date.now();
    return stateData(result);
  }
  function persistCloudQueue() {
    try { localStorage.setItem(CLOUD_OUTBOX_KEY,JSON.stringify(cloud.queue)); } catch(e) { toast('동기화 대기 변경을 기기에 저장하지 못했어요'); }
  }
  function readCloudQueue() {
    try { var q=JSON.parse(localStorage.getItem(CLOUD_OUTBOX_KEY)||'[]'); return Array.isArray(q)?q:[]; }
    catch(e){return [];}
  }
  function showCloudStatus(message) {
    cloud.status=message;
    var bar=document.getElementById('cloudSyncBar');
    if(bar){
      bar.querySelector('[data-cloud-status]').textContent=message;
      bar.querySelector('[data-cloud-retry]').hidden=cloud.busy || !cloud.queue.length;
      bar.querySelector('[data-cloud-logout]').hidden=!cloud.user;
    }
    var inline=document.getElementById('cloudInlineStatus'); if(inline) inline.textContent=message;
  }
  function showCloudGate(message,canLogin) {
    var gate=document.getElementById('cloudGate');
    if(!gate) return;
    gate.hidden=false; gate.style.display='flex';
    gate.querySelector('[data-cloud-message]').textContent=message;
    gate.querySelector('[data-cloud-login]').hidden=!canLogin;
    gate.querySelector('[data-cloud-switch]').hidden=!cloud.user;
    gate.querySelector('[data-cloud-refresh]').hidden=canLogin;
  }
  function hideCloudGate() {
    var gate=document.getElementById('cloudGate'); if(gate){gate.hidden=true;gate.style.display='none';}
  }
  function initCloudUI() {
    var css=document.createElement('style'); css.textContent='#cloudGate [hidden],#cloudSyncBar [hidden]{display:none!important}'; document.head.appendChild(css);
    var bar=document.createElement('div');
    bar.id='cloudSyncBar';
    bar.style.cssText='position:sticky;top:0;z-index:90;display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;padding:9px 14px;background:#fff8fa;color:#533d45;border-bottom:1px solid #f2dce4;font:600 12px/1.45 system-ui,sans-serif';
    bar.innerHTML='<span data-cloud-status>연결 준비 중…</span><span style="display:flex;gap:8px"><button class="btn" type="button" data-cloud-retry hidden>다시 저장</button><button class="btn" type="button" data-cloud-logout hidden>로그아웃</button></span>';
    document.body.prepend(bar);
    var gate=document.createElement('div');
    gate.id='cloudGate';
    gate.style.cssText='position:fixed;inset:0;z-index:2147483000;background:#fff8fa;display:flex;align-items:center;justify-content:center;padding:22px;overflow:auto;font-family:system-ui,sans-serif';
    gate.innerHTML='<div style="width:min(100%,390px);padding:28px;border-radius:24px;background:#fff;border:1px solid #f2dce4;box-shadow:0 12px 42px #55344618;text-align:center;color:#392e34"><h2 style="font-size:24px;margin:0 0 12px">대련 여행 플래너</h2><p data-cloud-message style="font-size:15px;line-height:1.65;margin:0 0 22px;white-space:pre-line">연결 준비 중…</p><button type="button" class="btn btn-primary btn-block" data-cloud-login hidden>Google 계정으로 로그인</button><button type="button" class="btn btn-block" data-cloud-switch hidden>다른 계정으로 로그인</button><button type="button" class="btn btn-block" data-cloud-refresh hidden>새로고침</button></div>';
    document.body.appendChild(gate);
    gate.querySelector('[data-cloud-login]').addEventListener('click',function(){
      if(!fb.auth) return;
      showCloudGate('Google 로그인 중…',false);
      var provider=new fb.GoogleAuthProvider();
      provider.setCustomParameters({prompt:'select_account'});
      fb.signInWithPopup(fb.auth,provider).catch(function(e){
        showCloudGate('로그인하지 못했어요. Safari 또는 Chrome에서 정식 GitHub Pages 링크를 열고 다시 시도해 주세요.\n('+ (e.code || '연결 오류') +')',true);
      });
    });
    gate.querySelector('[data-cloud-switch]').addEventListener('click',function(){if(fb.auth) fb.signOut(fb.auth);});
    gate.querySelector('[data-cloud-refresh]').addEventListener('click',function(){location.reload();});
    bar.querySelector('[data-cloud-retry]').addEventListener('click',flushCloudQueue);
    bar.querySelector('[data-cloud-logout]').addEventListener('click',function(){
      if(cloud.queue.length||prep.pending){toast('저장 대기 중인 변경이 있어요. 먼저 저장해 주세요.');return;}
      fb.signOut(fb.auth);
    });
    window.addEventListener('online',function(){if(cloud.ready)flushCloudQueue();});
  }
  function loadRemoteState(data) {
    if(!data || !Array.isArray(data.places) || !Array.isArray(data.shops)) throw new Error('공유 데이터 형식 오류');
    return stateData(data);
  }
  function acceptRemote(data) {
    if(!cloud.ready || cloud.busy || cloud.queue.length) return;
    var incoming=loadRemoteState(data), before=clone(incoming);
    var merged=applySeedMerge(incoming);
    state=incoming;
    cloud.base=before;
    Storage.adapter.save(state);
    render();
    showCloudStatus('● 실시간 공유 중 · ' + (cloud.user.displayName || 'Google 계정'));
    if(merged) saveCloudChange();
  }
  function saveCloudChange() {
    if(!cloud.ready || !cloud.base) return;
    var patch=makeCloudPatch(cloud.base,state);
    cloud.base=clone(state);
    if(!patchHasChanges(patch)) return;
    cloud.queue.push(patch); persistCloudQueue(); flushCloudQueue();
  }
  async function flushCloudQueue() {
    if(!cloud.ready || cloud.busy || !cloud.queue.length) return;
    cloud.busy=true;
    showCloudStatus('변경 내용 공유 중…');
    try {
      while(cloud.queue.length && cloud.ready) {
        var patch=cloud.queue[0];
        await fb.runTransaction(fb.db,async function(tx){
          var snap=await tx.get(fb.ref);
          if(!snap.exists()) throw new Error('공유 데이터가 사라졌어요');
          var next=applyCloudPatch(loadRemoteState(snap.data()),patch);
          tx.set(fb.ref,next);
        });
        cloud.queue.shift(); persistCloudQueue();
      }
      cloud.busy=false;
      if(cloud.ready && !cloud.queue.length) {
        var snap=await fb.getDocFromServer(fb.ref);
        if(snap.exists() && !cloud.busy && !cloud.queue.length) acceptRemote(snap.data());
      }
    } catch(e) {
      cloud.busy=false;
      showCloudStatus('⚠ 공유 저장 실패 · 기기에 대기 중 (다시 저장)');
      if(!cloud.queue.length) showCloudStatus('⚠ 최신 공유 상태 확인 실패 · 인터넷 연결 확인');
    }
  }
  async function connectCloudUser(user) {
    if(cloud.unsubscribe){cloud.unsubscribe();cloud.unsubscribe=null;}
    disconnectPrep();
    cloud.ready=false;cloud.user=user;cloud.base=null;
    if(!user){showCloudStatus('로그인 필요');showCloudGate('현서와 은서가 같은 일정과 별점을 함께 사용할 수 있어요. 허용된 Google 계정으로 로그인해 주세요.',true);return;}
    showCloudGate('공유 일정 불러오는 중…',false);
    try{
      var first=await fb.runTransaction(fb.db,async function(tx){
        var snap=await tx.get(fb.ref);
        if(snap.exists()){
          var remote=loadRemoteState(snap.data());
          if(applySeedMerge(remote)) tx.set(fb.ref,stateData(remote));
          return remote;
        }
        var initial=stateData(state);
        tx.set(fb.ref,initial);
        return initial;
      });
      if(cloud.user!==user)return;
      cloud.queue=readCloudQueue();
      cloud.queue.forEach(function(p){first=applyCloudPatch(first,p);});
      state=first;cloud.base=clone(state);cloud.ready=true;
      Storage.adapter.save(state);
      hideCloudGate();render();
      connectPrep(user);
      showCloudStatus('● 실시간 공유 중 · ' + (user.displayName || 'Google 계정'));
      cloud.unsubscribe=fb.onSnapshot(fb.ref,{includeMetadataChanges:true},function(snap){
        if(!snap.exists() || snap.metadata.hasPendingWrites) return;
        if(snap.metadata.fromCache){if(!cloud.busy) showCloudStatus('인터넷 연결 확인 중 · 기기 저장 내용 표시');return;}
        try{acceptRemote(snap.data());}catch(e){showCloudStatus('⚠ 공유 데이터 오류');}
      },function(){showCloudStatus('⚠ 실시간 연결 오류 · 새로고침해 주세요');});
      if(cloud.queue.length)flushCloudQueue();
    }catch(e){
      cloud.ready=false;
      showCloudStatus('접근 권한 또는 연결 오류');
      showCloudGate('공유 일정에 접속하지 못했어요. 허용된 Google 계정인지 확인하고 다시 시도해 주세요.\n('+ (e.code || '연결 오류') +')',false);
    }
  }
  async function startCloudSync() {
    initCloudUI();
    try {
      var root='https://www.gstatic.com/firebasejs/13.5.1/';
      var mods=await Promise.all([import(root+'firebase-app.js'),import(root+'firebase-auth.js'),import(root+'firebase-firestore.js')]);
      var a=mods[0], auth=mods[1], db=mods[2];
      var app=a.initializeApp({
        apiKey:'AIzaSyBEBwi9IdWnohYPDCYdOJxTnJ3ZTb3oK4A',
        authDomain:'dalian-trip-17831.firebaseapp.com',
        projectId:'dalian-trip-17831',
        storageBucket:'dalian-trip-17831.firebasestorage.app',
        messagingSenderId:'626121085221',
        appId:'1:626121085221:web:5b89fc1fcd083a0bb0cacc'
      });
      fb=Object.assign({},auth,db,{auth:auth.getAuth(app),db:db.getFirestore(app)});
      fb.ref=db.doc(fb.db,'trips','dalian-2027');
      auth.onAuthStateChanged(fb.auth,connectCloudUser);
    } catch(e) {
      showCloudStatus('Firebase 연결 실패');
      showCloudGate('공유 서비스를 불러오지 못했어요. 인터넷 연결 후 다시 열어 주세요.',false);
    }
  }

  // Trip guide and shared preparation: kept separate from the existing trip/rating document.
  var prep = { data:{}, unsubscribe:null, ready:false, pending:0, status:'공유 준비 중…', user:null };
  var PHOTO_GUIDE = [
    {match:/항동오거리|항동5|항동오가|港东五街/i, tip:'도로 끝 바다와 선박을 한 프레임에. 보도에서만 촬영하고 차량 통행에 주의!', query:'대련 항동오거리 바다 선박', pin:'dalian gangdong 5th street photo'},
    {match:/동방수성|东方水城/i,tip:'운하 다리와 유럽풍 건물. 낮에 물빛을 살려 찍기.',query:'대련 동방수성 운하', pin:'dalian venice water city'},
    {match:/트램|전차|201路|有轨电车/i,tip:'201번 전차 외관과 거리 풍경. 승차와 안전이 먼저!',query:'대련 201번 노면전차', pin:'dalian 201 tram'},
    {match:/동관지에|동관가|东关街/i,tip:'벽돌 골목, 레트로 상점 간판, 따뜻한 색감의 스냅.',query:'대련 동관지에 거리', pin:'dalian dongguan street'},
    {match:/700cc/i,tip:'매장 외관과 컵을 함께 찍기. 지점 확인 후 방문.',query:'대련 700cc 밀크티'},
    {match:/연화산|莲花山/i,tip:'높은 곳에서 바다와 성해만대교를 함께 담기. 겨울 바람·계단 주의.',query:'대련 연화산 전망대 성해만대교', pin:'dalian lianhua mountain view'},
    {match:/성해광장|싱하이광장|星海广场/i,tip:'광장과 바다의 넓은 구도. 야간 조명은 당일 운영 여부 확인.',query:'대련 성해광장 야경',pin:'dalian xinghai square',img:'https://thumb.wikimedia.org/wikipedia/commons/thumb/2/29/Xinghai_square_middle.JPG/330px-Xinghai_square_middle.JPG',source:'https://commons.wikimedia.org/wiki/File:Xinghai_square_middle.JPG',credit:'JesseW900 · CC BY-SA 4.0',lic:'https://creativecommons.org/licenses/by-sa/4.0/'},
    {match:/중산광장|中山广场/i,tip:'원형 광장과 근대 건축물의 외관. 차량 통행에 주의.',query:'대련 중산광장 근대건축',pin:'dalian zhongshan square',img:'https://upload.wikimedia.org/wikipedia/commons/thumb/5/57/Zhongshan_Square%2C_Dalian.jpg/330px-Zhongshan_Square%2C_Dalian.jpg',source:'https://commons.wikimedia.org/wiki/File:Zhongshan_Square,_Dalian.jpg',credit:'MR+G · CC BY 2.0',lic:'https://creativecommons.org/licenses/by/2.0/'},
    {match:/바이레도|Byredo|Le Chemin|百瑞德/i,tip:'호텔 1층 프런트에서 파는 Byredo Le Chemin 제품 사진. 호텔 외관이 아니라 향수·바디워시 제품만 확인.',query:'Byredo Le Chemin body wash'},
    {match:/캐슬호텔|캐슬 호텔|一方城堡|Castle Hotel/i,tip:'호텔 외관과 테라스; 투숙객 외 출입 가능 여부를 문의하기.',query:'대련 캐슬호텔 전망 테라스',pin:'dalian castle hotel terrace',img:'https://upload.wikimedia.org/wikipedia/commons/thumb/7/71/2025%E5%B9%B4%E5%A4%A7%E8%BF%9E%E4%B8%80%E6%96%B9%E5%9F%8E%E5%A0%A1%E8%B1%AA%E5%8D%8E%E7%B2%BE%E9%80%89%E9%85%92%E5%BA%97.jpg/330px-2025%E5%B9%B4%E5%A4%A7%E8%BF%9E%E4%B8%80%E6%96%B9%E5%9F%8E%E5%A0%A1%E8%B1%AA%E5%8D%8E%E7%B2%BE%E9%80%89%E9%85%92%E5%BA%97.jpg',source:'https://commons.wikimedia.org/wiki/File:2025年大连一方城堡豪华精选酒店.jpg',credit:'名字长的让人受不了 · CC BY-SA 4.0',lic:'https://creativecommons.org/licenses/by-sa/4.0/'},
    {match:/청운가|青云|보위항|保卫巷|분투항|奋斗巷/i,tip:'조용한 골목, 오래된 건물과 카페 외관. 주민 동선 및 사생활 존중.',query:'대련 청운가 보위항 카페 골목', pin:'dalian qingyun street photo'},
    {match:/남산루|南山路/i,tip:'카페·편의점·젤라또가 이어지는 시티워크 거리. 가게 외관 위주로 가볍게.',query:'대련 남산루 카페 거리', pin:'dalian nanshan road cafe'},
    {match:/미술관|美术馆/i,tip:'전시·건축 실내 스팟. 운영 및 사진 촬영 규정 확인.',query:'대련 미술관', pin:'dalian art museum'},
    {match:/서점|盛文北方新生活/i,tip:'실내 서가와 인테리어. 영업시간 확인.',query:'대련 盛文北方新生活 서점', pin:'dalian shengwen bookstore'},
    {match:/MOOJAR|마호|魔壶/i,tip:'大连 글자가 있는 벽 앞에서 스냅.',query:'대련 마호커피 MOOJAR'},
    {match:/서안로|西安路夜市/i,tip:'야시장 노점과 간판 위주로. 겨울엔 일찍 마감하니 시간 확인.',query:'대련 서안로 야시장', pin:'dalian xian road night market'},
    {match:/Niko|自助照相馆/i,tip:'파빌리온 뒤 셀프 사진관. 네 컷 포즈 참고용.',query:'대련 Niko 셀프사진관', pin:'dalian niko photo studio'},
    {match:/TRI PHOTO/i,tip:'중국 감성 네 컷 사진 스타일 참고용.',query:'대련 TRI PHOTO 네컷', pin:'dalian tri photo booth'}
  ];
  var ORDER_GUIDE = [
    {match:/원기운교|袁记云饺/i, rows:[['새우·게알 완탕','鲜虾蟹籽云吞'],['소 10개 / 대 15개','小份10个 / 大份15个'],['비빔 소스','网红混酱干拌'],['면 1개 추가','加1份面'],['소스 넉넉히, 땅콩소스 많이','多酱拌，花生酱多一点']],note:'노션 메모: 20~25元 예상. 22시 배달은 영업 중인 지점 다시 확인.'},
    {match:/만스시|鳗寿司/i,rows:[['성게 + 단새우 (메뉴판 확인)','海胆 + 甜虾'],['장어 + 성게 (메뉴판 확인)','鳗鱼 + 海胆']],note:'노션 메모: 각각 85元 / 84元. 인민로점 영업시간·메뉴 재확인.'},
    {match:/시딩|喜鼎/i,rows:[['성게만두','海胆水饺'],['새우 누룽지죽 (메뉴판 확인)','虾仁锅巴粥']],note:'가격·정확한 메뉴 표기는 현장에서 확인.'},
    {match:/타라오지|挞老记/i,rows:[['에그타르트','蛋挞']],note:'구매 가능 시간 확인.'},
    {match:/모어요거트|모어 요거트|茉酸奶/i,rows:[['양쯔깐루','杨枝甘露']],note:'메뉴명·영업시간 확인.'},
    {match:/차지|CHAGEE|霸王茶姬/i,rows:[['청청나산','青青糯山'],['백아절현 티백','伯牙绝弦 原叶袋泡茶']],note:'제품과 지점별 재고 확인.'}
  ];
  var PREP_LIST = [
    ['passport','여권 유효기간 및 입국 요건 확인'],
    ['alipay','알리페이 카드·결제 준비'],
    ['didi','DiDi 호출·결제 방법 확인'],
    ['amap','고덕지도 설치 및 장소 저장'],
    ['roam','로밍/eSIM 및 인터넷 준비'],
    ['flight','항공권·탑승 안내 오프라인 저장'],
    ['hotel','숙소 주소·예약확인서 오프라인 저장'],
    ['beauty','네일·헤드스파 지점과 예약 확인'],
    ['clothes','겨울 외투·목도리·장갑·편한 신발'],
    ['adapter','충전기·보조배터리·변환 어댑터 확인']
  ];
  var BUY_LIST = [
    ['chagee','차지 백아절현 티백','霸王茶姬 伯牙绝弦 原叶袋泡茶','43~53元'],
    ['mixue','미쉐 황살구 자스민 과일차','蜜雪冰城 黄杏茉莉果汁茶','14.9~17.6元'],
    ['luckin1','루이싱 오렌지C 커피액','瑞幸 橙C美式 咖啡液',''],
    ['luckin2','루이싱 코코넛 커피액','瑞幸 冷萃咖啡液 生椰风味 25ml*9袋',''],
    ['chips','레이즈 미니 감자 과자','乐事迷你薯粒 海盐焦糖味',''],
    ['octopus','팔각구이 과자','辈儿香八爪烧 酱爆肉味',''],
    ['chocolate','도브 초콜릿','德芙巧克力',''],
    ['sweet','군고구마','中栗烤红瑶蜜薯',''],
    ['noodle','게알 비빔면','白象 蟹黄拌面',''],
    ['hotpot','훠궈 당면','食族人 火锅粉',''],
    ['tomato','토마토 달걀면','茄皇 鸡蛋面',''],
    ['haoxianglai','구름 양지감로 (하오샹라이 PB)','云朵杨枝甘露','','하오샹라이(好想来) PB · 건망고+마시멜로 필링+건자몽+건복숭아']
  ];
  function safePhotoUrl(raw) {
    try{var u=new URL(String(raw||''));return u.protocol==='https:'&&!u.username&&!u.password&&u.href.length<=1500?u.href:'';}catch(e){return '';}
  }
  function prepPhotoKey(p){return 'photo_'+p.id;}
  // ── 장소 사진: ① 직접 업로드(placePhotos, 압축 dataURL) → ② 링크(photo_id·photoUrls) → ③ PHOTO_GUIDE 기본 썸네일 ──
  var PHOTO_LOCAL_KEY = 'dalian-trip-photo-preview-v1';
  var PHOTO_BUDGET = 700 * 1024; // Firestore 문서 1MB 한도 보호용 base64 누적 상한
  function readLocalPhotoMap() {
    try { var m = JSON.parse(localStorage.getItem(PHOTO_LOCAL_KEY) || '{}'); return (m && typeof m === 'object' && !Array.isArray(m)) ? m : {}; } catch (e) { return {}; }
  }
  function writeLocalPhotoMap(map) { try { localStorage.setItem(PHOTO_LOCAL_KEY, JSON.stringify(map)); } catch (e) {} }
  function uploadPhotoMap() {
    if (prep.user) {
      var m = prep.data && prep.data.placePhotos;
      return (m && typeof m === 'object' && !Array.isArray(m)) ? m : {};
    }
    return readLocalPhotoMap();
  }
  function isDataImagePhoto(v) {
    return typeof v === 'string' && v.length > 40 && v.length <= 500000 && /^data:image\/(jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(v);
  }
  function photoLinkUrl(item) {
    var urls = (prep.data && prep.data.photoUrls && typeof prep.data.photoUrls === 'object' && !Array.isArray(prep.data.photoUrls)) ? prep.data.photoUrls : {};
    return safePhotoUrl(prep.data && prep.data['photo_' + item.id]) || safePhotoUrl(urls[item.id]);
  }
  function photoState(item) {
    var g = photoGuide(item);
    var ups = uploadPhotoMap();
    if (isDataImagePhoto(ups[item.id])) return { kind: 'upload', src: ups[item.id], guide: g, link: '', credit: '', lic: '' };
    var url = photoLinkUrl(item);
    if (url) return { kind: 'url', src: url, guide: g, link: url, credit: '', lic: '' };
    if (g && g.img) return { kind: 'guide', src: g.img, guide: g, link: g.source, credit: g.credit, lic: g.lic };
    return { kind: '', src: '', guide: g, link: '', credit: '', lic: '' };
  }
  function photoSlotHtml(item) {
    var st = photoState(item);
    var label = item.name + (st.src ? ' 사진 크게 보기' : ' 사진 추가');
    if (st.src) {
      return '<button type="button" class="photo-slot has-photo" data-act="open-photo" data-id="' + esc(item.id) + '" aria-label="' + esc(label) + '">' +
        '<img loading="lazy" referrerpolicy="no-referrer" src="' + esc(st.src) + '" alt="' + esc(item.name) + ' 사진">' +
        '<span class="ps-fallback" hidden><span class="ps-ico" aria-hidden="true">📷</span><span class="ps-label">사진</span></span></button>';
    }
    return '<button type="button" class="photo-slot is-empty" data-act="open-photo" data-id="' + esc(item.id) + '" aria-label="' + esc(label) + '">' +
      '<span class="ps-ico" aria-hidden="true">📷</span><span class="ps-label">사진</span></button>';
  }
  function drawCompressedImage(img, maxSide, quality) {
    var w = img.naturalWidth || img.width || 0, h = img.naturalHeight || img.height || 0;
    if (!w || !h) return '';
    var scale = Math.min(1, maxSide / Math.max(w, h));
    var cw = Math.max(1, Math.round(w * scale)), ch = Math.max(1, Math.round(h * scale));
    var c = document.createElement('canvas');
    c.width = cw; c.height = ch;
    var ctx = c.getContext('2d');
    if (!ctx) return '';
    ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, cw, ch);
    ctx.drawImage(img, 0, 0, cw, ch);
    try { return c.toDataURL('image/jpeg', quality); } catch (e) { return ''; }
  }
  function compressPhotoFile(file, cb) {
    if (!file) return;
    if (file.type && !/^image\//i.test(file.type)) { toast('이미지 파일만 올릴 수 있어요'); return; }
    var objUrl = URL.createObjectURL(file);
    var img = new Image();
    img.onload = function () {
      try { URL.revokeObjectURL(objUrl); } catch (e) {}
      var data = drawCompressedImage(img, 320, 0.72);
      if (!data) { toast('사진을 변환하지 못했어요 — 다른 사진으로 해 보세요'); return; }
      if (data.length > 50000) data = drawCompressedImage(img, 240, 0.6);
      cb(data);
    };
    img.onerror = function () {
      try { URL.revokeObjectURL(objUrl); } catch (e) {}
      toast('사진을 불러오지 못했어요 — 다른 사진으로 해 보세요');
    };
    img.src = objUrl;
  }
  function writePhotoMap(next, removedId) {
    if (prep.user) {
      if (!prep.ready) { toast('인터넷 연결을 확인해 주세요'); return false; }
      prep.data.placePhotos = next; // 낙관적 반영 (곧 실시간 스냅샷으로 확정)
      var payload = { placePhotos: Object.assign({}, next) };
      if (removedId) payload.placePhotos[removedId] = fb.deleteField ? fb.deleteField() : '';
      writePrepFields(payload);
    } else {
      writeLocalPhotoMap(next);
    }
    return true;
  }
  function savePlacePhoto(id, dataUrl) {
    var cur = uploadPhotoMap();
    var next = Object.assign({}, cur);
    var others = 0;
    Object.keys(next).forEach(function (k) { if (k !== id) others += String(next[k] || '').length; });
    if (others + dataUrl.length > PHOTO_BUDGET) {
      toast('사진 저장 용량이 거의 찼어요 · 이미지 URL 링크로 추가해 주세요');
      return;
    }
    next[id] = dataUrl;
    if (!writePhotoMap(next)) return;
    toast(prep.user ? '사진을 올렸어요 · 은서님 화면에도 바로 보여요' : '사진을 올렸어요 (이 기기 미리보기) · 로그인하면 같이 보여요');
    render();
    openPhotoModal(id);
  }
  function deletePlacePhoto(id) {
    var item = findPlace(id) || findShop(id);
    if (!item) return;
    if (!window.confirm('“' + item.name + '” 사진을 삭제할까요?')) return;
    var ups = uploadPhotoMap();
    if (ups[id]) {
      var next = Object.assign({}, ups); delete next[id];
      if (!writePhotoMap(next, id)) return;
    }
    var linkKey = 'photo_' + id;
    if (prep.user && prep.data && prep.data[linkKey]) {
      if (!prep.ready) { toast('인터넷 연결을 확인해 주세요'); return; }
      prep.data[linkKey] = '';
      var f = {}; f[linkKey] = ''; writePrepFields(f);
    }
    toast('사진을 삭제했어요');
    render();
    openPhotoModal(id);
  }
  function savePhotoUrl(id, raw) {
    var url = safePhotoUrl(raw);
    if (raw && !url) { toast('https:// 이미지 주소를 확인해 주세요'); return; }
    if (!prep.user) { toast('로그인하면 링크 사진도 함께 저장돼요'); return; }
    if (!prep.ready) { toast('인터넷 연결을 확인해 주세요'); return; }
    var key = 'photo_' + id;
    prep.data[key] = url;
    var f = {}; f[key] = url; writePrepFields(f);
    toast(url ? '사진 링크를 저장했어요' : '사진 링크를 지웠어요');
    render();
    openPhotoModal(id);
  }
  function openPhotoModal(id) {
    var item = findPlace(id) || findShop(id);
    if (!item) return;
    var st = photoState(item);
    var name = esc(item.name);
    var kindTag = st.kind === 'upload' ? '앨범에서 올린 사진' : st.kind === 'url' ? '이미지 링크 사진' : st.kind === 'guide' ? '기본 참고 사진' : '';
    var viewHtml = st.src
      ? '<div class="pm-view"><img src="' + esc(st.src) + '" alt="' + name + ' 사진">' + (kindTag ? '<span class="pm-tag">' + kindTag + '</span>' : '') + '</div>'
      : '<div class="pm-view is-empty"><span class="pm-emoji" aria-hidden="true">📷</span><p>아직 사진이 없어요<br><small>앨범에서 사진을 올리면 카드 왼쪽에 바로 보여요</small></p></div>';
    var creditHtml = '';
    if (st.kind === 'guide' && st.credit) {
      creditHtml = '<p class="pm-credit"><a href="' + esc(st.link) + '" target="_blank" rel="noopener noreferrer">' + esc(st.credit) + '</a>' +
        (st.lic ? ' · <a href="' + esc(st.lic) + '" target="_blank" rel="noopener noreferrer">라이선스</a>' : '') + '</p>';
    }
    var noteHtml = !prep.user
      ? '<p class="pm-note">🔒 로그인하면 은서님과 같이 보여요 · 지금은 이 기기 미리보기만 저장돼요</p>'
      : (!prep.ready ? '<p class="pm-note">인터넷 연결을 확인하고 있어요 — 연결되면 저장할 수 있어요</p>' : '');
    var urlVal = (st.kind === 'url') ? st.src : ((prep.data && prep.data['photo_' + item.id]) ? String(prep.data['photo_' + item.id]) : '');
    var delBtn = (st.kind === 'upload' || st.kind === 'url')
      ? '<button type="button" class="btn btn-danger pm-btn" id="pmDelete">사진 삭제</button>' : '';
    openModal(
      '<div class="modal-head"><h2>📷 ' + name + ' 사진</h2><button type="button" class="modal-close" data-act="modal-close" aria-label="닫기">✕</button></div>' +
      '<div class="modal-body pm-body">' +
        viewHtml +
        '<div class="pm-actions">' +
          '<label class="btn btn-primary pm-btn" for="pmFile">' + (st.src ? '📷 앨범에서 사진 바꾸기' : '📷 앨범에서 사진 올리기') + '</label>' +
          '<input id="pmFile" class="pm-file" type="file" accept="image/*" aria-label="앨범에서 사진 선택">' +
          delBtn +
        '</div>' +
        '<form class="pm-url" id="pmUrlForm" novalidate>' +
          '<label for="pmUrl">또는 이미지 주소(URL)로 넣기</label>' +
          '<div class="pm-url-row"><input id="pmUrl" name="url" type="url" inputmode="url" placeholder="https://..." maxlength="1500" value="' + esc(urlVal) + '"><button type="submit" class="btn">저장</button></div>' +
        '</form>' +
        creditHtml + noteHtml +
      '</div>'
    );
    var fileInput = document.getElementById('pmFile');
    if (fileInput) fileInput.addEventListener('change', function () {
      var f = fileInput.files && fileInput.files[0];
      try { fileInput.value = ''; } catch (e) {}
      if (f) compressPhotoFile(f, function (data) { savePlacePhoto(item.id, data); });
    });
    var urlForm = document.getElementById('pmUrlForm');
    if (urlForm) urlForm.addEventListener('submit', function (ev) {
      ev.preventDefault();
      var raw = String(new FormData(urlForm).get('url') || '').trim();
      savePhotoUrl(item.id, raw);
    });
    var del = document.getElementById('pmDelete');
    if (del) del.addEventListener('click', function () { deletePlacePhoto(item.id); });
  }
  function photoGuide(p) {
    var t=p.name+' '+p.zh;
    return PHOTO_GUIDE.find(function(g){return g.match.test(t);}) || null;
  }
  function photoQueryText(p,g) {
    var q=String(g&&g.query||'').replace(/\s+/g,' ').trim();
    if(!q){
      q=String(p.zh||p.name||'').replace(/地铁站|地铁/g,' ').replace(/\s+/g,' ').trim();
      if(q&&!/大连|대련|다롄/.test(q)) q='대련 '+q;
    }
    return q.replace(/^(大连|대련|다롄)\s+\1\s+/,'$1 ');
  }
  function imageSearch(p,g) {
    return 'https://www.google.com/search?tbm=isch&q='+encodeURIComponent(photoQueryText(p,g));
  }
  function pinterestSearch(p,g) {
    var q=String(g&&g.pin||'').replace(/\s+/g,' ').trim();
    if(!q){
      q=String(p.zh||p.name||'').replace(/地铁站|地铁/g,' ').replace(/\s+/g,' ').trim();
      if(q) q='dalian '+q;
    }
    return 'https://www.pinterest.com/search/pins/?q='+encodeURIComponent(q);
  }
  function photoHtml(p,compact) {
    var st=photoState(p), g=st.guide, src=st.src;
    if(!g&&p.cat!=='sight') return '';
    var query=imageSearch(p,g);
    var pinLink=p.cat==='sight'?'<a class="dp-pin" href="'+esc(pinterestSearch(p,g))+'" target="_blank" rel="noopener noreferrer">핀터 ↗</a>':'';
    var pic=(compact&&src)?'<button type="button" class="dp-photo-thumb dp-photo-btn" data-act="open-photo" data-id="'+esc(p.id)+'" aria-label="'+esc(p.name)+' 사진 크게 보기"><img loading="lazy" referrerpolicy="no-referrer" src="'+esc(src)+'" alt="'+esc(p.name)+' 참고 사진"><span class="dp-photo-fallback" hidden>사진 불러오기 실패</span></button>':'';
    var credit=(st.kind==='guide'&&g&&g.img)?'<div class="dp-credit"><a target="_blank" rel="noopener noreferrer" href="'+esc(g.source)+'">'+esc(g.credit)+'</a> · <a href="'+esc(g.lic)+'" target="_blank" rel="noopener noreferrer">라이선스</a></div>':'';
    return '<div class="dp-photo'+(compact?' dp-compact':'')+'">'+pic+'<div class="dp-photo-copy"><strong>📷 사진 스팟</strong><p>'+esc(g?g.tip:'현장 사진 레퍼런스를 모아보세요.')+'</p><div class="dp-links"><a href="'+esc(query)+'" target="_blank" rel="noopener noreferrer">사진 레퍼런스 ↗</a>'+pinLink+'<button type="button" data-act="open-photo" data-id="'+esc(p.id)+'">사진 '+(src?'변경':'추가')+'</button></div>'+credit+'</div></div>';
  }
  function orderHtml(p) {
    var o=ORDER_GUIDE.find(function(g){return g.match.test(p.name+' '+p.zh);});
    if(!o)return '';
    return '<details class="dp-order"><summary>🥢 중국어 주문 메뉴</summary>'+o.rows.map(function(r){return '<div class="dp-order-line"><div><b>'+esc(r[0])+'</b><small>'+esc(r[1])+'</small></div><button type="button" data-act="dp-copy" data-text="'+esc(r[1])+'">복사</button></div>';}).join('')+'<p class="dp-muted">'+esc(o.note)+'</p></details>';
  }
  // ── 쇼핑 위시리스트: 현서·은서 칸 분리 + 직접 추가/수정/삭제 ──
  var wishFilter = 'all';
  function normWishTarget(t) { return (t === '현서' || t === '은서') ? t : '같이'; }
  function wishCustomList() {
    var raw = prep.data.customWishlist;
    if (!Array.isArray(raw)) return [];
    var del = Array.isArray(prep.data.deletedWishlistIds) ? prep.data.deletedWishlistIds : [];
    return raw.filter(function (w) { return w && typeof w === 'object' && w.id && del.indexOf(w.id) === -1; });
  }
  function wishItems() {
    var del = Array.isArray(prep.data.deletedWishlistIds) ? prep.data.deletedWishlistIds : [];
    var list = BUY_LIST.filter(function (r) { return del.indexOf(r[0]) === -1; }).map(function (r) { return { id: r[0], name: r[1], zh: r[2], price: r[3] || '', note: r[4] || '', target: '같이', custom: false }; });
    wishCustomList().forEach(function (w) {
      list.push({ id: String(w.id), name: String(w.name || ''), zh: String(w.zh || ''), price: String(w.price || ''), note: String(w.note || ''), target: normWishTarget(w.target), custom: true });
    });
    return list;
  }
  function wishCheckedFor(who, item) {
    var map = prep.data.wishlistChecks;
    var key = who + '_' + item.id;
    if (map && typeof map === 'object' && typeof map[key] === 'boolean') return map[key] === true;
    if (!item.custom && prep.data['buy_' + item.id] === true) return true; // 이전 공용 '구매' 체크와 호환
    return false;
  }
  function wishlistHtml() {
    var all = wishItems();
    var shown = all.filter(function (it) { return wishFilter === 'all' || it.target === wishFilter || it.target === '같이'; });
    function stat(who, label) {
      var rel = all.filter(function (it) { return it.target === label || it.target === '같이'; });
      return { done: rel.filter(function (it) { return wishCheckedFor(who, it); }).length, total: rel.length };
    }
    var hs = stat('h', '현서'), es = stat('e', '은서');
    var countAll = all.length;
    var countH = all.filter(function (it) { return it.target === '현서' || it.target === '같이'; }).length;
    var countE = all.filter(function (it) { return it.target === '은서' || it.target === '같이'; }).length;
    function filterChip(val, label, n) {
      var on = wishFilter === val;
      return '<button type="button" class="chip wish-chip' + (on ? ' active' : '') + '" data-act="wish-filter" data-val="' + val + '" aria-pressed="' + (on ? 'true' : 'false') + '">' + label + '<span class="n">' + n + '</span></button>';
    }
    function bar(who, label, s) {
      var pct = s.total ? Math.round(s.done / s.total * 100) : 0;
      return '<div class="wish-prog"><span class="wish-prog-who ' + who + '">' + label + '</span><div class="wish-prog-track"><span class="' + who + '" style="width:' + pct + '%"></span></div><b>' + s.done + '/' + s.total + '</b></div>';
    }
    var dis = prep.ready ? '' : ' disabled';
    function chk(who, item, on) {
      return '<label class="wish-chk ' + who + (on ? ' on' : '') + '"><input type="checkbox" data-act="wish-check" data-who="' + who + '" data-id="' + esc(item.id) + '" aria-label="' + esc((who === 'h' ? '현서 ' : '은서 ') + item.name + ' 구매') + '"' + (on ? ' checked' : '') + dis + '></label>';
    }
    var rows = shown.map(function (it) {
      var hc = wishCheckedFor('h', it), ec = wishCheckedFor('e', it);
      var tcls = it.target === '현서' ? 'h' : it.target === '은서' ? 'e' : 'a';
      var zhHtml = it.zh ? '<div class="wish-zh"><span>' + esc(it.zh) + '</span><button type="button" class="wish-copy" data-act="dp-copy" data-text="' + esc(it.zh) + '">복사</button></div>' : '';
      var meta = [];
      if (it.price) meta.push(esc(it.price));
      if (it.note) meta.push(esc(it.note));
      var metaHtml = meta.length ? '<div class="wish-meta">' + meta.join(' · ') + '</div>' : '';
      var tools = '<div class="wish-actions">' + (it.custom ? '<button type="button" class="wish-mini" data-act="wish-edit" data-id="' + esc(it.id) + '">수정</button>' : '') + '<button type="button" class="wish-mini danger" data-act="wish-del" data-id="' + esc(it.id) + '">삭제</button></div>';
      return '<div class="wish-row' + ((hc && ec) ? ' all-done' : '') + '"><div class="wish-info"><div class="wish-top"><b class="wish-name">' + esc(it.name) + '</b><span class="wish-tag ' + tcls + '">' + esc(it.target) + '</span></div>' + zhHtml + metaHtml + tools + '</div>' + chk('h', it, hc) + chk('e', it, ec) + '</div>';
    }).join('');
    if (!rows) rows = '<p class="dp-muted wish-empty">' + (wishFilter === 'all' ? '위시리스트가 비어 있어요. 아래 버튼으로 추가해 보세요!' : esc(wishFilter) + ' 담당 항목이 아직 없어요. 새 항목을 추가해 보세요!') + '</p>';
    var hiddenDefaults = (Array.isArray(prep.data.deletedWishlistIds) ? prep.data.deletedWishlistIds : []).filter(function (idd) { return BUY_LIST.some(function (r) { return r[0] === idd; }); }).length;
    var restoreLine = hiddenDefaults ? '<p class="dp-muted wish-restore">기본 항목 ' + hiddenDefaults + '개 숨김 <button type="button" class="wish-mini" data-act="wish-restore">되돌리기</button></p>' : '';
    var lock = (prep.ready && prep.user) ? '' : '<p class="wish-lock">🔒 로그인 후 공동 저장됩니다 · 지금은 보기만 돼요</p>';
    return '<section class="card dp-section" id="dpWish"><h2>장보기 위시리스트 <small>' + all.length + '종</small></h2>' +
      '<p class="dp-muted">노션에 기록한 후보 + 직접 추가한 항목. 가격은 메모 기준이라 현장 확인! <b>체크 = 그 사람이 샀어요.</b></p>' + lock +
      '<div class="wish-progress">' + bar('h', '현서', hs) + bar('e', '은서', es) + '</div>' +
      '<div class="wish-tools"><div class="wish-filters" role="group" aria-label="누구 담당 보기">' + filterChip('all', '전체', countAll) + filterChip('현서', '현서', countH) + filterChip('은서', '은서', countE) + '</div>' +
      '<button type="button" class="btn btn-primary wish-add" data-act="wish-add">+ 위시리스트 추가</button></div>' +
      '<div class="wish-head"><span>항목</span><b class="h">현서</b><b class="e">은서</b></div>' +
      '<div class="wish-list">' + rows + '</div>' + restoreLine + '</section>';
  }
  function toggleWishCheck(who, id, checked) {
    if (who !== 'h' && who !== 'e') return;
    var fields = { wishlistChecks: {} };
    fields.wishlistChecks[who + '_' + id] = !!checked;
    writePrepFields(fields);
  }
  function openWishModal(item) {
    var isEdit = !!item;
    var v = item || { name: '', zh: '', price: '', note: '', target: '같이' };
    var optHtml = ['현서', '은서', '같이'].map(function (t) {
      return '<label class="wish-radio"><input type="radio" name="target" value="' + t + '"' + (normWishTarget(v.target) === t ? ' checked' : '') + '><span>' + t + '</span></label>';
    }).join('');
    openModal('<div class="modal-head"><h2>' + (isEdit ? '위시리스트 수정' : '위시리스트 추가') + '</h2><button type="button" class="modal-close" data-act="modal-close" aria-label="닫기">✕</button></div>' +
      '<form class="modal-body" id="wishForm" novalidate>' +
      ((prep.ready && prep.user) ? '' : '<p class="wish-lock">🔒 로그인 후 공동 저장됩니다. 지금은 미리보기만 돼요.</p>') +
      '<div class="field"><label for="w-name">항목명 *</label><input id="w-name" name="name" required maxlength="60" placeholder="예: 차지 밀크티 티백" value="' + esc(v.name) + '"></div>' +
      '<div class="field"><label for="w-zh">중국어명 (복사·검색용, 선택)</label><input id="w-zh" name="zh" maxlength="80" placeholder="예: 霸王茶姬 伯牙绝弦" value="' + esc(v.zh) + '"></div>' +
      '<div class="field-row"><div class="field"><label for="w-price">예상 가격 (선택)</label><input id="w-price" name="price" maxlength="30" placeholder="예: 43~53元" value="' + esc(v.price) + '"></div>' +
      '<div class="field"><label>누가 살 거야?</label><div class="wish-radios" role="radiogroup" aria-label="담당 선택">' + optHtml + '</div></div></div>' +
      '<div class="field"><label for="w-note">메모 (선택)</label><textarea id="w-note" name="note" maxlength="200" placeholder="예: 칭니와 상업거리점에서 사기">' + esc(v.note) + '</textarea></div>' +
      '<div class="modal-foot"><button type="button" class="btn" data-act="modal-close">취소</button><button type="submit" class="btn btn-primary">' + (isEdit ? '저장' : '추가') + '</button></div>' +
      '</form>');
    var form = document.getElementById('wishForm');
    if (!form) return;
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      var fd = new FormData(form);
      var name = String(fd.get('name') || '').trim();
      var zh = String(fd.get('zh') || '').trim();
      var price = String(fd.get('price') || '').trim();
      var note = String(fd.get('note') || '').trim();
      var target = normWishTarget(String(fd.get('target') || '같이'));
      if (!name) { toast('항목명을 입력해 주세요'); var inp = document.getElementById('w-name'); if (inp) inp.focus(); return; }
      if (!prep.ready || !prep.user) { toast('로그인 후 공동 저장됩니다'); return; }
      if (isEdit) {
        var next = wishCustomList().map(function (w) {
          return w.id === item.id ? Object.assign({}, w, { name: name, zh: zh, price: price, note: note, target: target }) : w;
        });
        writePrepFields({ customWishlist: next });
        toast('위시리스트를 수정했어요');
      } else {
        var cur = wishCustomList().slice();
        cur.push({ id: newId('w'), name: name, zh: zh, price: price, note: note, target: target, createdAt: Date.now() });
        writePrepFields({ customWishlist: cur });
        wishFilter = 'all';
        toast('위시리스트에 추가했어요');
      }
      closeModal();
    });
  }
  function deleteWishItem(id) {
    var it = null;
    wishItems().forEach(function (x) { if (x.id === id) it = x; });
    if (!it) return;
    if (!prep.ready || !prep.user) { toast('로그인 후 공동 저장됩니다'); return; }
    if (!window.confirm('“' + it.name + '” 항목을 위시리스트에서 삭제할까요?')) return;
    var del = (Array.isArray(prep.data.deletedWishlistIds) ? prep.data.deletedWishlistIds : []).slice();
    if (del.indexOf(id) === -1) del.push(id);
    var fields = { deletedWishlistIds: del };
    if (it.custom) fields.customWishlist = wishCustomList().filter(function (w) { return w.id !== id; });
    writePrepFields(fields);
    toast('위시리스트에서 삭제했어요');
  }
  function restoreDefaultWish() {
    if (!prep.ready || !prep.user) { toast('로그인 후 공동 저장됩니다'); return; }
    var defIds = BUY_LIST.map(function (r) { return r[0]; });
    var del = (Array.isArray(prep.data.deletedWishlistIds) ? prep.data.deletedWishlistIds : []).filter(function (idd) { return defIds.indexOf(idd) === -1; });
    writePrepFields({ deletedWishlistIds: del });
    toast('삭제한 기본 항목을 되돌렸어요');
  }
  function renderPrep() {
    var pairs=PREP_LIST.reduce(function(n,r){return n+(prep.data['h_'+r[0]]===true?1:0)+(prep.data['e_'+r[0]]===true?1:0);},0);
    function cb(key,label){return '<input type="checkbox" data-act="dp-check" data-key="'+esc(key)+'" aria-label="'+esc(label)+'"'+(prep.data[key]===true?' checked':'')+(!prep.ready?' disabled':'')+'>';}
    els.views.prep.innerHTML='<section class="card dp-section"><h2>여행 준비</h2><p id="dp-status" class="dp-muted">'+esc(prep.status)+'</p><div class="dp-progress"><span style="width:'+Math.round(pairs/(PREP_LIST.length*2)*100)+'%"></span></div><p class="dp-muted">현서 · 은서 '+pairs+' / '+(PREP_LIST.length*2)+' 완료</p><div class="dp-check-grid"><b>준비물</b><b>현서</b><b>은서</b>'+PREP_LIST.map(function(r){return '<span>'+esc(r[1])+'</span>'+cb('h_'+r[0],'현서 '+r[1])+cb('e_'+r[0],'은서 '+r[1]);}).join('')+'</div></section>'+
      wishlistHtml()+
      '<section class="card dp-section"><h2>플랜 B · 당일 확인</h2><div class="dp-tip"><b>1/12 · 늦은 배달</b><p>원기운교는 영업 중인 지점을 먼저 확인하고, 품절/마감이면 다른 지점 또는 근처 식당으로.</p></div><div class="dp-tip"><b>1/13 · 바람·날씨</b><p>야외 전망대나 성해광장 대신 실내 쇼핑·서점·미술관. 레이저쇼는 운영 여부 확인 후 이동.</p></div><div class="dp-tip"><b>1/14 · 출국</b><p>마지막 카페·쇼핑은 공항 이동과 수속 시간을 우선해서 조절.</p></div><div class="dp-tip"><b>예약·영업시간</b><p>七喵美甲, 尚鼎美学(金地中心店), 鸥迪足道(东港华乐店): 지점·예약 가능 여부를 방문 전에 확인.</p></div></section>';
  }
  function prepStatus(s){prep.status=s;var e=document.getElementById('dp-status');if(e)e.textContent=s;}
  function prepRedraw(){if(ui.tab==='prep')renderPrep();else if(ui.tab==='places')renderPlaces();else if(ui.tab==='shops')renderShops();else if(ui.tab==='route'){var mc=document.getElementById('miniCard');if(mc)mc.innerHTML=miniCardHtml();}}
  function disconnectPrep(){if(prep.unsubscribe)prep.unsubscribe();prep.unsubscribe=null;prep.ready=false;prep.user=null;prep.data={};prep.pending=0;prepStatus('공유 준비 중…');}
  function connectPrep(user) {
    disconnectPrep();prep.user=user;
    prep.ref=fb.doc(fb.db,'trips','dalian-2027','prep','checklist');
    prep.unsubscribe=fb.onSnapshot(prep.ref,{includeMetadataChanges:true},function(snap){
      if(prep.user!==user)return;
      prep.data=snap.exists()?snap.data():{};
      prep.ready=!snap.metadata.fromCache||prep.ready;
      prepStatus(snap.metadata.hasPendingWrites?'변경 내용 공유 중…':snap.metadata.fromCache?'인터넷 연결 확인 중':'● 준비 목록 실시간 연동 중');
      prepRedraw();
    },function(){if(prep.user===user){prep.ready=false;prepStatus('준비 목록 연결 실패 · 새로고침해 주세요');prepRedraw();}});
  }
  function pushPrepFields(fields){
    var user=prep.user;prep.pending++;prepStatus('변경 내용 공유 중…');
    fb.setDoc(prep.ref,fields,{merge:true}).then(function(){if(prep.user!==user)return;prep.pending=Math.max(0,prep.pending-1);if(!prep.pending)prepStatus('● 준비 목록 실시간 연동 중');}).catch(function(){if(prep.user!==user)return;prep.pending=Math.max(0,prep.pending-1);prepStatus('⚠ 저장 실패 · 다시 시도해 주세요');prepRedraw();toast('공유 저장 실패. 다시 시도해 주세요.');});
  }
  function writePrep(key,val){
    if(!prep.ready||!prep.user){toast('인터넷 연결을 확인해 주세요');return;}
    var fields={};fields[key]=val;pushPrepFields(fields);
  }
  function writePrepFields(fields){
    if(!prep.ready||!prep.user){toast('로그인 후 공동 저장됩니다');return;}
    pushPrepFields(fields);
  }
  function initPrepUI(){
    var view=document.createElement('section');view.id='view-prep';view.className=els.views.places.className.replace(/\bactive\b/g,'').trim();view.setAttribute('aria-hidden','true');
    els.views.share.parentNode.insertBefore(view,els.views.share);els.views.prep=view;
    var tab=document.createElement('button');tab.type='button';tab.className='tab';tab.setAttribute('data-tab','prep');tab.textContent='준비';
    var share=els.tabs.querySelector('[data-tab="share"]');els.tabs.insertBefore(tab,share||null);
    var style=document.createElement('style');style.textContent='#tabs{grid-template-columns:repeat(5,minmax(0,1fr))!important}#tabs .tab{min-width:0;padding-left:5px;padding-right:5px}.dp-photo{display:flex;align-items:flex-start;gap:11px;background:#fff7fa;border:1px solid #f7e2eb;border-radius:13px;padding:10px;margin:9px 0}.dp-photo-thumb{display:block;flex:0 0 104px;max-width:34%;font-size:11px;color:#6d5e77;overflow:hidden;border-radius:9px}.dp-photo img{display:block;width:100%;height:95px;object-fit:cover}.dp-photo-copy{flex:1;min-width:0;font-size:12px;line-height:1.45}.dp-photo-copy p{margin:4px 0;color:#5f5569}.dp-links{display:flex;flex-wrap:wrap;gap:5px;align-items:center}.dp-links a,.dp-links button,.dp-order button,.dp-buy button{font:inherit;font-weight:650;color:#b04a78;background:#fff;border:1px solid #f6dbe6;border-radius:8px;padding:4px 7px;cursor:pointer;text-decoration:none;white-space:nowrap}.dp-links a.dp-pin{color:#7a8798;border-color:#dfe4ea;background:#f8fafc;font-weight:600}.dp-credit{font-size:10px;margin-top:5px;overflow-wrap:anywhere}.dp-credit a{color:#777}.dp-compact{margin:8px 0 0;padding:7px}.dp-compact .dp-photo-thumb{flex-basis:72px}.dp-compact img{height:72px}.dp-order{margin:9px 0;padding:9px 10px;border-radius:12px;border:1px solid #e5dce8;background:#fff}.dp-order summary{font-weight:700;cursor:pointer;font-size:13px}.dp-order-line,.dp-buy{display:flex;align-items:center;gap:8px;justify-content:space-between;padding:9px 0;border-bottom:1px solid #eee8ef;font-size:13px}.dp-order-line small,.dp-buy small{display:block;margin-top:4px;overflow-wrap:anywhere;color:#6a5b70}.dp-order-line div,.dp-buy div{flex:1;min-width:0}.dp-muted{font-size:12px;color:#766c7b;line-height:1.5}.dp-section{margin:12px 0;padding:16px}.dp-section h2{font-size:18px;margin:0 0 10px}.dp-section h2 small{font-size:13px;color:#786a85}.dp-progress{height:8px;background:#fbe9f0;border-radius:20px;overflow:hidden}.dp-progress span{display:block;height:100%;background:linear-gradient(90deg,#ff9cbb,#ffc247);border-radius:20px}.dp-check-grid{display:grid;grid-template-columns:minmax(0,1fr) 38px 38px;gap:10px;align-items:center;font-size:13px}.dp-check-grid b:not(:first-child){text-align:center;font-size:12px}.dp-check-grid input{justify-self:center}.dp-section input[type=checkbox]{width:20px;height:20px;accent-color:#9574bc}.dp-tip{padding:10px 0;border-bottom:1px solid #eee8ef;font-size:13px;line-height:1.5}.dp-tip p{margin:3px 0;color:#65596c}.dp-gap{font-size:11px;color:#746682;margin:4px 0;text-align:center}.dp-consensus{display:inline-block;margin:6px 0 0;font-size:12px;font-weight:700;color:#9165bd}';document.head.appendChild(style);
    document.addEventListener('error',function(e){if(!e.target||!e.target.matches)return;if(e.target.matches('.dp-photo img')||e.target.matches('.photo-slot img')){e.target.hidden=true;var f=e.target.nextElementSibling;if(f)f.hidden=false;}},true);
  }
  function gapHtml(a,b){
    var pieces=[];
    if(hasCoord(a)&&hasCoord(b))pieces.push('지도 좌표 기준 직선 약 '+haversine(a.lat,a.lng,b.lat,b.lng).toFixed(1)+'km');
    function minutes(x){var m=String(x||'').trim().match(/^(\d{1,2}):(\d{2})$/);return m&&+m[1]<24&&+m[2]<60?+m[1]*60+ +m[2]:null;}
    var x=minutes(a.time),y=minutes(b.time);
    if(x!==null&&y!==null)pieces.push(y>x?'일정 간격 '+(y-x)+'분':'⚠ 일정 시간/순서 확인');
    return pieces.length?'<li class="dp-gap">'+esc(pieces.join(' · '))+' · 실제 소요시간 별도 확인</li>':'';
  }


  function boot() {
    // 헤더 = 확정 항공·숙소 픽스 요약 (읽기 전용)
    document.getElementById('heroFlightOut').textContent = DATA.info.flightOut;
    document.getElementById('heroFlightBack').textContent = DATA.info.flightBack;
    document.getElementById('heroHotel').textContent = DATA.info.hotelDetail;

    // 동선 화면 뼈대(지도 컨테이너는 한 번만 만들어 유지)
    els.views.route.innerHTML = ROUTE_SKELETON;

    loadAll();
    initPrepUI();

    // 주소에 ?tab=route|shops|share|places 가 있으면 그 탭으로 시작 (모바일 미리보기 등)
    try {
      var qtab = new URLSearchParams(location.search).get('tab');
      if (qtab && els.views[qtab]) ui.tab = qtab;
    } catch (e) {}

    els.tabs.addEventListener('click', function (e) {
      var b = e.target.closest ? e.target.closest('.tab') : null;
      if (!b) return;
      var t = b.getAttribute('data-tab');
      if (t === ui.tab) { window.scrollTo(0, 0); return; }
      ui.tab = t;
      render();
      window.scrollTo(0, 0);
      if (t === 'route' && mapState.map) {
        setTimeout(function () { try { mapState.map.invalidateSize(); } catch (err) {} }, 60);
      }
    });

    Object.keys(els.views).forEach(function (k) {
      els.views[k].addEventListener('click', onViewClick);
      els.views[k].addEventListener('change', onViewChange);
    });

    document.addEventListener('click', onDocClick);
    document.addEventListener('input', onDocInput);
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape') closeModal(); });

    if (location.hash && location.hash.indexOf('#data=')===0) history.replaceState(null,'',location.pathname+location.search);
    render();
    startCloudSync();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();

  // 테스트용
  window.__dalianTrip = {
    buildShareLink: buildShareLink,
    readHashPayload: readHashPayload,
    makePayload: makePayload,
    applyDelta: applyDelta,
    lzwCompress: lzwCompress,
    lzwDecompress: lzwDecompress,
    applySeedMerge: applySeedMerge,
    drawCompressedImage: drawCompressedImage,
    photoState: photoState
  };
})();
