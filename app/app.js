/* Household Manager - phone app. The PC (Data\pantry.json) is the source of truth. */
(function () {
  'use strict';
  var CACHE_KEY = 'household-manager-cache-v1';
  var POLL_MS = 15000;
  var STATUS_LABEL = { in_stock: 'Have', low: 'Low', out: 'Need / Out' };
  var LOCATIONS = ['Pantry', 'Freezer', 'Fridge', 'Spices', 'Other'];

  var state = { updatedAt: '', items: [] };
  var online = true;
  var cachedAt = null;
  var filter = { q: '', status: 'all', loc: 'all' };
  var editingId = null;
  var busy = {};
  var lastLoaded = 0;

  var $ = function (id) { return document.getElementById(id); };
  var listEl = $('list'), banner = $('banner'), searchEl = $('search');

  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  // Days until expiry (local date); null when no date. 0 = today, negative = expired.
  function daysUntil(ymd) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ymd || ''));
    if (!m) return null;
    var exp = new Date(+m[1], +m[2] - 1, +m[3]);
    var now = new Date(); var today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    return Math.round((exp - today) / 86400000);
  }
  function isExpiringSoon(it) { var d = daysUntil(it.expiresAt); return d != null && d <= 7 && it.status !== 'out'; }
  function expBadge(it) {
    var d = daysUntil(it.expiresAt);
    if (d == null) return '';
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(it.expiresAt);
    var label = new Date(+m[1], +m[2] - 1, +m[3]).toLocaleDateString([], { month: 'short', day: 'numeric' });
    var cls = '', txt = 'Exp ' + label;
    if (d < 0) { cls = ' expired'; txt = 'Expired ' + label; }
    else if (d === 0) { cls = ' soon'; txt = 'Expires today'; }
    else if (d <= 7) { cls = ' soon'; txt = 'Exp ' + label + ' (' + d + 'd)'; }
    return '<span class="expbadge' + cls + '">' + esc(txt) + '</span>';
  }

  function norm(s) { return String(s == null ? '' : s).trim().toLowerCase(); }

  function api(method, path, body, timeoutMs) {
    var opts = { method: method, cache: 'no-store', headers: {} };
    if (body !== undefined) { opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body); }
    var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    if (ctrl) opts.signal = ctrl.signal;
    var timer = setTimeout(function () { if (ctrl) ctrl.abort(); }, timeoutMs || 10000);
    return fetch(path, opts).then(function (r) {
      clearTimeout(timer);
      return r.text().then(function (t) {
        var data = null;
        try { data = t ? JSON.parse(t) : null; } catch (e) { data = null; }
        if (!r.ok) { var err = new Error((data && data.error) || ('HTTP ' + r.status)); err.status = r.status; throw err; }
        return data;
      });
    }, function (e) { clearTimeout(timer); throw e; });
  }

  function saveCache() { try { localStorage.setItem(CACHE_KEY, JSON.stringify({ savedAt: new Date().toISOString(), data: state })); } catch (e) {} }
  function loadCache() {
    try {
      var c = JSON.parse(localStorage.getItem(CACHE_KEY) || 'null');
      if (c && c.data && Array.isArray(c.data.items)) { state = c.data; cachedAt = c.savedAt; return true; }
    } catch (e) {}
    return false;
  }

  function toast(msg) {
    var t = $('toast'); t.textContent = msg; t.hidden = false;
    clearTimeout(toast._t); toast._t = setTimeout(function () { t.hidden = true; }, 2200);
  }

  function fmtTime(iso) {
    if (!iso) return '';
    var d = new Date(iso); if (isNaN(d)) return '';
    return d.toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  }

  function setOnline(ok) {
    online = ok;
    if (!ok) {
      banner.hidden = false; banner.className = 'banner';
      banner.textContent = 'Offline - showing cached list' + (cachedAt ? ' from ' + fmtTime(cachedAt) : '') + '. Changes are paused until the PC is reachable.';
    } else { banner.hidden = true; }
    $('syncInfo').textContent = ok ? (state.updatedAt ? 'Updated ' + fmtTime(state.updatedAt) : '') : 'Offline';
    document.querySelectorAll('.bottombar .primary, .sheet .primary').forEach(function (b) { b.disabled = !ok; });
    document.body.classList.toggle('is-offline', !ok);
    if (document.querySelector('.card')) render();
  }

  function load(manual) {
    if (manual) $('refreshBtn').classList.add('spin');
    return api('GET', '/api/pantry').then(function (d) {
      if (d && Array.isArray(d.items)) {
        if (!Array.isArray(d.shoppingList)) d.shoppingList = [];
        if (!Array.isArray(d.chores)) d.chores = [];
        if (!Array.isArray(d.projects)) d.projects = [];
        if (!Array.isArray(d.recipes)) d.recipes = [];
        if (!Array.isArray(d.mealPlan)) d.mealPlan = [];
        state = d; cachedAt = new Date().toISOString(); lastLoaded = Date.now();
        rebuildUnitSelects();
        saveCache(); setOnline(true); render();
      }
    }).catch(function () {
      setOnline(false); render();
    }).then(function () { if (manual) setTimeout(function () { $('refreshBtn').classList.remove('spin'); }, 300); });
  }

  function unitHasSize(unit) { var p = parseUnit(unit); return !!(p && p.sizeAmt); }
  function qtyText(it) {
    var unit = it.unit ? String(it.unit).trim() : '';
    if (it.quantity == null || it.quantity === '') return unit ? esc(unit) : '';
    var s = fmtNum(it.quantity);
    if (!unit) return s;
    return s + (unitHasSize(unit) ? ' \u00d7 ' : ' ') + esc(unit);
  }

  function matches(it) {
    if (filter.status === 'expiring') { if (!isExpiringSoon(it)) return false; }
    else if (filter.status !== 'all' && it.status !== filter.status) return false;
    if (filter.loc !== 'all' && it.location !== filter.loc) return false;
    if (filter.q) {
      var hay = norm(it.name) + ' ' + norm(it.notes) + ' ' + norm(it.location) + ' ' + norm(it.unit);
      var words = norm(filter.q).split(/\s+/);
      for (var i = 0; i < words.length; i++) { if (hay.indexOf(words[i]) < 0) return false; }
    }
    return true;
  }

  function renderCounts() {
    var c = { all: state.items.length, in_stock: 0, low: 0, out: 0 };
    state.items.forEach(function (it) { if (c[it.status] != null) c[it.status]++; });
    $('cntExp').textContent = state.items.filter(isExpiringSoon).length;
    $('cntAll').textContent = c.all; $('cntHave').textContent = c.in_stock; $('cntLow').textContent = c.low; $('cntOut').textContent = c.out;
  }

  function render() {
    renderDeviceUser();
    renderShopping();
    renderChores();
    renderProjects();
    renderRecipes();
    renderMealPlan();
    maybeRestoreRecipe();
    if (view !== 'inventory') return;
    renderCounts();
    renderInvFilters();
    var items = state.items.filter(matches).slice().sort(function (a, b) {
      var la = LOCATIONS.indexOf(a.location), lb = LOCATIONS.indexOf(b.location);
      if (filter.status === 'out') { return norm(a.name).localeCompare(norm(b.name)); }
      if (filter.status === 'expiring') { return daysUntil(a.expiresAt) - daysUntil(b.expiresAt); }
      if (la !== lb) return la - lb;
      return norm(a.name).localeCompare(norm(b.name));
    });
    if (!items.length) {
      var msg = state.items.length ? 'Nothing matches.' : 'Your pantry list is empty.';
      if (filter.q && state.items.length) {
        msg = 'No item called "' + esc(filter.q) + '" in this view.';
        listEl.innerHTML = '<div class="empty">' + msg + (online ? '<br><button class="btn primary" id="addSearched">+ Add "' + esc(filter.q) + '"</button>' : '') + '</div>';
        var b = $('addSearched'); if (b) b.onclick = function () { openSheet(null, filter.q); };
        return;
      }
      listEl.innerHTML = '<div class="empty">' + msg + '</div>';
      return;
    }
    var dis = online ? '' : ' disabled';
    listEl.innerHTML = items.map(function (it) {
      var st = it.status || 'in_stock';
      var q = it.quantity == null ? null : Number(it.quantity);
      var qLabel = q == null ? '&ndash;' : (Math.round(q * 1000) / 1000);
      return '<div class="card ' + esc(st) + '" data-id="' + esc(it.id) + '">' +
        '<div class="crow"><div class="cname">' + esc(it.name) + '</div>' + listBtnHtml(it, dis) + '<span class="chev" aria-hidden="true">&#8250;</span></div>' +
        '<div class="meta">' + (qtyText(it) && q != null ? '<span>' + qtyText(it) + '</span>' : (it.unit ? '<span>' + esc(it.unit) + '</span>' : '')) +
        '<span class="badge">' + esc(it.location || 'Other') + '</span><span class="stpill ' + esc(st) + '">' + STATUS_LABEL[st] + '</span>' + expBadge(it) + '</div>' +
        (it.notes ? '<div class="notes">' + esc(it.notes) + '</div>' : '') +
        '<div class="actions">' +
        '<button class="qtybtn" data-act="dec" aria-label="Decrease"' + (dis || (q != null && q <= 0) ? ' disabled' : '') + '>&minus;</button>' +
        '<span class="qval">' + qLabel + '</span>' +
        '<button class="qtybtn" data-act="inc" aria-label="Increase"' + dis + '>+</button>' +
        '<div class="st3" role="group" aria-label="Status">' +
        ['in_stock', 'low', 'out'].map(function (s) { return '<button data-act="status" data-v="' + s + '" class="' + s + (st === s ? ' on' : '') + '"' + dis + '>' + (s === 'in_stock' ? 'Have' : s === 'low' ? 'Low' : 'Out') + '</button>'; }).join('') +
        '</div></div></div>';
    }).join('');
  }

  function findItem(id) { for (var i = 0; i < state.items.length; i++) if (state.items[i].id === id) return state.items[i]; return null; }
  function replaceItem(it) { for (var i = 0; i < state.items.length; i++) if (state.items[i].id === it.id) { state.items[i] = it; return; } state.items.push(it); }

  function updateItem(id, patch) {
    if (!online) { toast('Offline - connect to the PC to make changes'); return Promise.resolve(); }
    if (busy[id]) return Promise.resolve();
    busy[id] = true;
    return api('PUT', '/api/items/' + encodeURIComponent(id), patch).then(function (it) {
      replaceItem(it); saveCache(); render();
    }).catch(function (e) {
      if (e.status) { toast('Could not save: ' + e.message); if (e.status === 404) load(); }
      else { setOnline(false); render(); }
    }).then(function () { busy[id] = false; });
  }

  listEl.addEventListener('click', function (e) {
    var card = e.target.closest('.card'); if (!card) return;
    var it = findItem(card.getAttribute('data-id')); if (!it) return;
    var btn = e.target.closest('button');
    if (!btn || !card.contains(btn)) { openDetail(it.id); return; } // tap on the card body = read-only details
    var act = btn.getAttribute('data-act');
    var q = it.quantity == null ? null : Number(it.quantity);
    if (act === 'tolist') {
      addToShopping({ name: it.name, pantryItemId: it.id });
    } else if (act === 'inc') {
      var patch = { quantity: (q == null ? 1 : Math.round((q + 1) * 1000) / 1000) };
      if (it.status === 'out') patch.status = 'in_stock';
      updateItem(it.id, patch);
    } else if (act === 'dec') {
      if (q == null) { var snap0 = { name: it.name, id: it.id }; var wasOut = it.status === 'out'; updateItem(it.id, { status: 'out' }).then(function () { if (!wasOut && online) offerShopping(snap0); }); return; }
      var nq = Math.max(0, Math.round((q - 1) * 1000) / 1000);
      var p2 = { quantity: nq };
      if (nq === 0) p2.status = 'out';
      var ranOut = (nq === 0);
      var snap = { name: it.name, id: it.id };
      updateItem(it.id, p2).then(function () { if (ranOut && online) offerShopping(snap); });
    } else if (act === 'status') {
      var v = btn.getAttribute('data-v');
      if (v !== it.status) { var snap2 = { name: it.name, id: it.id }; updateItem(it.id, { status: v }).then(function () { if (v === 'out' && online) offerShopping(snap2); }); }
    }
  });


  /* ---------- shopping list ---------- */
  var NAV_KEY = 'pantry.nav.v1';
  var VALID_VIEWS = ['inventory', 'shopping', 'chores', 'projects', 'recipes', 'mealplan'];
  function loadNavState() {
    try {
      var raw = localStorage.getItem(NAV_KEY);
      if (!raw) return {};
      var o = JSON.parse(raw);
      return o && typeof o === 'object' ? o : {};
    } catch (e) { return {}; }
  }
  function saveNavState(v, rid) {
    try {
      var cur = loadNavState();
      var next = { view: v || cur.view || 'inventory', recipeId: rid !== undefined ? (rid || '') : (cur.recipeId || '') };
      if (next.view !== 'recipes') next.recipeId = '';
      localStorage.setItem(NAV_KEY, JSON.stringify(next));
    } catch (e) {}
  }
  var savedNav = loadNavState();
  var view = 'inventory';
  var pendingRestoreRecipeId = '';
  try {
    var h = (location.hash || '').replace(/^#/, '');
    if (VALID_VIEWS.indexOf(h) >= 0) {
      view = h;
      if (h === 'recipes' && savedNav.recipeId) pendingRestoreRecipeId = savedNav.recipeId;
    } else if (VALID_VIEWS.indexOf(savedNav.view) >= 0) {
      view = savedNav.view;
      if (view === 'recipes' && savedNav.recipeId) pendingRestoreRecipeId = savedNav.recipeId;
    }
  } catch (e) {}
  function maybeRestoreRecipe() {
    if (!pendingRestoreRecipeId || view !== 'recipes') return;
    var r = findRecipe(pendingRestoreRecipeId);
    if (r) {
      var id = pendingRestoreRecipeId;
      pendingRestoreRecipeId = '';
      if ($('recipeDetail').hidden) openRecipeDetail(id);
    }
  }
  function shopping() { if (!Array.isArray(state.shoppingList)) state.shoppingList = []; return state.shoppingList; }
  function isOnShoppingList(it) {
    return shopping().some(function (x) { return !x.checked && ((x.pantryItemId && x.pantryItemId === it.id) || norm(x.name) === norm(it.name)); });
  }
  function listBtnHtml(it, dis) {
    var on = isOnShoppingList(it);
    return '<button type="button" class="listbtn' + (on ? ' on' : '') + '" data-act="tolist" aria-label="' + (on ? 'On shopping list: ' : 'Add to shopping list: ') + esc(it.name) + '"' + dis + '>' + (on ? '&#10003; On list' : '+ List') + '</button>';
  }
  function shopFail(e) {
    if (e.status === 404) toast('Update the PC server to use the shopping list');
    else if (e.status) toast('Could not save: ' + e.message);
    else { setOnline(false); render(); }
  }
  function addToShopping(body) {
    if (!online) { toast('Offline - connect to the PC to change the shopping list'); return Promise.resolve(); }
    return api('POST', '/api/shopping', body).then(function (r) {
      if (r && r.duplicate) toast('"' + r.item.name + '" is already on the shopping list');
      else if (r && r.item) toast('Added "' + r.item.name + '" to the shopping list');
      return load();
    }).catch(shopFail);
  }
  function offerShopping(snap) {
    var it = findItem(snap.id);
    if (it && isOnShoppingList(it)) return;
    var t = $('toast');
    t.innerHTML = '<span>' + esc(snap.name) + ' is out.</span> <button type="button" class="toastbtn" id="toastShopBtn">Add to shopping list</button>';
    t.hidden = false;
    clearTimeout(toast._t); toast._t = setTimeout(function () { t.hidden = true; }, 6000);
    $('toastShopBtn').onclick = function () { t.hidden = true; addToShopping({ name: snap.name, pantryItemId: snap.id }); };
  }
  function shopRowHtml(x, dis) {
    return '<div class="shoprow' + (x.checked ? ' checked' : '') + '" data-id="' + esc(x.id) + '">' +
      '<button type="button" class="chk" data-sact="toggle" role="checkbox" aria-checked="' + (x.checked ? 'true' : 'false') + '" aria-label="' + (x.checked ? 'Uncheck ' : 'Check off ') + esc(x.name) + '"' + dis + '>' + (x.checked ? '&#10003;' : '') + '</button>' +
      '<div class="shopmain" data-sact="toggle">' + '<div class="shopname">' + esc(x.name) + '</div>' +
      ((x.qty || x.notes) ? '<div class="shopqty">' + esc([x.qty, x.notes].filter(Boolean).join(' - ')) + '</div>' : '') + '</div>' +
      '<button type="button" class="shopdel" data-sact="delete" aria-label="Remove ' + esc(x.name) + '"' + dis + '>&times;</button></div>';
  }
  function renderShopping() {
    var list = shopping();
    var open = list.filter(function (x) { return !x.checked; });
    var done = list.filter(function (x) { return x.checked; });
    var badge = $('shopBadge');
    badge.textContent = open.length; badge.hidden = open.length === 0;
    var dis = online ? '' : ' disabled';
    var html = '';
    if (!list.length) html = '<div class="empty">Your shopping list is empty.<br>Add something above, or tap <b>+ List</b> on any item in Inventory.</div>';
    else {
      if (!open.length) html += '<div class="empty small">Nothing left to buy.</div>';
      html += open.map(function (x) { return shopRowHtml(x, dis); }).join('');
      if (done.length) html += '<div class="shopsec">Checked off (' + done.length + ')</div>' + done.map(function (x) { return shopRowHtml(x, dis); }).join('');
    }
    $('shopList').innerHTML = html;
    $('clearCheckedBtn').hidden = done.length === 0;
    $('clearCheckedBtn').disabled = !online;
    $('shopForm').querySelectorAll('button').forEach(function (b) { b.disabled = !online; });
  }
  function setView(v) {
    if (VALID_VIEWS.indexOf(v) < 0) v = 'inventory';
    view = v;
    $('viewTabs').querySelectorAll('button').forEach(function (b) { b.classList.toggle('on', b.getAttribute('data-view') === v); });
    var shop = v === 'shopping', ch = v === 'chores', pr = v === 'projects', rc = v === 'recipes', mp = v === 'mealplan';
    $('recipeView').hidden = !rc;
    if ($('mealPlanView')) $('mealPlanView').hidden = !mp;
    $('shopView').hidden = !shop;
    $('choreView').hidden = !ch;
    $('projView').hidden = !pr;
    $('list').hidden = v !== 'inventory';
    document.querySelectorAll('#invControls1, #statusPills, #locPills').forEach(function (el) { el.hidden = v !== 'inventory'; });
    $('addBtn').hidden = v !== 'inventory';
    $('addChoreBtn').hidden = !ch;
    $('spinWheelBtn').hidden = !ch;
    $('addProjBtn').hidden = !pr;
    $('addRecipeBtn').hidden = !rc;
    var bottombar = document.querySelector('.bottombar');
    if (bottombar) bottombar.hidden = mp;
    $('copyBtn').textContent = shop ? 'Copy shopping list' : ch ? 'Copy chores' : 'Copy list';
    $('copyBtn').hidden = ch || pr || rc || mp;
    saveNavState(v, rc ? (recipeDetailId || pendingRestoreRecipeId || '') : '');
    try {
      var hashStr = shop ? '#shopping' : ch ? '#chores' : pr ? '#projects' : rc ? '#recipes' : mp ? '#mealplan' : location.pathname + location.search;
      history.replaceState(history.state, '', hashStr);
    } catch (e) {}
    render();
    if (v !== 'inventory') load();
  }
  $('viewTabs').addEventListener('click', function (e) { var b = e.target.closest('button'); if (b) setView(b.getAttribute('data-view')); });

  $('shopForm').addEventListener('submit', function (e) {
    e.preventDefault();
    var name = $('shopName').value.trim();
    if (!name) { $('shopName').focus(); return; }
    if (!online) { toast('Offline - connect to the PC to change the shopping list'); return; }
    api('POST', '/api/shopping', { name: name, qty: $('shopQty').value.trim() }).then(function (r) {
      $('shopName').value = ''; $('shopQty').value = '';
      if (r && r.duplicate) toast('"' + r.item.name + '" is already on the shopping list');
      $('shopName').focus();
      return load();
    }).catch(shopFail);
  });
  $('shopList').addEventListener('click', function (e) {
    var t = e.target.closest('[data-sact]'); if (!t) return;
    var row = t.closest('.shoprow'); if (!row) return;
    var id = row.getAttribute('data-id');
    var x = shopping().filter(function (y) { return y.id === id; })[0]; if (!x) return;
    if (!online) { toast('Offline - connect to the PC to change the shopping list'); return; }
    var act = t.getAttribute('data-sact');
    if (act === 'toggle') {
      api('PUT', '/api/shopping/' + encodeURIComponent(id), { checked: !x.checked }).then(function (u) {
        for (var i = 0; i < shopping().length; i++) if (shopping()[i].id === id) shopping()[i] = u;
        saveCache(); render();
      }).catch(shopFail);
    } else if (act === 'delete') {
      askConfirm({
        title: 'Remove "' + x.name + '"?',
        text: 'This will remove it from your shopping list.',
        okLabel: 'Remove',
        onConfirm: function () {
          api('DELETE', '/api/shopping/' + encodeURIComponent(id)).then(function () { toast('Removed "' + x.name + '" from the shopping list'); return load(); }).catch(shopFail);
        }
      });
    }
  });
  $('clearCheckedBtn').addEventListener('click', function () {
    if (!online) { toast('Offline - connect to the PC to change the shopping list'); return; }
    api('POST', '/api/shopping/clear-checked', {}).then(function (r) { toast('Cleared ' + (r && r.removed != null ? r.removed : '') + ' checked item(s)'); return load(); }).catch(shopFail);
  });
  function shoppingText() {
    var list = shopping();
    var lines = ['Shopping List (' + new Date().toLocaleDateString() + ')'];
    list.filter(function (x) { return !x.checked; }).forEach(function (x) { lines.push('- ' + x.name + (x.qty ? ' - ' + x.qty : '') + (x.notes ? ' (' + x.notes + ')' : '')); });
    var done = list.filter(function (x) { return x.checked; });
    if (done.length) { lines.push(''); lines.push('Checked off:'); done.forEach(function (x) { lines.push('- ' + x.name); }); }
    return lines.join('\n');
  }


  /* ---------- chores ---------- */
  var CHORE_ROOMS = ['Whole House', 'Kitchen', 'Living Room', 'Bedroom', 'Bathroom', 'Laundry Room', 'Pantry', 'Porch / Yard', 'Garage / Shop'];
  var CHORE_CATS = ['Routine', 'Cleaning', 'Laundry & Dishes', 'Organize', 'Deep Clean', 'Maintenance'];
  var CHORE_FREQS = [['once', 'One-time'], ['daily', 'Daily'], ['every2', 'Every 2 days'], ['every3', 'Every 3 days'], ['weekly', 'Weekly'], ['biweekly', 'Biweekly'], ['monthly', 'Monthly']];
  var STARTERS = [
    { name: 'Laundry', room: 'Laundry Room', category: 'Laundry & Dishes', frequency: 'weekly', minutes: 20 },
    { name: 'Dishes', room: 'Kitchen', category: 'Laundry & Dishes', frequency: 'daily', minutes: 15 },
    { name: 'Mop floors', room: 'Whole House', category: 'Cleaning', frequency: 'weekly', minutes: 30 },
    { name: 'Vacuum', room: 'Whole House', category: 'Cleaning', frequency: 'weekly', minutes: 20 },
    { name: 'Clean bathroom', room: 'Bathroom', category: 'Cleaning', frequency: 'weekly', minutes: 30 },
    { name: 'Organize', room: 'Whole House', category: 'Organize', frequency: 'once', minutes: 30 },
    { name: 'Deep clean', room: 'Whole House', category: 'Deep Clean', frequency: 'monthly', minutes: 60 }
  ];
  var choreFilter = { status: 'all', member: 'all', room: 'all' };
  var editingChoreId = null;
  var choreDetailId = null;

  function chores() { if (!Array.isArray(state.chores)) state.chores = []; return state.chores; }
  function members() {
    var m = state.settings && Array.isArray(state.settings.members) ? state.settings.members : [];
    return cleanList(m, []).filter(function (x) { return x.toLowerCase() !== 'anyone'; });
  }
  /* ---------- v10: per-device active user ---------- */
  var USER_KEY = 'householdManagerCurrentUser';
  function storedUser() { try { return String(localStorage.getItem(USER_KEY) || ''); } catch (e) { return ''; } }
  // Canonical member name for this device, or '' (Not set / shared). A removed member falls back to ''.
  function currentUser() {
    var s = storedUser().trim(); if (!s) return '';
    var ms = members();
    for (var i = 0; i < ms.length; i++) if (ms[i].toLowerCase() === s.toLowerCase()) return ms[i];
    return '';
  }
  function setCurrentUser(name) {
    try { if (name) localStorage.setItem(USER_KEY, name); else localStorage.removeItem(USER_KEY); } catch (e) {}

    renderDeviceUser();
    render();
    if (!$('settingsSheet').hidden) renderSettings();
  }
  function renderDeviceUser() {
    var me = currentUser();
    var b = $('userBadge');
    b.hidden = !me;
    b.innerHTML = me ? '&#128075; Hi, ' + esc(me) : '';
    var pills = $('deviceUserPills');
    if (pills) {
      // v13: unlocked -> pick a member; locked -> show locked card + reset button
      var sec = $('deviceUserSection'); if (sec) sec.hidden = !!me;
      pills.innerHTML = me ? '' : members().map(function (m) {
        return '<button type="button" class="userpill" data-user="' + esc(m) + '" aria-pressed="false">&#128100; ' + esc(m) + '</button>';
      }).join('');
    }
    var rb = $('deviceResetBtn');
    if (rb) { rb.hidden = !me; rb.textContent = me ? 'Reset user (' + me + ')' : 'Reset user'; }
  }

  function claimChore(c) {
    var me = currentUser();
    if (!me || !online) { if (!online) toast('Offline - connect to the PC to change chores'); return; }
    api('PUT', '/api/chores/' + encodeURIComponent(c.id), { assignedTo: me }).then(function () {
      return load();
    }).then(function () {
      toast('Assigned to ' + me);
      if (!$('choreDetail').hidden && choreDetailId === c.id) openChoreDetail(c.id);
    }).catch(choreFail);
  }
  function findChore(id) { for (var i = 0; i < chores().length; i++) if (chores()[i].id === id) return chores()[i]; return null; }
  function localToday() { var d = new Date(); return d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2); }
  function freqLabel(f) { for (var i = 0; i < CHORE_FREQS.length; i++) if (CHORE_FREQS[i][0] === f) return CHORE_FREQS[i][1]; return 'One-time'; }
  function shortDate(ymd) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ymd || '')); if (!m) return '';
    var d = new Date(+m[1], +m[2] - 1, +m[3]);
    return d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
  }
  function dayDiff(ymd) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ymd || '')); if (!m) return null;
    var d = new Date(+m[1], +m[2] - 1, +m[3]); var n = new Date(); var t = new Date(n.getFullYear(), n.getMonth(), n.getDate());
    return Math.round((d - t) / 86400000);
  }
  function isRecurring(c) { return c.frequency && c.frequency !== 'once'; }
  function isDoneRecurring(c) { return isRecurring(c) && c.lastDoneAt === localToday(); }
  function isCompletedOnce(c) { return !isRecurring(c) && !!c.completed; }
  function isDue(c) {
    if (isCompletedOnce(c)) return false;
    if (!isRecurring(c)) { if (c.startDate) { var d0 = dayDiff(c.startDate); if (d0 != null && d0 > 0) return false; } return true; }
    var d = dayDiff(c.nextDueAt); return d == null || d <= 0;
  }
  function dateNumber(ymd) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ymd || ''));
    return m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) / 86400000 : null;
  }
  function previousChoreOccurrence(c) {
    if (!c.startDate || !c.nextDueAt || c.nextDueAt <= c.startDate) return '';
    var d = new Date(dateNumber(c.nextDueAt) * 86400000);
    var a = new Date(dateNumber(c.startDate) * 86400000);
    if (c.frequency === 'monthly') {
      for (var n = 0; n < 2; n++) {
        var y = d.getUTCFullYear(), mo = d.getUTCMonth() - n;
        var last = new Date(Date.UTC(y, mo + 1, 0)).getUTCDate();
        var o = new Date(Date.UTC(y, mo, Math.min(a.getUTCDate(), last)));
        if (o < d) return o.toISOString().slice(0, 10);
      }
    }
    var k = { daily: 1, every2: 2, every3: 2 + 1, weekly: 7, biweekly: 14 }[c.frequency];
    if (!k) return '';
    var diff = dateNumber(c.nextDueAt) - dateNumber(c.startDate);
    var idx = Math.ceil(diff / k) - 1;
    if (idx < 0) return '';
    return new Date((dateNumber(c.startDate) + idx * k) * 86400000).toISOString().slice(0, 10);
  }
  // v21: each anchored occurrence can be completed once, including a little early.
  function isWaitingNext(c) {
    if (!(isRecurring(c) && c.startDate && c.lastDoneAt && c.lastDoneAt !== localToday() && dayDiff(c.nextDueAt) > 0)) return false;
    var windows = { daily: 0, every2: 1, every3: 1, weekly: 3, biweekly: 3, monthly: 5 };
    if (dayDiff(c.nextDueAt) > (windows[c.frequency] || 0)) return true;
    var prev = previousChoreOccurrence(c);
    return !!prev && localToday() <= prev;
  }
  function whoLabel(c) { return c.assignedTo ? c.assignedTo : 'Anyone'; }
  // Color for a person's badge, based on their position in the household member list (no built-in names).
  function memberColorClass(name) {
    var w = String(name || '').trim().toLowerCase();
    if (!w || w === 'anyone') return ' many';
    var ms = members();
    for (var i = 0; i < ms.length; i++) if (String(ms[i]).toLowerCase() === w) return ' mc' + (i % 6);
    return ' mx';
  }
  function memberClass(c) { return memberColorClass(whoLabel(c)); }

  function dueBadge(c) {
    if (isCompletedOnce(c)) return '<span class="due done">Completed' + (c.lastDoneAt ? ' ' + esc(shortDate(c.lastDoneAt)) : '') + '</span>';
    if (isDoneRecurring(c)) return '<span class="due done">Done today' + (c.nextDueAt ? ' &middot; next due ' + esc(shortDate(c.nextDueAt)) : '') + '</span>';
    if (!isRecurring(c)) {
      if (!c.startDate) return '';
      var d1 = dayDiff(c.startDate);
      if (d1 == null) return '';
      if (d1 < 0) return '<span class="due over">Overdue &middot; ' + esc(shortDate(c.startDate)) + '</span>';
      if (d1 === 0) return '<span class="due today">Due today</span>';
      if (d1 === 1) return '<span class="due soon">Due tomorrow</span>';
      return '<span class="due">Upcoming &middot; ' + esc(shortDate(c.startDate)) + '</span>';
    }
    if (isWaitingNext(c)) return '<span class="due">Next due ' + esc(shortDate(c.nextDueAt)) + '</span>';
    var d = dayDiff(c.nextDueAt);
    if (d != null && d > 0 && c.startDate && !c.lastDoneAt) return '<span class="due">Upcoming &middot; ' + esc(shortDate(c.nextDueAt)) + '</span>';
    if (d == null) return '';
    if (d < 0) return '<span class="due over">Overdue &middot; ' + esc(shortDate(c.nextDueAt)) + '</span>';
    if (d === 0) return '<span class="due today">Due today</span>';
    if (d === 1) return '<span class="due soon">Due tomorrow</span>';
    return '<span class="due">Due ' + esc(shortDate(c.nextDueAt)) + '</span>';
  }

  function fillChoreFilters() {
    var mf = $('choreMemberFilter'); var keepM = choreFilter.member;
    var meF = currentUser();
    var opts = ['<option value="all">All people</option>'].concat(meF ? ['<option value="__mine__">&#128100; Mine (' + esc(meF) + ')</option>'] : []).concat(members().map(function (m) { return '<option value="' + esc(m) + '">' + esc(m) + '</option>'; }));
    chores().forEach(function (c) { if (c.assignedTo && members().indexOf(c.assignedTo) < 0 && opts.join('').indexOf('value="' + esc(c.assignedTo) + '"') < 0) opts.push('<option value="' + esc(c.assignedTo) + '">' + esc(c.assignedTo) + '</option>'); });
    opts.push('<option value="__anyone__">Anyone</option>');
    mf.innerHTML = opts.join('');
    mf.value = keepM; if (mf.selectedIndex < 0) { mf.value = 'all'; choreFilter.member = 'all'; }
    var rf = $('choreRoomFilter'); var keepR = choreFilter.room;
    var rooms = [], cats = [];
    CHORE_ROOMS.forEach(function (r) { rooms.push(r); });
    chores().forEach(function (c) { if (c.room && rooms.indexOf(c.room) < 0) rooms.push(c.room); if (c.category && cats.indexOf(c.category) < 0) cats.push(c.category); });
    CHORE_CATS.forEach(function (k) { if (cats.indexOf(k) < 0) cats.push(k); });
    rf.innerHTML = '<option value="all">All rooms &amp; types</option><optgroup label="Room / Area">' + rooms.map(function (r) { return '<option value="room:' + esc(r) + '">' + esc(r) + '</option>'; }).join('') +
      '</optgroup><optgroup label="Type">' + cats.map(function (k) { return '<option value="cat:' + esc(k) + '">' + esc(k) + '</option>'; }).join('') + '</optgroup>';
    rf.value = keepR; if (rf.selectedIndex < 0) { rf.value = 'all'; choreFilter.room = 'all'; }
  }

  function choreMatches(c) {
    var f = choreFilter;
    if (f.status === 'todo' && (isCompletedOnce(c) || isDoneRecurring(c))) return false;
    if (f.status === 'done' && !(isCompletedOnce(c) || isDoneRecurring(c))) return false;
    if (f.member === '__anyone__') { if (c.assignedTo) return false; }
    else if (f.member === '__mine__') { var meM = currentUser(); if (!meM || c.assignedTo !== meM) return false; }
    else if (f.member !== 'all' && c.assignedTo !== f.member) return false;
    if (f.room.indexOf('room:') === 0 && c.room !== f.room.slice(5)) return false;
    if (f.room.indexOf('cat:') === 0 && c.category !== f.room.slice(4)) return false;
    return true;
  }
  function choreSortKey(c) {
    if (!isRecurring(c)) return [1, c.startDate || ''];
    return [0, c.nextDueAt || '0000'];
  }

  function choreCardHtml(c, dis) {
    var doneNow = isDoneRecurring(c) || isCompletedOnce(c);
    var waiting = isWaitingNext(c);
    var canUndo = doneNow && c.hasPrev;
    return '<div class="chore' + (doneNow ? ' isdone' : '') + (isRecurring(c) && !doneNow && dayDiff(c.nextDueAt) < 0 ? ' overdue' : '') + '" data-id="' + esc(c.id) + '">' +
      '<button type="button" class="chk cdone" data-cact="done" aria-label="' + (doneNow ? 'Done: ' : 'Mark done: ') + esc(c.name) + '"' + (dis || (doneNow && !canUndo) || waiting ? ' disabled' : '') + '>' + (doneNow ? '&#10003;' : '') + '</button>' +
      '<div class="choremain" data-cact="detail">' +
      '<div class="chorename">' + esc(c.name) + '</div>' +
      '<div class="meta"><span class="member' + memberClass(c) + '">&#128100; ' + esc(whoLabel(c)) + '</span>' +
      '<span class="badge">' + esc(c.room || 'Whole House') + '</span>' +
      (c.category ? '<span class="badge cat">' + esc(c.category) + '</span>' : '') +
      '<span class="freq">' + esc(freqLabel(c.frequency)) + '</span>' + '<span class="ptsbadge">&#9201; ' + choreMinutes(c) + ' min &middot; ' + chorePoints(c) + ' pts</span>' + choreStreakBadge(c) + dueBadge(c) + '</div>' +
      (currentUser() && !c.assignedTo && !doneNow ? '<button type="button" class="claimbtn" data-cact="claim"' + dis + '>&#9995; Claim</button>' : '') +
      (canUndo ? '<button type="button" class="undobtn" data-cact="undo"' + dis + '>Undo</button>' : '') +
      (!doneNow ? '<button type="button" class="urgentbtn' + (c.urgent ? ' on' : '') + '" data-cact="urgent"' + dis + '>' + (c.urgent ? 'Remove urgent' : 'Mark urgent') + '</button>' : '') +
      (isCompletedOnce(c) && !c.hasPrev ? '<button type="button" class="undobtn" data-cact="uncomplete"' + dis + '>Move back to To Do</button>' : '') +
      '</div><span class="chev" aria-hidden="true">&#8250;</span></div>';
  }

  function starterChipsHtml() {
    return '<div class="starters inline"><div class="muted setp">Quick add:</div>' + STARTERS.map(function (s, i) { return '<button type="button" class="chipbtn" data-starter="' + i + '"' + (online ? '' : ' disabled') + '>+ ' + esc(s.name) + '</button>'; }).join('') + '</div>';
  }

  function renderChores() {
    var list = chores();
    var badge = $('choreBadge');
    var dueCount = list.filter(isDue).length;
    badge.textContent = dueCount; badge.hidden = dueCount === 0;
    fillChoreFilters();
    renderPointsBar();
    var dis = online ? '' : ' disabled';
    var shown = list.filter(choreMatches);
    var active = shown.filter(function (c) { return !isCompletedOnce(c); });
    var completed = shown.filter(isCompletedOnce);
    active.sort(function (a, b) {
      var da = isDoneRecurring(a) ? 1 : 0, db = isDoneRecurring(b) ? 1 : 0;
      if (da !== db) return da - db;
      var ka = choreSortKey(a), kb = choreSortKey(b);
      if (ka[0] !== kb[0]) return ka[0] - kb[0];
      if (ka[1] !== kb[1]) return ka[1] < kb[1] ? -1 : 1;
      return norm(a.name).localeCompare(norm(b.name));
    });
    var urgent = choreFilter.status === 'done' ? [] : list.filter(function (c) { return c.urgent && !isCompletedOnce(c); });
    var urgentIds = {};
    urgent.forEach(function (c) { urgentIds[c.id] = true; });
    renderUrgentSection(urgent, dis);
    active = active.filter(function (c) { return !urgentIds[c.id]; });
    var html = '';
    if (!list.length) html = '<div class="empty">No chores yet.<br>Add one above or tap + Add Chore.</div>' + starterChipsHtml();
    else if (!shown.length) html = '<div class="empty">No chores match these filters.</div>';
    else {
      html += active.map(function (c) { return choreCardHtml(c, dis); }).join('');
      if (completed.length) html += '<div class="shopsec">Completed (' + completed.length + ')</div>' + completed.map(function (c) { return choreCardHtml(c, dis); }).join('');
      if (!active.length && !completed.length && urgent.length) html = '';
    }
    $('choreList').innerHTML = html;
    var anyCompleted = list.some(isCompletedOnce);
    $('clearCompletedBtn').hidden = !anyCompleted;
    $('clearCompletedBtn').disabled = !online;
    $('choreQuickForm').querySelector('button').disabled = !online;
  }

  function choreFail(e) {
    if (e.status === 404) { toast('Update the PC server to use chores'); }
    else if (e.status) toast('Could not save: ' + e.message);
    else { setOnline(false); render(); }
  }
  function choreAction(id, action) {
    if (!online) { toast('Offline - connect to the PC to change chores'); return Promise.resolve(); }
    return api('PUT', '/api/chores/' + encodeURIComponent(id), { action: action, today: localToday() }).then(function () { return load(); }).catch(choreFail);
  }

  $('choreList').addEventListener('click', function (e) {
    var sb = e.target.closest('[data-starter]');
    if (sb) { openChoreSheet(null, STARTERS[Number(sb.getAttribute('data-starter'))]); return; }
    var t = e.target.closest('[data-cact]'); if (!t) return;
    var card = t.closest('.chore'); if (!card) return;
    var c = findChore(card.getAttribute('data-id')); if (!c) return;
    var act = t.getAttribute('data-cact');
    if (act === 'detail') openChoreDetail(c.id);
    else if (act === 'done') {
      if (isDoneRecurring(c) || isCompletedOnce(c)) { if (c.hasPrev) undoChoreDone(c, 'undo'); return; }
      markChoreDone(c);
    } else if (act === 'claim') claimChore(c);
    else if (act === 'undo') undoChoreDone(c, 'undo');
    else if (act === 'uncomplete') undoChoreDone(c, 'uncomplete');
  });
  $('choreStatus').addEventListener('click', function (e) {
    var b = e.target.closest('button'); if (!b) return;
    choreFilter.status = b.getAttribute('data-v');
    $('choreStatus').querySelectorAll('button').forEach(function (x) { x.classList.toggle('on', x === b); });
    renderChores();
  });
  $('choreMemberFilter').addEventListener('change', function () { choreFilter.member = $('choreMemberFilter').value; renderChores(); });
  $('choreRoomFilter').addEventListener('change', function () { choreFilter.room = $('choreRoomFilter').value; renderChores(); });
  $('choreQuickForm').addEventListener('submit', function (e) {
    e.preventDefault();
    var name = $('choreQuickName').value.trim();
    if (!name) { $('choreQuickName').focus(); return; }
    if (!online) { toast('Offline - connect to the PC to change chores'); return; }
    api('POST', '/api/chores', { name: name, frequency: 'once', assignedTo: '', startDate: localToday() }).then(function () { $('choreQuickName').value = ''; toast('Added "' + name + '"'); return load(); }).catch(choreFail);
  });
  $('clearCompletedBtn').addEventListener('click', function () {
    if (!online) { toast('Offline - connect to the PC to change chores'); return; }
    api('POST', '/api/chores/clear-completed', {}).then(function (r) { toast('Cleared ' + (r && r.removed != null ? r.removed : '') + ' completed chore(s)'); return load(); }).catch(choreFail);
  });

  /* add / edit chore */
  (function () {
    $('cCat').innerHTML = '<option value="">(none)</option>' + CHORE_CATS.map(function (k) { return '<option value="' + esc(k) + '">' + esc(k) + '</option>'; }).join('');
    $('cFreq').innerHTML = CHORE_FREQS.map(function (f) { return '<option value="' + f[0] + '">' + esc(f[1]) + '</option>'; }).join('');
  })();
  function fillRoomSelect(value) {
    var rooms = CHORE_ROOMS.slice();
    chores().forEach(function (c) { if (c.room && rooms.indexOf(c.room) < 0) rooms.push(c.room); });
    var sel = $('cRoom');
    sel.innerHTML = rooms.map(function (r) { return '<option value="' + esc(r) + '">' + esc(r) + '</option>'; }).join('') + '<option value="__custom__">Custom...</option>';
    $('cRoomCustom').hidden = true; $('cRoomCustom').value = '';
    if (!value) value = 'Whole House';
    if (rooms.indexOf(value) >= 0) sel.value = value;
    else { sel.value = '__custom__'; $('cRoomCustom').value = value; $('cRoomCustom').hidden = false; }
  }
  $('cRoom').addEventListener('change', function () { var c = $('cRoomCustom'); c.hidden = $('cRoom').value !== '__custom__'; if (!c.hidden) c.focus(); });
  function fillWhoSelect(value) {
    var list = members();
    if (value && list.indexOf(value) < 0) list.push(value);
    $('cWho').innerHTML = '<option value="">Anyone</option>' + list.map(function (m) { return '<option value="' + esc(m) + '">' + esc(m) + '</option>'; }).join('');
    $('cWho').value = value || '';
  }
  function starterButtonsHtml() {
    return '<div class="muted setp">Quick add:</div>' + STARTERS.map(function (s, i) { return '<button type="button" class="chipbtn" data-starter="' + i + '">+ ' + esc(s.name) + '</button>'; }).join('');
  }
  $('choreStarters').addEventListener('click', function (e) {
    var b = e.target.closest('[data-starter]'); if (!b) return;
    var s = STARTERS[Number(b.getAttribute('data-starter'))];
    $('cName').value = s.name; fillRoomSelect(s.room); $('cCat').value = s.category; $('cFreq').value = s.frequency; updateStartHint(); if (s.minutes) setChoreMinutes(s.minutes);
  });
  function openChoreSheet(c, preset) {
    editingChoreId = c ? c.id : null;
    $('choreSheetTitle').textContent = c ? 'Edit Chore' : 'Add Chore';
    $('choreStarters').innerHTML = c ? '' : starterButtonsHtml();
    $('choreStarters').hidden = !!c;
    var src = c || preset || {};
    $('cName').value = src.name || '';
    fillRoomSelect(src.room || 'Whole House');
    $('cCat').value = src.category || '';
    $('cFreq').value = src.frequency || 'once';
    fillWhoSelect(c ? (c.assignedTo || '') : '');
    $('cNotes').value = c ? (c.notes || '') : '';
    setChoreMinutes(c ? choreMinutes(c) : (preset && preset.minutes != null ? preset.minutes : 15));
    $('choreDeleteBtn').hidden = !c;
    if (c) $('cStart').value = c.startDate || '';
    else $('cStart').value = localToday();
    $('cStart').dataset.legacy = c && !c.startDate ? '1' : '';
    $('cUrgent').checked = !!(c && c.urgent);
    updateStartHint();
    $('choreSheet').hidden = false;
    if (!c && !preset) setTimeout(function () { $('cName').focus(); }, 50);
  }
  function closeChoreSheet() { $('choreSheet').hidden = true; editingChoreId = null; }
  $('addChoreBtn').addEventListener('click', function () { openChoreSheet(null); });
  $('choreCancelBtn').addEventListener('click', closeChoreSheet);
  $('choreSheet').addEventListener('click', function (e) { if (e.target === $('choreSheet')) closeChoreSheet(); });
  $('choreForm').addEventListener('submit', function (e) {
    e.preventDefault();
    if (!online) { toast('Offline - connect to the PC to change chores'); return; }
    var name = $('cName').value.trim();
    if (!name) { $('cName').focus(); return; }
    var room = $('cRoom').value === '__custom__' ? ($('cRoomCustom').value.trim() || 'Whole House') : $('cRoom').value;
    var body = { name: name, room: room, category: $('cCat').value, frequency: $('cFreq').value, assignedTo: $('cWho').value, notes: $('cNotes').value.trim(), estimatedMinutes: choreMinutesInput(), startDate: $('cStart').value || (editingChoreId ? '' : localToday()), urgent: $('cUrgent').checked, today: localToday() };
    var p = editingChoreId ? api('PUT', '/api/chores/' + encodeURIComponent(editingChoreId), body) : api('POST', '/api/chores', body);
    p.then(function () { closeChoreSheet(); toast('Saved'); return load(); }).catch(choreFail);
  });
  function confirmRemoveChore(id) {
    var c = findChore(id); if (!c) return;
    if (!online) { toast('Offline - connect to the PC to make changes'); return; }
    askConfirm({
      title: 'Remove "' + c.name + '"?',
      text: 'This will permanently remove this chore.',
      okLabel: 'Remove',
      onConfirm: function () {
        api('DELETE', '/api/chores/' + encodeURIComponent(id)).then(function () { closeChoreSheet(); closeChoreDetail(); toast('Removed "' + c.name + '"'); return load(); }).catch(choreFail);
      }
    });
  }
  $('choreDeleteBtn').addEventListener('click', function () { if (editingChoreId) confirmRemoveChore(editingChoreId); });

  /* chore detail */
  function openChoreDetail(id) {
    var c = findChore(id); if (!c) return;
    choreDetailId = id;
    $('cdName').textContent = c.name;
    var rows = '<dt>Assigned to</dt><dd><span class="member' + memberClass(c) + '">&#128100; ' + esc(whoLabel(c)) + '</span></dd>' +
      '<dt>Room / Area</dt><dd>' + esc(c.room || 'Whole House') + '</dd>' +
      '<dt>Type</dt><dd>' + (c.category ? esc(c.category) : '<span class="muted">None</span>') + '</dd>' +
      '<dt>Repeat</dt><dd>' + esc(freqLabel(c.frequency)) + '</dd>' +
      '<dt>Estimated time</dt><dd>' + choreMinutes(c) + ' min</dd>' +
      '<dt>Points</dt><dd><span class="ptsbadge">' + choreMinutes(c) + ' min &middot; ' + chorePoints(c) + ' pts</span>' + (c.awardedTo ? ' <span class="muted">earned by ' + esc(c.awardedTo) + '</span>' : '') + '</dd>' +
      '<dt>Status</dt><dd>' + (dueBadge(c) || '<span class="muted">To do</span>') + '</dd>';
    if (isHighRep(c)) {
      var cst = c.choreStreak && c.choreStreak.member ? c.choreStreak : null;
      var act = activeChoreStreak(c);
      var stxt;
      if (cst && act) stxt = '&#128293; ' + esc(cst.member) + ' &middot; ' + act.count + '&times; in a row (+' + Math.round(choreStreakBonus(act.count) * 100) + '% XP)';
      else if (cst && Number(cst.count) >= 1 && ymdDiff(cst.lastDate, localToday()) <= choreGrace(c)) stxt = esc(cst.member) + ' &middot; 1&times; (bonus starts next time)';
      else if (cst) stxt = '<span class="muted">Streak ended (' + esc(cst.member) + ' had ' + Math.round(Number(cst.count) || 0) + '&times;)</span>';
      else stxt = '<span class="muted">No streak yet</span>';
      rows += '<dt>Chore streak</dt><dd>' + stxt + '<div class="muted cstreaknote">Daily, every-2-day and every-3-day chores earn bonus streak XP when the same person keeps doing them on schedule (+10% XP per repeat, up to +50%). Missing a turn or someone else doing it resets the streak.</div></dd>';
    }
    if (c.lastDoneAt) rows += '<dt>Last done</dt><dd>' + esc(shortDate(c.lastDoneAt)) + '</dd>';
    if (c.startDate) rows += '<dt>' + (isRecurring(c) ? 'Starts on' : 'Due date') + '</dt><dd>' + esc(shortDate(c.startDate)) + '</dd>';
    rows += '<dt>Urgent</dt><dd>' + (c.urgent ? 'Yes' : 'No') + ' <button type="button" class="urgentbtn' + (c.urgent ? ' on' : '') + '" id="cdUrgent"' + (online ? '' : ' disabled') + '>' + (c.urgent ? 'Remove urgent' : 'Mark urgent') + '</button></dd>';
    rows += '<dt>Notes</dt><dd class="dnotes">' + (c.notes ? esc(c.notes) : '<span class="muted">None</span>') + '</dd>';
    $('cdGrid').innerHTML = rows;
    var ub = $('cdUrgent');
    if (ub) ub.addEventListener('click', function () { toggleUrgent(c); });
    var doneNow = isDoneRecurring(c) || isCompletedOnce(c);
    $('cdDone').textContent = doneNow ? (c.hasPrev ? 'Undo done' : 'Done') : 'Mark done';
    $('cdDone').disabled = !online || (doneNow && !c.hasPrev) || (!doneNow && isWaitingNext(c));
    $('cdEdit').disabled = !online; $('cdRemove').disabled = !online;
    var claim = $('cdClaim'); claim.hidden = !(currentUser() && !c.assignedTo && !doneNow); claim.disabled = !online; claim.textContent = 'Claim for ' + (currentUser() || 'me');
    $('choreDetail').hidden = false;
  }
  function closeChoreDetail() { $('choreDetail').hidden = true; choreDetailId = null; }
  $('choreDetailX').addEventListener('click', closeChoreDetail);
  $('cdClose').addEventListener('click', closeChoreDetail);
  $('choreDetail').addEventListener('click', function (e) { if (e.target === $('choreDetail')) closeChoreDetail(); });
  $('cdClaim').addEventListener('click', function () { var c = findChore(choreDetailId); if (c) claimChore(c); });
  $('cdEdit').addEventListener('click', function () { var c = findChore(choreDetailId); if (!c) return; closeChoreDetail(); openChoreSheet(c); });
  $('cdRemove').addEventListener('click', function () { if (choreDetailId) confirmRemoveChore(choreDetailId); });
  $('cdDone').addEventListener('click', function () {
    var c = findChore(choreDetailId); if (!c) return;
    var doneNow = isDoneRecurring(c) || isCompletedOnce(c);
    var refresh = function () { if (!$('choreDetail').hidden) openChoreDetail(c.id); };
    if (doneNow) undoChoreDone(c, c.hasPrev ? 'undo' : 'uncomplete', refresh); else markChoreDone(c, refresh);
  });


  /* ---------- projects ---------- */
  var PROJ_STATUSES = ['Planned', 'Saving Up', 'In Progress', 'Done'];
  var projFilter = { status: 'all', member: 'all' };
  var editingProjId = null;
  var projDetailId = null;
  function projects() { if (!Array.isArray(state.projects)) state.projects = []; return state.projects; }
  function findProj(id) { for (var i = 0; i < projects().length; i++) if (projects()[i].id === id) return projects()[i]; return null; }
  function money(n) {
    n = Number(n) || 0;
    var whole = Math.abs(n - Math.round(n)) < 0.005;
    return '$' + n.toLocaleString('en-US', { minimumFractionDigits: whole ? 0 : 2, maximumFractionDigits: whole ? 0 : 2 });
  }
  function pWho(pj) { return pj.assignedTo ? pj.assignedTo : 'Anyone'; }
  function pMemberClass(pj) { return memberColorClass(pWho(pj)); }
  function statusClass(st) { return 'ps-' + String(st || 'Planned').toLowerCase().replace(/\s+/g, '-'); }
  function progressHtml(pj) {
    var est = Number(pj.estimatedCost) || 0, sav = Number(pj.savedAmount) || 0;
    if (est <= 0) return sav > 0 ? '<div class="pcost">' + esc(money(sav)) + ' set aside</div>' : '';
    var pct = Math.max(0, Math.min(100, Math.round(sav / est * 100)));
    var toGo = Math.max(0, est - sav);
    return '<div class="pbar" role="progressbar" aria-valuenow="' + pct + '" aria-valuemin="0" aria-valuemax="100"><div style="width:' + pct + '%"></div></div>' +
      '<div class="pcost">' + esc(money(sav)) + ' / ' + esc(money(est)) + ' saved' + (toGo > 0 ? ' (' + esc(money(toGo)) + ' to go)' : ' &middot; fully funded') + '</div>';
  }
  function fillProjMemberFilter() {
    var mf = $('projMemberFilter'); var keep = projFilter.member;
    var opts = ['<option value="all">All people</option>'].concat(members().map(function (m) { return '<option value="' + esc(m) + '">' + esc(m) + '</option>'; }));
    projects().forEach(function (pj) { if (pj.assignedTo && members().indexOf(pj.assignedTo) < 0 && opts.join('').indexOf('value="' + esc(pj.assignedTo) + '"') < 0) opts.push('<option value="' + esc(pj.assignedTo) + '">' + esc(pj.assignedTo) + '</option>'); });
    opts.push('<option value="__anyone__">Anyone</option>');
    mf.innerHTML = opts.join('');
    mf.value = keep; if (mf.selectedIndex < 0) { mf.value = 'all'; projFilter.member = 'all'; }
  }
  function projCardHtml(pj) {
    var st = pj.status || 'Planned';
    return '<div class="proj' + (st === 'Done' ? ' isdone' : '') + ' prio-' + String(pj.priority || 'Medium').toLowerCase() + '" data-id="' + esc(pj.id) + '">' +
      '<div class="crow"><div class="cname">' + esc(pj.name) + '</div><span class="chev" aria-hidden="true">&#8250;</span></div>' +
      '<div class="meta"><span class="pstatus ' + statusClass(st) + '">' + esc(st) + '</span>' +
      '<span class="pprio p-' + String(pj.priority || 'Medium').toLowerCase() + '">' + esc(pj.priority || 'Medium') + '</span>' +
      '<span class="member' + pMemberClass(pj) + '">&#128100; ' + esc(pWho(pj)) + '</span>' +
      '<span class="badge">' + esc(pj.room || 'Whole House') + '</span>' +
      (Number(pj.estimatedCost) > 0 ? '<span class="pest">Est. ' + esc(money(pj.estimatedCost)) + '</span>' : '') +
      (pj.targetDate ? '<span class="freq">Target ' + esc(shortDate(pj.targetDate)) + '</span>' : '') + '</div>' +
      progressHtml(pj) + '</div>';
  }
  function renderProjects() {
    var list = projects();
    var open = list.filter(function (pj) { return pj.status !== 'Done'; });
    var est = 0, sav = 0, need = 0;
    open.forEach(function (pj) { var e = Number(pj.estimatedCost) || 0, s = Number(pj.savedAmount) || 0; est += e; sav += s; need += Math.max(0, e - s); });
    $('psEst').textContent = money(est); $('psSaved').textContent = money(sav); $('psNeed').textContent = money(need);
    var badge = $('projBadge'); badge.textContent = open.length; badge.hidden = open.length === 0;
    fillProjMemberFilter();
    var shown = list.filter(function (pj) {
      if (projFilter.status === 'open' && pj.status === 'Done') return false;
      if (projFilter.status === 'done' && pj.status !== 'Done') return false;
      if (projFilter.member === '__anyone__') { if (pj.assignedTo) return false; }
      else if (projFilter.member !== 'all' && pj.assignedTo !== projFilter.member) return false;
      return true;
    });
    var prioRank = { High: 0, Medium: 1, Low: 2 };
    shown.sort(function (a, b) {
      var da = a.status === 'Done' ? 1 : 0, db = b.status === 'Done' ? 1 : 0;
      if (da !== db) return da - db;
      var pa = prioRank[a.priority] != null ? prioRank[a.priority] : 1, pb = prioRank[b.priority] != null ? prioRank[b.priority] : 1;
      if (pa !== pb) return pa - pb;
      return norm(a.name).localeCompare(norm(b.name));
    });
    $('projList').innerHTML = !list.length ? '<div class="empty">No projects yet.<br>Tap + Add Project to plan something and set money aside.</div>'
      : !shown.length ? '<div class="empty">No projects match these filters.</div>'
      : shown.map(projCardHtml).join('');
  }
  function projFail(e) {
    if (e.status === 404) toast('Update the PC server to use projects');
    else if (e.status) toast('Could not save: ' + e.message);
    else { setOnline(false); render(); }
  }
  $('projList').addEventListener('click', function (e) {
    var card = e.target.closest('.proj'); if (!card) return;
    openProjDetail(card.getAttribute('data-id'));
  });
  $('projStatus').addEventListener('click', function (e) {
    var b = e.target.closest('button'); if (!b) return;
    projFilter.status = b.getAttribute('data-v');
    $('projStatus').querySelectorAll('button').forEach(function (x) { x.classList.toggle('on', x === b); });
    renderProjects();
  });
  $('projMemberFilter').addEventListener('change', function () { projFilter.member = $('projMemberFilter').value; renderProjects(); });

  function fillProjRoom(value) {
    var rooms = CHORE_ROOMS.slice();
    projects().forEach(function (pj) { if (pj.room && rooms.indexOf(pj.room) < 0) rooms.push(pj.room); });
    var sel = $('pRoom');
    sel.innerHTML = rooms.map(function (r) { return '<option value="' + esc(r) + '">' + esc(r) + '</option>'; }).join('') + '<option value="__custom__">Custom...</option>';
    $('pRoomCustom').hidden = true; $('pRoomCustom').value = '';
    if (!value) value = 'Whole House';
    if (rooms.indexOf(value) >= 0) sel.value = value;
    else { sel.value = '__custom__'; $('pRoomCustom').value = value; $('pRoomCustom').hidden = false; }
  }
  $('pRoom').addEventListener('change', function () { var c = $('pRoomCustom'); c.hidden = $('pRoom').value !== '__custom__'; if (!c.hidden) c.focus(); });
  function fillProjWho(value) {
    var list = members();
    if (value && list.indexOf(value) < 0) list.push(value);
    $('pWho').innerHTML = '<option value="">Anyone</option>' + list.map(function (m) { return '<option value="' + esc(m) + '">' + esc(m) + '</option>'; }).join('');
    $('pWho').value = value || '';
  }
  ['pStatus', 'pPriority'].forEach(function (id) {
    $(id).addEventListener('click', function (e) { var b = e.target.closest('button'); if (b) setSeg(id, b.getAttribute('data-v')); });
  });
  function openProjSheet(pj) {
    editingProjId = pj ? pj.id : null;
    $('projSheetTitle').textContent = pj ? 'Edit Project' : 'Add Project';
    $('pName').value = pj ? pj.name : '';
    fillProjRoom(pj ? pj.room : 'Whole House');
    fillProjWho(pj ? (pj.assignedTo || '') : '');
    setSeg('pStatus', pj ? (pj.status || 'Planned') : 'Planned');
    setSeg('pPriority', pj ? (pj.priority || 'Medium') : 'Medium');
    $('pEst').value = pj && Number(pj.estimatedCost) ? pj.estimatedCost : '';
    $('pSaved').value = pj && Number(pj.savedAmount) ? pj.savedAmount : '';
    $('pDate').value = pj && pj.targetDate ? pj.targetDate : '';
    $('pNotes').value = pj ? (pj.notes || '') : '';
    $('projDeleteBtn').hidden = !pj;
    $('projSheet').hidden = false;
    if (!pj) setTimeout(function () { $('pName').focus(); }, 50);
  }
  function closeProjSheet() { $('projSheet').hidden = true; editingProjId = null; }
  $('addProjBtn').addEventListener('click', function () { openProjSheet(null); });
  $('projCancelBtn').addEventListener('click', closeProjSheet);
  $('projSheet').addEventListener('click', function (e) { if (e.target === $('projSheet')) closeProjSheet(); });
  $('projForm').addEventListener('submit', function (e) {
    e.preventDefault();
    if (!online) { toast('Offline - connect to the PC to change projects'); return; }
    var name = $('pName').value.trim();
    if (!name) { $('pName').focus(); return; }
    var room = $('pRoom').value === '__custom__' ? ($('pRoomCustom').value.trim() || 'Whole House') : $('pRoom').value;
    var body = {
      name: name, room: room, assignedTo: $('pWho').value,
      status: $('pStatus').getAttribute('data-value'), priority: $('pPriority').getAttribute('data-value'),
      estimatedCost: $('pEst').value === '' ? 0 : Number($('pEst').value),
      savedAmount: $('pSaved').value === '' ? 0 : Number($('pSaved').value),
      targetDate: $('pDate').value || '', notes: $('pNotes').value.trim()
    };
    var p = editingProjId ? api('PUT', '/api/projects/' + encodeURIComponent(editingProjId), body) : api('POST', '/api/projects', body);
    p.then(function () { closeProjSheet(); toast('Saved'); return load(); }).catch(projFail);
  });
  function confirmRemoveProj(id) {
    var pj = findProj(id); if (!pj) return;
    if (!online) { toast('Offline - connect to the PC to make changes'); return; }
    askConfirm({
      title: 'Remove "' + pj.name + '"?',
      text: 'This will permanently remove this project.',
      okLabel: 'Remove',
      onConfirm: function () {
        api('DELETE', '/api/projects/' + encodeURIComponent(id)).then(function () { closeProjSheet(); closeProjDetail(); toast('Removed "' + pj.name + '"'); return load(); }).catch(projFail);
      }
    });
  }
  $('projDeleteBtn').addEventListener('click', function () { if (editingProjId) confirmRemoveProj(editingProjId); });
  function openProjDetail(id) {
    var pj = findProj(id); if (!pj) return;
    projDetailId = id;
    var est = Number(pj.estimatedCost) || 0, sav = Number(pj.savedAmount) || 0;
    $('pdName').textContent = pj.name;
    var rows = '<dt>Status</dt><dd><span class="pstatus ' + statusClass(pj.status) + '">' + esc(pj.status || 'Planned') + '</span></dd>' +
      '<dt>Priority</dt><dd><span class="pprio p-' + String(pj.priority || 'Medium').toLowerCase() + '">' + esc(pj.priority || 'Medium') + '</span></dd>' +
      '<dt>Assigned to</dt><dd><span class="member' + pMemberClass(pj) + '">&#128100; ' + esc(pWho(pj)) + '</span></dd>' +
      '<dt>Area / Room</dt><dd>' + esc(pj.room || 'Whole House') + '</dd>' +
      '<dt>Estimated</dt><dd>' + esc(money(est)) + '</dd>' +
      '<dt>Set aside</dt><dd>' + esc(money(sav)) + '</dd>';
    if (est > 0) rows += '<dt>Still needed</dt><dd>' + esc(money(Math.max(0, est - sav))) + progressHtml(pj) + '</dd>';
    if (pj.targetDate) rows += '<dt>Target date</dt><dd>' + esc(shortDate(pj.targetDate)) + '</dd>';
    rows += '<dt>Notes</dt><dd class="dnotes">' + (pj.notes ? esc(pj.notes) : '<span class="muted">None</span>') + '</dd>';
    if (pj.updatedAt) rows += '<dt>Last updated</dt><dd>' + esc(fmtDateTime(pj.updatedAt)) + '</dd>';
    $('pdGrid').innerHTML = rows;
    $('pdEdit').disabled = !online; $('pdRemove').disabled = !online;
    $('projDetail').hidden = false;
  }
  function closeProjDetail() { $('projDetail').hidden = true; projDetailId = null; }
  $('projDetailX').addEventListener('click', closeProjDetail);
  $('pdClose').addEventListener('click', closeProjDetail);
  $('projDetail').addEventListener('click', function (e) { if (e.target === $('projDetail')) closeProjDetail(); });
  $('pdEdit').addEventListener('click', function () { var pj = findProj(projDetailId); if (!pj) return; closeProjDetail(); openProjSheet(pj); });
  $('pdRemove').addEventListener('click', function () { if (projDetailId) confirmRemoveProj(projDetailId); });

  /* ---------- filters ---------- */
  searchEl.addEventListener('input', function () { filter.q = searchEl.value; $('clearSearch').hidden = !searchEl.value; render(); });
  $('clearSearch').addEventListener('click', function () { searchEl.value = ''; filter.q = ''; $('clearSearch').hidden = true; render(); searchEl.focus(); });
  $('statusPills').addEventListener('click', function (e) {
    var b = e.target.closest('button'); if (!b) return;
    filter.status = b.getAttribute('data-status');
    $('statusPills').querySelectorAll('.pill').forEach(function (p) { p.classList.toggle('on', p === b); });
    render();
  });
  $('locPills').addEventListener('click', function (e) {
    var b = e.target.closest('button'); if (!b) return;
    filter.loc = b.getAttribute('data-loc');
    $('locPills').querySelectorAll('.pill').forEach(function (p) { p.classList.toggle('on', p === b); });
    render();
  });
  /* v11: collapsible Inventory filters panel */
  var invFiltersOpen = false;
  function activeFilterCount() { return (filter.status !== 'all' ? 1 : 0) + (filter.loc !== 'all' ? 1 : 0); }
  function renderInvFilters() {
    var n = activeFilterCount();
    var fb = $('filtersBtn');
    fb.innerHTML = '&#9776; Filters' + (n ? ' <span class="fcount">' + n + '</span>' : '');
    fb.classList.toggle('active', n > 0);
    fb.classList.toggle('open', invFiltersOpen);
    fb.setAttribute('aria-expanded', invFiltersOpen ? 'true' : 'false');
    $('invFiltersPanel').hidden = !invFiltersOpen;
    $('clearFiltersBtn').disabled = n === 0;
  }
  function setInvFiltersOpen(open) { invFiltersOpen = !!open; renderInvFilters(); }
  $('filtersBtn').addEventListener('click', function () { setInvFiltersOpen(!invFiltersOpen); });
  $('filtersDoneBtn').addEventListener('click', function () { setInvFiltersOpen(false); $('filtersBtn').focus(); });
  $('clearFiltersBtn').addEventListener('click', function () {
    filter.status = 'all'; filter.loc = 'all';
    $('statusPills').querySelectorAll('.pill').forEach(function (p) { p.classList.toggle('on', p.getAttribute('data-status') === 'all'); });
    $('locPills').querySelectorAll('.pill').forEach(function (p) { p.classList.toggle('on', p.getAttribute('data-loc') === 'all'); });
    render();
  });
  $('refreshBtn').addEventListener('click', function () { load(true); });

  /* ---------- unit dropdown + size per unit (native selects, Custom...) ---------- */
  var UNIT_PRESETS = ['can', 'bottle', 'jar', 'box', 'bag', 'pack', 'pouch', 'carton', 'container', 'tub', 'stick', 'lb', 'oz', 'fl oz', 'cup', 'quart', 'gallon', 'dozen', 'each', 'bunch', 'loaf', 'roll'];
  var SIZE_UNITS = ['oz', 'fl oz', 'lb', 'g', 'kg', 'mL', 'L', 'cup', 'pt', 'qt', 'gal'];
  var CONTAINER_UNITS = ['can', 'bottle', 'jar', 'box', 'bag', 'pack', 'pouch', 'carton', 'container', 'tub', 'stick'];
  // spellings that may appear in saved unit strings -> canonical
  var SIZE_ALIASES = { 'oz': 'oz', 'ounce': 'oz', 'ounces': 'oz', 'fl oz': 'fl oz', 'fl. oz': 'fl oz', 'floz': 'fl oz', 'fl.oz': 'fl oz', 'fluid oz': 'fl oz', 'fluid ounce': 'fl oz', 'fluid ounces': 'fl oz',
    'lb': 'lb', 'lbs': 'lb', 'pound': 'lb', 'pounds': 'lb', 'g': 'g', 'gram': 'g', 'grams': 'g', 'kg': 'kg', 'ml': 'mL', 'l': 'L', 'liter': 'L', 'liters': 'L', 'litre': 'L',
    'cup': 'cup', 'cups': 'cup', 'pt': 'pt', 'pint': 'pt', 'pints': 'pt', 'qt': 'qt', 'quart': 'quart_size', 'quarts': 'quart_size', 'gal': 'gal', 'gallon': 'gal', 'gallons': 'gal' };
  var UNIT_ALIASES = { 'cans': 'can', 'bottles': 'bottle', 'jars': 'jar', 'boxes': 'box', 'bags': 'bag', 'packs': 'pack', 'pouches': 'pouch', 'cartons': 'carton', 'containers': 'container', 'tubs': 'tub', 'sticks': 'stick' };

  (function () {
    var sel = $('fUnitSel');
    sel.innerHTML = '<option value="">(no unit)</option>' + UNIT_PRESETS.map(function (u) { return '<option value="' + esc(u) + '">' + esc(u) + '</option>'; }).join('') + '<option value="__custom__">Custom...</option>';
    var ss = $('fSizeUnitSel');
    ss.innerHTML = '<option value="">(none)</option>' + SIZE_UNITS.map(function (u) { return '<option value="' + esc(u) + '">' + esc(u) + '</option>'; }).join('') + '<option value="__custom__">Custom...</option>';
    sel.addEventListener('change', function () {
      var c = $('fUnitCustom');
      var custom = sel.value === '__custom__';
      c.hidden = !custom;
      if (custom) setTimeout(function () { c.focus(); }, 30);
      updateSizeRow(true);
    });
    ss.addEventListener('change', function () {
      var c = $('fSizeUnitCustom');
      c.hidden = ss.value !== '__custom__';
      if (!c.hidden) setTimeout(function () { c.focus(); }, 30);
      updateUnitPreview();
    });
    ['fName', 'fSizeAmt', 'fSizeUnitCustom', 'fUnitCustom', 'fQty'].forEach(function (id) { $(id).addEventListener('input', updateUnitPreview); });
  })();

  function sizeRowApplies() {
    var u = $('fUnitSel').value;
    if (CONTAINER_UNITS.indexOf(u) >= 0) return true;
    // keep visible if a size is already entered (e.g. user switched unit afterwards)
    return u !== '__custom__' && ($('fSizeAmt').value.trim() !== '' || $('fSizeUnitSel').value !== '');
  }
  function updateSizeRow() {
    var u = $('fUnitSel').value;
    var show = sizeRowApplies();
    $('sizeRow').hidden = !show;
    $('sizeLbl').textContent = (CONTAINER_UNITS.indexOf(u) >= 0 ? 'Size per ' + u : 'Size per unit') + ' (optional)';
    updateUnitPreview();
  }
  function getSizeUnit() {
    var ss = $('fSizeUnitSel');
    return ss.value === '__custom__' ? $('fSizeUnitCustom').value.trim() : ss.value;
  }
  function fmtNum(v) { var n = Number(v); return isNaN(n) ? String(v) : String(Math.round(n * 1000) / 1000); }

  // Build the readable unit string that gets saved, e.g. "10.5 oz can"
  var unitOrig = { raw: '', built: null };
  function getUnitField() {
    var built = buildUnitField();
    // Editing without touching the unit controls keeps the saved text exactly (e.g. "1-cup stick", "16 oz jars")
    if (unitOrig.built !== null && built === unitOrig.built) return unitOrig.raw;
    return built;
  }
  function buildUnitField() {
    var sel = $('fUnitSel');
    if (sel.value === '__custom__') return $('fUnitCustom').value.trim();
    var u = sel.value;
    if (!$('sizeRow').hidden) {
      var amt = $('fSizeAmt').value.trim();
      var su = getSizeUnit();
      if (amt !== '' && !isNaN(Number(amt))) {
        var size = fmtNum(amt) + (su ? ' ' + su : '');
        return u ? size + ' ' + u : size;
      }
    }
    return u;
  }
  function dryStapleCupsPerLb(name) {
    var n = norm(name || '');
    if (!n) return 0;
    if (/\bflour\b/.test(n) && !/tortilla/.test(n)) return 3.75;
    if (/\b(powdered|confectioners?)\s+sugar\b/.test(n)) return 3.75;
    if (/\bsugar\b/.test(n) && !/(cinnamon\s+sugar|seasoning|syrup|snap|cookie|free|cereal|glaze)/.test(n)) return 2.25;
    if (/\brice\b/.test(n) && !/(vinegar|cake|krisp|milk|noodle|paper|pudding|seasoning|cracker)/.test(n)) return 2.35;
    return 0;
  }
  function convertStapleToCups(name, qty, unit) {
    var rate = dryStapleCupsPerLb(name);
    if (!rate) return null;
    var q = Number(qty);
    if (qty === '' || qty == null || isNaN(q) || q <= 0) return null;
    var u = String(unit || '').trim().toLowerCase();
    var lbs = 0;
    if (/^(lb|lbs|pound|pounds)\.?$/.test(u)) {
      lbs = q;
    } else if (/^(oz|ounce|ounces)\.?$/.test(u)) {
      lbs = q / 16;
    } else {
      var m = /^(\d+(?:\.\d+)?|\.\d+)\s*-?\s*(lb|lbs|pound|pounds|oz|ounce|ounces)\.?(?:\s+[a-z]+)?$/i.exec(u);
      if (m) {
        var sz = Number(m[1]);
        var su = m[2].toLowerCase();
        lbs = (su.indexOf('oz') === 0 || su.indexOf('ounce') === 0) ? (q * sz) / 16 : (q * sz);
      }
    }
    if (!lbs) return null;
    var cups = Math.round(lbs * rate * 4) / 4;
    if (cups <= 0) cups = Math.round(lbs * rate * 100) / 100;
    return { quantity: cups, unit: 'cup' };
  }
  function updateUnitPreview() {
    var el = $('unitPreview');
    var unit = getUnitField();
    var qv = $('fQty').value.trim();
    if (!unit && qv === '') { el.hidden = true; return; }
    var conv = convertStapleToCups($('fName').value, qv, unit);
    var txt;
    var sep = unitHasSize(unit) ? ' \u00d7 ' : ' ';
    if (qv !== '' && unit) txt = fmtNum(qv) + sep + unit;
    else txt = qv !== '' ? fmtNum(qv) : unit;
    if (conv) {
      el.textContent = 'Auto-converts to: ' + fmtNum(conv.quantity) + ' cup (from ' + txt + ')';
    } else {
      el.textContent = 'Shows as: ' + txt;
    }
    el.hidden = false;
  }

  function knownUnits() { var l = DEFAULT_UNITS.slice(); currentUnits().forEach(function (u) { if (l.indexOf(u) < 0) l.push(u); }); return l; }
  function knownSizeUnits() { var l = DEFAULT_SIZE_UNITS.slice(); currentSizeUnits().forEach(function (u) { if (l.indexOf(u) < 0) l.push(u); }); return l; }

  // Parse a saved unit string into the dropdowns. Returns null if it doesn't fit the pattern.
  function parseUnit(unit) {
    var u = String(unit || '').trim().replace(/\s+/g, ' ');
    if (u === '') return { unit: '', sizeAmt: '', sizeUnit: '' };
    var lower = u.toLowerCase();
    var known = knownUnits();
    for (var i = 0; i < known.length; i++) if (known[i].toLowerCase() === lower) return { unit: known[i], sizeAmt: '', sizeUnit: '' };
    if (UNIT_ALIASES[lower]) return { unit: UNIT_ALIASES[lower], sizeAmt: '', sizeUnit: '' };
    // "10.5 oz can", "16 fl oz bottle", "1-cup stick", "2-quart container", "15.25oz can"
    var m = /^(\d+(?:\.\d+)?|\.\d+)\s*-?\s*([a-zA-Z.]+(?:\s+oz\.?)?)\.?\s*-?\s*([a-zA-Z]+)?$/.exec(u);
    if (!m) return null;
    var amt = m[1];
    var suRaw = m[2].toLowerCase().replace(/\.$/, '');
    var contRaw = (m[3] || '').toLowerCase();
    var su = SIZE_ALIASES[suRaw];
    if (!su) { var ks = knownSizeUnits(); for (var k = 0; k < ks.length; k++) if (ks[k].toLowerCase() === suRaw) { su = ks[k]; break; } }
    if (!su && /^[a-zA-Z.]+$/.test(suRaw) && contRaw) su = m[2];
    if (!su) return null;
    if (su === 'quart_size') su = 'qt';
    var cont = '';
    if (contRaw) {
      cont = UNIT_ALIASES[contRaw] || contRaw;
      var ku = knownUnits();
      var hit = null;
      for (var j = 0; j < ku.length; j++) if (ku[j].toLowerCase() === cont.toLowerCase()) hit = ku[j];
      if (!hit) return null;
      cont = hit;
    }
    return { unit: cont, sizeAmt: fmtNum(amt), sizeUnit: su };
  }

  function setUnitField(unit) {
    var raw = String(unit || '').trim();
    var sel = $('fUnitSel'), c = $('fUnitCustom');
    var parsed = parseUnit(raw);
    c.value = ''; c.hidden = true;
    $('fSizeAmt').value = '';
    $('fSizeUnitSel').value = '';
    $('fSizeUnitCustom').value = ''; $('fSizeUnitCustom').hidden = true;
    if (!parsed) {
      sel.value = '__custom__'; c.value = raw; c.hidden = false;
    } else {
      sel.value = parsed.unit;
      $('fSizeAmt').value = parsed.sizeAmt;
      if (parsed.sizeUnit) {
        if (SIZE_UNITS.indexOf(parsed.sizeUnit) >= 0) $('fSizeUnitSel').value = parsed.sizeUnit;
        else { $('fSizeUnitSel').value = '__custom__'; $('fSizeUnitCustom').value = parsed.sizeUnit; $('fSizeUnitCustom').hidden = false; }
      }
    }
    if (sel.value !== '__custom__') ensureOption(sel, sel.value);
    if ($('fSizeUnitSel').value !== '__custom__') ensureOption($('fSizeUnitSel'), $('fSizeUnitSel').value);
    updateSizeRow();
  }


  /* ---------- settings: editable unit lists (shared via Data\pantry.json) ---------- */
  var DEFAULT_UNITS = UNIT_PRESETS.slice();
  var DEFAULT_SIZE_UNITS = SIZE_UNITS.slice();
  function cleanList(arr, fallback) {
    if (!Array.isArray(arr)) return fallback.slice();
    var out = [];
    arr.forEach(function (x) {
      var t = String(x == null ? '' : x).trim();
      if (t && t !== '__custom__' && !out.some(function (e) { return e.toLowerCase() === t.toLowerCase(); })) out.push(t);
    });
    return out;
  }
  function currentUnits() { return state.settings && Array.isArray(state.settings.units) ? cleanList(state.settings.units, DEFAULT_UNITS) : DEFAULT_UNITS.slice(); }
  function currentSizeUnits() { return state.settings && Array.isArray(state.settings.sizeUnits) ? cleanList(state.settings.sizeUnits, DEFAULT_SIZE_UNITS) : DEFAULT_SIZE_UNITS.slice(); }

  function fillSelect(sel, list, firstLabel) {
    var keep = sel.value;
    sel.innerHTML = '<option value="">' + esc(firstLabel) + '</option>' + list.map(function (u) { return '<option value="' + esc(u) + '">' + esc(u) + '</option>'; }).join('') + '<option value="__custom__">Custom...</option>';
    if (keep) { ensureOption(sel, keep); sel.value = keep; }
  }
  function ensureOption(sel, v) {
    if (!v || v === '__custom__') return;
    for (var i = 0; i < sel.options.length; i++) if (sel.options[i].value === v) return;
    var o = document.createElement('option'); o.value = v; o.textContent = v;
    sel.insertBefore(o, sel.options[sel.options.length - 1]);
  }
  function rebuildUnitSelects() {
    fillSelect($('fUnitSel'), currentUnits(), '(no unit)');
    fillSelect($('fSizeUnitSel'), currentSizeUnits(), '(none)');
  }

  var settingsDraft = null;
  function renderSettings() {
    [['units', 'setUnitsList', currentUnits], ['sizeUnits', 'setSizeList', currentSizeUnits], ['members', 'setMembersList', members]].forEach(function (g) {
      var list = settingsDraft ? settingsDraft[g[0]] : g[2]();
      $(g[1]).innerHTML = list.length ? list.map(function (u, i) {
        return '<span class="chip">' + esc(u) + '<button type="button" data-kind="' + g[0] + '" data-i="' + i + '" aria-label="Remove ' + esc(u) + '">&times;</button></span>';
      }).join('') : '<span class="muted">' + (g[0] === 'members' ? 'No household members yet - add one below' : 'None - only Custom... will show') + '</span>';
    });
    renderCheerSettings();
    renderDeviceUser();
    var off = !online;
    $('settingsSheet').querySelectorAll('button, input, select').forEach(function (b) { if (b.id !== 'settingsClose' && b.id !== 'settingsX') b.disabled = off && !b.classList.contains('userpill') && b.id !== 'deviceResetBtn'; });
    $('settingsOffline').hidden = !off;
  }
  function openSettings() { settingsDraft = null; renderSettings(); $('settingsSheet').hidden = false; }
  function closeSettings() { $('settingsSheet').hidden = true; settingsDraft = null; }
  function saveSettings(body, msg) {
    if (!online) { toast('Offline - connect to the PC to change settings'); return; }
    api('PUT', '/api/settings', body).then(function () {
      toast(msg || 'Settings saved');
      return load();
    }).then(function () { settingsDraft = null; renderSettings(); rebuildUnitSelects(); })
      .catch(function (e) { if (e.status === 404) toast('Update the PC server to use settings'); else if (e.status) toast('Could not save: ' + e.message); else { setOnline(false); renderSettings(); } });
  }
  function addSettingValue(kind, inputId) {
    var v = $(inputId).value.trim();
    if (!v) return;
    var units = currentUnits(), sizes = currentSizeUnits();
    var mem = members();
    var list = kind === 'units' ? units : kind === 'sizeUnits' ? sizes : mem;
    if (kind === 'members' && v.toLowerCase() === 'anyone') { toast('"Anyone" is always available'); $(inputId).value = ''; return; }
    if (list.some(function (e) { return e.toLowerCase() === v.toLowerCase(); })) { toast('"' + v + '" is already in the list'); $(inputId).value = ''; return; }
    list.push(v);
    $(inputId).value = '';
    saveSettings({ units: units, sizeUnits: sizes, members: mem }, 'Added "' + v + '"');
  }
  $('settingsBtn').addEventListener('click', function () { openSettings(); });
  $('userBadge').addEventListener('click', function () { openSettings(); setTimeout(function () { var t = $('deviceUserTitle'); if (t && t.scrollIntoView) t.scrollIntoView({ block: 'start' }); }, 30); });
  $('deviceUserPills').addEventListener('click', function (e) {
    var b = e.target.closest('.userpill'); if (!b) return;
    var name = b.getAttribute('data-user') || '';
    if (!name || currentUser()) return; // locked profiles only change via Reset device profile
    setCurrentUser(name);
    toast('This phone is locked to ' + name);
  });
  $('deviceResetBtn').addEventListener('click', function () {
    var me = currentUser(); if (!me) return;
    askConfirm({
      title: 'Reset device user?',
      text: 'This clears ' + me + ' from this phone so you can choose a different user.',
      okLabel: 'Reset',
      onConfirm: function () { setCurrentUser(''); toast('Device user reset'); }
    });
  });
  $('settingsClose').addEventListener('click', closeSettings);
  $('settingsX').addEventListener('click', closeSettings);
  $('settingsSheet').addEventListener('click', function (e) {
    if (e.target === $('settingsSheet')) { closeSettings(); return; }
    var b = e.target.closest('button[data-kind]'); if (!b) return;
    var units = currentUnits(), sizes = currentSizeUnits();
    var kind = b.getAttribute('data-kind');
    var mem = members();
    var list = kind === 'units' ? units : kind === 'sizeUnits' ? sizes : mem;
    var i = Number(b.getAttribute('data-i'));
    var removed = list[i];
    list.splice(i, 1);
    saveSettings({ units: units, sizeUnits: sizes, members: mem }, 'Removed "' + removed + '"');
  });
  $('setUnitAdd').addEventListener('click', function () { addSettingValue('units', 'setUnitNew'); });
  $('setSizeAdd').addEventListener('click', function () { addSettingValue('sizeUnits', 'setSizeNew'); });
  $('setMemberAdd').addEventListener('click', function () { addSettingValue('members', 'setMemberNew'); });
  $('setMemberNew').addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); addSettingValue('members', 'setMemberNew'); } });
  $('setUnitNew').addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); addSettingValue('units', 'setUnitNew'); } });
  $('setSizeNew').addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); addSettingValue('sizeUnits', 'setSizeNew'); } });
  $('settingsReset').addEventListener('click', function () {
    if (!confirm('Reset the unit lists back to the defaults?')) return;
    saveSettings({ reset: true }, 'Unit lists reset to defaults');
  });

  /* ---------- read-only detail view ---------- */
  var detailId = null;
  function fmtDateTime(iso) {
    if (!iso) return '';
    var d = new Date(iso); if (isNaN(d)) return String(iso);
    return d.toLocaleString([], { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
  }
  function fmtDate(ymd) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ymd || ''));
    if (!m) return '';
    return new Date(+m[1], +m[2] - 1, +m[3]).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
  }
  function openDetail(id) {
    var it = findItem(id); if (!it) return;
    detailId = id;
    var st = it.status || 'in_stock';
    var q = it.quantity == null ? '' : String(Math.round(Number(it.quantity) * 1000) / 1000);
    var dunit = it.unit ? String(it.unit).trim() : '';
    var qty = (q || dunit) ? ((q ? esc(q) : '') + (dunit ? (q ? (unitHasSize(dunit) ? ' \u00d7 ' : ' ') : '') + esc(dunit) : '')) : '<span class="muted">Not set</span>';
    var pp = parseUnit(dunit);
    if (pp && pp.sizeAmt && pp.unit) qty += ' <span class="muted">(' + esc(pp.sizeAmt + (pp.sizeUnit ? ' ' + pp.sizeUnit : '') + ' per ' + pp.unit) + ')</span>';
    $('dName').textContent = it.name;
    var rows = '<dt>Quantity</dt><dd>' + qty + '</dd>' +
      '<dt>Location</dt><dd><span class="badge">' + esc(it.location || 'Other') + '</span></dd>' +
      '<dt>Status</dt><dd><span class="stpill ' + esc(st) + '">' + STATUS_LABEL[st] + '</span></dd>';
    if (daysUntil(it.expiresAt) != null) {
      var d = daysUntil(it.expiresAt);
      var note = d < 0 ? 'Expired' : d === 0 ? 'Expires today' : d <= 7 ? 'In ' + d + ' day' + (d === 1 ? '' : 's') : '';
      rows += '<dt>Expires</dt><dd>' + esc(fmtDate(it.expiresAt)) + (note ? ' <span class="expbadge' + (d < 0 ? ' expired' : d <= 7 ? ' soon' : '') + '">' + note + '</span>' : '') + '</dd>';
    }
    rows += '<dt>Notes</dt><dd class="dnotes">' + (it.notes ? esc(it.notes) : '<span class="muted">None</span>') + '</dd>';
    if (it.updatedAt) rows += '<dt>Last updated</dt><dd>' + esc(fmtDateTime(it.updatedAt)) + '</dd>';
    $('dGrid').innerHTML = rows;
    $('detailEdit').disabled = !online;
    var onList = isOnShoppingList(it);
    $('detailShop').textContent = onList ? '\u2713 On Shopping List' : '+ Shopping List';
    $('detailShop').disabled = !online || onList;
    $('detailRemove').disabled = !online;
    $('detail').hidden = false;
  }
  function closeDetail() { $('detail').hidden = true; detailId = null; }
  $('detailX').addEventListener('click', closeDetail);
  $('detailClose').addEventListener('click', closeDetail);
  $('detail').addEventListener('click', function (e) { if (e.target === $('detail')) closeDetail(); });
  $('detailShop').addEventListener('click', function () {
    var it = findItem(detailId); if (!it) return;
    addToShopping({ name: it.name, pantryItemId: it.id }).then(function () {
      if (findItem(detailId) && !$('detail').hidden) { $('detailShop').textContent = '\u2713 On Shopping List'; $('detailShop').disabled = true; }
    });
  });
  $('detailEdit').addEventListener('click', function () {
    var it = findItem(detailId); if (!it) { closeDetail(); return; }
    closeDetail();
    openSheet(it);
  });

  /* ---------- add / edit sheet ---------- */
  function setSeg(id, v) { var el = $(id); el.setAttribute('data-value', v); el.querySelectorAll('button').forEach(function (b) { b.classList.toggle('on', b.getAttribute('data-v') === v); }); }
  ['fLoc', 'fStatus'].forEach(function (id) {
    $(id).addEventListener('click', function (e) { var b = e.target.closest('button'); if (b) setSeg(id, b.getAttribute('data-v')); });
  });

  function openSheet(it, prefillName) {
    editingId = it ? it.id : null;
    $('sheetTitle').textContent = it ? 'Edit Item' : 'Add Item';
    $('fName').value = it ? it.name : (prefillName || '');
    $('fQty').value = it && it.quantity != null ? it.quantity : '';
    rebuildUnitSelects();
    setUnitField(it ? (it.unit || '') : '');
    unitOrig = { raw: it ? String(it.unit || '').trim() : '', built: buildUnitField() };
    $('fNotes').value = it ? (it.notes || '') : '';
    $('fExp').value = it && daysUntil(it.expiresAt) != null ? it.expiresAt : '';
    var defLoc = filter.loc !== 'all' ? filter.loc : 'Pantry';
    setSeg('fLoc', it ? (it.location || 'Other') : defLoc);
    setSeg('fStatus', it ? (it.status || 'in_stock') : (filter.status === 'out' ? 'out' : 'in_stock'));
    $('deleteBtn').hidden = !it;
    $('sheet').hidden = false;
    setTimeout(function () { if (!it) $('fName').focus(); }, 50);
  }
  function closeSheet() { $('sheet').hidden = true; editingId = null; }
  $('addBtn').addEventListener('click', function () { openSheet(null); });
  $('cancelBtn').addEventListener('click', closeSheet);
  $('sheet').addEventListener('click', function (e) { if (e.target === $('sheet')) closeSheet(); });

  $('itemForm').addEventListener('submit', function (e) {
    e.preventDefault();
    if (!online) { toast('Offline - connect to the PC to make changes'); return; }
    var name = $('fName').value.trim();
    if (!name) { $('fName').focus(); return; }
    var qv = $('fQty').value.trim();
    var rawQty = qv === '' ? null : Number(qv);
    var rawUnit = getUnitField();
    var conv = convertStapleToCups(name, rawQty, rawUnit);
    var body = {
      name: name,
      quantity: conv ? conv.quantity : rawQty,
      unit: conv ? conv.unit : rawUnit,
      location: $('fLoc').getAttribute('data-value'),
      status: $('fStatus').getAttribute('data-value'),
      notes: $('fNotes').value.trim(),
      expiresAt: $('fExp').value || ''
    };
    var dup = !editingId && state.items.filter(function (x) { return norm(x.name) === norm(name); })[0];
    var p = editingId ? api('PUT', '/api/items/' + encodeURIComponent(editingId), body) : api('POST', '/api/items', body);
    p.then(function () {
      closeSheet();
      if (!editingId && filter.q) { searchEl.value = ''; filter.q = ''; $('clearSearch').hidden = true; }
      toast(dup ? 'Saved (note: "' + dup.name + '" was already on the list)' : 'Saved');
      return load();
    }).catch(function (err) { if (err.status) toast('Could not save: ' + err.message); else { setOnline(false); render(); } });
  });

  /* ---------- in-app confirmation pop-up ---------- */
  var confirmAction = null;
  function askConfirm(opts) {
    $('confirmTitle').textContent = opts.title;
    $('confirmText').textContent = opts.text || '';
    $('confirmOk').textContent = opts.okLabel || 'Remove';
    confirmAction = opts.onConfirm;
    $('confirmSheet').hidden = false;
    setTimeout(function () { $('confirmCancel').focus(); }, 30);
  }
  function closeConfirm() { $('confirmSheet').hidden = true; confirmAction = null; }
  $('confirmCancel').addEventListener('click', closeConfirm);
  $('confirmSheet').addEventListener('click', function (e) { if (e.target === $('confirmSheet')) closeConfirm(); });
  $('confirmOk').addEventListener('click', function () {
    var fn = confirmAction;
    closeConfirm();
    if (fn) fn();
  });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && !$('confirmSheet').hidden) closeConfirm(); });

  function confirmRemoveItem(id) {
    var it = findItem(id); if (!it) return;
    if (!online) { toast('Offline - connect to the PC to make changes'); return; }
    askConfirm({
      title: 'Remove "' + it.name + '"?',
      text: 'This will permanently remove it from your inventory.',
      okLabel: 'Remove',
      onConfirm: function () {
        api('DELETE', '/api/items/' + encodeURIComponent(id)).then(function () {
          closeSheet(); closeDetail(); toast('Removed "' + it.name + '"'); return load();
        }).catch(function (err) { if (err.status) toast('Could not remove: ' + err.message); else { setOnline(false); render(); } });
      }
    });
  }
  $('deleteBtn').addEventListener('click', function () { if (editingId) confirmRemoveItem(editingId); });
  $('detailRemove').addEventListener('click', function () { if (detailId) confirmRemoveItem(detailId); });

  /* ---------- copy list ---------- */
  function listText() {
    var lines = [];
    var groups = [
      { title: 'HAVE', f: function (it) { return it.status === 'in_stock'; } },
      { title: 'LOW', f: function (it) { return it.status === 'low'; } },
      { title: 'NEED / OUT', f: function (it) { return it.status === 'out'; } }
    ];
    groups.forEach(function (g) {
      var arr = state.items.filter(g.f).sort(function (a, b) { return norm(a.name).localeCompare(norm(b.name)); });
      if (!arr.length) return;
      if (lines.length) lines.push('');
      lines.push(g.title + ':');
      arr.forEach(function (it) {
        var q = it.quantity == null ? '' : ' - ' + (Math.round(Number(it.quantity) * 1000) / 1000) + (it.unit ? ' ' + it.unit : '');
        var ex = daysUntil(it.expiresAt) != null ? ' - exp ' + it.expiresAt : '';
        lines.push('- ' + it.name + q + ' (' + (it.location || 'Other') + ')' + ex);
      });
    });
    return 'Pantry & Freezer (' + new Date().toLocaleDateString() + ')\n' + lines.join('\n');
  }
  function copyText(t) {
    if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(t);
    return new Promise(function (resolve, reject) {
      var ta = document.createElement('textarea'); ta.value = t; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      try { document.execCommand('copy') ? resolve() : reject(); } catch (e) { reject(e); }
      document.body.removeChild(ta);
    });
  }
  $('copyBtn').addEventListener('click', function () {
    copyText(view === 'shopping' ? shoppingText() : listText()).then(function () { toast('List copied'); }, function () { prompt('Copy this list:', view === 'shopping' ? shoppingText() : listText()); });
  });

  /* ---------- refresh triggers ---------- */
  document.addEventListener('visibilitychange', function () { if (!document.hidden) load(); });
  window.addEventListener('focus', function () { load(); });
  window.addEventListener('online', function () { load(); });
  window.addEventListener('pageshow', function () { if (Date.now() - lastLoaded > 3000) load(); });
  setInterval(function () { if (!document.hidden && $('sheet').hidden) load(); }, POLL_MS);

  /* pull down to refresh (simple) */
  var touchY = null;
  window.addEventListener('touchstart', function (e) { touchY = window.scrollY <= 0 ? e.touches[0].clientY : null; }, { passive: true });
  window.addEventListener('touchend', function (e) { if (touchY != null && e.changedTouches[0].clientY - touchY > 90 && window.scrollY <= 0) load(true); touchY = null; }, { passive: true });

  /* ---------- chore wheel (v7) ---------- */
  var WHEEL_COLORS = ['#e8553e', '#2f8fdb', '#f2b632', '#3aa655', '#9b59b6', '#ef7d2a', '#1fa9a0', '#d6457f', '#5c6bc0', '#8bc34a'];
  var wheel = { mode: 'single', scope: 'unassigned', selected: {}, choreId: '', rot: 0, spinning: false, raf: 0,
                result: null, assigned: false, plan: null, applied: false, names: [] };
  function wheelMembers() { return members(); }
  function wheelSelected() { return wheelMembers().filter(function (m) { return wheel.selected[m] !== false; }); }
  function isOpenChore(c) { return !isCompletedOnce(c); }
  function openChoresList() {
    return chores().filter(isOpenChore).sort(function (a, b) {
      var da = isDoneRecurring(a) ? 1 : 0, db = isDoneRecurring(b) ? 1 : 0;
      if (da !== db) return da - db;
      var ka = choreSortKey(a), kb = choreSortKey(b);
      if (ka[0] !== kb[0]) return ka[0] - kb[0];
      if (ka[1] !== kb[1]) return ka[1] < kb[1] ? -1 : 1;
      return norm(a.name).localeCompare(norm(b.name));
    });
  }
  function randInt(n) {
    if (window.crypto && window.crypto.getRandomValues) { var a = new Uint32Array(1); window.crypto.getRandomValues(a); return a[0] % n; }
    return Math.floor(Math.random() * n);
  }
  function shuffled(arr) {
    var a = arr.slice();
    for (var i = a.length - 1; i > 0; i--) { var j = randInt(i + 1); var t = a[i]; a[i] = a[j]; a[j] = t; }
    return a;
  }
  function mod2pi(x) { var t = Math.PI * 2; return ((x % t) + t) % t; }

  function drawWheel() {
    var cv = $('wheelCanvas'); if (!cv) return;
    var names = wheel.names;
    var dpr = Math.max(1, window.devicePixelRatio || 1);
    var cssSize = cv.clientWidth || 280;
    var px = Math.round(cssSize * dpr);
    if (cv.width !== px || cv.height !== px) { cv.width = px; cv.height = px; }
    var ctx = cv.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssSize, cssSize);
    var cx = cssSize / 2, cy = cssSize / 2, R = cssSize / 2 - 6;
    // outer rim
    ctx.beginPath(); ctx.arc(cx, cy, R + 4, 0, Math.PI * 2); ctx.fillStyle = '#1f2421'; ctx.fill();
    ctx.beginPath(); ctx.arc(cx, cy, R + 2, 0, Math.PI * 2); ctx.fillStyle = '#f7d774'; ctx.fill();
    var n = names.length;
    if (!n) {
      ctx.beginPath(); ctx.arc(cx, cy, R, 0, Math.PI * 2); ctx.fillStyle = '#ddd8cc'; ctx.fill();
    } else {
      var seg = Math.PI * 2 / n;
      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate(wheel.rot);
      for (var i = 0; i < n; i++) {
        // wedge i spans [i*seg, (i+1)*seg) clockwise from the top (angle -PI/2 in canvas coords)
        var a0 = -Math.PI / 2 + i * seg, a1 = a0 + seg;
        ctx.beginPath(); ctx.moveTo(0, 0);
        ctx.arc(0, 0, R, a0, a1);
        ctx.closePath();
        ctx.fillStyle = n === 2 ? ['#e8553e', '#2f8fdb'][i] : WHEEL_COLORS[i % WHEEL_COLORS.length];
        ctx.fill();
        ctx.lineWidth = 2; ctx.strokeStyle = 'rgba(255,255,255,.85)'; ctx.stroke();
      }
      // rim dots
      for (var d = 0; d < Math.max(8, n * 2); d++) {
        var ad = -Math.PI / 2 + d * (Math.PI * 2 / Math.max(8, n * 2));
        ctx.beginPath(); ctx.arc(Math.cos(ad) * (R + 3), Math.sin(ad) * (R + 3), 2.2, 0, Math.PI * 2); ctx.fillStyle = '#fff'; ctx.fill();
      }
      var fs = n <= 2 ? 22 : n <= 4 ? 19 : n <= 6 ? 16 : 13;
      ctx.font = '800 ' + fs + 'px -apple-system, "Segoe UI", Roboto, Arial, sans-serif';
      ctx.textBaseline = 'middle';
      ctx.textAlign = 'center';
      for (var k = 0; k < n; k++) {
        var mid = k * seg + seg / 2; // clockwise from top
        // horizontal label at the wedge middle (always upright and readable)
        var a = mid - Math.PI / 2 + wheel.rot; // screen angle of the wedge middle
        var label = names[k];
        ctx.save();
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.font = '800 ' + fs + 'px -apple-system, "Segoe UI", Roboto, Arial, sans-serif';
        ctx.textBaseline = 'middle'; ctx.textAlign = 'center';
        ctx.translate(cx + Math.cos(a) * R * 0.6, cy + Math.sin(a) * R * 0.6);
        ctx.fillStyle = '#fff';
        ctx.shadowColor = 'rgba(0,0,0,.35)'; ctx.shadowBlur = 3;
        var maxW = n <= 2 ? R * 0.8 : R * 0.62;
        var txt = label;
        while (txt.length > 2 && ctx.measureText(txt).width > maxW) txt = txt.slice(0, -1);
        if (txt !== label) txt = txt.slice(0, -1) + '\u2026';
        ctx.fillText(txt, 0, 0);
        ctx.restore();
        ctx.restore();
      }
      ctx.restore();
    }
    // hub
    ctx.beginPath(); ctx.arc(cx, cy, R * 0.17, 0, Math.PI * 2); ctx.fillStyle = '#1f2421'; ctx.fill();
    ctx.beginPath(); ctx.arc(cx, cy, R * 0.13, 0, Math.PI * 2); ctx.fillStyle = '#f7d774'; ctx.fill();
    ctx.beginPath(); ctx.arc(cx, cy, R * 0.05, 0, Math.PI * 2); ctx.fillStyle = '#1f2421'; ctx.fill();
  }
  // Which wedge is under the top pointer for the current rotation.
  function wedgeUnderPointer() {
    var n = wheel.names.length; if (!n) return -1;
    var seg = Math.PI * 2 / n;
    return Math.floor(mod2pi(-wheel.rot) / seg + 1e-9) % n;
  }
  function spinWheelTo(duration, done) {
    var n = wheel.names.length;
    var winner = randInt(n);
    var seg = Math.PI * 2 / n;
    // land somewhere inside the winning wedge, away from the edges
    var off = (0.2 + Math.random() * 0.6) * seg;
    var targetMod = mod2pi(-(winner * seg + off));
    var start = wheel.rot;
    var turns = duration >= 2500 ? 5 + randInt(2) : 3;
    var delta = mod2pi(targetMod - mod2pi(start)) + turns * Math.PI * 2;
    var reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduce) duration = Math.min(duration, 600);
    var t0 = null;
    wheel.spinning = true;
    function frame(ts) {
      if (t0 == null) t0 = ts;
      var t = Math.min(1, (ts - t0) / duration);
      var e = 1 - Math.pow(1 - t, 4);
      wheel.rot = start + delta * e;
      drawWheel();
      if (t < 1) { wheel.raf = requestAnimationFrame(frame); return; }
      wheel.rot = start + delta;
      drawWheel();
      wheel.spinning = false;
      var landed = wedgeUnderPointer();
      done(wheel.names[landed], landed, winner);
    }
    wheel.raf = requestAnimationFrame(frame);
  }
  function stopWheelAnim() { if (wheel.raf) cancelAnimationFrame(wheel.raf); wheel.raf = 0; wheel.spinning = false; }

  function fillWheelChoreSelect() {
    var sel = $('wheelChore');
    var open = openChoresList();
    var html = open.map(function (c) {
      return '<option value="' + esc(c.id) + '">' + esc(c.name) + ' (' + esc(whoLabel(c)) + ')</option>';
    }).join('') + '<option value="__none__">Just spin (no chore)</option>';
    sel.innerHTML = html;
    var pick = '';
    if (wheel.choreId === '__none__') pick = '__none__';
    else if (wheel.choreId && open.some(function (c) { return c.id === wheel.choreId; })) pick = wheel.choreId;
    else {
      var un = open.filter(function (c) { return !c.assignedTo; })[0];
      pick = un ? un.id : open.length ? open[0].id : '__none__';
    }
    sel.value = pick; wheel.choreId = pick;
  }
  function renderWheelMembers() {
    var ms = wheelMembers();
    $('wheelMembers').innerHTML = ms.map(function (m) {
      var on = wheel.selected[m] !== false;
      return '<button type="button" class="wchip' + (on ? ' on' : '') + '" data-m="' + esc(m) + '" aria-pressed="' + on + '"' + (wheel.spinning ? ' disabled' : '') + '>' + (on ? '&#10003; ' : '') + esc(m) + '</button>';
    }).join('');
  }
  function shuffleScopeChores() {
    var open = openChoresList();
    return wheel.scope === 'unassigned' ? open.filter(function (c) { return !c.assignedTo; }) : open;
  }
  function renderWheelButtons() {
    var sel = wheelSelected();
    var few = sel.length < 2;
    var note = $('wheelNote');
    if (wheelMembers().length < 2) { note.hidden = false; note.textContent = 'Add at least one more person in Settings to use the wheel.'; }
    else if (few) { note.hidden = false; note.textContent = 'Pick at least 2 people to spin.'; }
    else note.hidden = true;
    var dis = few || wheel.spinning;
    var b = '';
    if (wheel.mode === 'single') {
      var c = wheel.choreId && wheel.choreId !== '__none__' ? findChore(wheel.choreId) : null;
      if (wheel.spinning) b = '<button type="button" class="btn primary" disabled>Spinning...</button>';
      else if (!wheel.result) b = '<button type="button" class="btn primary" id="wheelSpinBtn"' + (dis ? ' disabled' : '') + '>Spin!</button>';
      else {
        if (c && !wheel.assigned) b += '<button type="button" class="btn primary" id="wheelAssignBtn"' + (online ? '' : ' disabled') + '>Assign to ' + esc(wheel.result) + '</button>';
        b += '<button type="button" class="btn secondary" id="wheelAgainBtn"' + (dis ? ' disabled' : '') + '>Spin Again</button>';
        b += '<button type="button" class="btn secondary" id="wheelCloseBtn">Close</button>';
      }
    } else {
      var list = shuffleScopeChores();
      if (wheel.spinning) b = '<button type="button" class="btn primary" disabled>Shuffling...</button>';
      else if (!wheel.plan) b = '<button type="button" class="btn primary" id="wheelShuffleBtn"' + (dis || !list.length ? ' disabled' : '') + '>Spin &amp; Shuffle</button>';
      else if (!wheel.applied) {
        b += '<button type="button" class="btn primary" id="wheelApplyBtn"' + (online ? '' : ' disabled') + '>Apply All</button>';
        b += '<button type="button" class="btn secondary" id="wheelRerollBtn"' + (dis ? ' disabled' : '') + '>Re-roll</button>';
      } else {
        b += '<button type="button" class="btn secondary" id="wheelRerollBtn"' + (dis ? ' disabled' : '') + '>Shuffle Again</button>';
        b += '<button type="button" class="btn primary" id="wheelCloseBtn">Done</button>';
      }
    }
    $('wheelBtns').innerHTML = b;
  }
  function renderWheelScope() {
    $('wheelScope').querySelectorAll('button').forEach(function (x) { x.classList.toggle('on', x.getAttribute('data-v') === wheel.scope); });
    var n = shuffleScopeChores().length;
    $('wheelScopeCount').textContent = n ? n + ' open chore' + (n === 1 ? '' : 's') + ' to deal out' :
      (wheel.scope === 'unassigned' ? 'No unassigned open chores. Try "All open chores".' : 'No open chores yet.');
  }
  function renderShufflePlan() {
    var box = $('wheelShuffleResult');
    if (!wheel.plan) { box.hidden = true; box.innerHTML = ''; return; }
    var counts = {};
    wheel.plan.forEach(function (p) { counts[p.who] = (counts[p.who] || 0) + 1; });
    var summary = Object.keys(counts).map(function (k) { return esc(k) + ' ' + counts[k]; }).join(' &middot; ');
    box.innerHTML = '<div class="wsh">' + (wheel.applied ? 'Assigned: ' : 'Proposed: ') + summary + '</div>' +
      wheel.plan.map(function (p) {
        return '<div class="wrow" data-id="' + esc(p.id) + '"><span class="wr-name">' + esc(p.name) + '</span><span class="wr-arrow">&rarr;</span><span class="member' + memberClass({ assignedTo: p.who }) + '">&#128100; ' + esc(p.who) + '</span></div>';
      }).join('');
    box.hidden = false;
  }
  function resetWheelOutcome() {
    wheel.result = null; wheel.assigned = false; wheel.plan = null; wheel.applied = false;
    $('wheelResult').hidden = true; $('wheelResult').innerHTML = '';
    renderShufflePlan();
  }
  function setWheelMode(m) {
    if (wheel.spinning) return;
    wheel.mode = m === 'shuffle' ? 'shuffle' : 'single';
    $('wheelMode').querySelectorAll('button').forEach(function (x) {
      var on = x.getAttribute('data-v') === wheel.mode; x.classList.toggle('on', on); x.setAttribute('aria-selected', on);
    });
    $('wheelSingleOpts').hidden = wheel.mode !== 'single';
    $('wheelShuffleOpts').hidden = wheel.mode !== 'shuffle';
    resetWheelOutcome();
    renderWheelScope(); renderWheelButtons();
  }
  function openWheel() {
    stopWheelAnim();
    wheel.selected = {}; wheel.choreId = ''; wheel.scope = 'unassigned';
    wheel.names = wheelMembers().slice();
    fillWheelChoreSelect();
    resetWheelOutcome();
    setWheelMode('single');
    renderWheelMembers(); renderWheelScope(); renderWheelButtons();
    $('wheelSheet').hidden = false;
    requestAnimationFrame(drawWheel);
  }
  function closeWheel() { stopWheelAnim(); $('wheelSheet').hidden = true; }
  $('spinWheelBtn').addEventListener('click', openWheel);
  $('wheelX').addEventListener('click', closeWheel);
  $('wheelSheet').addEventListener('click', function (e) {
    if (e.target === $('wheelSheet')) { closeWheel(); return; }
    var cb = e.target.closest('#wheelCloseBtn'); if (cb) { closeWheel(); return; }
  });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && !$('wheelSheet').hidden) closeWheel(); });
  $('wheelMode').addEventListener('click', function (e) { var b = e.target.closest('button'); if (b) setWheelMode(b.getAttribute('data-v')); });
  $('wheelScope').addEventListener('click', function (e) {
    var b = e.target.closest('button'); if (!b || wheel.spinning) return;
    wheel.scope = b.getAttribute('data-v'); resetWheelOutcome(); renderWheelScope(); renderWheelButtons();
  });
  $('wheelChore').addEventListener('change', function () {
    wheel.choreId = $('wheelChore').value;
    if (wheel.result) { wheel.assigned = false; showSingleResult(); }
    renderWheelButtons();
  });
  $('wheelMembers').addEventListener('click', function (e) {
    var b = e.target.closest('.wchip'); if (!b || wheel.spinning) return;
    var m = b.getAttribute('data-m');
    wheel.selected[m] = wheel.selected[m] === false;
    wheel.names = wheelSelected();
    resetWheelOutcome();
    renderWheelMembers(); drawWheel(); renderWheelButtons();
  });
  function showSingleResult() {
    var el = $('wheelResult');
    var c = wheel.choreId && wheel.choreId !== '__none__' ? findChore(wheel.choreId) : null;
    if (!wheel.result) { el.hidden = true; return; }
    el.innerHTML = c ? esc(wheel.result) + ' gets ' + esc(c.name) + '!' : 'Landed on ' + esc(wheel.result) + '!';
    if (wheel.assigned && c) el.innerHTML += '<small>Assigned to ' + esc(wheel.result) + '</small>';
    el.hidden = false;
  }
  function doSingleSpin() {
    if (wheel.spinning || wheelSelected().length < 2) return;
    wheel.names = wheelSelected();
    resetWheelOutcome();
    wheel.spinning = true; renderWheelButtons(); renderWheelMembers();
    spinWheelTo(3000, function (name) {
      wheel.result = name;
      showSingleResult(); renderWheelButtons();
    });
  }
  function makeShufflePlan() {
    var list = shuffleScopeChores();
    var ms = shuffled(wheelSelected());
    var cs = shuffled(list);
    // round-robin over a randomly ordered member list and chore list: counts differ by at most 1,
    // and the remainder lands on randomly chosen people
    return cs.map(function (c, i) { return { id: c.id, name: c.name, who: ms[i % ms.length] }; });
  }
  function doShuffle() {
    if (wheel.spinning || wheelSelected().length < 2 || !shuffleScopeChores().length) return;
    wheel.names = wheelSelected();
    resetWheelOutcome();
    wheel.spinning = true; renderWheelButtons(); renderWheelMembers();
    spinWheelTo(1800, function () {
      wheel.plan = makeShufflePlan();
      renderShufflePlan(); renderWheelButtons();
      var box = $('wheelShuffleResult'); if (box.scrollIntoView) box.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    });
  }
  $('wheelBtns').addEventListener('click', function (e) {
    var b = e.target.closest('button'); if (!b || b.disabled) return;
    if (b.id === 'wheelSpinBtn' || b.id === 'wheelAgainBtn') doSingleSpin();
    else if (b.id === 'wheelShuffleBtn' || b.id === 'wheelRerollBtn') doShuffle();
    else if (b.id === 'wheelAssignBtn') {
      var c = findChore(wheel.choreId); if (!c || !wheel.result) return;
      if (!online) { toast('Offline - connect to the PC to change chores'); return; }
      b.disabled = true;
      var who = wheel.result;
      api('PUT', '/api/chores/' + encodeURIComponent(c.id), { assignedTo: who }).then(function () {
        wheel.assigned = true; toast('Assigned "' + c.name + '" to ' + who); return load();
      }).then(function () {
        fillWheelChoreSelect(); $('wheelChore').value = c.id; wheel.choreId = c.id;
        showSingleResult(); renderWheelButtons();
      }).catch(function (err) { choreFail(err); renderWheelButtons(); });
    } else if (b.id === 'wheelApplyBtn') {
      if (!wheel.plan) return;
      if (!online) { toast('Offline - connect to the PC to change chores'); return; }
      b.disabled = true;
      var plan = wheel.plan.slice();
      var chain = Promise.resolve();
      plan.forEach(function (p) {
        chain = chain.then(function () { return api('PUT', '/api/chores/' + encodeURIComponent(p.id), { assignedTo: p.who }); });
      });
      chain.then(function () {
        wheel.applied = true; toast('Assigned ' + plan.length + ' chore' + (plan.length === 1 ? '' : 's')); return load();
      }).then(function () { renderWheelScope(); renderShufflePlan(); renderWheelButtons(); })
        .catch(function (err) { choreFail(err); load(); renderWheelButtons(); });
    }
  });
  window.addEventListener('resize', function () { if (!$('wheelSheet').hidden) drawWheel(); });

  /* ---------- v7: chore points, rewards, completion messages ---------- */
  function choreMinutes(c) {
    if (c && c.estimatedMinutes != null && c.estimatedMinutes !== '' && !isNaN(Number(c.estimatedMinutes)) && Number(c.estimatedMinutes) > 0) return Math.round(Number(c.estimatedMinutes));
    return Math.max(1, chorePoints(c) || 10);
  }
  function choreMinutesInput() { var n = Math.round(Number($('cMinutes').value)); if (!isFinite(n) || n < 1) return 15; return Math.min(1440, n); }
  function setChoreMinutes(m) { $('cMinutes').value = String(m); updateTimePreview(); }
  function updateTimePreview() {
    var raw = String($('cMinutes').value).trim();
    var n = Math.round(Number(raw));
    var ok = raw !== '' && isFinite(n) && n >= 1;
    var m = ok ? Math.min(1440, n) : 15;
    $('cTimePreview').innerHTML = '= ' + m + ' base pt' + (m === 1 ? '' : 's') + ' &middot; ' + m + ' base XP' + (ok ? '' : ' <span class="muted">(default)</span>');
    $('cTimeChips').querySelectorAll('button').forEach(function (b) { b.classList.toggle('on', ok && Number(b.getAttribute('data-min')) === m); });
  }
  $('cMinutes').addEventListener('input', updateTimePreview);
  $('cTimeChips').addEventListener('click', function (e) { var b = e.target.closest('button[data-min]'); if (b) setChoreMinutes(Number(b.getAttribute('data-min'))); });
  function chorePoints(c) { var n = Number(c && c.points); if (c == null || c.points == null || c.points === '' || isNaN(n)) return 10; return Math.max(0, Math.round(n)); }
  function memberPointsMap() { return state.memberPoints && typeof state.memberPoints === 'object' && !Array.isArray(state.memberPoints) ? state.memberPoints : {}; }
  function pointsOf(m) {
    var mp = memberPointsMap();
    for (var k in mp) if (Object.prototype.hasOwnProperty.call(mp, k) && k.toLowerCase() === String(m).toLowerCase()) return Math.max(0, Math.round(Number(mp[k]) || 0));
    return 0;
  }
  function pointsMembers() {
    var list = members().slice();
    var mp = memberPointsMap();
    Object.keys(mp).forEach(function (k) { if (!list.some(function (m) { return m.toLowerCase() === k.toLowerCase(); })) list.push(k); });
    return list;
  }
  function rewardsList() { return Array.isArray(state.rewards) ? state.rewards : []; }
  function rewardHistoryList() { return Array.isArray(state.rewardHistory) ? state.rewardHistory : []; }
  function ptsText(n) { return n + ' pt' + (n === 1 ? '' : 's'); }

  /* ---------- v9: per-chore repetition streaks ---------- */
  function isHighRep(c) { return c && (c.frequency === 'daily' || c.frequency === 'every2' || c.frequency === 'every3'); }
  function choreGrace(c) { return c.frequency === 'daily' ? 1 : c.frequency === 'every2' ? 2 : c.frequency === 'every3' ? 3 : 0; }
  function choreStreakBonus(n) { if (n <= 1) return 0; return Math.min(0.5, Math.round(0.1 * (n - 1) * 100) / 100); }
  function ymdDiff(a, b) {
    var ma = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(a || '')), mb = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(b || ''));
    if (!ma || !mb) return 99999;
    return Math.round((new Date(+mb[1], +mb[2] - 1, +mb[3]) - new Date(+ma[1], +ma[2] - 1, +ma[3])) / 86400000);
  }
  // Active streak on a chore: holder, count, and whether it can still be continued (today or within grace).
  function activeChoreStreak(c) {
    if (!isHighRep(c) || !c.choreStreak || !c.choreStreak.member || !(Number(c.choreStreak.count) >= 2)) return null;
    var dd = ymdDiff(c.choreStreak.lastDate, localToday());
    if (dd > choreGrace(c)) return null;
    return { member: c.choreStreak.member, count: Math.round(Number(c.choreStreak.count)) };
  }
  function choreStreakBadge(c) {
    var st = activeChoreStreak(c); if (!st) return '';
    var pct = Math.round(choreStreakBonus(st.count) * 100);
    return '<span class="cstreak" title="Chore streak bonus">&#128293; ' + esc(st.member) + ' ' + st.count + '&times; (+' + pct + '% XP)</span>';
  }

  /* ---------- v8: XP, levels, streaks ---------- */
  function levelFromXp(xp) { var L = 1; while (L < 1000) { var n = L + 1; if (xp >= 50 * (n - 1) * n) L = n; else break; } return L; }
  function levelStartXp(L) { return L <= 1 ? 0 : 50 * (L - 1) * L; }
  function levelTitle(L) { return ({ 1: 'Rookie', 2: 'Helper', 3: 'Steady Hand', 4: 'House Pro', 5: 'Chore Champ', 6: 'Home Hero', 7: 'House Legend', 8: 'Master' })[L] || 'Grandmaster'; }
  function xpOf(m) {
    var mx = state.memberXp && typeof state.memberXp === 'object' && !Array.isArray(state.memberXp) ? state.memberXp : {};
    for (var k in mx) if (Object.prototype.hasOwnProperty.call(mx, k) && k.toLowerCase() === String(m).toLowerCase()) return Math.max(0, Math.round(Number(mx[k]) || 0));
    return 0;
  }
  function streakOf(m) {
    // active streak: counts only if the last completion was today or yesterday
    var ms = state.memberStreaks && typeof state.memberStreaks === 'object' ? state.memberStreaks : {};
    var today = localToday();
    var d = new Date(); d.setDate(d.getDate() - 1);
    var yest = d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2);
    for (var k in ms) {
      if (Object.prototype.hasOwnProperty.call(ms, k) && k.toLowerCase() === String(m).toLowerCase() && ms[k]) {
        var last = String(ms[k].lastDate || '');
        if (last === today || last === yest || last > today) return Math.max(0, Math.round(Number(ms[k].count) || 0));
      }
    }
    return 0;
  }
  function streakMult(count) { if (count <= 1) return 1; return Math.min(1.5, Math.round((1 + 0.1 * (count - 1)) * 10) / 10); }
  function multText(m) { return (Math.round(m * 100) / 100).toFixed(1) + '\u00d7'; }
  function levelInfo(m) {
    var xp = xpOf(m), L = levelFromXp(xp), st = streakOf(m);
    return { xp: xp, level: L, title: levelTitle(L), next: levelStartXp(L + 1), start: levelStartXp(L), streak: st, mult: streakMult(Math.max(1, st)) };
  }
  function renderPointsBar() {
    var el = $('pointsVals'); if (!el) return;
    var me = currentUser();
    var pm = pointsMembers();
    if (me) pm = pm.filter(function (m) { return m === me; }).concat(pm.filter(function (m) { return m !== me; }));
    el.innerHTML = pm.map(function (m) {
      var li = levelInfo(m);
      var you = !!me && m === me;
      var span = Math.max(1, li.next - li.start);
      var pct = Math.max(0, Math.min(100, Math.round((li.xp - li.start) / span * 100)));
      return '<div class="lvlcard' + (you ? ' isyou' : '') + '" data-m="' + esc(m) + '">' +
        '<div class="lvlrow"><b class="lvlname">' + esc(m) + (you ? ' <span class="youpill">You</span>' : '') + '</b><span class="lvlbadge">Lv ' + li.level + ' &middot; ' + esc(li.title) + '</span></div>' +
        '<div class="lvlrow"><span class="lvlpts">&#11088; ' + pointsOf(m) + ' pts</span>' +
        '<span class="lvlmult' + (li.mult > 1 ? ' hot' : '') + '" title="Daily streak XP modifier">' + (li.streak > 1 ? '&#128293; ' : '') + multText(li.mult) + ' XP</span></div>' +
        '<div class="xpbar" role="progressbar" aria-valuenow="' + pct + '" aria-valuemin="0" aria-valuemax="100" aria-label="' + esc(m) + ' XP progress"><div style="width:' + pct + '%"></div></div>' +
        '<div class="xptext">' + li.xp + ' / ' + li.next + ' XP</div>' + (li.streak > 1 ? '<div class="xpstreak">&#128293; ' + li.streak + '-day streak</div>' : '') +
        '</div>';
    }).join('');
  }

  /* completion celebration */
  var lastCheer = {};
  function cheerMessagesFor(member) {
    var cm = state.settings && state.settings.cheerMessages;
    if (!cm || typeof cm !== 'object') cm = {};
    for (var k in cm) {
      if (Object.prototype.hasOwnProperty.call(cm, k) && k.toLowerCase() === String(member).toLowerCase() && Array.isArray(cm[k])) {
        return cm[k].map(function (x) { return String(x == null ? '' : x).trim(); }).filter(Boolean);
      }
    }
    return [];
  }
  function pickCheer(member, list) {
    if (list.length < 2) return list[0];
    var key = member.toLowerCase();
    var idx = randInt(list.length);
    if (list[idx] === lastCheer[key]) idx = (idx + 1 + randInt(list.length - 1)) % list.length;
    lastCheer[key] = list[idx];
    return list[idx];
  }
  function earnedText(a) {
    var t = '+' + ptsText(a.points) + ' \u00b7 +' + (a.xp != null ? a.xp : a.points) + ' XP';
    var csb = Number(a.choreStreakBonus) || 0;
    if (csb > 0) t += ' (' + multText(Number(a.xpMultiplier)) + ' \u00b7 ' + a.choreStreak + '\u00d7 chore streak)';
    else if (a.xpMultiplier != null && Number(a.xpMultiplier) > 1) t += ' (' + multText(Number(a.xpMultiplier)) + (a.streak ? ', ' + a.streak + '-day streak' : '') + ')';
    if (a.brokenStreak && a.brokenStreak.member) t += ' \u00b7 Broke ' + a.brokenStreak.member + '\'s ' + a.brokenStreak.count + '\u00d7 streak!';
    if (a.ptsMultiplier != null && Number(a.ptsMultiplier) > 1) t += ' \u00b7 Lv ' + a.oldLevel + ' bonus';
    return t;
  }
  function levelUpText(a) { return '\ud83c\udf89 Level Up! Lv ' + a.newLevel + ' \u2014 ' + (a.levelTitle || levelTitle(a.newLevel)); }
  function showCheer(member, a, levelUpOnly) {
    var card = $('cheerSheet').querySelector('.cheer-card');
    if (levelUpOnly) {
      $('cheerMsg').textContent = 'Level Up! ' + member + ' reached Lv ' + a.newLevel + ' \u2014 ' + (a.levelTitle || levelTitle(a.newLevel));
      $('cheerLevelUp').textContent = '+' + Math.round(Math.min(0.5, (a.newLevel - 1) * 0.05) * 100) + '% pts bonus from now on';
      $('cheerLevelUp').hidden = false;
      card.classList.add('islevelup');
    } else {
      $('cheerMsg').textContent = pickCheer(member, cheerMessagesFor(member));
      if (a.leveledUp) { $('cheerLevelUp').textContent = levelUpText(a); $('cheerLevelUp').hidden = false; card.classList.add('islevelup'); }
      else { $('cheerLevelUp').hidden = true; card.classList.remove('islevelup'); }
    }
    $('cheerPts').textContent = earnedText(a) + ' for ' + member;
    $('cheerSheet').hidden = false;
    setTimeout(function () { $('cheerOk').focus(); }, 30);
  }
  function closeCheer() { $('cheerSheet').hidden = true; }
  $('cheerOk').addEventListener('click', closeCheer);
  $('cheerSheet').addEventListener('click', function (e) { if (e.target === $('cheerSheet')) closeCheer(); });

  function celebrateDone(c, res) {
    var a = res && res.award;
    if (!a || !a.member || !(a.delta > 0)) {
      toast('Done: ' + c.name + (c.assignedTo || (a && a.member) ? '' : ' (Anyone - no points awarded)'));
      return;
    }
    var msgs = cheerMessagesFor(a.member);
    if (msgs.length) showCheer(a.member, a, false);
    else if (a.leveledUp) showCheer(a.member, a, true);
    else toast('Done: ' + c.name + ' \u00b7 ' + earnedText(a) + ' for ' + a.member);
  }

  /* "Who did it?" picker for chores assigned to Anyone */
  var whoDoneCb = null;
  function askWhoDone(c, cb) {
    whoDoneCb = cb;
    $('whoDoneText').textContent = '"' + c.name + '" is assigned to Anyone. Who finished it? They get ' + ptsText(chorePoints(c)) + '.';
    $('whoDoneBtns').innerHTML = members().map(function (m) { return '<button type="button" class="btn secondary whobtn" data-who="' + esc(m) + '">&#128100; ' + esc(m) + '</button>'; }).join('') +
      '<button type="button" class="btn secondary whobtn" data-who="">Nobody (no points)</button>';
    $('whoDoneSheet').hidden = false;
  }
  function closeWhoDone() { $('whoDoneSheet').hidden = true; whoDoneCb = null; }
  $('whoDoneCancel').addEventListener('click', closeWhoDone);
  $('whoDoneSheet').addEventListener('click', function (e) {
    if (e.target === $('whoDoneSheet')) { closeWhoDone(); return; }
    var b = e.target.closest('.whobtn'); if (!b) return;
    var cb = whoDoneCb; var who = b.getAttribute('data-who');
    closeWhoDone();
    if (cb) cb(who);
  });

  function markChoreDone(c, after) {
    if (!online) { toast('Offline - connect to the PC to change chores'); return; }
    var run = function (completedBy) {
      var body = { action: 'done', today: localToday() };
      if (completedBy != null) body.completedBy = completedBy;
      api('PUT', '/api/chores/' + encodeURIComponent(c.id), body).then(function (res) {
        if (res && res.memberPoints) state.memberPoints = res.memberPoints;
        return load().then(function () { celebrateDone(c, res); if (after) after(); });
      }).catch(choreFail);
    };
    var me = currentUser();
    if (me) run(me); // v10: personalized device - whoever uses this phone gets the credit
    else if (!c.assignedTo) askWhoDone(c, run); else run(null);
  }
  function undoChoreDone(c, action, after) {
    if (!online) { toast('Offline - connect to the PC to change chores'); return; }
    api('PUT', '/api/chores/' + encodeURIComponent(c.id), { action: action || 'undo', today: localToday() }).then(function (res) {
      if (res && res.memberPoints) state.memberPoints = res.memberPoints;
      return load().then(function () {
        var a = res && res.award;
        if (a && a.member && (a.points > 0 || a.xp > 0)) toast('Undone: ' + c.name + ' \u00b7 -' + ptsText(a.points) + (a.xp ? ' \u00b7 -' + a.xp + ' XP' : '') + ' for ' + a.member);
        if (after) after();
      });
    }).catch(choreFail);
  }

  /* rewards modal */
  var redeemMember = '';
  var editingRewardId = null;
  function renderRewards() {
    var ms = pointsMembers();
    $('rewardBalances').innerHTML = ms.map(function (m) {
      return '<div class="rwbalcard"><span class="member' + memberClass({ assignedTo: m }) + '">&#128100; ' + esc(m) + '</span><b>' + pointsOf(m) + '</b><span class="muted">pts</span></div>';
    }).join('');
    if (!redeemMember || !ms.some(function (m) { return m === redeemMember; })) redeemMember = ms[0] || '';
    $('redeemWho').innerHTML = ms.map(function (m) {
      var on = m === redeemMember;
      return '<button type="button" class="wchip' + (on ? ' on' : '') + '" data-rw="' + esc(m) + '" aria-pressed="' + on + '">' + (on ? '&#10003; ' : '') + esc(m) + '</button>';
    }).join('');
    var dis = online ? '' : ' disabled';
    var list = rewardsList();
    var bal = redeemMember ? pointsOf(redeemMember) : 0;
    $('rewardsList').innerHTML = list.length ? list.map(function (r) {
      var cost = Math.max(0, Math.round(Number(r.cost) || 0));
      var can = !!redeemMember && bal >= cost;
      return '<div class="rwcard" data-id="' + esc(r.id) + '"><div class="rwmain"><div class="rwname">' + esc(r.name) + '</div>' +
        (r.note ? '<div class="rwnote">' + esc(r.note) + '</div>' : '') +
        '<div class="rwcost">&#11088; ' + ptsText(cost) + (redeemMember && !can ? ' <span class="rwshort">&middot; ' + esc(redeemMember) + ' needs ' + (cost - bal) + ' more</span>' : '') + '</div></div>' +
        '<div class="rwacts"><button type="button" class="btn primary rwredeem" data-ract="redeem"' + (dis || !can ? ' disabled' : '') + '>Redeem</button>' +
        '<div class="rwmini"><button type="button" class="linkbtn" data-ract="edit"' + dis + '>Edit</button><button type="button" class="linkbtn danger" data-ract="delete"' + dis + '>Remove</button></div></div></div>';
    }).join('') : '<div class="empty small">No rewards yet. Add one below, like "Pick movie night - 25 pts".</div>';
    var hist = rewardHistoryList();
    $('rewardHistory').innerHTML = hist.length ? hist.slice(0, 20).map(function (h) {
      return '<div class="rwhrow"><span class="wr-name"><b>' + esc(h.member) + '</b> redeemed ' + esc(h.rewardName) + '</span><span class="muted">' + ptsText(Math.round(Number(h.cost) || 0)) + ' &middot; ' + esc(fmtTime(h.redeemedAt)) + '</span></div>';
    }).join('') : '<p class="muted setp">No redemptions yet.</p>';
    $('rewardForm').querySelectorAll('button, input').forEach(function (b) { b.disabled = !online; });
  }
  function resetRewardForm() {
    editingRewardId = null;
    $('rwName').value = ''; $('rwCost').value = ''; $('rwNote').value = '';
    $('rewardFormTitle').textContent = 'Add a reward';
    $('rewardSaveBtn').textContent = 'Add Reward';
    $('rewardCancelEdit').hidden = true;
  }
  function openRewards() { resetRewardForm(); var me = currentUser(); if (me) redeemMember = me; renderRewards(); $('rewardsSheet').hidden = false; }
  function closeRewards() { $('rewardsSheet').hidden = true; resetRewardForm(); }
  $('rewardsBtn').addEventListener('click', openRewards);
  $('rewardsX').addEventListener('click', closeRewards);
  $('rewardsClose').addEventListener('click', closeRewards);
  $('rewardsSheet').addEventListener('click', function (e) { if (e.target === $('rewardsSheet')) closeRewards(); });
  $('redeemWho').addEventListener('click', function (e) { var b = e.target.closest('.wchip'); if (!b) return; redeemMember = b.getAttribute('data-rw'); renderRewards(); });
  $('rewardCancelEdit').addEventListener('click', resetRewardForm);
  function rewardFail(e) {
    if (e.status === 404 && /endpoint|not found/i.test(e.message || '') && !/reward not found/.test(e.message || '')) toast('Update the PC server to use rewards');
    else if (e.status) toast('Could not save: ' + e.message);
    else { setOnline(false); render(); }
  }
  function parsePts(v, dflt) { var t = String(v == null ? '' : v).trim(); if (t === '') return dflt; var n = Math.round(Number(t)); if (isNaN(n)) return dflt; return Math.max(0, n); }
  $('rewardForm').addEventListener('submit', function (e) {
    e.preventDefault();
    if (!online) { toast('Offline - connect to the PC to change rewards'); return; }
    var name = $('rwName').value.trim();
    if (!name) { $('rwName').focus(); return; }
    var body = { name: name, cost: parsePts($('rwCost').value, 0), note: $('rwNote').value.trim() };
    var editing = editingRewardId;
    var p = editing ? api('PUT', '/api/rewards/' + encodeURIComponent(editing), body) : api('POST', '/api/rewards', body);
    p.then(function () { resetRewardForm(); toast(editing ? 'Reward saved' : 'Added reward "' + name + '"'); return load(); })
      .then(function () { renderRewards(); }).catch(rewardFail);
  });
  $('rewardsList').addEventListener('click', function (e) {
    var b = e.target.closest('[data-ract]'); if (!b) return;
    var card = b.closest('.rwcard'); if (!card) return;
    var id = card.getAttribute('data-id');
    var r = rewardsList().filter(function (x) { return x.id === id; })[0]; if (!r) return;
    if (!online) { toast('Offline - connect to the PC to change rewards'); return; }
    var act = b.getAttribute('data-ract');
    if (act === 'edit') {
      editingRewardId = id;
      $('rwName').value = r.name || ''; $('rwCost').value = String(Math.round(Number(r.cost) || 0)); $('rwNote').value = r.note || '';
      $('rewardFormTitle').textContent = 'Edit reward';
      $('rewardSaveBtn').textContent = 'Save Reward';
      $('rewardCancelEdit').hidden = false;
      $('rwName').focus();
    } else if (act === 'delete') {
      askConfirm({
        title: 'Remove "' + r.name + '"?',
        text: 'This will remove this reward. Past redemptions stay in the history.',
        okLabel: 'Remove',
        onConfirm: function () {
          api('DELETE', '/api/rewards/' + encodeURIComponent(id)).then(function () { if (editingRewardId === id) resetRewardForm(); toast('Removed "' + r.name + '"'); return load(); })
            .then(function () { renderRewards(); }).catch(rewardFail);
        }
      });
    } else if (act === 'redeem') {
      if (!redeemMember) return;
      var who = redeemMember;
      b.disabled = true;
      api('POST', '/api/rewards/' + encodeURIComponent(id) + '/redeem', { member: who }).then(function (res) {
        if (res && res.memberPoints) state.memberPoints = res.memberPoints;
        toast(who + ' redeemed "' + r.name + '"!');
        return load();
      }).then(function () { renderRewards(); }).catch(function (err) { rewardFail(err); renderRewards(); });
    }
  });

  /* settings: completion messages */
  var cheerSel = '';
  function cheerMapCopy() {
    var cm = state.settings && state.settings.cheerMessages;
    if (!cm || typeof cm !== 'object' || Array.isArray(cm)) cm = {};
    var out = {};
    Object.keys(cm).forEach(function (k) { out[k] = Array.isArray(cm[k]) ? cm[k].slice() : []; });
    return out;
  }
  function cheerKeyFor(map, m) {
    for (var k in map) if (Object.prototype.hasOwnProperty.call(map, k) && k.toLowerCase() === m.toLowerCase()) return k;
    return m;
  }
  // v12: surprise messages - you can only see/edit messages for OTHER people.
  // Returns null when Not set (shared), otherwise the members other than currentUser.
  function cheerRecipients() {
    var me = currentUser();
    if (!me) return null;
    return members().filter(function (m) { return m.toLowerCase() !== me.toLowerCase(); });
  }
  function cheerTargetAllowed() {
    var r = cheerRecipients();
    return !!r && !!cheerSel && r.indexOf(cheerSel) >= 0;
  }
  function renderCheerSettings() {
    var sel = $('cheerMember'); if (!sel) return;
    var me = currentUser();
    var recips = cheerRecipients();
    var note = $('cheerNote'), label = $('cheerForLabel'), intro = $('cheerIntro');
    var addRow = $('cheerNew').parentNode;
    var blocked = '';
    if (recips === null) blocked = 'Select who\'s using this device above to leave surprise messages for someone else.';
    else if (members().length < 2 || !recips.length) blocked = 'Add another household member to leave surprise messages.';
    note.hidden = !blocked; note.textContent = blocked;
    intro.hidden = false;
    if (blocked) {
      cheerSel = '';
      sel.hidden = true; label.hidden = true; $('cheerList').hidden = true; addRow.hidden = true;
      sel.innerHTML = ''; $('cheerList').innerHTML = '';
      return;
    }
    if (!cheerSel || recips.indexOf(cheerSel) < 0) cheerSel = recips[0];
    sel.hidden = false; label.hidden = false; $('cheerList').hidden = false; addRow.hidden = false;
    label.textContent = 'Messages for';
    intro.textContent = 'Write surprise messages for someone else. When they finish a chore, they see a random message from their list. Your own messages stay hidden so they\'re a surprise!';
    sel.innerHTML = recips.map(function (m) { return '<option value="' + esc(m) + '">' + esc(m) + '</option>'; }).join('');
    sel.value = cheerSel;
    var map = cheerMapCopy();
    var list = cheerSel ? (map[cheerKeyFor(map, cheerSel)] || []) : [];
    $('cheerList').innerHTML = list.length ? list.map(function (msg, i) {
      return '<div class="cheeritem"><span>' + esc(msg) + '</span><button type="button" data-ci="' + i + '" aria-label="Remove message">&times;</button></div>';
    }).join('') : '<p class="muted setp">No messages for ' + esc(cheerSel || 'this person') + '. They\'ll see a quick "points earned" note instead.</p>';
  }
  function saveCheerMap(map, msg) { saveSettings({ cheerMessages: map }, msg); }
  $('cheerMember').addEventListener('change', function () { cheerSel = $('cheerMember').value; renderCheerSettings(); });
  function addCheerMessage() {
    var v = $('cheerNew').value.trim();
    if (!cheerTargetAllowed()) return;
    if (!v || !cheerSel) return;
    var map = cheerMapCopy();
    var k = cheerKeyFor(map, cheerSel);
    if (!map[k]) map[k] = [];
    if (map[k].some(function (x) { return String(x).trim().toLowerCase() === v.toLowerCase(); })) { toast('That message is already in the list'); $('cheerNew').value = ''; return; }
    map[k].push(v);
    $('cheerNew').value = '';
    saveCheerMap(map, 'Added message for ' + cheerSel);
  }
  $('cheerAdd').addEventListener('click', addCheerMessage);
  $('cheerNew').addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); addCheerMessage(); } });
  $('cheerList').addEventListener('click', function (e) {
    var b = e.target.closest('button[data-ci]'); if (!b || !cheerSel) return;
    if (!cheerTargetAllowed()) return;
    var map = cheerMapCopy();
    var k = cheerKeyFor(map, cheerSel);
    if (!map[k]) return;
    map[k].splice(Number(b.getAttribute('data-ci')), 1);
    saveCheerMap(map, 'Removed message');
  });

  /* ---------- v16: recipes ---------- */
  var RECIPE_CATS = ['Main', 'Dinner', 'Breakfast', 'Lunch', 'Sides', 'Dessert', 'Baking', 'Snack', 'Drink', 'Other'];
  function isSideRecipe(r) { return !!(r && (r.category === 'Sides' || r.category === 'Side')); }
  function displayCategory(c) { return c === 'Side' ? 'Sides' : (c || ''); }
  function sideRecipes(excludeId) {
    return recipes().filter(function (r) { return isSideRecipe(r) && (!excludeId || r.id !== excludeId); })
      .sort(function (a, b) { return norm(a.name).localeCompare(norm(b.name)); });
  }
  function starsText(n) {
    n = Math.max(0, Math.min(5, Math.round(Number(n) || 0)));
    if (!n) return '';
    return '&#9733; ' + n + '/5';
  }
  function toggleRecipeFavorite(id) {
    if (!online) { toast('Offline - connect to the PC to update favorites'); return; }
    var r = findRecipe(id); if (!r) return;
    var next = !r.favorite;
    api('PUT', '/api/recipes/' + encodeURIComponent(id), { favorite: next }).then(function () {
      r.favorite = next;
      renderRecipes();
      renderMealPlan();
      if (recipeDetailId === id && !$('recipeDetail').hidden) updateDetailFavBtn(r);
      toast(next ? 'Added to Favorites' : 'Removed from Favorites');
      return load();
    }).catch(recipeFail);
  }
  function updateDetailFavBtn(r) {
    var b = $('rdFavBtn'); if (!b) return;
    var fav = !!(r && r.favorite);
    b.classList.toggle('on', fav);
    b.innerHTML = fav ? '&#9733;' : '&#9734;';
    b.setAttribute('aria-pressed', fav ? 'true' : 'false');
    b.title = fav ? 'Remove from favorites' : 'Mark as favorite';
  }
  var recipeFilter = { q: '', status: 'all', cat: 'all' };
  var recipeDetailId = null;
  var editingRecipeId = null;
  function recipes() { return Array.isArray(state.recipes) ? state.recipes : []; }
  function findRecipe(id) { var r = recipes(); for (var i = 0; i < r.length; i++) if (r[i].id === id) return r[i]; return null; }
  function rWords(s) {
    return norm(s).replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(Boolean).map(function (w) {
      if (w.length > 4 && /ies$/.test(w)) return w.slice(0, -3) + 'y';
      if (w.length > 3 && /(oes|shes|ches|xes|sses)$/.test(w)) return w.slice(0, -2);
      if (w.length > 2 && /s$/.test(w) && !/ss$/.test(w)) return w.slice(0, -1);
      return w;
    });
  }
  function matchIngredient(ing) {
    var items = state.items || [];
    if (ing.pantryItemId) {
      for (var i = 0; i < items.length; i++) if (items[i].id === ing.pantryItemId) return items[i];
    }
    var want = rWords(ing.name);
    if (!want.length) return null;
    var best = null, bestScore = -Infinity;
    items.forEach(function (it) {
      var have = rWords(it.name);
      var all = want.every(function (w) { return have.indexOf(w) >= 0; });
      if (!all) {
        var a = want.join(' '), b = have.join(' ');
        all = a.length >= 3 && (' ' + b + ' ').indexOf(' ' + a + ' ') >= 0;
      }
      if (!all) return;
      // prefer items that are available, then the closest name (fewest extra words, e.g. brand)
      var ok = ingredientItemState(it) === 'have' || ingredientItemState(it) === 'low';
      var score = (ok ? 1000 : 0) - (have.length - want.length);
      if (score > bestScore) { bestScore = score; best = it; }
    });
    return best;
  }
  function ingredientItemState(it) {
    if (!it) return 'missing';
    if (it.status === 'out') return 'missing';
    if (it.quantity != null && it.quantity !== '' && Number(it.quantity) <= 0) return 'missing';
    var d = daysUntil(it.expiresAt);
    if (d != null && d < 0) return 'expired';
    if (it.status === 'low') return 'low';
    return 'have';
  }
  function isIgnoredIngredient(ing) {
    if (!ing || !ing.name) return false;
    var s = norm(String(ing.name).replace(/\([^)]*\)/g, ' ')).replace(/[^a-z\s]/g, ' ').replace(/\s+/g, ' ').trim();
    return /^(?:(?:warm|hot|cold|cool|lukewarm|boiling|boiled|ice|iced|tap|filtered|room temp|room temperature|chilled)\s+)*water$/.test(s);
  }
  function recipeIngredientStates(r) {
    return (Array.isArray(r.ingredients) ? r.ingredients : []).map(function (ing) {
      if (isIgnoredIngredient(ing)) return { ing: ing, item: null, state: 'ignored' };
      var it = matchIngredient(ing);
      return { ing: ing, item: it, state: ingredientItemState(it) };
    });
  }
  function recipeSummary(r) {
    var st = recipeIngredientStates(r);
    var total = 0, have = 0, need = 0, shop = 0;
    st.forEach(function (x) {
      if (x.state === 'ignored') return;
      total++;
      if (x.state === 'have' || x.state === 'low') have++;
      if (x.state === 'missing' || x.state === 'expired') need++;
      if (x.state !== 'have') shop++;
    });
    return { states: st, total: total, have: have, need: need, shop: shop, ready: total > 0 && need === 0 };
  }
  function availPill(sum) {
    if (!sum.total) return '<span class="ravail none">No ingredients listed</span>';
    if (sum.ready) return '<span class="ravail ready">&#10003; Ready (' + sum.have + '/' + sum.total + ')</span>';
    return '<span class="ravail missing">Missing ' + sum.need + ' of ' + sum.total + '</span>';
  }
  function recipeMeta(r) {
    var bits = [];
    if (r.category) bits.push('<span class="badge cat">' + esc(displayCategory(r.category)) + '</span>');
    if (r.rating > 0) bits.push('<span class="rstar">' + starsText(r.rating) + '</span>');
    if (r.servings) bits.push('<span class="badge">Serves ' + esc(r.servings) + '</span>');
    if (r.prepTime) bits.push('<span class="badge">Prep ' + esc(r.prepTime) + '</span>');
    if (r.cookTime) bits.push('<span class="badge">Cook ' + esc(r.cookTime) + '</span>');
    return bits.join('');
  }
  function renderRecipes() {
    var list = recipes();
    var badge = $('recipeBadge');
    if (badge) { badge.textContent = list.length; badge.hidden = list.length === 0; }
    if (view !== 'recipes') return;
    var cats = [];
    list.forEach(function (r) { var dc = displayCategory(r.category); if (dc && cats.indexOf(dc) < 0) cats.push(dc); });
    if (cats.indexOf('Sides') < 0) cats.push('Sides');
    cats.sort(function (a, b) {
      var ia = RECIPE_CATS.indexOf(a), ib = RECIPE_CATS.indexOf(b);
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
    });
    if (recipeFilter.cat !== 'all' && cats.indexOf(recipeFilter.cat) < 0) recipeFilter.cat = 'all';
    $('recipeCatChips').innerHTML = cats.length > 1 ? ['<button type="button" data-c="all" class="pill' + (recipeFilter.cat === 'all' ? ' on' : '') + '">All categories</button>'].concat(cats.map(function (c) {
      return '<button type="button" data-c="' + esc(c) + '" class="pill' + (recipeFilter.cat === c ? ' on' : '') + '">' + esc(c) + '</button>';
    })).join('') : '';
    $('recipeCatChips').hidden = cats.length <= 1;
    $('recipeStatusChips').querySelectorAll('button').forEach(function (b) { b.classList.toggle('on', b.getAttribute('data-v') === recipeFilter.status); });
    var q = norm(recipeFilter.q);
    var shown = list.filter(function (r) {
      var sum = recipeSummary(r);
      if (recipeFilter.status === 'fav' && !r.favorite) return false;
      if (recipeFilter.status === 'ready' && !sum.ready) return false;
      if (recipeFilter.status === 'missing' && (sum.ready || !sum.total)) return false;
      if (recipeFilter.cat !== 'all' && displayCategory(r.category) !== recipeFilter.cat) return false;
      if (q) {
        var hay = norm(r.name + ' ' + displayCategory(r.category) + ' ' + (r.ingredients || []).map(function (g) { return g.name; }).join(' '));
        if (!q.split(/\s+/).every(function (w) { return hay.indexOf(w) >= 0; })) return false;
      }
      return true;
    }).sort(function (a, b) {
      if (!!a.favorite !== !!b.favorite) return a.favorite ? -1 : 1;
      if ((b.rating || 0) !== (a.rating || 0)) return (b.rating || 0) - (a.rating || 0);
      return norm(a.name).localeCompare(norm(b.name));
    });
    var html = '';
    if (!list.length) html = '<div class="empty">No recipes yet.<br>Tap + Add Recipe to save one, and it will show which ingredients you have.</div>';
    else if (!shown.length) html = '<div class="empty">No recipes match.</div>';
    else html = shown.map(function (r) {
      var sum = recipeSummary(r);
      var meta = recipeMeta(r);
      var linkedSides = (Array.isArray(r.sideIds) ? r.sideIds : []).map(findRecipe).filter(Boolean);
      var sidesMeta = linkedSides.length ? '<span class="badge">' + linkedSides.length + ' side' + (linkedSides.length === 1 ? '' : 's') + '</span>' : '';
      return '<div class="recipe" data-id="' + esc(r.id) + '">' +
        '<button type="button" class="favbtn' + (r.favorite ? ' on' : '') + '" data-rfav="' + esc(r.id) + '" aria-label="Toggle favorite">' + (r.favorite ? '&#9733;' : '&#9734;') + '</button>' +
        '<div class="recipemain"><div class="recipename">' + esc(r.name) + '</div>' +
        '<div class="meta">' + availPill(sum) + meta + sidesMeta + '</div></div><span class="chev" aria-hidden="true">&#8250;</span></div>';
    }).join('');
    $('recipeList').innerHTML = html;
    $('addRecipeBtn').disabled = !online;
  }
  function ingStateLabel(x) {
    var it = x.item;
    if (x.state === 'ignored') return '';
    if (x.state === 'missing') return '<span class="ristate missing">Missing</span>';
    if (x.state === 'expired') return '<span class="ristate expired">Expired</span>';
    if (x.state === 'low') return '<span class="ristate low">Low</span>';
    return '<span class="ristate have">Have</span>';
  }
  function onShoppingByName(name, pid) {
    var list = Array.isArray(state.shoppingList) ? state.shoppingList : [];
    return list.some(function (s) { return !s.checked && ((pid && s.pantryItemId === pid) || norm(s.name) === norm(name)); });
  }
  function openRecipeDetail(id) {
    var r = findRecipe(id); if (!r) return;
    recipeDetailId = id;
    pendingRestoreRecipeId = '';
    if (view === 'recipes') saveNavState('recipes', id);
    $('rdName').textContent = r.name;
    updateDetailFavBtn(r);
    $('rdMeta').innerHTML = recipeMeta(r);
    var sum = recipeSummary(r);
    $('rdAvail').innerHTML = '<div class="ravailrow">' + availPill(sum) +
      '<button type="button" id="rdWakeBtn" class="rwake' + (wakeWanted ? ' on' : '') + '" aria-pressed="' + (wakeWanted ? 'true' : 'false') + '">' +
      (wakeWanted ? '&#9728; Screen awake' : '&#9728; Keep screen awake') + '</button></div>';
    var wb = $('rdWakeBtn');
    if (wb) wb.onclick = toggleRecipeWake;
    $('rdIngredients').innerHTML = sum.states.length ? sum.states.map(function (x, i) {
      var it = x.item;
      var sub = '';
      if (it) {
        var q = qtyText(it);
        sub = '<div class="rsub">' + esc(it.name) + (q ? ' &middot; ' + q : '') + '</div>';
      }
      var listBtn = '';
      if (x.state !== 'have' && x.state !== 'ignored') {
        var nm = it ? it.name : x.ing.name;
        var pid = it ? it.id : '';
        listBtn = onShoppingByName(nm, pid) ? '<span class="rlisted">&#10003; On list</span>' : '<button type="button" class="listbtn" data-rlist="' + i + '">+ List</button>';
      }
      return '<div class="ringrow"><div class="ringmain"><div class="ringname">' + (x.ing.amount ? '<b>' + esc(x.ing.amount) + '</b> ' : '') + esc(x.ing.name) + '</div>' + sub + '</div>' +
        ingStateLabel(x) + listBtn + '</div>';
    }).join('') : '<p class="muted">No ingredients listed.</p>';
    var missingForShop = sum.states.filter(function (x) { return x.state !== 'have' && x.state !== 'ignored' && !onShoppingByName(x.item ? x.item.name : x.ing.name, x.item ? x.item.id : ''); });
    $('rdAddMissing').hidden = missingForShop.length === 0;
    $('rdAddMissing').disabled = !online;
    var rdSidesWrap = $('rdSidesWrap');
    if (rdSidesWrap) {
      if (isSideRecipe(r)) {
        rdSidesWrap.hidden = true;
      } else {
        var linked = (Array.isArray(r.sideIds) ? r.sideIds : []).map(findRecipe).filter(Boolean);
        rdSidesWrap.hidden = false;
        $('rdSides').innerHTML = linked.length ? linked.map(function (s) {
          return '<button type="button" class="sidechip" data-openside="' + esc(s.id) + '">' + esc(s.name) + '</button>';
        }).join('') : '<span class="muted">No sides linked yet.</span>';
      }
    }
    var dirs = String(r.directions || '').split(/\r?\n/).map(function (l) { return l.trim(); }).filter(Boolean);
    $('rdDirections').innerHTML = dirs.length ? '<ol>' + dirs.map(function (l) { return '<li>' + esc(l.replace(/^\s*(step\s*)?\d+[\.\)]\s*/i, '')) + '</li>'; }).join('') + '</ol>' : '<p class="muted">No directions yet.</p>';
    $('rdNotesWrap').hidden = !r.notes;
    $('rdNotes').textContent = r.notes || '';
    $('rdEdit').disabled = !online; $('rdRemove').disabled = !online;
    $('recipeDetail').hidden = false;
  }
  var wakeLock = null, wakeWanted = false;
  function updateWakeBtn() {
    var wb = $('rdWakeBtn');
    if (!wb) return;
    wb.classList.toggle('on', wakeWanted);
    wb.setAttribute('aria-pressed', wakeWanted ? 'true' : 'false');
    wb.innerHTML = wakeWanted ? '&#9728; Screen awake' : '&#9728; Keep screen awake';
  }
  function releaseRecipeWake() {
    var wl = wakeLock;
    wakeLock = null;
    if (wl && typeof wl.release === 'function') {
      try { wl.release().catch(function () {}); } catch (e) {}
    }
  }
  function acquireRecipeWake() {
    if (!('wakeLock' in navigator) || !navigator.wakeLock || typeof navigator.wakeLock.request !== 'function') {
      wakeWanted = false;
      updateWakeBtn();
      toast('Keep screen awake is not supported in this browser');
      return;
    }
    navigator.wakeLock.request('screen').then(function (wl) {
      if (!wakeWanted || $('recipeDetail').hidden) {
        try { wl.release().catch(function () {}); } catch (e) {}
        return;
      }
      wakeLock = wl;
      wl.addEventListener('release', function () {
        if (wakeLock === wl) wakeLock = null;
      });
      updateWakeBtn();
    }).catch(function () {
      wakeWanted = false;
      updateWakeBtn();
      toast('Could not keep screen awake');
    });
  }
  function toggleRecipeWake() {
    if (wakeWanted) {
      wakeWanted = false;
      releaseRecipeWake();
      updateWakeBtn();
    } else {
      wakeWanted = true;
      updateWakeBtn();
      acquireRecipeWake();
    }
  }
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible' && wakeWanted && !$('recipeDetail').hidden && !wakeLock) {
      acquireRecipeWake();
    }
  });
  function closeRecipeDetail() {
    $('recipeDetail').hidden = true;
    recipeDetailId = null;
    saveNavState(view, '');
    wakeWanted = false;
    releaseRecipeWake();
  }
  function addRecipeIngredientsToShopping(list) {
    if (!online) { toast('Offline - connect to the PC to change the shopping list'); return; }
    var added = 0, dup = 0;
    var chain = Promise.resolve();
    list.forEach(function (x) {
      chain = chain.then(function () {
        var body = { name: x.item ? x.item.name : x.ing.name };
        if (x.item) body.pantryItemId = x.item.id;
        if (x.ing.amount) body.qty = x.ing.amount;
        return api('POST', '/api/shopping', body).then(function (r) { if (r && r.duplicate) dup++; else added++; });
      });
    });
    chain.then(function () { return load(); }).then(function () {
      toast(added ? 'Added ' + added + ' to the shopping list' + (dup ? ' (' + dup + ' already on it)' : '') : 'Already on the shopping list');
      if (recipeDetailId && !$('recipeDetail').hidden) openRecipeDetail(recipeDetailId);
    }).catch(shopFail);
  }
  function ingRowHtml(g) {
    g = g || {};
    return '<div class="ringedit" data-pid="' + esc(g.pantryItemId || '') + '"><input class="riname" maxlength="120" list="invNames" placeholder="Ingredient, e.g. whole milk" value="' + esc(g.name || '') + '" aria-label="Ingredient name">' +
      '<input class="riamt" maxlength="60" placeholder="Amount" value="' + esc(g.amount || '') + '" aria-label="Amount">' +
      '<button type="button" class="ridel" aria-label="Remove ingredient">&times;</button></div>';
  }
  function fillInvNames() {
    $('invNames').innerHTML = (state.items || []).map(function (it) { return '<option value="' + esc(it.name) + '"></option>'; }).join('');
  }
  function renderRecipeSidesPicker(selectedIds, excludeId) {
    var wrap = $('rSidesWrap'), listEl = $('rSidesList');
    if (!wrap || !listEl) return;
    var cat = $('rCat').value;
    if (cat === 'Sides' || cat === 'Side') { wrap.hidden = true; return; }
    wrap.hidden = false;
    var sides = sideRecipes(excludeId);
    if (!sides.length) {
      listEl.innerHTML = '<p class="muted" style="margin:4px 0">No recipes in the Sides category yet. Add a side recipe first to link it here.</p>';
      return;
    }
    var sel = Array.isArray(selectedIds) ? selectedIds : [];
    listEl.innerHTML = sides.map(function (s) {
      var chk = sel.indexOf(s.id) >= 0;
      return '<label class="sidecheck' + (chk ? ' on' : '') + '"><input type="checkbox" value="' + esc(s.id) + '"' + (chk ? ' checked' : '') + '><span>' + esc(s.name) + '</span></label>';
    }).join('');
  }
  function openRecipeSheet(r) {
    editingRecipeId = r ? r.id : null;
    $('recipeSheetTitle').textContent = r ? 'Edit Recipe' : 'Add Recipe';
    $('rName').value = r ? r.name : '';
    $('rCat').innerHTML = '<option value="">(none)</option>' + RECIPE_CATS.map(function (c) { return '<option value="' + c + '">' + c + '</option>'; }).join('');
    $('rCat').value = r && r.category ? displayCategory(r.category) : '';
    $('rServings').value = r ? (r.servings || '') : '';
    $('rPrep').value = r ? (r.prepTime || '') : '';
    $('rCook').value = r ? (r.cookTime || '') : '';
    $('rDirections').value = r ? (r.directions || '') : '';
    $('rNotes').value = r ? (r.notes || '') : '';
    if ($('rFav')) $('rFav').checked = !!(r && r.favorite);
    renderRecipeSidesPicker(r && r.sideIds ? r.sideIds : [], r ? r.id : '');
    var ings = r && Array.isArray(r.ingredients) && r.ingredients.length ? r.ingredients : [{}, {}, {}];
    $('rIngRows').innerHTML = ings.map(ingRowHtml).join('');
    fillInvNames();
    $('recipeSheet').hidden = false;
    if (!r) setTimeout(function () { $('rName').focus(); }, 50);
  }
  function closeRecipeSheet() { $('recipeSheet').hidden = true; editingRecipeId = null; }
  function recipeFail(e) {
    if (e.status === 404) toast('Update the PC server to use recipes');
    else if (e.status) toast('Could not save: ' + e.message);
    else { setOnline(false); render(); }
  }
  $('recipeList').addEventListener('click', function (e) {
    var fav = e.target.closest('[data-rfav]');
    if (fav) { e.stopPropagation(); toggleRecipeFavorite(fav.getAttribute('data-rfav')); return; }
    var card = e.target.closest('.recipe'); if (!card) return;
    openRecipeDetail(card.getAttribute('data-id'));
  });
  if ($('rdFavBtn')) $('rdFavBtn').addEventListener('click', function () { if (recipeDetailId) toggleRecipeFavorite(recipeDetailId); });
  if ($('rdEditSides')) $('rdEditSides').addEventListener('click', function () {
    var r = findRecipe(recipeDetailId); if (!r) return;
    closeRecipeDetail(); openRecipeSheet(r);
    setTimeout(function () { var w = $('rSidesWrap'); if (w) w.scrollIntoView({ behavior: 'smooth', block: 'center' }); }, 80);
  });
  $('rCat').addEventListener('change', function () {
    var cur = [];
    if ($('rSidesList')) $('rSidesList').querySelectorAll('input[type="checkbox"]:checked').forEach(function (cb) { cur.push(cb.value); });
    renderRecipeSidesPicker(cur, editingRecipeId || '');
  });
  if ($('rSidesList')) $('rSidesList').addEventListener('change', function (e) {
    var lbl = e.target.closest('.sidecheck'); if (lbl) lbl.classList.toggle('on', e.target.checked);
  });
  $('recipeSearch').addEventListener('input', function () { recipeFilter.q = $('recipeSearch').value; renderRecipes(); });
  $('recipeStatusChips').addEventListener('click', function (e) { var b = e.target.closest('button'); if (!b) return; recipeFilter.status = b.getAttribute('data-v'); renderRecipes(); });
  $('recipeCatChips').addEventListener('click', function (e) { var b = e.target.closest('button'); if (!b) return; recipeFilter.cat = b.getAttribute('data-c'); renderRecipes(); });
  $('addRecipeBtn').addEventListener('click', function () { if (!online) { toast('Offline - connect to the PC to add recipes'); return; } openRecipeSheet(null); });
  $('recipeDetailX').addEventListener('click', closeRecipeDetail);
  $('rdClose').addEventListener('click', closeRecipeDetail);
  $('recipeDetail').addEventListener('click', function (e) {
    if (e.target === $('recipeDetail')) { closeRecipeDetail(); return; }
    var sideBtn = e.target.closest('[data-openside]');
    if (sideBtn) { openRecipeDetail(sideBtn.getAttribute('data-openside')); return; }
    var b = e.target.closest('[data-rlist]'); if (!b) return;
    var r = findRecipe(recipeDetailId); if (!r) return;
    var x = recipeIngredientStates(r)[Number(b.getAttribute('data-rlist'))];
    if (x) addRecipeIngredientsToShopping([x]);
  });
  $('rdAddMissing').addEventListener('click', function () {
    var r = findRecipe(recipeDetailId); if (!r) return;
    var list = recipeIngredientStates(r).filter(function (x) { return x.state !== 'have'; });
    if (list.length) addRecipeIngredientsToShopping(list);
  });
  $('rdEdit').addEventListener('click', function () { var r = findRecipe(recipeDetailId); if (!r) return; closeRecipeDetail(); openRecipeSheet(r); });
  $('rdRemove').addEventListener('click', function () {
    var r = findRecipe(recipeDetailId); if (!r) return;
    if (!online) { toast('Offline - connect to the PC to make changes'); return; }
    askConfirm({
      title: 'Delete "' + r.name + '"?',
      text: 'This will permanently remove this recipe. Your inventory is not changed.',
      okLabel: 'Delete',
      onConfirm: function () {
        api('DELETE', '/api/recipes/' + encodeURIComponent(r.id)).then(function () { closeRecipeDetail(); toast('Deleted "' + r.name + '"'); return load(); }).catch(recipeFail);
      }
    });
  });
  $('rAddIng').addEventListener('click', function () {
    $('rIngRows').insertAdjacentHTML('beforeend', ingRowHtml({}));
    var rows = $('rIngRows').querySelectorAll('.riname'); if (rows.length) rows[rows.length - 1].focus();
  });
  $('rIngRows').addEventListener('click', function (e) {
    var b = e.target.closest('.ridel'); if (!b) return;
    var row = b.closest('.ringedit'); if (row) row.remove();
  });
  $('recipeCancel').addEventListener('click', closeRecipeSheet);
  $('recipeSheet').addEventListener('click', function (e) { if (e.target === $('recipeSheet')) closeRecipeSheet(); });
  $('recipeForm').addEventListener('submit', function (e) {
    e.preventDefault();
    if (!online) { toast('Offline - connect to the PC to save recipes'); return; }
    var name = $('rName').value.trim();
    if (!name) { toast('Give the recipe a name'); $('rName').focus(); return; }
    var ings = [];
    $('rIngRows').querySelectorAll('.ringedit').forEach(function (row) {
      var n = row.querySelector('.riname').value.trim();
      if (!n) return;
      var pid = row.getAttribute('data-pid') || '';
      // if the typed name exactly matches an inventory item, link it by id
      var exact = (state.items || []).filter(function (it) { return norm(it.name) === norm(n); })[0];
      if (exact) pid = exact.id;
      ings.push({ name: n, amount: row.querySelector('.riamt').value.trim(), pantryItemId: pid });
    });
    var sideIds = [];
    if ($('rSidesList') && $('rCat').value !== 'Sides') {
      $('rSidesList').querySelectorAll('input[type="checkbox"]:checked').forEach(function (cb) { sideIds.push(cb.value); });
    }
    var existingR = editingRecipeId ? findRecipe(editingRecipeId) : null;
    var body = {
      name: name, category: $('rCat').value, servings: $('rServings').value.trim(),
      prepTime: $('rPrep').value.trim(), cookTime: $('rCook').value.trim(),
      ingredients: ings, directions: $('rDirections').value.trim(), notes: $('rNotes').value.trim(),
      favorite: $('rFav') ? $('rFav').checked : false,
      rating: existingR ? (existingR.rating || 0) : 0,
      sideIds: sideIds
    };
    $('recipeSave').disabled = true;
    var req = editingRecipeId ? api('PUT', '/api/recipes/' + encodeURIComponent(editingRecipeId), body) : api('POST', '/api/recipes', body);
    req.then(function (saved) {
      closeRecipeSheet();
      toast(editingRecipeId ? 'Saved' : 'Added "' + name + '"');
      return load().then(function () { if (saved && saved.id && view === 'recipes') openRecipeDetail(saved.id); });
    }).catch(recipeFail).then(function () { $('recipeSave').disabled = false; });
  });


  /* ---------- v21: start dates, urgent chores, notifications ---------- */
  function updateStartHint() {
    var f = $('cFreq').value;
    var h = $('cStartHint');
    if (!h) return;
    if (f === 'once') h.textContent = 'The day this chore is due. Leave blank for no due date.';
    else if ($('cStart').dataset.legacy === '1') h.textContent = 'Pick a date to start a fixed repeating cycle. A weekly chore started on a Thursday stays on Thursdays. Leave blank to keep this chore\'s current schedule.';
    else h.textContent = 'The day this chore is first due. It repeats from this date, so a weekly chore started on a Thursday stays on Thursdays.';
    $('cStartText').textContent = f === 'once' ? 'Due date' : 'Starts on';
  }
  $('cFreq').addEventListener('change', updateStartHint);

  function toggleUrgent(c) {
    if (!online) { toast('Offline - connect to the PC to change chores'); return; }
    api('POST', '/api/chores/' + encodeURIComponent(c.id) + '/urgent', { urgent: !c.urgent }).then(function () {
      toast(!c.urgent ? 'Marked urgent' : 'No longer urgent');
      return load();
    }).then(function () {
      if (!$('choreDetail').hidden && choreDetailId === c.id) openChoreDetail(c.id);
    }).catch(choreFail);
  }

  function otherMembers(me) {
    return members().filter(function (m) { return !me || m.toLowerCase() !== me.toLowerCase(); });
  }
  function notifyLabel() {
    var me = currentUser();
    var others = otherMembers(me);
    if (me && others.length === 1) return 'Notify ' + others[0];
    return 'Notify';
  }

  var notifyBusy = {};
  var notifyResults = {};
  var notifyUntil = {};
  function renderUrgentSection(list, dis) {
    var box = $('urgentSection');
    if (!box) return;
    if (!list.length) { box.hidden = true; box.innerHTML = ''; return; }
    box.hidden = false;
    var html = '<div class="urgenthead">&#9888; Urgent <span class="tbadge">' + list.length + '</span></div>';
    html += list.map(function (c) {
      var busy = notifyBusy[c.id] || (notifyUntil[c.id] && notifyUntil[c.id] > Date.now());
      return '<div class="urgentitem" data-id="' + esc(c.id) + '">' + choreCardHtml(c, dis) +
        '<div class="notifyrow"><button type="button" class="btn primary notifybtn" data-notify="' + esc(c.id) + '"' + (dis || (busy ? ' disabled' : '')) + '>' + esc(notifyLabel()) + '</button><span class="notifyresult muted" role="status" data-notifyresult="' + esc(c.id) + '">' + esc(notifyResults[c.id] || '') + '</span></div></div>';
    }).join('');
    box.innerHTML = html;
  }

  function setNotifyResult(id, text) {
    notifyResults[id] = text;
    var el = document.querySelector('[data-notifyresult="' + id + '"]');
    if (el) el.textContent = text;
    toast(text);
  }
  function updateNotifyButton(id) {
    var el = document.querySelector('[data-notify="' + id + '"]');
    if (el) el.disabled = !online || !!notifyBusy[id] || !!(notifyUntil[id] && notifyUntil[id] > Date.now());
  }
  function sendNotify(id, from, to) {
    if (notifyBusy[id] || (notifyUntil[id] && notifyUntil[id] > Date.now())) return;
    notifyBusy[id] = true;
    updateNotifyButton(id);
    var body = { from: from };
    if (to) body.to = to;
    var wait = 1500;
    api('POST', '/api/chores/' + encodeURIComponent(id) + '/notify', body, 25000).then(function (r) {
      var who = (r && r.to) || to || 'them';
      if (r && r.result === 'accepted') {
        wait = 60000;
        var text = 'Notification accepted for sending to ' + who + '.';
        if (r.failed) text += ' It could not be sent to ' + r.failed + (r.failed === 1 ? ' other phone.' : ' other phones.');
        setNotifyResult(id, text);
      } else if (r && r.result === 'nophone') setNotifyResult(id, who + ' has no phone set up for notifications yet.');
      else setNotifyResult(id, 'Could not send the notification to ' + who + '.');
    }).catch(function (e) {
      if (e.status === 429) { wait = 60000; setNotifyResult(id, e.message || 'Already sent a moment ago.'); }
      else if (e.status) {
        if (e.status === 502) wait = 5000;
        setNotifyResult(id, 'Could not send the notification: ' + e.message);
      }
      else setNotifyResult(id, 'Could not confirm the notification was sent. Check the connection to the PC.');
    }).then(function () {
      notifyBusy[id] = false;
      notifyUntil[id] = Date.now() + wait;
      updateNotifyButton(id);
      setTimeout(function () { updateNotifyButton(id); }, wait + 20);
    });
  }
  function askWho(title, text, choices, onPick) {
    var sheet = $('whoNotifySheet');
    $('whoNotifyTitle').textContent = title;
    $('whoNotifyText').textContent = text;
    $('whoNotifyBtns').innerHTML = choices.map(function (m) { return '<button type="button" class="btn secondary whobtn" data-who="' + esc(m) + '">' + esc(m) + '</button>'; }).join('');
    sheet.hidden = false;
    $('whoNotifyBtns').onclick = function (e) {
      var b = e.target.closest('[data-who]'); if (!b) return;
      sheet.hidden = true;
      onPick(b.getAttribute('data-who'));
    };
  }
  function startNotify(id) {
    var me = currentUser();
    if (!me) {
      askWho('Who is sending?', 'Pick your name so the notification goes to the other person.', members(), function (who) {
        var others = otherMembers(who);
        if (others.length === 1) sendNotify(id, who, others[0]);
        else if (others.length > 1) askWho('Notify who?', 'Choose who should get this notification.', others, function (to) { sendNotify(id, who, to); });
        else toast('There is no one else in the household to notify.');
      });
      return;
    }
    var others = otherMembers(me);
    if (others.length === 1) sendNotify(id, me, others[0]);
    else if (others.length > 1) askWho('Notify who?', 'Choose who should get this notification.', others, function (to) { sendNotify(id, me, to); });
    else toast('There is no one else in the household to notify.');
  }

  $('urgentSection').addEventListener('click', function (e) {
    var nb = e.target.closest('[data-notify]');
    if (nb) { startNotify(nb.getAttribute('data-notify')); return; }
    var sb = e.target.closest('[data-starter]');
    if (sb) return;
    var t = e.target.closest('[data-cact]'); if (!t) return;
    var card = t.closest('.chore'); if (!card) return;
    var c = findChore(card.getAttribute('data-id')); if (!c) return;
    var act = t.getAttribute('data-cact');
    if (act === 'detail') openChoreDetail(c.id);
    else if (act === 'urgent') toggleUrgent(c);
    else if (act === 'done') {
      if (isDoneRecurring(c) || isCompletedOnce(c)) { if (c.hasPrev) undoChoreDone(c, 'undo'); return; }
      if (isWaitingNext(c)) return;
      markChoreDone(c);
    } else if (act === 'claim') claimChore(c);
    else if (act === 'undo') undoChoreDone(c, 'undo');
    else if (act === 'uncomplete') undoChoreDone(c, 'uncomplete');
  });
  $('choreList').addEventListener('click', function (e) {
    var t = e.target.closest('[data-cact="urgent"]'); if (!t) return;
    var card = t.closest('.chore'); if (!card) return;
    var c = findChore(card.getAttribute('data-id')); if (!c) return;
    toggleUrgent(c);
  });
  $('whoNotifyCancel').addEventListener('click', function () { $('whoNotifySheet').hidden = true; });

  /* notifications on this phone */
  function b64ToBytes(s) {
    var pad = '='.repeat((4 - s.length % 4) % 4);
    var raw = atob((s + pad).replace(/-/g, '+').replace(/_/g, '/'));
    var out = new Uint8Array(raw.length);
    for (var i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out;
  }
  function isIos() { return /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1); }
  function isStandalone() { return (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) || window.navigator.standalone === true; }
  function pushSupported() { return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window; }
  function setNotifyStatus(t) { var el = $('notifyStatus'); if (el) el.textContent = t; }
  var blockedNotifyText = 'Notifications are blocked for Household Manager. Allow them in your phone or browser settings, then close and reopen the app. On Android, open Chrome, tap the three-dot menu > Settings > Site settings > Notifications, and allow this site; also check Android Settings > Apps > Chrome (or Household Manager) > Notifications. On iPhone, open Settings > Notifications > Household Manager and turn on Allow Notifications.';
  var pushChain = Promise.resolve();
  var pushBusy = false;
  function queuePush(fn) {
    var next = pushChain.then(fn, fn);
    pushChain = next.catch(function () {});
    return next;
  }
  function getPushSub() {
    return navigator.serviceWorker.ready.then(function (reg) { return reg.pushManager.getSubscription(); });
  }
  function savePushSub(sub, person) {
    var json = sub.toJSON ? sub.toJSON() : {};
    var body = { endpoint: sub.endpoint, person: person };
    if (json.keys) body.keys = json.keys;
    return api('POST', '/api/push/subscribe', body);
  }
  var notifyRefreshSeq = 0;
  function refreshNotifySettings() {
    var seq = ++notifyRefreshSeq;
    var onBtn = $('notifyOnBtn'), offBtn = $('notifyOffBtn'), testBtn = $('notifyTestBtn');
    if (!onBtn) return;
    onBtn.hidden = false; offBtn.hidden = true; testBtn.hidden = true;
    if (isIos() && !isStandalone()) {
      setNotifyStatus('On iPhone (iOS 16.4 or later), notifications only work after Household Manager is added to the Home Screen. In Safari, tap Share, then Add to Home Screen, then open it from the Home Screen icon and turn notifications on here.');
      onBtn.hidden = true;
      return;
    }
    if (!window.isSecureContext) { setNotifyStatus('Notifications need the secure https address.'); onBtn.hidden = true; return; }
    if (!pushSupported()) { setNotifyStatus('This browser cannot receive notifications.'); onBtn.hidden = true; return; }
    if (Notification.permission === 'denied') {
      setNotifyStatus(blockedNotifyText);
      onBtn.hidden = true;
      getPushSub().then(function (sub) {
        if (seq !== notifyRefreshSeq || !sub) return;
        return api('POST', '/api/push/status', { endpoint: sub.endpoint }).then(function (st) {
          if (seq === notifyRefreshSeq && st && st.subscribed) offBtn.hidden = false;
        });
      }).catch(function () {});
      return;
    }
    var me = currentUser();
    pushChain.then(getPushSub).then(function (sub) {
      if (seq !== notifyRefreshSeq) return;
      if (!sub) {
        setNotifyStatus(me ? 'Notifications are off on this phone.' : "Notifications are off. Pick who is using this phone first, under Who's using this device?");
        return;
      }
      return api('POST', '/api/push/status', { endpoint: sub.endpoint }).then(function (st) {
        if (seq !== notifyRefreshSeq) return;
        if (st && st.subscribed) {
          setNotifyStatus('Notifications are on for ' + (st.person || 'this phone') + '.');
          onBtn.hidden = true; offBtn.hidden = false; testBtn.hidden = Notification.permission !== 'granted';
          if (!me || !st.person || st.person.toLowerCase() !== me.toLowerCase()) syncPushPerson().then(refreshNotifySettings);
        } else {
          setNotifyStatus('Notifications are off on this phone.');
        }
      });
    }).catch(function () { if (seq === notifyRefreshSeq) setNotifyStatus('Could not check notifications on this phone.'); });
  }
  function syncPushPerson() {
    if (!pushSupported()) return Promise.resolve();
    return queuePush(function () {
      return getPushSub().then(function (sub) {
        var me = currentUser();
        if (!sub) return;
        return Promise.resolve().then(function () {
          if (!me) return api('POST', '/api/push/unsubscribe', { endpoint: sub.endpoint });
          if (Notification.permission !== 'granted') return;
          return savePushSub(sub, me);
        });
      });
    }).catch(function () {
      if (!$('settingsSheet').hidden) setNotifyStatus('Could not update which person this phone receives notifications for. Check the connection to the PC.');
    });
  }

  $('notifyOnBtn').addEventListener('click', function () {
    var me = currentUser();
    if (!me) {
      var msg = "Pick who is using this phone first, under Who's using this device?";
      setNotifyStatus(msg); toast(msg);
      var t = $('deviceUserTitle'); if (t) t.scrollIntoView({ block: 'start' });
      return;
    }
    if (!pushSupported() || pushBusy) return;
    pushBusy = true;
    $('notifyOnBtn').disabled = true;
    // Request permission directly from the tap, as iPhone requires.
    var permission;
    try {
      permission = new Promise(function (resolve, reject) {
        var result = Notification.requestPermission(resolve);
        if (result && typeof result.then === 'function') result.then(resolve, reject);
      });
    } catch (e) { permission = Promise.reject(e); }
    permission.then(function (perm) {
      if (perm !== 'granted') {
        refreshNotifySettings();
        if (perm === 'denied') setNotifyStatus(blockedNotifyText);
        else setNotifyStatus('Notification permission was not granted.');
        return;
      }
      return api('GET', '/api/push/key').then(function (k) {
        return queuePush(function () {
          return navigator.serviceWorker.ready.then(function (reg) {
            var key = b64ToBytes(k.publicKey);
            function subscribe() { return reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key }); }
            return reg.pushManager.getSubscription().then(function (sub) {
              if (!sub) return subscribe();
              var current = sub.options && sub.options.applicationServerKey;
              if (current) {
                var arr = new Uint8Array(current);
                if (arr.length !== key.length || arr.some(function (v, i) { return v !== key[i]; })) {
                  var old = sub.endpoint;
                  return sub.unsubscribe().then(function () {
                    return api('POST', '/api/push/unsubscribe', { endpoint: old }).catch(function () {});
                  }).then(subscribe);
                }
              }
              return sub;
            }).then(function (sub) {
              var person = currentUser();
              if (!person) throw new Error('Pick who is using this phone first');
              return savePushSub(sub, person).then(function () {
                toast('Notifications on for ' + person);
              }).catch(function (e) {
                return sub.unsubscribe().catch(function () {}).then(function () { throw e; });
              });
            });
          });
        });
      }).then(function () { return pushChain; }).then(refreshNotifySettings);
    }).catch(function (e) { setNotifyStatus('Could not turn on notifications: ' + (e && e.message ? e.message : 'error')); })
      .then(function () { pushBusy = false; $('notifyOnBtn').disabled = false; });
  });
  $('notifyOffBtn').addEventListener('click', function () {
    if (pushBusy) return;
    pushBusy = true;
    queuePush(function () {
      return getPushSub().then(function (sub) {
        if (!sub) return;
        var ep = sub.endpoint;
        return api('POST', '/api/push/unsubscribe', { endpoint: ep }).then(function () {
          return sub.unsubscribe();
        });
      });
    }).then(function () { toast('Notifications off on this phone'); refreshNotifySettings(); })
      .catch(function () { setNotifyStatus('Could not turn off notifications. Check the connection to the PC and try again.'); })
      .then(function () { pushBusy = false; });
  });
  $('notifyTestBtn').addEventListener('click', function () {
    var btn = $('notifyTestBtn');
    if (btn.disabled || pushBusy) return;
    btn.disabled = true;
    getPushSub().then(function (sub) {
      if (!sub) { toast('Turn notifications on first'); refreshNotifySettings(); return; }
      setNotifyStatus('Sending a test notification...');
      return api('POST', '/api/push/test', { endpoint: sub.endpoint }, 25000).then(function (r) {
        if (r && r.result === 'accepted') {
          var text = 'Test accepted for sending to this phone.';
          setNotifyStatus(text); toast(text);
        } else if (r && r.result === 'expired') {
          setNotifyStatus('This phone is no longer registered. Turn notifications on again.');
          refreshNotifySettings();
        } else { setNotifyStatus('The test could not be sent.'); toast('The test could not be sent.'); }
      });
    }).catch(function (e) {
      var text = 'The test could not be sent' + (e && e.message ? ': ' + e.message : '');
      setNotifyStatus(text); toast(text);
    }).then(function () { setTimeout(function () { btn.disabled = false; }, 3000); });
  });

  var _setCurrentUser = setCurrentUser;
  setCurrentUser = function (name) {
    _setCurrentUser(name);
    var change = syncPushPerson();
    change.then(function () { if (!$('settingsSheet').hidden) refreshNotifySettings(); });
  };
  var _openSettings = openSettings;
  openSettings = function () { _openSettings(); refreshNotifySettings(); };

  window.addEventListener('hashchange', function () {
    if (location.hash === '#chores') setView('chores');
  });
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('message', function (e) {
      if (e.data && e.data.type === 'open-chores') setView('chores');
    });
  }

  if ('serviceWorker' in navigator) { window.addEventListener('load', function () {
    navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).then(function () {
      if (!pushSupported()) return;
      return getPushSub().then(function (sub) {
        if (!sub) return;
        return api('POST', '/api/push/status', { endpoint: sub.endpoint }).then(function (st) {
          var me = currentUser();
          if (st && st.subscribed) return syncPushPerson();
        });
      });
    }).catch(function () {});
  }); }


  /* ---------- v22: meal plan, cooked-it pantry deduction, android back button ---------- */
  var mpMode = 'week';
  var mpAnchor = (function () {
    var d = new Date();
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  })();
  var mpPickerState = null;
  var mpCookedMealId = null;
  var mpCookedRating = 0;
  var mpCookedDeductions = [];

  function mpToday() {
    var d = new Date();
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }
  function mpParseYmd(s) {
    var p = String(s || '').split('-');
    return new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2]));
  }
  function mpFmtYmd(d) {
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }
  function mpAddDays(ymd, n) {
    var d = mpParseYmd(ymd);
    d.setDate(d.getDate() + n);
    return mpFmtYmd(d);
  }
  function mpStartOfWeek(ymd) {
    var d = mpParseYmd(ymd);
    d.setDate(d.getDate() - d.getDay()); // Sunday
    return mpFmtYmd(d);
  }
  function mpWeekDates(anchor) {
    var s = mpStartOfWeek(anchor), out = [];
    for (var i = 0; i < 7; i++) out.push(mpAddDays(s, i));
    return out;
  }
  function mpFmtDayLabel(ymd) {
    var d = mpParseYmd(ymd);
    return d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
  }
  function mpSlotLabel(slot) {
    return slot === 'breakfast' ? 'Breakfast' : slot === 'lunch' ? 'Lunch' : 'Dinner';
  }
  function mealPlan() { return Array.isArray(state.mealPlan) ? state.mealPlan : []; }
  function findMeal(id) { var l = mealPlan(); for (var i = 0; i < l.length; i++) if (l[i].id === id) return l[i]; return null; }
  function mealsFor(date, slot) {
    return mealPlan().filter(function (m) { return m.date === date && (!slot || m.slot === slot); });
  }
  function mealDisplayName(m) {
    var r = m.recipeId ? findRecipe(m.recipeId) : null;
    return r ? r.name : (m.title || 'Planned meal');
  }

  function renderMealPlan() {
    var today = mpToday();
    var thisWeek = mpWeekDates(today);
    var thisWeekCount = mealPlan().filter(function (m) { return thisWeek.indexOf(m.date) >= 0; }).length;
    var badge = $('mealBadge');
    if (badge) { badge.textContent = thisWeekCount; badge.hidden = thisWeekCount === 0; }
    if (view !== 'mealplan') return;
    $('mpModeWeek').classList.toggle('on', mpMode === 'week');
    $('mpModeMonth').classList.toggle('on', mpMode === 'month');
    var body = $('mealPlanBody');
    if (mpMode === 'week') {
      var days = mpWeekDates(mpAnchor);
      var d0 = mpParseYmd(days[0]), d6 = mpParseYmd(days[6]);
      var sameMo = d0.getMonth() === d6.getMonth();
      $('mpRangeLabel').textContent = d0.toLocaleDateString([], { month: 'short', day: 'numeric' }) + ' – ' +
        d6.toLocaleDateString([], sameMo ? { day: 'numeric' } : { month: 'short', day: 'numeric' });
      var weekMeals = mealPlan().filter(function (m) { return days.indexOf(m.date) >= 0; });
      $('mpWeekSummary').textContent = weekMeals.length ? (weekMeals.length + ' meal' + (weekMeals.length === 1 ? '' : 's') + ' planned this week') : 'No meals planned this week';
      $('mpBuildShop').disabled = !online || weekMeals.length === 0;
      body.innerHTML = days.map(function (ymd) {
        var isToday = ymd === today;
        var dinners = mealsFor(ymd, 'dinner');
        var breakfasts = mealsFor(ymd, 'breakfast');
        var lunches = mealsFor(ymd, 'lunch');
        function renderSlotCard(m) {
          var r = m.recipeId ? findRecipe(m.recipeId) : null;
          var sides = (Array.isArray(m.sideIds) ? m.sideIds : []).map(findRecipe).filter(Boolean);
          var sum = r ? recipeSummary(r) : null;
          var cooked = !!m.cookedAt;
          var sideHtml = sides.map(function (s) { return '<span class="sidechip sm">+ ' + esc(s.name) + '</span>'; }).join('');
          var cookedRating = m.rating > 0 ? ' ' + starsText(m.rating) : '';
          return '<div class="mpslot ' + esc(m.slot) + (cooked ? ' cooked' : '') + '" data-mid="' + esc(m.id) + '">' +
            '<div class="mpslothead"><span class="mpslotlbl">' + mpSlotLabel(m.slot) + '</span>' +
            (r && r.favorite ? '<span class="rstar">&#9733; Favorite</span>' : '') +
            (r && r.rating > 0 && !cooked ? '<span class="rstar">' + starsText(r.rating) + '</span>' : '') +
            '</div>' +
            '<div class="mpmealtitle" data-mpedit="' + esc(m.id) + '">' + esc(mealDisplayName(m)) + '</div>' +
            '<div class="mpmealmeta">' + (sum ? availPill(sum) : '') + sideHtml + '</div>' +
            (m.notes ? '<div class="mpmealnotes">' + esc(m.notes) + '</div>' : '') +
            '<div class="mpmealbtns">' +
            (cooked
              ? '<span class="mpcookedtag">&#10003; Cooked' + cookedRating + '</span>'
              : '<button type="button" class="mpbtn cook" data-mpcook="' + esc(m.id) + '"' + (online ? '' : ' disabled') + '>Cooked it</button>') +
            (r ? '<button type="button" class="mpbtn" data-mpopen="' + esc(r.id) + '">Recipe</button>' : '') +
            '<button type="button" class="mpbtn" data-mpedit="' + esc(m.id) + '"' + (online ? '' : ' disabled') + '>Edit</button>' +
            '<button type="button" class="mpbtn del" data-mpdel="' + esc(m.id) + '" aria-label="Remove meal"' + (online ? '' : ' disabled') + '>&times;</button>' +
            '</div></div>';
        }
        var html = '<div class="mpday' + (isToday ? ' today' : '') + '" data-date="' + ymd + '">';
        html += '<div class="mpdayhead"><span class="mpdayname">' + esc(mpFmtDayLabel(ymd)) + '</span>' + (isToday ? '<span class="mptodaypill">Today</span>' : '') + '</div>';
        if (breakfasts.length) html += breakfasts.map(renderSlotCard).join('');
        if (lunches.length) html += lunches.map(renderSlotCard).join('');
        if (dinners.length) html += dinners.map(renderSlotCard).join('');
        else html += '<button type="button" class="mpempty" data-mpadd="' + ymd + '" data-slot="dinner"' + (online ? '' : ' disabled') + '>+ Plan dinner</button>';
        var extras = [];
        if (!breakfasts.length) extras.push('<button type="button" class="mpaddmini" data-mpadd="' + ymd + '" data-slot="breakfast"' + (online ? '' : ' disabled') + '>+ Breakfast</button>');
        if (!lunches.length) extras.push('<button type="button" class="mpaddmini" data-mpadd="' + ymd + '" data-slot="lunch"' + (online ? '' : ' disabled') + '>+ Lunch</button>');
        if (dinners.length) extras.push('<button type="button" class="mpaddmini" data-mpadd="' + ymd + '" data-slot="dinner"' + (online ? '' : ' disabled') + '>+ Another dinner</button>');
        if (extras.length) html += '<div class="mpextras">' + extras.join('') + '</div>';
        html += '</div>';
        return html;
      }).join('');
    } else {
      var ref = mpParseYmd(mpAnchor);
      var yr = ref.getFullYear(), mo = ref.getMonth();
      $('mpRangeLabel').textContent = ref.toLocaleDateString([], { month: 'long', year: 'numeric' });
      var first = new Date(yr, mo, 1);
      var gridStart = new Date(yr, mo, 1 - first.getDay());
      var daysInMonth = new Date(yr, mo + 1, 0).getDate();
      var totalCells = Math.ceil((first.getDay() + daysInMonth) / 7) * 7;
      var moPrefix = yr + '-' + String(mo + 1).padStart(2, '0') + '-';
      var moCount = mealPlan().filter(function (m) { return m.date.indexOf(moPrefix) === 0; }).length;
      $('mpWeekSummary').textContent = moCount + ' meal' + (moCount === 1 ? '' : 's') + ' planned in ' + ref.toLocaleDateString([], { month: 'long' });
      $('mpBuildShop').disabled = !online || mealPlan().filter(function (m) { return mpWeekDates(mpAnchor).indexOf(m.date) >= 0; }).length === 0;
      var dows = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
      var cells = dows.map(function (w) { return '<div class="mpdow">' + w + '</div>'; });
      for (var i = 0; i < totalCells; i++) {
        var cd = new Date(gridStart.getFullYear(), gridStart.getMonth(), gridStart.getDate() + i);
        var ymd = mpFmtYmd(cd);
        var inMo = cd.getMonth() === mo;
        var dayMeals = mealsFor(ymd);
        var mealBadges = dayMeals.slice(0, 2).map(function (m) {
          return '<div class="mpcellmeal' + (m.cookedAt ? ' cooked' : '') + '">' + esc(mealDisplayName(m)) + '</div>';
        }).join('');
        if (dayMeals.length > 2) mealBadges += '<div class="mpcellmore">+' + (dayMeals.length - 2) + ' more</div>';
        cells.push('<button type="button" class="mpcell' + (inMo ? '' : ' other') + (ymd === today ? ' today' : '') + '" data-mpday="' + ymd + '">' +
          '<span class="mpcellnum">' + cd.getDate() + '</span>' + mealBadges + '</button>');
      }
      body.innerHTML = '<div class="mpmonthgrid">' + cells.join('') + '</div>';
    }
  }

  function renderPickerRecipes() {
    if (!mpPickerState) return;
    var q = norm($('mpSearch').value);
    var all = recipes().filter(function (r) {
      if (!q) return true;
      var hay = norm(r.name + ' ' + displayCategory(r.category) + ' ' + (r.ingredients || []).map(function (g) { return g.name; }).join(' '));
      return q.split(/\s+/).every(function (w) { return hay.indexOf(w) >= 0; });
    });
    function sortRec(a, b) {
      if ((b.rating || 0) !== (a.rating || 0)) return (b.rating || 0) - (a.rating || 0);
      return norm(a.name).localeCompare(norm(b.name));
    }
    var favs = all.filter(function (r) { return !!r.favorite; }).sort(sortRec);
    var others = all.filter(function (r) { return !r.favorite; }).sort(sortRec);
    function rowHtml(r) {
      var sum = recipeSummary(r);
      var on = mpPickerState.recipeId === r.id;
      var sidesCount = (Array.isArray(r.sideIds) ? r.sideIds : []).map(findRecipe).filter(Boolean).length;
      return '<div class="mprow' + (on ? ' on' : '') + '" role="option" aria-selected="' + (on ? 'true' : 'false') + '" data-pickr="' + esc(r.id) + '">' +
        '<div class="mprowmain"><div class="mprowname">' + (r.favorite ? '&#9733; ' : '') + esc(r.name) + '</div>' +
        '<div class="mprowmeta">' + availPill(sum) +
        (r.rating > 0 ? '<span class="rstar">' + starsText(r.rating) + '</span>' : '') +
        (r.category ? '<span class="badge">' + esc(displayCategory(r.category)) + '</span>' : '') +
        (sidesCount ? '<span class="badge">' + sidesCount + ' side' + (sidesCount === 1 ? '' : 's') + '</span>' : '') +
        '</div></div></div>';
    }
    var html = '';
    if (favs.length) html += '<div class="mpgrp">&#9733; Favorites</div>' + favs.map(rowHtml).join('');
    if (others.length) html += '<div class="mpgrp">' + (favs.length ? 'All recipes' : 'Recipes') + '</div>' + others.map(rowHtml).join('');
    if (!html) html = '<div class="empty" style="padding:18px">No matching recipes.</div>';
    $('mpRecipeList').innerHTML = html;
  }

  function renderPickerSides() {
    if (!mpPickerState) return;
    var sides = sideRecipes(mpPickerState.recipeId);
    var wrap = $('mpSidesWrap');
    if (!sides.length) { wrap.hidden = true; return; }
    wrap.hidden = false;
    var sel = mpPickerState.sideIds || [];
    $('mpSidesList').innerHTML = sides.map(function (s) {
      var chk = sel.indexOf(s.id) >= 0;
      return '<label class="sidecheck' + (chk ? ' on' : '') + '"><input type="checkbox" value="' + esc(s.id) + '"' + (chk ? ' checked' : '') + '><span>' + esc(s.name) + '</span></label>';
    }).join('');
  }

  function openMealPicker(date, slot, existing) {
    mpPickerState = {
      id: existing ? existing.id : null,
      date: existing ? existing.date : date,
      slot: existing ? existing.slot : (slot || 'dinner'),
      recipeId: existing ? (existing.recipeId || '') : '',
      sideIds: existing && Array.isArray(existing.sideIds) ? existing.sideIds.slice() : []
    };
    $('mpPickerTitle').textContent = (existing ? 'Edit ' : 'Plan ') + mpSlotLabel(mpPickerState.slot) + ' · ' + mpFmtDayLabel(mpPickerState.date);
    $('mpSearch').value = '';
    $('mpCustomTitle').value = (existing && !existing.recipeId) ? (existing.title || '') : '';
    $('mpNotes').value = existing ? (existing.notes || '') : '';
    $('mpDelete').hidden = !existing;
    renderPickerRecipes();
    renderPickerSides();
    $('mealPickerSheet').hidden = false;
  }
  function closeMealPicker() { $('mealPickerSheet').hidden = true; mpPickerState = null; }

  function buildWeekShoppingList() {
    if (!online) { toast('Offline - connect to the PC to update the shopping list'); return; }
    var days = mpWeekDates(mpAnchor);
    var meals = mealPlan().filter(function (m) { return days.indexOf(m.date) >= 0 && !m.cookedAt; });
    if (!meals.length) { toast('No upcoming meals planned for this week'); return; }
    var recipeList = [];
    var seenR = {};
    meals.forEach(function (m) {
      if (m.recipeId && !seenR[m.recipeId]) { var r = findRecipe(m.recipeId); if (r) { seenR[m.recipeId] = true; recipeList.push(r); } }
      (Array.isArray(m.sideIds) ? m.sideIds : []).forEach(function (sid) {
        if (!seenR[sid]) { var sr = findRecipe(sid); if (sr) { seenR[sid] = true; recipeList.push(sr); } }
      });
    });
    if (!recipeList.length) { toast('Planned meals have no linked recipes to check'); return; }
    var toAdd = [];
    var seenKey = {};
    var alreadyOn = 0;
    recipeList.forEach(function (r) {
      recipeIngredientStates(r).forEach(function (x) {
        if (x.state === 'ignored' || x.state === 'have' || x.state === 'low') return;
        var nm = x.item ? x.item.name : x.ing.name;
        var pid = x.item ? x.item.id : '';
        var key = pid ? ('id:' + pid) : ('n:' + norm(nm));
        if (seenKey[key]) return;
        seenKey[key] = true;
        if (onShoppingByName(nm, pid)) { alreadyOn++; return; }
        toAdd.push({ name: nm, pantryItemId: pid, qty: x.ing.amount || '' });
      });
    });
    if (!toAdd.length) {
      toast(alreadyOn ? ('All ' + alreadyOn + ' missing ingredient' + (alreadyOn === 1 ? ' is' : 's are') + ' already on the shopping list') : 'You already have everything for this week\'s meals!');
      return;
    }
    $('mpBuildShop').disabled = true;
    var added = 0, dup = alreadyOn;
    var chain = Promise.resolve();
    toAdd.forEach(function (item) {
      chain = chain.then(function () {
        return api('POST', '/api/shopping', item).then(function (res) {
          if (res && res.duplicate) dup++; else added++;
        });
      });
    });
    chain.then(function () { return load(); }).then(function () {
      toast(added ? ('Added ' + added + ' missing ingredient' + (added === 1 ? '' : 's') + ' to Shopping' + (dup ? ' (' + dup + ' already on list)' : '')) : 'Already on the shopping list');
    }).catch(shopFail).then(function () { $('mpBuildShop').disabled = false; });
  }

  /* Smart quantity parser & unit converter for Cooked it */
  function parseAmount(raw) {
    var s = String(raw || '').trim().toLowerCase();
    if (!s) return null;
    if (/to taste|as needed|pinch|dash|optional|splash|handful|for serving/.test(s)) return null;
    var uni = { '½': ' 1/2', '¼': ' 1/4', '¾': ' 3/4', '⅓': ' 1/3', '⅔': ' 2/3', '⅛': ' 1/8', '⅜': ' 3/8', '⅝': ' 5/8', '⅞': ' 7/8' };
    Object.keys(uni).forEach(function (k) { s = s.split(k).join(uni[k]); });
    s = s.replace(/^about\s+|^approx\.?\s+|^~\s*/i, '').trim();
    var m = s.match(/^(\d+(?:\.\d+)?)\s+(\d+)\/(\d+)(.*)$/);
    var qty = null, rest = '';
    if (m) { qty = Number(m[1]) + Number(m[2]) / Number(m[3]); rest = m[4]; }
    else if ((m = s.match(/^(\d+)\/(\d+)(.*)$/))) { qty = Number(m[1]) / Number(m[2]); rest = m[3]; }
    else if ((m = s.match(/^(\d+(?:\.\d+)?)\s*(?:-|to)\s*(\d+(?:\.\d+)?)(.*)$/))) { qty = (Number(m[1]) + Number(m[2])) / 2; rest = m[3]; }
    else if ((m = s.match(/^(\d+(?:\.\d+)?)(.*)$/))) { qty = Number(m[1]); rest = m[2]; }
    if (qty === null || !isFinite(qty) || qty <= 0) return null;
    var u = rest.trim().replace(/^\([^)]*\)\s*/, '').split(/[\s,;]+/)[0] || '';
    return { qty: qty, unit: normUnit(u) };
  }
  function normUnit(u) {
    u = String(u || '').toLowerCase().replace(/\.$/, '');
    if (/^(c|cup|cups)$/.test(u)) return 'cup';
    if (/^(tbsp|tbs|tablespoon|tablespoons)$/.test(u)) return 'tbsp';
    if (/^(tsp|teaspoon|teaspoons)$/.test(u)) return 'tsp';
    if (/^(floz|fl|fluid)$/.test(u)) return 'floz';
    if (/^(pt|pint|pints)$/.test(u)) return 'pt';
    if (/^(qt|quart|quarts)$/.test(u)) return 'qt';
    if (/^(gal|gallon|gallons)$/.test(u)) return 'gal';
    if (/^(lb|lbs|pound|pounds)$/.test(u)) return 'lb';
    if (/^(oz|ounce|ounces)$/.test(u)) return 'oz';
    if (/^(can|cans)$/.test(u)) return 'can';
    if (/^(pack|packs|pkg|package|packages)$/.test(u)) return 'pack';
    if (/^(box|boxes)$/.test(u)) return 'box';
    if (/^(bag|bags)$/.test(u)) return 'bag';
    if (/^(jar|jars)$/.test(u)) return 'jar';
    if (/^(bottle|bottles)$/.test(u)) return 'bottle';
    if (/^(loaf|loaves)$/.test(u)) return 'loaf';
    if (/^(slice|slices)$/.test(u)) return 'slice';
    if (/^(clove|cloves)$/.test(u)) return 'clove';
    if (/^(stalk|stalks)$/.test(u)) return 'stalk';
    if (/^(head|heads)$/.test(u)) return 'head';
    if (/^(each|ea|whole|piece|pieces|ct|count|egg|eggs|large|medium|small)$/.test(u)) return 'each';
    return u;
  }
  var VOL_IN_TSP = { tsp: 1, tbsp: 3, floz: 6, cup: 48, pt: 96, qt: 192, gal: 768 };
  var WT_IN_OZ = { oz: 1, lb: 16 };
  function cupsPerLbForItem(name) {
    var n = norm(name);
    if (n.indexOf('powdered sugar') >= 0 || n.indexOf('confectioner') >= 0) return 3.75;
    if (n.indexOf('sugar') >= 0) return 2.25;
    if (n.indexOf('flour') >= 0) return 3.75;
    if (n.indexOf('rice') >= 0) return 2.35;
    return null;
  }
  function convertUnit(qty, fromU, toU, itemName) {
    if (!fromU && (!toU || toU === 'each')) return qty;
    if (fromU === 'each' && (!toU || toU === 'each')) return qty;
    if (fromU === toU && fromU) return qty;
    if (VOL_IN_TSP[fromU] && VOL_IN_TSP[toU]) return qty * (VOL_IN_TSP[fromU] / VOL_IN_TSP[toU]);
    if (WT_IN_OZ[fromU] && WT_IN_OZ[toU]) return qty * (WT_IN_OZ[fromU] / WT_IN_OZ[toU]);
    var cpl = cupsPerLbForItem(itemName);
    if (cpl) {
      if (WT_IN_OZ[fromU] && VOL_IN_TSP[toU]) {
        var lbs = (qty * WT_IN_OZ[fromU]) / 16;
        return lbs * cpl * (48 / VOL_IN_TSP[toU]);
      }
      if (VOL_IN_TSP[fromU] && WT_IN_OZ[toU]) {
        var cups = (qty * VOL_IN_TSP[fromU]) / 48;
        return (cups / cpl) * (16 / WT_IN_OZ[toU]);
      }
    }
    return null;
  }
  function roundQty(n) { return Math.round(n * 100) / 100; }

  function updateCookedStars(n) {
    mpCookedRating = n;
    $('cookedStars').querySelectorAll('button[data-star]').forEach(function (b) {
      var s = Number(b.getAttribute('data-star'));
      var on = s <= n;
      b.classList.toggle('on', on);
      b.innerHTML = on ? '&#9733;' : '&#9734;';
    });
    $('cookedRatingText').textContent = n ? (n + ' / 5') : 'Tap to rate';
  }

  function openCookedSheet(mealId) {
    var m = findMeal(mealId); if (!m) return;
    mpCookedMealId = mealId;
    var mainR = m.recipeId ? findRecipe(m.recipeId) : null;
    var sides = (Array.isArray(m.sideIds) ? m.sideIds : []).map(findRecipe).filter(Boolean);
    var titleBits = [mealDisplayName(m)].concat(sides.map(function (s) { return s.name; }));
    $('cookedMealName').textContent = titleBits.join(' + ');
    updateCookedStars(m.rating || (mainR ? (mainR.rating || 0) : 0));
    if ($('cookedFavWrap')) {
      $('cookedFavWrap').hidden = !mainR;
      $('cookedFav').checked = !!(mainR && mainR.favorite);
    }
    var recs = [];
    if (mainR) recs.push(mainR);
    sides.forEach(function (s) { recs.push(s); });

    var byItem = {};
    var skipped = [];
    recs.forEach(function (r) {
      (Array.isArray(r.ingredients) ? r.ingredients : []).forEach(function (ing) {
        if (isIgnoredIngredient(ing)) return;
        var it = matchIngredient(ing);
        if (!it) { skipped.push(ing.name + ' (not in pantry)'); return; }
        if (it.quantity == null || it.quantity === '') { skipped.push(it.name + ' (no numeric quantity tracked)'); return; }
        var parsed = parseAmount(ing.amount);
        if (!parsed) { skipped.push(it.name + (ing.amount ? ' ("' + ing.amount + '" could not be parsed)' : ' (no amount listed)')); return; }
        var pUnit = normUnit(it.unit);
        var conv = convertUnit(parsed.qty, parsed.unit, pUnit, it.name);
        if (conv === null && it.sizeAmount && it.sizeUnit) {
          var inSize = convertUnit(parsed.qty, parsed.unit, normUnit(it.sizeUnit), it.name);
          if (inSize !== null && Number(it.sizeAmount) > 0) conv = inSize / Number(it.sizeAmount);
        }
        if (conv === null) {
          skipped.push(it.name + ' (recipe: ' + (ing.amount || '?') + ', pantry: ' + (it.unit || 'count') + ')');
          return;
        }
        var d = roundQty(conv);
        if (d <= 0) return;
        if (!byItem[it.id]) byItem[it.id] = { id: it.id, name: it.name, unit: it.unit || '', delta: 0 };
        byItem[it.id].delta = roundQty(byItem[it.id].delta + d);
      });
    });

    mpCookedDeductions = Object.keys(byItem).map(function (k) { return byItem[k]; });
    $('cookedDeductList').innerHTML = mpCookedDeductions.length ? mpCookedDeductions.map(function (d, i) {
      return '<label class="deductrow"><input type="checkbox" data-di="' + i + '" checked><span>' + esc(d.name) + '</span><span class="deductamt">&minus;' + d.delta + (d.unit ? ' ' + esc(d.unit) : '') + '</span></label>';
    }).join('') : '<p class="muted" style="margin:4px 0">No automatic pantry deductions for this meal.</p>';

    var uniqSkipped = skipped.filter(function (s, idx) { return skipped.indexOf(s) === idx; });
    $('cookedSkippedWrap').hidden = uniqSkipped.length === 0;
    $('cookedSkippedList').innerHTML = uniqSkipped.map(function (s) { return '<div>&bull; ' + esc(s) + '</div>'; }).join('');
    $('cookedSheet').hidden = false;
  }
  function closeCookedSheet() { $('cookedSheet').hidden = true; mpCookedMealId = null; mpCookedDeductions = []; }

  // Wire Meal Plan events
  $('mpModeWeek').addEventListener('click', function () { mpMode = 'week'; renderMealPlan(); });
  $('mpModeMonth').addEventListener('click', function () { mpMode = 'month'; renderMealPlan(); });
  $('mpToday').addEventListener('click', function () { mpAnchor = mpToday(); renderMealPlan(); });
  $('mpPrev').addEventListener('click', function () {
    if (mpMode === 'week') mpAnchor = mpAddDays(mpAnchor, -7);
    else { var d = mpParseYmd(mpAnchor); mpAnchor = mpFmtYmd(new Date(d.getFullYear(), d.getMonth() - 1, 1)); }
    renderMealPlan();
  });
  $('mpNext').addEventListener('click', function () {
    if (mpMode === 'week') mpAnchor = mpAddDays(mpAnchor, 7);
    else { var d = mpParseYmd(mpAnchor); mpAnchor = mpFmtYmd(new Date(d.getFullYear(), d.getMonth() + 1, 1)); }
    renderMealPlan();
  });
  $('mpBuildShop').addEventListener('click', buildWeekShoppingList);

  $('mealPlanBody').addEventListener('click', function (e) {
    var dayCell = e.target.closest('[data-mpday]');
    if (dayCell) { mpAnchor = dayCell.getAttribute('data-mpday'); mpMode = 'week'; renderMealPlan(); return; }
    var addBtn = e.target.closest('[data-mpadd]');
    if (addBtn) { if (!online) { toast('Offline - connect to the PC to edit the meal plan'); return; } openMealPicker(addBtn.getAttribute('data-mpadd'), addBtn.getAttribute('data-slot'), null); return; }
    var openR = e.target.closest('[data-mpopen]');
    if (openR) { openRecipeDetail(openR.getAttribute('data-mpopen')); return; }
    var cookBtn = e.target.closest('[data-mpcook]');
    if (cookBtn) { if (!online) { toast('Offline - connect to the PC to log cooking'); return; } openCookedSheet(cookBtn.getAttribute('data-mpcook')); return; }
    var editBtn = e.target.closest('[data-mpedit]');
    if (editBtn) { if (!online) return; var m = findMeal(editBtn.getAttribute('data-mpedit')); if (m) openMealPicker(m.date, m.slot, m); return; }
    var delBtn = e.target.closest('[data-mpdel]');
    if (delBtn) {
      if (!online) return;
      var dm = findMeal(delBtn.getAttribute('data-mpdel')); if (!dm) return;
      api('DELETE', '/api/mealplan/' + encodeURIComponent(dm.id)).then(function () { toast('Removed from meal plan'); return load(); }).catch(recipeFail);
    }
  });

  // Wire Meal Picker Sheet events
  $('mpPickerX').addEventListener('click', closeMealPicker);
  $('mpCancel').addEventListener('click', closeMealPicker);
  $('mealPickerSheet').addEventListener('click', function (e) { if (e.target === $('mealPickerSheet')) closeMealPicker(); });
  $('mpSearch').addEventListener('input', renderPickerRecipes);
  $('mpRecipeList').addEventListener('click', function (e) {
    var row = e.target.closest('[data-pickr]'); if (!row || !mpPickerState) return;
    var rid = row.getAttribute('data-pickr');
    mpPickerState.recipeId = rid;
    $('mpCustomTitle').value = '';
    var r = findRecipe(rid);
    // Auto pre-check the selected main recipe's linked sides!
    mpPickerState.sideIds = (r && Array.isArray(r.sideIds)) ? r.sideIds.filter(function (sid) { return !!findRecipe(sid); }) : [];
    renderPickerRecipes();
    renderPickerSides();
  });
  $('mpCustomTitle').addEventListener('input', function () {
    if ($('mpCustomTitle').value.trim() && mpPickerState && mpPickerState.recipeId) {
      mpPickerState.recipeId = '';
      renderPickerRecipes();
    }
  });
  $('mpSidesList').addEventListener('change', function (e) {
    if (!mpPickerState) return;
    var lbl = e.target.closest('.sidecheck'); if (lbl) lbl.classList.toggle('on', e.target.checked);
    var ids = [];
    $('mpSidesList').querySelectorAll('input[type="checkbox"]:checked').forEach(function (cb) { ids.push(cb.value); });
    mpPickerState.sideIds = ids;
  });
  $('mpSave').addEventListener('click', function () {
    if (!mpPickerState) return;
    if (!online) { toast('Offline - connect to the PC to save'); return; }
    var custom = $('mpCustomTitle').value.trim();
    if (!mpPickerState.recipeId && !custom) { toast('Pick a recipe or type a meal name'); return; }
    var r = mpPickerState.recipeId ? findRecipe(mpPickerState.recipeId) : null;
    var body = {
      date: mpPickerState.date,
      slot: mpPickerState.slot,
      recipeId: mpPickerState.recipeId || '',
      title: r ? r.name : custom,
      sideIds: mpPickerState.sideIds || [],
      notes: $('mpNotes').value.trim()
    };
    $('mpSave').disabled = true;
    var req = mpPickerState.id
      ? api('PUT', '/api/mealplan/' + encodeURIComponent(mpPickerState.id), body)
      : api('POST', '/api/mealplan', body);
    req.then(function () { closeMealPicker(); toast('Meal plan updated'); return load(); })
      .catch(recipeFail).then(function () { $('mpSave').disabled = false; });
  });
  $('mpDelete').addEventListener('click', function () {
    if (!mpPickerState || !mpPickerState.id) return;
    if (!online) return;
    api('DELETE', '/api/mealplan/' + encodeURIComponent(mpPickerState.id))
      .then(function () { closeMealPicker(); toast('Removed from meal plan'); return load(); })
      .catch(recipeFail);
  });

  // Wire Cooked It Sheet events
  $('cookedX').addEventListener('click', closeCookedSheet);
  $('cookedCancel').addEventListener('click', closeCookedSheet);
  $('cookedSheet').addEventListener('click', function (e) { if (e.target === $('cookedSheet')) closeCookedSheet(); });
  $('cookedStars').addEventListener('click', function (e) {
    var b = e.target.closest('button[data-star]'); if (!b) return;
    updateCookedStars(Number(b.getAttribute('data-star')));
  });
  $('cookedConfirm').addEventListener('click', function () {
    if (!mpCookedMealId) return;
    if (!online) { toast('Offline - connect to the PC to save'); return; }
    var mealId = mpCookedMealId;
    var adjs = [];
    $('cookedDeductList').querySelectorAll('input[type="checkbox"]:checked').forEach(function (cb) {
      var d = mpCookedDeductions[Number(cb.getAttribute('data-di'))];
      if (d && d.delta > 0) adjs.push({ id: d.id, name: d.name, delta: -d.delta });
    });
    var cookedBody = { cookedBy: currentUser() || '', rating: mpCookedRating };
    if (!$('cookedFavWrap').hidden) cookedBody.favorite = $('cookedFav').checked;
    $('cookedConfirm').disabled = true;
    var p = adjs.length ? api('POST', '/api/adjust', { source: 'recipe', adjustments: adjs }) : Promise.resolve(null);
    p.then(function () {
      return api('POST', '/api/mealplan/' + encodeURIComponent(mealId) + '/cooked', cookedBody);
    }).then(function () {
      closeCookedSheet();
      toast('Marked cooked' + (adjs.length ? ' & deducted ' + adjs.length + ' pantry item' + (adjs.length === 1 ? '' : 's') : '') + '!');
      return load();
    }).catch(recipeFail).then(function () { $('cookedConfirm').disabled = false; });
  });

  /* ---------- v22: Android back button closes open sheets/modals first ---------- */
  (function initSheetHistory() {
    var sheetStack = [];
    var closingFromPop = false;
    var ignorePopCount = 0;
    var closers = {
      recipeDetail: closeRecipeDetail,
      recipeSheet: closeRecipeSheet,
      mealPickerSheet: closeMealPicker,
      cookedSheet: closeCookedSheet
    };
    function closeSheetById(id) {
      if (closers[id]) { closers[id](); return; }
      var el = $(id);
      if (!el || el.hidden) return;
      var btn = el.querySelector('.xbtn, #cancelBtn, #detailClose, #choreCancel, #cdClose, #projCancel, #pdClose, #sdClose, #confirmCancel, #whoNotifyCancel, #cheerOk');
      if (btn) btn.click();
      else el.hidden = true;
    }
    var sheets = Array.prototype.slice.call(document.querySelectorAll('.sheet'));
    var prevHidden = {};
    sheets.forEach(function (el) { if (el.id) prevHidden[el.id] = el.hidden; });
    if (typeof MutationObserver !== 'undefined') {
      var obs = new MutationObserver(function () {
        var opened = [], closed = [];
        sheets.forEach(function (el) {
          if (!el.id) return;
          var was = !!prevHidden[el.id];
          var now = !!el.hidden;
          if (was && !now) opened.push(el.id);
          else if (!was && now) closed.push(el.id);
          prevHidden[el.id] = now;
        });
        if (!opened.length && !closed.length) return;
        if (closingFromPop) {
          closed.forEach(function (id) {
            var idx = sheetStack.lastIndexOf(id);
            if (idx >= 0) sheetStack.splice(idx, 1);
          });
          return;
        }
        if (opened.length && closed.length) {
          closed.forEach(function (id) {
            var idx = sheetStack.lastIndexOf(id);
            if (idx >= 0) sheetStack.splice(idx, 1);
          });
          opened.forEach(function (id) {
            if (sheetStack.indexOf(id) < 0) sheetStack.push(id);
          });
          try { history.replaceState({ householdSheet: sheetStack[sheetStack.length - 1], depth: sheetStack.length }, ''); } catch (e) {}
          return;
        }
        if (opened.length) {
          opened.forEach(function (id) {
            if (sheetStack.indexOf(id) < 0) {
              sheetStack.push(id);
              try { history.pushState({ householdSheet: id, depth: sheetStack.length }, ''); } catch (e) {}
            }
          });
        } else if (closed.length) {
          closed.forEach(function (id) {
            var idx = sheetStack.lastIndexOf(id);
            if (idx >= 0) {
              sheetStack.splice(idx, 1);
              if (history.state && history.state.householdSheet === id) {
                ignorePopCount++;
                try { history.back(); } catch (e) { ignorePopCount = Math.max(0, ignorePopCount - 1); }
              }
            }
          });
        }
      });
      sheets.forEach(function (el) { obs.observe(el, { attributes: true, attributeFilter: ['hidden'] }); });
    }
    window.addEventListener('popstate', function () {
      if (ignorePopCount > 0) { ignorePopCount--; return; }
      var topId = null;
      while (sheetStack.length) {
        var cand = sheetStack[sheetStack.length - 1];
        var el = $(cand);
        if (el && !el.hidden) { topId = cand; break; }
        sheetStack.pop();
      }
      if (!topId) {
        for (var i = sheets.length - 1; i >= 0; i--) {
          if (sheets[i].id && !sheets[i].hidden) { topId = sheets[i].id; break; }
        }
      }
      if (topId) {
        closingFromPop = true;
        try { closeSheetById(topId); } finally {
          setTimeout(function () { closingFromPop = false; }, 0);
        }
      }
    });
  })();

  var hadCache = loadCache();
  setView(view);
  if (hadCache) render();
  load();
})();
