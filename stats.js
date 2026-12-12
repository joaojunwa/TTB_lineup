/* ── Player Stats ── */

const STATS_KEY        = "ttb_player_stats_v2";
const STATS_SORT_KEY   = "ttb_stats_sort";
const STATS_SOURCE_KEY = "ttb_stats_sources";
const STATS_UPDATED_KEY = "ttb_player_stats_updated_at";
const STATS_REMOTE_ID   = "ttb_player_stats_global";
const LIVE_BP_CACHE_KEY = "ttb_live_bp_stats_cache";
const LIVE_BP_STATS_KEY = "ttb_live_bp_player_stats_v1";
const LIVE_BP_STATS_UPDATED_KEY = "ttb_live_bp_player_stats_updated_at";
const LIVE_BP_STATS_REMOTE_ID = "ttb_live_bp_player_stats_global";
const STATS_REFERENCE_RESTORE_ID = "stats-reference-2026-08-04";
const AVG_QUALIFYING_APPEARANCES = 4;
/* Peso do volume de AB no ranking: score = AVG × AB ÷ (AB + 8).
   Aumentado para 8 para rebaixar ainda mais AVGs perfeitos com poucos AB.
   Exemplo: 1.000 em 4 AB → score .333; .600 em 13 AB → score .371 (correto) */
const AVG_CONFIDENCE_WEIGHT = 8;

const STAT_SOURCE_CONFIG = {
  game: {
    key: STATS_KEY,
    updatedKey: STATS_UPDATED_KEY,
    remoteId: STATS_REMOTE_ID,
  },
  liveBp: {
    key: LIVE_BP_STATS_KEY,
    updatedKey: LIVE_BP_STATS_UPDATED_KEY,
    remoteId: LIVE_BP_STATS_REMOTE_ID,
  },
};

/* ─── Storage ─────────────────────────────────────── */

function _loadAllStats() {
  return _loadSourceStats("game");
}

function _loadSourceStats(source = "game") {
  const config = STAT_SOURCE_CONFIG[source] || STAT_SOURCE_CONFIG.game;
  try { return JSON.parse(localStorage.getItem(config.key)) || {}; }
  catch (_) { return {}; }
}

function _loadStatsSources() {
  return { game: false, liveBp: false };
}

function _saveStatsSources() {
  try { localStorage.removeItem(STATS_SOURCE_KEY); }
  catch (_) {}
}

function _saveAllStats(stats, options = {}) {
  _saveSourceStats("game", stats, options);
}

function _saveSourceStats(source = "game", stats, options = {}) {
  const config = STAT_SOURCE_CONFIG[source] || STAT_SOURCE_CONFIG.game;
  try {
    localStorage.setItem(config.key, JSON.stringify(stats));
    if (options.updatedAt) localStorage.setItem(config.updatedKey, options.updatedAt);
    else if (options.touch !== false) localStorage.setItem(config.updatedKey, new Date().toISOString());
  }
  catch (_) {}
  if (options.remote !== false) _scheduleRemoteStatsSave(source, stats);
}

function _canUseRemoteStats() {
  return typeof AUTH_SUPABASE_URL !== "undefined" && typeof AUTH_SUPABASE_KEY !== "undefined";
}

function _remoteStatsHeaders(extra = {}) {
  return {
    apikey: AUTH_SUPABASE_KEY,
    Authorization: `Bearer ${AUTH_SUPABASE_KEY}`,
    ...extra,
  };
}

function _remoteStatsUrl(params = "") {
  return `${AUTH_SUPABASE_URL}/rest/v1/jogos${params}`;
}

async function _fetchRemoteStats(source = "game") {
  if (!_canUseRemoteStats()) return null;
  const config = STAT_SOURCE_CONFIG[source] || STAT_SOURCE_CONFIG.game;
  const res = await fetch(
    _remoteStatsUrl(`?select=state,updated_at&id=eq.${encodeURIComponent(config.remoteId)}`),
    { headers: _remoteStatsHeaders() },
  );
  if (!res.ok) throw new Error(await res.text());
  const rows = await res.json();
  const row = rows[0];
  if (!row?.state) return null;
  return {
    stats: row.state.stats || {},
    updatedAt: row.updated_at || row.state.updated_at || "",
    restoreId: row.state.restore_id || "",
  };
}

async function _saveRemoteStats(source = "game", stats, updatedAt = new Date().toISOString()) {
  if (!_canUseRemoteStats()) return;
  const config = STAT_SOURCE_CONFIG[source] || STAT_SOURCE_CONFIG.game;
  /* restore_id sempre vai junto nos stats de jogo: versões antigas do site
     (em cache nos celulares) zeravam a tabela quando ele faltava. */
  const restoreId = source === "game" ? STATS_REFERENCE_RESTORE_ID : "";
  const res = await fetch(_remoteStatsUrl("?on_conflict=id"), {
    method: "POST",
    headers: _remoteStatsHeaders({
      "Content-Type": "application/json",
      Prefer: "resolution=merge-duplicates,return=minimal",
    }),
    body: JSON.stringify({
      id: config.remoteId,
      state: { stats, updated_at: updatedAt, ...(restoreId ? { restore_id: restoreId } : {}) },
      updated_at: updatedAt,
    }),
  });
  if (!res.ok) throw new Error(await res.text());
}

/* Marca "edição local ainda não enviada ao banco". Só um aparelho com esse
   flag pode sobrescrever o banco; sem ele, o banco sempre vence. Isso evita
   que um celular com dados velhos apague correções feitas em outro lugar. */
function _pendingKey(source = "game") {
  const config = STAT_SOURCE_CONFIG[source] || STAT_SOURCE_CONFIG.game;
  return `${config.updatedKey}_pending`;
}

