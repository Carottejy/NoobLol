/* Moteur de stats de base : données OP.GG, via leur serveur officiel et public (https://mcp-api.op.gg/mcp).
   Builds de runes, sorts, objets et ordre des compétences par champion et par rôle, et par match-up quand
   l'adversaire de voie est connu. Lecture seule, aucune donnée personnelle envoyée (seulement des noms de champions). */
'use strict';
const fs = require('fs');
const path = require('path');

const ENDPOINT = 'https://mcp-api.op.gg/mcp';
const TTL = 6 * 3600 * 1000;           /* les stats OP.GG bougent peu en quelques heures */
const MIN_MU = 30;                     /* parties minimum pour faire confiance au build d'un match-up */
const ROLES = new Set(['top', 'jungle', 'mid', 'adc', 'support']);

/* ---------- Lecture du format compact « class X: a,b » + X(…) renvoyé par certains outils ---------- */
function parseDsl(text) {
  const classes = {};
  const lines = String(text).split(/\r?\n/);
  let i = 0;
  for (; i < lines.length; i++) {
    const m = /^class (\w+): ?(.*)$/.exec(lines[i]);
    if (m) classes[m[1]] = m[2] ? m[2].split(',') : [];
    else if (lines[i].trim()) break;
  }
  const src = lines.slice(i).join('\n');
  let p = 0;
  const ws = () => { while (p < src.length && /\s/.test(src[p])) p++; };
  function value() {
    ws();
    const ch = src[p];
    if (ch === '"') {
      let j = p + 1;
      while (j < src.length && src[j] !== '"') j += src[j] === '\\' ? 2 : 1;
      const s = JSON.parse(src.slice(p, j + 1)); p = j + 1; return s;
    }
    if (ch === '[') {
      p++; const arr = []; ws();
      if (src[p] === ']') { p++; return arr; }
      for (;;) { arr.push(value()); ws(); if (src[p] === ',') { p++; continue; } if (src[p] === ']') { p++; return arr; } throw new Error('DSL ] attendu'); }
    }
    const m = /^-?\d+(\.\d+)?([eE][-+]?\d+)?/.exec(src.slice(p, p + 40));
    if (m) { p += m[0].length; return Number(m[0]); }
    const id = /^\w+/.exec(src.slice(p, p + 80));
    if (!id) throw new Error('DSL inattendu @' + p);
    p += id[0].length;
    if (id[0] === 'null') return null;
    if (id[0] === 'true') return true;
    if (id[0] === 'false') return false;
    ws();
    if (src[p] !== '(') return id[0];
    p++; const args = []; ws();
    if (src[p] === ')') p++;
    else for (;;) { args.push(value()); ws(); if (src[p] === ',') { p++; continue; } if (src[p] === ')') { p++; break; } throw new Error('DSL ) attendu'); }
    const f = classes[id[0]];
    if (!f) return args;
    const o = {}; f.forEach((k, n) => { o[k] = args[n]; }); return o;
  }
  return value();
}
function parseText(t) {
  const s = String(t || '').trim();
  if (s[0] === '{' || s[0] === '[') return JSON.parse(s);
  return parseDsl(s);
}