function _hasPendingStats(source = "game") {
  try { return localStorage.getItem(_pendingKey(source)) === "1"; }
  catch (_) { return false; }
}

function _setPendingStats(source = "game", pending) {
  try {
    if (pending) localStorage.setItem(_pendingKey(source), "1");
    else localStorage.removeItem(_pendingKey(source));
  } catch (_) {}
}

const _remoteSaveTimers = {};

function _scheduleRemoteStatsSave(source = "game", stats) {
  if (!_canUseRemoteStats()) return;
  const config = STAT_SOURCE_CONFIG[source] || STAT_SOURCE_CONFIG.game;
  clearTimeout(_remoteSaveTimers[source]);
  const snapshot = JSON.parse(JSON.stringify(stats || {}));
  const updatedAt = new Date().toISOString();
  try { localStorage.setItem(config.updatedKey, updatedAt); } catch (_) {}
  _setPendingStats(source, true);
  _remoteSaveTimers[source] = setTimeout(() => {
    _saveRemoteStats(source, snapshot, updatedAt)
      .then(() => _setPendingStats(source, false))
      .catch((err) => console.warn("Erro ao salvar stats:", err));
  }, 500);
}

/* Sincronização: o banco é a fonte da verdade.
   - Edição local pendente e mais nova que o banco → envia o local.
   - Caso contrário → aceita o banco como está.
   Nunca soma local + banco (isso duplicava AB/H entre aparelhos). */
async function _syncRemoteStats(source = "game") {
  if (!_canUseRemoteStats()) return;
  const config = STAT_SOURCE_CONFIG[source] || STAT_SOURCE_CONFIG.game;
  try {
    const remote = await _fetchRemoteStats(source);
    const localStats = _loadSourceStats(source);
    const localUpdated = localStorage.getItem(config.updatedKey) || "";
    const localHasStats = Object.keys(localStats).length > 0;
    const remoteHasStats = Object.keys(remote?.stats || {}).length > 0;
    const pending = _hasPendingStats(source);

    if (remoteHasStats) {
      const localIsNewer = pending && localHasStats && localUpdated && (!remote.updatedAt || localUpdated > remote.updatedAt);
      if (localIsNewer) {
        await _saveRemoteStats(source, localStats, localUpdated);
        _setPendingStats(source, false);
        return;
      }
      _saveSourceStats(source, remote.stats, { remote: false, touch: false, updatedAt: remote.updatedAt });
      _setPendingStats(source, false);
      renderStatsPage();
      return;
    }

    /* Banco vazio — envia o que houver no aparelho */
    if (localHasStats) {
      await _saveRemoteStats(source, localStats, localUpdated || new Date().toISOString());
      _setPendingStats(source, false);
    }
  } catch (err) {
    console.warn("Stats em modo local:", err);
  }
}

function _emptyStat() {
  return { h: 0, ab: 0, bb: 0, hbp: 0, k: 0, hr: 0 };
}

function _addStats(target, id, source = {}) {
  if (!target[id]) target[id] = _emptyStat();
  target[id].h  += source.h  || source.hits || 0;
  target[id].ab += source.ab || 0;
  target[id].bb += source.bb || 0;
  target[id].hbp += source.hbp || source.hitByPitch || 0;
  target[id].k  += source.k  || 0;
  target[id].hr += source.hr || source.homeRuns || 0;
}

function _normalizeStat(source = {}) {
  return {
    h: Math.max(0, Number(source.h || source.hits || 0) || 0),
    ab: Math.max(0, Number(source.ab || 0) || 0),
    bb: Math.max(0, Number(source.bb || 0) || 0),
    hbp: Math.max(0, Number(source.hbp || source.hitByPitch || 0) || 0),
    k: Math.max(0, Number(source.k || 0) || 0),
    hr: Math.max(0, Number(source.hr || source.homeRuns || 0) || 0),
  };
}

function _hasStats(stat = {}) {
  return (stat.ab || 0) > 0 || (stat.h || 0) > 0 || (stat.bb || 0) > 0 || (stat.hbp || 0) > 0 || (stat.k || 0) > 0 || (stat.hr || 0) > 0;
}

function _hasAnyStats(stats = {}) {
  return Object.values(stats || {}).some((stat) => _hasStats(stat));
}

function _combineStats(...sources) {
  const combined = {};
  sources.forEach((source) => {
    Object.entries(source || {}).forEach(([id, stat]) => _addStats(combined, id, stat));
  });
  return combined;
}

function _recoverLiveBpToGameIfNeeded() {
  const game = _loadSourceStats("game");
  if (_hasAnyStats(game)) return;
  const liveBp = _loadSourceStats("liveBp");
  if (_hasAnyStats(liveBp)) {
    _saveSourceStats("game", liveBp, { remote: false });
  }
}

function _nameKey(value) {
  const normalizer = (typeof slug === "function") ? slug : (v) =>
    String(v).toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "");
  return normalizer(value);
}

let _liveBpByName = {};
let _liveBpLoaded = false;

function _loadCachedLiveBpStats() {
  try {
    const cached = JSON.parse(localStorage.getItem(LIVE_BP_CACHE_KEY));
    if (cached && typeof cached === "object") {
      _liveBpByName = cached;
      _liveBpLoaded = true;
    }
  } catch (_) {}
}

async function _fetchLiveBpStats() {
  if (!_canUseRemoteStats()) return;
  try {
    const res = await fetch(
      `${AUTH_SUPABASE_URL}/rest/v1/treinos?select=nome_jogador,ab,hits,bb,k&limit=5000`,
      { headers: _remoteStatsHeaders() },
    );
    if (!res.ok) throw new Error(await res.text());
    const rows = await res.json();
    const byName = {};
    rows.forEach((row) => {
      const key = _nameKey(row.nome_jogador || "");
      if (!key) return;
      if (!byName[key]) byName[key] = _emptyStat();
      byName[key].name = row.nome_jogador || byName[key].name || key;
      byName[key].ab += (Number(row.ab) || 0) + (Number(row.bb) || 0) + (Number(row.hbp || row.hitByPitch) || 0);
      byName[key].h  += Number(row.hits) || 0;
      byName[key].bb += Number(row.bb) || 0;
      byName[key].hbp += Number(row.hbp || row.hitByPitch) || 0;
      byName[key].k  += Number(row.k) || 0;
      byName[key].hr += Number(row.hr || row.homeRuns) || 0;
    });
    _liveBpByName = byName;
    _liveBpLoaded = true;
    localStorage.setItem(LIVE_BP_CACHE_KEY, JSON.stringify(byName));
    renderStatsPage();
  } catch (err) {
    console.warn("Live BP em modo local:", err);
  }
}

function _mapLiveBpStatsToPlayers(players) {
  const mapped = {};
  players.forEach((player) => {
    const stat = _liveBpByName[_nameKey(player.name)];
    if (stat) mapped[player.id] = _normalizeStat(stat);
  });
  return mapped;
}

function _buildLiveBpStats(players) {
  const stats = _mapLiveBpStatsToPlayers(players);
  const saved = _loadSourceStats("liveBp");
  Object.entries(saved).forEach(([id, stat]) => {
    stats[id] = _normalizeStat(stat);
  });
  return stats;
}

/* ─── Math ─────────────────────────────────────────── */

function _officialAtBats(ab, bb, hbp = 0) {
  return Math.max(0, (Number(ab) || 0) - (Number(bb) || 0) - (Number(hbp) || 0));
}

/* H e HR são colunas separadas: hits totais = H + HR */
function _totalHits(h, hr = 0) {
  return (Number(h) || 0) + (Number(hr) || 0);
}

function _calcAvg(h, ab, bb = 0, hbp = 0, hr = 0) {
  const officialAb = _officialAtBats(ab, bb, hbp);
  const hits = _totalHits(h, hr);
  if (!officialAb || officialAb <= 0 || hits < 0) return null;
  return Math.min(hits / officialAb, 1); /* cap at 1.000 if data error */
}

function _fmtAvg(h, ab, bb = 0, hbp = 0, hr = 0) {
  const avg = _calcAvg(h, ab, bb, hbp, hr);
  if (avg === null) return "—";
  return avg.toFixed(3).replace(/^0/, "");
}

function _avgClass(h, ab, bb = 0, hbp = 0, hr = 0) {
  const avg = _calcAvg(h, ab, bb, hbp, hr);
  if (avg === null)  return "stats-avg-none";
  if (avg >= 0.400)  return "stats-avg-elite";
  if (avg >= 0.300)  return "stats-avg-good";
  if (avg >= 0.200)  return "stats-avg-ok";
  return "stats-avg-low";
}

/* ─── Player list (rebuilt from globals — roster const is not on window) ── */

function _buildStatPlayers() {
  const players = [];
  const seen    = new Set();
  /* `slug` is a function declaration in app.js, available globally */
  const _s = (typeof slug === "function") ? slug : (v) =>
    String(v).toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "");

  (window.LINEUP_DATA || []).forEach((p, i) => {
    const id = `lineup-${i}-${_s(p.name)}-${p.number || "sn"}`;
    if (!seen.has(id)) { seen.add(id); players.push({ id, name: p.name, number: p.number || "", photo: p.photo || "" }); }
  });

  (window.BENCH_DATA || []).forEach((p, i) => {
    const id = `bench-${i}-${_s(p.name)}-${p.number || "sn"}`;
    if (!seen.has(id)) { seen.add(id); players.push({ id, name: p.name, number: p.number || "", photo: p.photo || "" }); }
  });

  try {
    const cps = JSON.parse(localStorage.getItem("ttb_custom_players_v1")) || [];
    if (Array.isArray(cps)) {
      cps.forEach((cp) => {
        if (cp.id && !seen.has(cp.id)) {
          seen.add(cp.id);
          players.push({ id: cp.id, name: cp.name, number: cp.number || "", photo: cp.photo || "" });
        }
      });
    }
  } catch (_) {}

  return players;
}

/* ─── Sorting ──────────────────────────────────────── */

let _statsSearch = "";
let _statsSort   = localStorage.getItem(STATS_SORT_KEY) || "avg";
let _statsSources = _loadStatsSources();

/* Score do ranking: AVG ponderado pelo "contact AB" (AB oficial - K).
   K é a pior aparição possível — sem contato, sem chance de hit.
   O peso de confiança usa só os ABs onde houve contato real.
   score = AVG × (contactAb ÷ (contactAb + weight)) */
function _rankScore(s) {
  const avg = _calcAvg(s.h, s.ab, s.bb, s.hbp, s.hr);
  if (avg === null) return null;
  const officialAb = _officialAtBats(Number(s.ab) || 0, s.bb, s.hbp);
  const k = Math.min(Number(s.k) || 0, officialAb);
  const contactAb = Math.max(0, officialAb - k);
  return avg * (contactAb / (contactAb + AVG_CONFIDENCE_WEIGHT));
}