/* ---------- Mise en forme commune (analyse générale ou guide de match-up) ---------- */
const nb = (x) => (typeof x === 'number' && isFinite(x) ? x : 0);
const arr = (x) => (Array.isArray(x) ? x : x ? [x] : []);
function runeOf(r) {
  if (!r || !r.primary_page_id || !arr(r.primary_rune_ids).length) return null;
  return { runes: `${r.primary_page_id}:${arr(r.primary_rune_ids).join(',')}|${r.secondary_page_id}:${arr(r.secondary_rune_ids).join(',')}`,
    shards: arr(r.stat_mod_ids).join(','), games: nb(r.play), wins: nb(r.win), name: r.primary_page_name || '' };
}
const setOf = (x) => ({ items: arr(x.ids).map(Number).filter(Boolean), games: nb(x.play), wins: nb(x.win) });
function normalize(raw, role, oppKey) {
  const d = (raw && raw.data) || {};
  const sum = d.summary || {};
  const POS = { top: 'TOP', jungle: 'JUNGLE', mid: 'MID', adc: 'ADC', support: 'SUPPORT' };
  const pos = arr(sum.positions).find((x) => x && String(x.name).toUpperCase() === POS[role]) || arr(sum.positions)[0] || {};
  const ps = pos.stats || {};
  const games = nb(ps.play) || nb((sum.average_stats || {}).play);
  const wr = ps.win_rate != null ? ps.win_rate : (sum.average_stats || {}).win_rate;
  const out = { src: 'opgg', vs: false, champ: raw.my_champion || raw.champion || '', role, games, wins: Math.round(games * nb(wr)) };

  /* Runes : pages complètes (guide de match-up) ou page principale (analyse) */
  const pages = [];
  arr(d.rune_pages).forEach((pg) => arr(pg.builds).forEach((b) => pages.push(b)));
  (pages.length ? pages : arr(d.runes)).map(runeOf).filter(Boolean).forEach((r) => {
    if (!out.runes) out.runes = [];
    if (!out.runes.some((x) => x.runes === r.runes && x.shards === r.shards)) out.runes.push(r);
  });
  out.runes = (out.runes || []).sort((a, b) => b.games - a.games).slice(0, 5);
  out.spells = arr(d.summoner_spells).map((s) => ({ spells: arr(s.ids).map(Number).sort((a, b) => a - b).join(','), games: nb(s.play), wins: nb(s.win) })).filter((s) => s.spells).slice(0, 2);
  out.start = arr(d.starter_items).map(setOf).filter((s) => s.items.length).slice(0, 2);
  out.boots = arr(d.boots).map(setOf).filter((s) => s.items.length).map((s) => ({ item: s.items[0], games: s.games, wins: s.wins })).slice(0, 2);
  out.core = arr(d.core_items).map(setOf).filter((s) => s.items.length >= 2).slice(0, 3);

  /* Objets suivants : 4e, 5e, 6e objets puis objets de fin, sans ceux du kit principal */
  const core0 = new Set((out.core[0] || { items: [] }).items);
  const later = new Map(), pool = new Map();
  const addTo = (m, x, w) => { const o = m.get(x.id) || { item: x.id, games: 0, wins: 0 }; o.games += x.games * w; o.wins += x.wins * w; m.set(x.id, o); };
  const each = (list, w, toLater) => arr(list).forEach((s) => {
    const it = setOf(s); if (it.items.length !== 1) { it.items.forEach((id) => addTo(pool, { id, games: it.games, wins: it.wins }, w)); return; }
    const x = { id: it.items[0], games: it.games, wins: it.wins };
    addTo(pool, x, w); if (toLater && !core0.has(x.id)) addTo(later, x, w);
  });
  each(d.fourth_items, 1, true); each(d.fifth_items, 0.8, true); each(d.sixth_items, 0.6, true); each(d.last_items, 0.5, true);
  arr(d.core_items).forEach((s) => each([].concat(arr(s.ids).map((id) => ({ ids: [id], play: s.play, win: s.win }))), 1, false));
  arr(d.single_items).forEach((g) => each(g.items, 0.5, false));
  const round = (o) => ({ item: o.item, games: Math.round(o.games), wins: Math.round(o.wins) });
  out.later = [...later.values()].filter((o) => o.games >= 3).sort((a, b) => b.games - a.games).slice(0, 6).map(round);
  out.pool = [...pool.values()].filter((o) => o.games >= 3).sort((a, b) => b.games - a.games).slice(0, 40).map(round);

  /* Compétences */
  const sk = arr(d.skills)[0] || null;
  const sm = arr(d.skill_masteries)[0] || d.skill_masteries || null;
  if (sk && arr(sk.order).length) {
    const prio = sm && arr(sm.ids).length ? arr(sm.ids) : null;
    const order = prio || ['Q', 'W', 'E'].sort((a, b) => arr(sk.order).slice(0, 9).filter((x) => x === b).length - arr(sk.order).slice(0, 9).filter((x) => x === a).length);
    out.skills = { order: order.join(' > '), first: arr(sk.order).slice(0, 3).join(' '), full: arr(sk.order), games: nb(sk.play), wins: nb(sk.win), share: nb(sk.pick_rate) };
  }

  /* Match-up */
  if (oppKey) {
    const ct = arr(pos.counters).find((x) => x && +x.champion_id === +oppKey) || arr(d.weak_counters).concat(arr(d.strong_counters), arr(d.counters)).find((x) => x && +x.champion_id === +oppKey);
    if (ct) { out.muGames = nb(ct.play); out.muWins = ct.my_win_rate != null && nb(ct.play) ? Math.round(nb(ct.play) * ct.my_win_rate) : nb(ct.win); }
    if (raw.opponent_champion) {
      out.vs = true;
      out.opp = +oppKey;
      out.tip = d.opponent_champion_tip || '';
      out.laneAdv = d.lane_advantage_champion || '';
      out.killAdv = d.lane_solo_kill_advantage_champion || '';
      out.style = d.recommended_play_style || '';
    }
  }
  out.damage = d.damage_type || '';
  return out;
}