function _sortPlayers(players, stats) {
  return [...players].sort((a, b) => {
    const sa = stats[a.id] || { h: 0, ab: 0 };
    const sb = stats[b.id] || { h: 0, ab: 0 };

    if (_statsSort === "avg") {
      const aa = _rankScore(sa);
      const ba = _rankScore(sb);
      const officialAa = _officialAtBats(sa.ab, sa.bb, sa.hbp);
      const officialBa = _officialAtBats(sb.ab, sb.bb, sb.hbp);
      const appearancesA = Number(sa.ab) || 0;
      const appearancesB = Number(sb.ab) || 0;
      const qualifiedA = (Number(sa.ab) || 0) >= AVG_QUALIFYING_APPEARANCES;
      const qualifiedB = (Number(sb.ab) || 0) >= AVG_QUALIFYING_APPEARANCES;
      if (aa === null && ba === null) return _totalHits(sb.h, sb.hr) - _totalHits(sa.h, sa.hr);
      if (aa === null) return 1;
      if (ba === null) return -1;
      if (qualifiedA !== qualifiedB) return qualifiedB ? 1 : -1;
      if (Math.abs(ba - aa) > 1e-9) return ba - aa;
      /* Tiebreaker: mais AB, mais HR, mais hits */
      if (appearancesB !== appearancesA) return appearancesB - appearancesA;
      if ((sb.hr || 0) !== (sa.hr || 0)) return (sb.hr || 0) - (sa.hr || 0);
      return _totalHits(sb.h, sb.hr) - _totalHits(sa.h, sa.hr);
    }
    if (_statsSort === "hits") return _totalHits(sb.h, sb.hr) - _totalHits(sa.h, sa.hr);
    if (_statsSort === "hr")   return (sb.hr || 0) - (sa.hr || 0);
    if (_statsSort === "ab")   return (sb.ab || 0) - (sa.ab || 0);
    return a.name.localeCompare(b.name, "pt-BR");
  });
}

/* ─── Re-sort adiada ─────────────────────────────────────

   A tabela NÃO se reordena enquanto você está editando — isso fazia a
   linha "pular" no meio da digitação. A reordenação só acontece quando
   o foco sai de todos os inputs da tabela (ou ao trocar o "Ordenar por").
*/

let _resortPending = false;

function _scheduleResort() {
  _resortPending = true;
}

function _flushResortIfIdle() {
  if (!_resortPending) return;
  /* Só reordena se nenhum input da tabela estiver com foco */
  const active = document.activeElement;
  if (active && active.closest && active.closest("#statsTable")) return;
  _resortPending = false;
  renderStatsPage();
}

document.addEventListener("focusout", (e) => {
  if (!e.target.closest || !e.target.closest("#statsTable")) return;
  /* espera o foco assentar no próximo elemento antes de decidir */
  setTimeout(_flushResortIfIdle, 100);
});

/* ─── Render ─────────────────────────────────────────── */

function renderStatsPage() {
  const tbody = document.getElementById("statsBody");
  if (!tbody) return;

  _resortPending = false;

  let players = _buildStatPlayers();
  const useAllSources = !_statsSources.game && !_statsSources.liveBp;
  const useGameStats = _statsSources.game || useAllSources;
  const useLiveBpStats = _statsSources.liveBp || useAllSources;
  const gameStats = useGameStats ? _loadAllStats() : {};
  const liveBpStats = useLiveBpStats ? _buildLiveBpStats(players) : {};
  const stats = _combineStats(gameStats, liveBpStats);
  const editSource =
    _statsSources.game && !_statsSources.liveBp ? "game" :
    _statsSources.liveBp && !_statsSources.game ? "liveBp" :
    "";
  const canEdit =
    Boolean(editSource) &&
    !(typeof isSpectator === "function" && isSpectator());

  const term = _statsSearch.trim().toLowerCase();
  if (term) {
    players = players.filter((p) =>
      p.name.toLowerCase().includes(term) || String(p.number).includes(term),
    );
  }

  if (!canEdit) players = players.filter((p) => _hasStats(stats[p.id]));

  players = _sortPlayers(players, stats);

  /* ── Team totals ── */
  let teamH = 0, teamAb = 0, teamBb = 0, teamHbp = 0, teamK = 0, teamHr = 0;
  players.forEach((p) => {
    const s = stats[p.id] || {};
    teamH  += s.h  || 0;
    teamAb += s.ab || 0;
    teamBb += s.bb || 0;
    teamHbp += s.hbp || 0;
    teamK  += s.k  || 0;
    teamHr += s.hr || 0;
  });

  tbody.innerHTML = "";

  players.forEach((player, idx) => {
    const s  = stats[player.id] || _emptyStat();
    const id = player.id;
    const hasData = _hasStats(s);
    const qualified = (Number(s.ab) || 0) >= AVG_QUALIFYING_APPEARANCES;
    const rank = (_statsSort === "avg" || _statsSort === "hits" || _statsSort === "hr" || _statsSort === "ab") && qualified ? idx + 1 : null;

    const tr = document.createElement("tr");
    tr.className = "stats-row";
    tr.dataset.playerId = id;

    /* Rank cell */
    const tdRank = document.createElement("td");
    tdRank.className = "stats-td-rank";
    if (rank && hasData) {
      tdRank.textContent = `#${rank}`;
      if (rank === 1) tdRank.classList.add("stats-rank-gold");
      else if (rank === 2) tdRank.classList.add("stats-rank-silver");
      else if (rank === 3) tdRank.classList.add("stats-rank-bronze");
    }

    /* Player cell */
    const tdPlayer = document.createElement("td");
    tdPlayer.className = "stats-td-player";
    const img = document.createElement("img");
    img.className = "stats-photo";
    img.alt = "";
    img.src = player.photo || "";
    img.addEventListener("error", () => {
      const initials = encodeURIComponent(
        String(player.name).trim().split(/\s+/).slice(0, 2).map((w) => w[0]?.toUpperCase() ?? "").join("") || "?",
      );
      img.src = `data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'%3E%3Crect width='60' height='60' fill='%232b383b'/%3E%3Ctext x='30' y='38' text-anchor='middle' font-family='Arial,sans-serif' font-size='20' font-weight='700' fill='%23f7c948'%3E${initials}%3C/text%3E%3C/svg%3E`;
    }, { once: true });

    const nameWrap = document.createElement("span");
    nameWrap.className = "stats-player-info";
    const nameSpan = document.createElement("span");
    nameSpan.className = "stats-name";
    nameSpan.textContent = player.name;
    const numSpan = document.createElement("span");
    numSpan.className = "stats-number";
    numSpan.textContent = player.number ? `#${player.number}` : "";
    nameWrap.append(nameSpan, numSpan);
    tdPlayer.append(img, nameWrap);

    /* Clear button (admin only) */
    if (canEdit && hasData) {
      const clearBtn = document.createElement("button");
      clearBtn.type = "button";
      clearBtn.className = "stats-clear-btn";
      clearBtn.title = "Limpar estatísticas";
      clearBtn.textContent = "×";
      clearBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        const all = _loadSourceStats(editSource);
        if (editSource === "liveBp") all[id] = _emptyStat();
        else delete all[id];
        _saveSourceStats(editSource, all);
        renderStatsPage();
      });
      tdPlayer.append(clearBtn);
    }

    /* AB input */
    const tdAb = document.createElement("td");
    tdAb.className = "stats-td-num";
    const abInput = _makeStatInput("AB de " + player.name, s.ab || 0, canEdit);
    abInput.dataset.playerId = id;
    abInput.dataset.field = "ab";
    tdAb.append(abInput);

    /* H input */
    const tdH = document.createElement("td");
    tdH.className = "stats-td-num";
    const hInput = _makeStatInput("Hits de " + player.name, s.h || 0, canEdit);
    hInput.dataset.playerId = id;
    hInput.dataset.field = "h";
    tdH.append(hInput);

    /* HR input */
    const tdHr = document.createElement("td");
    tdHr.className = "stats-td-num";
    const hrInput = _makeStatInput("Home runs de " + player.name, s.hr || 0, canEdit);
    hrInput.dataset.playerId = id;
    hrInput.dataset.field = "hr";
    tdHr.append(hrInput);

    /* BB input */
    const tdBb = document.createElement("td");
    tdBb.className = "stats-td-num";
    const bbInput = _makeStatInput("BB de " + player.name, s.bb || 0, canEdit);
    bbInput.dataset.playerId = id;
    bbInput.dataset.field = "bb";
    tdBb.append(bbInput);

    /* HBP input */
    const tdHbp = document.createElement("td");
    tdHbp.className = "stats-td-num";
    const hbpInput = _makeStatInput("HBP de " + player.name, s.hbp || 0, canEdit);
    hbpInput.dataset.playerId = id;
    hbpInput.dataset.field = "hbp";
    tdHbp.append(hbpInput);

    /* K input */
    const tdK = document.createElement("td");
    tdK.className = "stats-td-num";
    const kInput = _makeStatInput("K de " + player.name, s.k || 0, canEdit);
    kInput.dataset.playerId = id;
    kInput.dataset.field = "k";
    tdK.append(kInput);

    /* AVG cell */
    const tdAvg = document.createElement("td");
    tdAvg.className = `stats-td-avg ${_avgClass(s.h, s.ab, s.bb, s.hbp, s.hr)}`;
    tdAvg.dataset.avgFor = id;
    tdAvg.textContent = _fmtAvg(s.h, s.ab, s.bb, s.hbp, s.hr);

    tr.append(tdRank, tdPlayer, tdAb, tdH, tdHr, tdBb, tdHbp, tdK, tdAvg);
    tbody.append(tr);

    /* Input handlers */
    function onInputChange(e) {
      const field = e.target.dataset.field;
      const val   = Math.max(0, parseInt(e.target.value, 10) || 0);
      e.target.value = val;

      const all = _loadSourceStats(editSource);
      if (!all[id]) all[id] = _normalizeStat(s);
      all[id][field] = val;

      /* AVG = (H + HR) ÷ AB oficial (AB - BB - HBP). H não inclui o HR. */
      const currentH  = field === "h"  ? val : (all[id].h  || 0);
      const currentAb = field === "ab" ? val : (all[id].ab || 0);
      const currentBb = field === "bb" ? val : (all[id].bb || 0);
      const currentHbp = field === "hbp" ? val : (all[id].hbp || 0);
      const currentHr = field === "hr" ? val : (all[id].hr || 0);
      const officialAb = _officialAtBats(currentAb, currentBb, currentHbp);
      [bbInput, hbpInput, hInput, hrInput].forEach((input) => {
        input.classList.remove("stats-input-invalid");
        input.title = "";
      });
      /* Marca inconsistências em vermelho como AVISO, mas sempre salva —
         durante uma correção manual os números passam por estados
         temporariamente inválidos (ex: baixar o AB antes de ajustar o H). */
      if (currentBb + currentHbp > currentAb) {
        bbInput.classList.add("stats-input-invalid");
        hbpInput.classList.add("stats-input-invalid");
        bbInput.title = "Aviso: BB + HBP maior que AB";
        hbpInput.title = "Aviso: BB + HBP maior que AB";
      }
      if (currentH + currentHr > officialAb) {
        hInput.classList.add("stats-input-invalid");
        hrInput.classList.add("stats-input-invalid");
        hInput.title = "Aviso: H + HR maior que AB menos BB e HBP";
        hrInput.title = "Aviso: H + HR maior que AB menos BB e HBP";
      }
      all[id].h  = currentH;
      all[id].ab = currentAb;
      all[id].bb = currentBb;
      all[id].hbp = currentHbp;
      all[id].hr = currentHr;
      _saveSourceStats(editSource, all);

      /* Update AVG in place */
      tdAvg.textContent = _fmtAvg(all[id].h, all[id].ab, all[id].bb, all[id].hbp, all[id].hr);
      tdAvg.className = `stats-td-avg ${_avgClass(all[id].h, all[id].ab, all[id].bb, all[id].hbp, all[id].hr)}`;
      _scheduleResort();
    }

    abInput.addEventListener("change", onInputChange);
    hInput.addEventListener("change", onInputChange);
    hrInput.addEventListener("change", onInputChange);
    bbInput.addEventListener("change", onInputChange);
    hbpInput.addEventListener("change", onInputChange);
    kInput.addEventListener("change", onInputChange);
  });

  /* ── Add Stats button visibility ── */
  const addBtn = document.getElementById("btnAddStats");
  if (addBtn) addBtn.hidden = !canEdit;

  /* ── Totals row ── */
  if (players.length > 0 && teamAb > 0) {
    const tfootTr = document.createElement("tr");
    tfootTr.className = "stats-totals-row";
    const tdEmpty = document.createElement("td");
    const tdLabel = document.createElement("td");
    tdLabel.className = "stats-td-player stats-totals-label";
    tdLabel.textContent = "Time";
    const tdTotalAb = document.createElement("td");
    tdTotalAb.className = "stats-td-num";
    tdTotalAb.textContent = teamAb;
    const tdTotalH = document.createElement("td");
    tdTotalH.className = "stats-td-num";
    tdTotalH.textContent = teamH;
    const tdTotalHr = document.createElement("td");
    tdTotalHr.className = "stats-td-num";
    tdTotalHr.textContent = teamHr;
    const tdTotalBb = document.createElement("td");
    tdTotalBb.className = "stats-td-num";
    tdTotalBb.textContent = teamBb;
    const tdTotalHbp = document.createElement("td");
    tdTotalHbp.className = "stats-td-num";
    tdTotalHbp.textContent = teamHbp;
    const tdTotalK = document.createElement("td");
    tdTotalK.className = "stats-td-num";
    tdTotalK.textContent = teamK;
    const tdTotalAvg = document.createElement("td");
    tdTotalAvg.className = `stats-td-avg ${_avgClass(teamH, teamAb, teamBb, teamHbp, teamHr)}`;
    tdTotalAvg.textContent = _fmtAvg(teamH, teamAb, teamBb, teamHbp, teamHr);
    tfootTr.append(tdEmpty, tdLabel, tdTotalAb, tdTotalH, tdTotalHr, tdTotalBb, tdTotalHbp, tdTotalK, tdTotalAvg);
    tbody.append(tfootTr);
  }
}