/* ---------- Client ---------- */
class OpGg {
  constructor({ dir, version, fetchImpl, log } = {}) {
    this.file = dir ? path.join(dir, 'opgg-cache.json') : null;
    this.app = `NoobLOL/${version || '?'}`;
    this.fetch = fetchImpl || ((...a) => fetch(...a));
    this.log = log || (() => {});
    this.cache = {};
    this.names = null;
    this.inflight = new Map();
    this.id = 1;
    try { if (this.file && fs.existsSync(this.file)) this.cache = JSON.parse(fs.readFileSync(this.file, 'utf8')) || {}; } catch (e) { this.cache = {}; }
  }
  save() {
    if (!this.file) return;
    clearTimeout(this.saveT);
    this.saveT = setTimeout(() => {
      const now = Date.now();
      Object.keys(this.cache).forEach((k) => { if (now - this.cache[k].t > 3 * TTL) delete this.cache[k]; });
      try { fs.writeFileSync(this.file, JSON.stringify(this.cache)); } catch (e) { /* cache seulement */ }
    }, 2000);
  }
  async tool(name, args) {
    const ctl = new AbortController();
    const to = setTimeout(() => ctl.abort(), 20000);
    try {
      const res = await this.fetch(ENDPOINT, {
        method: 'POST', signal: ctl.signal,
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: this.id++, method: 'tools/call', params: { name, arguments: Object.assign({ client_app: this.app }, args) } }),
      });
      let txt = await res.text();
      if (!res.ok) throw new Error(`OP.GG HTTP ${res.status}`);
      if (/^\s*(event|data):/m.test(txt) && txt.trim()[0] !== '{') txt = txt.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5)).pop() || '';
      const j = JSON.parse(txt);
      if (j.error) throw new Error(j.error.message || 'OP.GG erreur');
      const r = j.result || {};
      const t = arr(r.content).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
      if (r.isError) throw new Error(t || 'OP.GG erreur');
      return parseText(t);
    } finally { clearTimeout(to); }
  }
  /* Nom attendu par OP.GG : nom anglais en MAJUSCULES_SOULIGNÉES (Nunu & Willump → NUNU_WILLUMP, Wukong → WUKONG) */
  static upper(name) { return String(name || '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^A-Za-z0-9 ]/g, '').trim().replace(/\s+/g, '_').toUpperCase(); }
  async champName(key) {
    if (!this.names) {
      const c = this.cache['champions'];
      if (c && Date.now() - c.t < 7 * 86400000) this.names = c.v;
      else {
        const r = await this.tool('lol_list_champions', { lang: 'en_US', desired_output_fields: ['data.champions[].{champion_id,key,name}'] });
        const list = arr(((r || {}).data || {}).champions);
        const m = {};
        list.forEach((x) => { if (x && x.champion_id < 10000) m[x.champion_id] = OpGg.upper(x.name); });
        if (!Object.keys(m).length) throw new Error('OP.GG : liste des champions vide');
        this.names = m; this.cache['champions'] = { t: Date.now(), v: m }; this.save();
      }
    }
    return this.names[+key] || null;
  }
  async build(champKey, role, oppKey) {
    if (!ROLES.has(role)) throw new Error('rôle inconnu');
    const k = `b:${champKey}:${role}:${oppKey || 0}`;
    const c = this.cache[k];
    if (c && Date.now() - c.t < TTL) return c.v;
    if (this.inflight.has(k)) return this.inflight.get(k);
    const job = (async () => {
      const me = await this.champName(champKey);
      if (!me) return null;
      let v = null;
      if (oppKey) {
        const op = await this.champName(oppKey);
        if (op) {
          try {
            const raw = await this.tool('lol_get_lane_matchup_guide', { my_champion: me, opponent_champion: op, position: role, lang: 'fr_FR' });
            v = normalize(raw, role, oppKey);
            if (!v.games || !v.runes.length) v = null;
          } catch (e) { this.log('opgg matchup', e.message); }
        }
      }
      /* Match-up trop rare (champion hors de son rôle…) : build général, mais on garde les infos du match-up */
      const thin = (x) => !x || (x.runes[0] || { games: 0 }).games < MIN_MU || (x.core[0] || { games: 0 }).games < MIN_MU / 3;
      if (thin(v)) {
        const mu = v;
        const raw = await this.tool('lol_get_champion_analysis', { champion: me, position: role, game_mode: 'ranked', lang: 'fr_FR' });
        v = normalize(raw, role, oppKey);
        if (!v.games) v = mu;
        else if (mu) { ['muGames', 'muWins', 'tip', 'laneAdv', 'killAdv', 'style'].forEach((f) => { if (mu[f] != null && mu[f] !== '') v[f] = mu[f]; }); v.opp = +oppKey; v.thinMu = true; }
      }
      this.cache[k] = { t: Date.now(), v }; this.save();
      return v;
    })().catch((e) => {
      this.log('opgg', e.message);
      if (c) return c.v;          /* service injoignable : on garde la dernière réponse connue */
      throw e;
    }).finally(() => this.inflight.delete(k));
    this.inflight.set(k, job);
    return job;
  }
}

module.exports = { OpGg, parseDsl, parseText, normalize };