function _makeStatInput(label, value, enabled) {
  const input = document.createElement("input");
  input.className = "stats-input";
  input.type = "number";
  input.min = "0";
  input.value = value;
  input.setAttribute("aria-label", label);
  if (!enabled) input.disabled = true;
  return input;
}

/* ─── Export PNG ──────────────────────────────────────── */

function _exportStatsPNG() {
  let players = _buildStatPlayers();
  const useAllSources = !_statsSources.game && !_statsSources.liveBp;
  const gameStats = (useAllSources || _statsSources.game) ? _loadAllStats() : {};
  const liveBpStats = (useAllSources || _statsSources.liveBp) ? _buildLiveBpStats(players) : {};
  const stats = _combineStats(gameStats, liveBpStats);

  players = players.filter((p) => _hasStats(stats[p.id]));
  players = _sortPlayers(players, stats);

  /* ── Layout constants ── */
  const SCALE   = 2;           /* retina */
  const PAD     = 28;
  const ROW_H   = 44;
  const HEAD_H  = 48;
  const TITLE_H = 52;
  const FOOT_H  = 32;

  const COL_RANK   = 36;
  const COL_NAME   = 160;
  const COL_NUM    = 54;
  const COLS = [
    { label: "#",    w: COL_RANK, align: "center" },
    { label: "JOGADOR", w: COL_NAME, align: "left"   },
    { label: "AB",   w: COL_NUM, align: "center" },
    { label: "H",    w: COL_NUM, align: "center" },
    { label: "HR",   w: COL_NUM, align: "center" },
    { label: "BB",   w: COL_NUM, align: "center" },
    { label: "HBP",  w: COL_NUM, align: "center" },
    { label: "K",    w: COL_NUM, align: "center" },
    { label: "AVG",  w: 70,      align: "center" },
  ];

  const totalW = PAD * 2 + COLS.reduce((s, c) => s + c.w, 0);
  const totalH = TITLE_H + HEAD_H + ROW_H * players.length + FOOT_H + PAD;

  const canvas = document.createElement("canvas");
  canvas.width  = totalW * SCALE;
  canvas.height = totalH * SCALE;
  const ctx = canvas.getContext("2d");
  ctx.scale(SCALE, SCALE);

  /* Background */
  ctx.fillStyle = "#0a1020";
  ctx.fillRect(0, 0, totalW, totalH);

  /* Title */
  ctx.fillStyle = "#f6c347";
  ctx.font = "bold 18px 'Arial', sans-serif";
  ctx.textAlign = "left";
  ctx.fillText("TTB Baseball — Stats", PAD, 34);
  const dateStr = new Date().toLocaleDateString("pt-BR", { day: "2-digit", month: "2-digit", year: "numeric" });
  ctx.fillStyle = "#6b7a8d";
  ctx.font = "12px 'Arial', sans-serif";
  ctx.textAlign = "right";
  ctx.fillText(dateStr, totalW - PAD, 34);

  /* Header row */
  const headY = TITLE_H;
  ctx.fillStyle = "#111827";
  ctx.fillRect(PAD, headY, totalW - PAD * 2, HEAD_H);

  let cx = PAD;
  COLS.forEach((col) => {
    ctx.fillStyle = "#6b7a8d";
    ctx.font = "bold 11px 'Arial', sans-serif";
    ctx.textAlign = col.align === "left" ? "left" : "center";
    const tx = col.align === "left" ? cx + 8 : cx + col.w / 2;
    ctx.fillText(col.label, tx, headY + HEAD_H / 2 + 4);
    cx += col.w;
  });

  /* Separator line under header */
  ctx.fillStyle = "#1e2d3d";
  ctx.fillRect(PAD, headY + HEAD_H - 1, totalW - PAD * 2, 1);

  /* Data rows */
  const avgColors = { elite: "#4de076", good: "#f0ead8", ok: "#f6c347", low: "#d97070", none: "#6b7a8d" };
  function avgColorFor(h, ab, bb, hbp, hr) {
    const avg = _calcAvg(h, ab, bb, hbp, hr);
    if (avg === null)  return avgColors.none;
    if (avg >= 0.400) return avgColors.elite;
    if (avg >= 0.300) return avgColors.good;
    if (avg >= 0.200) return avgColors.ok;
    return avgColors.low;
  }
  const rankColors = ["#f6c347", "#aab4be", "#cd7f32"];

  players.forEach((player, idx) => {
    const s   = stats[player.id] || _emptyStat();
    const ry  = TITLE_H + HEAD_H + idx * ROW_H;
    const mid = ry + ROW_H / 2 + 5;

    /* Alternating row bg */
    ctx.fillStyle = idx % 2 === 0 ? "#0d1a26" : "#0a1020";
    ctx.fillRect(PAD, ry, totalW - PAD * 2, ROW_H);

    /* Bottom separator */
    ctx.fillStyle = "#1a2535";
    ctx.fillRect(PAD, ry + ROW_H - 1, totalW - PAD * 2, 1);

    const avgStr = _fmtAvg(s.h, s.ab, s.bb, s.hbp, s.hr);
    const rowData = [
      { v: `#${idx + 1}`,     col: COLS[0] },
      { v: player.name,       col: COLS[1] },
      { v: String(s.ab || 0), col: COLS[2] },
      { v: String(s.h  || 0), col: COLS[3] },
      { v: String(s.hr || 0), col: COLS[4] },
      { v: String(s.bb || 0), col: COLS[5] },
      { v: String(s.hbp || 0),col: COLS[6] },
      { v: String(s.k  || 0), col: COLS[7] },
      { v: avgStr,             col: COLS[8] },
    ];

    let rx = PAD;
    rowData.forEach((cell, ci) => {
      let color = "#f0ead8";
      let weight = "normal";
      if (ci === 0) { color = rankColors[idx] || "#6b7a8d"; weight = "bold"; }
      if (ci === 1) { color = "#f0ead8"; weight = "500"; }
      if (ci === 8) { color = avgColorFor(s.h, s.ab, s.bb, s.hbp, s.hr); weight = "bold"; }

      ctx.fillStyle = color;
      ctx.font = `${weight} 13px 'Arial', sans-serif`;
      ctx.textAlign = cell.col.align === "left" ? "left" : "center";
      const tx = cell.col.align === "left" ? rx + 8 : rx + cell.col.w / 2;

      /* Truncate name if too long */
      let text = cell.v;
      if (ci === 1 && ctx.measureText(text).width > cell.col.w - 12) {
        while (ctx.measureText(text + "…").width > cell.col.w - 12 && text.length > 0) text = text.slice(0, -1);
        text += "…";
      }
      ctx.fillText(text, tx, mid);

      /* Player number under name */
      if (ci === 1 && player.number) {
        ctx.fillStyle = "#6b7a8d";
        ctx.font = "11px 'Arial', sans-serif";
        ctx.fillText(`#${player.number}`, tx, mid + 14);
      }

      rx += cell.col.w;
    });
  });

  /* Footer */
  const footY = TITLE_H + HEAD_H + ROW_H * players.length + 10;
  ctx.fillStyle = "#3a4a5a";
  ctx.font = "11px 'Arial', sans-serif";
  ctx.textAlign = "left";
  ctx.fillText("AVG = (H + HR) ÷ (AB − BB − HBP)   •   Mín. 4 AB para ranking", PAD, footY + 18);

  /* Download */
  canvas.toBlob((blob) => {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `ttb-stats-${new Date().toISOString().slice(0, 10)}.png`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }, "image/png");
}

/* ─── Add Stats Drawer ─────────────────────────────────── */

let _addStatsDraft = {};

function _openAddStatsDrawer() {
  const drawer = document.getElementById("addStatsDrawer");
  if (!drawer) return;
  _addStatsDraft = {};
  _renderAddStatsBody();
  drawer.classList.add("is-open");
  drawer.setAttribute("aria-hidden", "false");
}

function _closeAddStatsDrawer() {
  const drawer = document.getElementById("addStatsDrawer");
  if (!drawer) return;
  drawer.classList.remove("is-open");
  drawer.setAttribute("aria-hidden", "true");
  _addStatsDraft = {};
}

function _renderAddStatsBody() {
  const tbody = document.getElementById("addStatsBody");
  if (!tbody) return;
  tbody.innerHTML = "";
  const players = _buildStatPlayers();

  players.forEach((player) => {
    if (!_addStatsDraft[player.id]) _addStatsDraft[player.id] = {};
    const draft = _addStatsDraft[player.id];
    const tr = document.createElement("tr");
    tr.className = "stats-row";

    const tdPlayer = document.createElement("td");
    tdPlayer.className = "stats-td-player";
    const img = document.createElement("img");
    img.className = "stats-photo";
    img.alt = "";
    img.src = player.photo || "";
    img.addEventListener("error", () => {
      const initials = encodeURIComponent(
        String(player.name).trim().split(/\s+/).slice(0, 2).map((w) => w[0]?.toUpperCase() ?? "").join("") || "?",
      );
      img.src = `data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'%3E%3Crect width='60' height='60' fill='%232b383b'/%3E%3Ctext x='30' y='38' text-anchor='middle' font-family='Arial,sans-serif' font-size='20' font-weight='700' fill='%23f7c948'%3E${initials}%3C/text%3E%3C/svg%3E`;
    }, { once: true });
    const nameWrap = document.createElement("span");
    nameWrap.className = "stats-player-info";
    const nameSpan = document.createElement("span");
    nameSpan.className = "stats-name";
    nameSpan.textContent = player.name;
    const numSpan = document.createElement("span");
    numSpan.className = "stats-number";
    numSpan.textContent = player.number ? `#${player.number}` : "";
    nameWrap.append(nameSpan, numSpan);
    tdPlayer.append(img, nameWrap);

    const fields = ["ab", "h", "hr", "bb", "hbp", "k"];
    const cells = fields.map((field) => {
      const td = document.createElement("td");
      td.className = "stats-td-num";
      const input = document.createElement("input");
      input.type = "number";
      input.min = "0";
      input.value = draft[field] !== undefined ? draft[field] : "";
      input.placeholder = "0";
      input.className = "stats-drawer-input";
      if (draft[field]) input.classList.add("has-value");
      input.setAttribute("aria-label", `${field.toUpperCase()} de ${player.name}`);
      input.addEventListener("input", () => {
        const val = input.value.trim();
        if (val === "" || val === "0") {
          delete draft[field];
          input.classList.remove("has-value");
        } else {
          draft[field] = Math.max(0, parseInt(val, 10) || 0);
          input.classList.add("has-value");
        }
      });
      td.append(input);
      return td;
    });

    tr.append(tdPlayer, ...cells);
    tbody.append(tr);
  });
}

function _confirmAddStats() {
  const editSource =
    _statsSources.game && !_statsSources.liveBp ? "game" :
    _statsSources.liveBp && !_statsSources.game ? "liveBp" :
    "game";

  const all = _loadSourceStats(editSource);

  Object.entries(_addStatsDraft).forEach(([id, delta]) => {
    const hasAny = Object.values(delta).some((v) => v > 0);
    if (!hasAny) return;
    if (!all[id]) all[id] = _emptyStat();
    all[id].ab  = (all[id].ab  || 0) + (delta.ab  || 0);
    all[id].h   = (all[id].h   || 0) + (delta.h   || 0);
    all[id].hr  = (all[id].hr  || 0) + (delta.hr  || 0);
    all[id].bb  = (all[id].bb  || 0) + (delta.bb  || 0);
    all[id].hbp = (all[id].hbp || 0) + (delta.hbp || 0);
    all[id].k   = (all[id].k   || 0) + (delta.k   || 0);
  });

  _saveSourceStats(editSource, all);
  _closeAddStatsDrawer();
  renderStatsPage();
}

/* ─── Init ───────────────────────────────────────────── */

document.addEventListener("DOMContentLoaded", () => {
  if (document.documentElement.dataset.page !== "stats") return;

  const sortSelect = document.getElementById("statsSort");
  if (sortSelect) sortSelect.value = _statsSort;
  const gameSource = document.getElementById("statsSourceGame");
  const liveBpSource = document.getElementById("statsSourceLiveBp");
  if (gameSource) gameSource.checked = _statsSources.game;
  if (liveBpSource) liveBpSource.checked = _statsSources.liveBp;

  document.getElementById("statsSearch")?.addEventListener("input", (e) => {
    _statsSearch = e.target.value;
    renderStatsPage();
  });

  sortSelect?.addEventListener("change", (e) => {
    _statsSort = e.target.value;
    localStorage.setItem(STATS_SORT_KEY, _statsSort);
    renderStatsPage();
  });

  function onSourceChange() {
    _statsSources = {
      game: Boolean(gameSource?.checked),
      liveBp: Boolean(liveBpSource?.checked),
    };
    _saveStatsSources();
    if (_statsSources.liveBp && !_liveBpLoaded) _fetchLiveBpStats();
    renderStatsPage();
  }

  gameSource?.addEventListener("change", onSourceChange);
  liveBpSource?.addEventListener("change", onSourceChange);

  _recoverLiveBpToGameIfNeeded();
  _loadCachedLiveBpStats();
  renderStatsPage();
  _syncRemoteStats("game");
  _syncRemoteStats("liveBp");
  _fetchLiveBpStats();

  /* Export */
  document.getElementById("btnExportStats")?.addEventListener("click", _exportStatsPNG);

  /* Add Stats drawer */
  document.getElementById("btnAddStats")?.addEventListener("click", _openAddStatsDrawer);
  document.getElementById("btnCloseAddStats")?.addEventListener("click", _closeAddStatsDrawer);
  document.getElementById("btnCancelAddStats")?.addEventListener("click", _closeAddStatsDrawer);
  document.getElementById("btnConfirmAddStats")?.addEventListener("click", _confirmAddStats);

  /* ESC fecha o drawer */
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      const drawer = document.getElementById("addStatsDrawer");
      if (drawer?.classList.contains("is-open")) _closeAddStatsDrawer();
    }
  });

  window.addEventListener("online", () => {
    _syncRemoteStats("game");
    _syncRemoteStats("liveBp");
    _fetchLiveBpStats();
  });
});
