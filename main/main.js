/* Noob LOL — processus principal Electron */
const { app, BrowserWindow, ipcMain, shell, screen, desktopCapturer, safeStorage, session, Menu, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const { Config } = require('./config');
const { LcuWatcher } = require('./lcu');
const { LiveWatcher } = require('./live');
const { RiotApi, PLATFORMS } = require('./riotapi');
const { StatsDb } = require('./db');
const { Collector } = require('./collector');
const { PostGame } = require('./postgame');
const { KeyWatch } = require('./keyrenew');
const { History } = require('./history');
const { SimServer } = require('./simulator');
const { DamageTypes } = require('./damage');
const statsFile = require('./statsfile');
const { clientMatchApi, withFallback } = require('./lcumatch');
const { playerTags } = require('./tags');
const { OpGg } = require('./opgg');
let opgg = null;
const { seedPath, applySeed } = require('./seed');

if (!app.requestSingleInstanceLock()) { app.quit(); }

let matchApi = null, dmgTypes = null, loadov = null, loadovData = null, sim = null, simWin = null, hist = null, win = null, mini = null, overlay = null, overlayData = null, ovSaveT = null, cfg, api, db, collector, post, lastLive = null, keys, colWasRunning = false;
const infoCache = new Map(); /* puuid → rang et niveau */
const lcu = new LcuWatcher(() => cfg && cfg.data.lolPath);
const live = new LiveWatcher();
const RENDERER = path.join(__dirname, '..', 'renderer');

function send(ch, data) { if (win && !win.isDestroyed()) win.webContents.send(ch, data); }
const secureWebPrefs = () => ({ preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false });

function createWindow() {
  win = new BrowserWindow({
    width: 1320, height: 860, minWidth: 900, minHeight: 600, backgroundColor: '#070d18', title: 'Noob LOL',
    icon: path.join(RENDERER, 'icons', 'icon-512.png'), autoHideMenuBar: true, show: false, webPreferences: secureWebPrefs(),
  });
  /* Ouverture en plein écran (fenêtre agrandie) */
  win.once('ready-to-show', () => { win.maximize(); win.show(); });
  win.loadFile(path.join(RENDERER, 'index.html'));
  /* Les liens externes s'ouvrent dans le navigateur, jamais dans l'appli. */
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https:\/\//.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e, url) => { if (!url.startsWith('file://')) { e.preventDefault(); if (/^https:\/\//.test(url)) shell.openExternal(url); } });
  win.on('closed', () => { win = null; if (loadov && !loadov.isDestroyed()) loadov.close(); if (simWin && !simWin.isDestroyed()) simWin.close(); if (mini && !mini.isDestroyed()) mini.close(); if (overlay && !overlay.isDestroyed()) overlay.close(); if (progov && !progov.isDestroyed()) progov.close(); if (keys && keys.win && !keys.win.isDestroyed()) keys.win.close(); });
}

/* ---------- Mini-carte sur un deuxième écran ---------- */
async function screenSources(withThumb) {
  const size = withThumb ? { width: 1600, height: 900 } : { width: 1, height: 1 };
  const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: size });
  return sources.map((s) => ({ id: s.id, name: s.name, displayId: s.display_id, thumb: withThumb ? s.thumbnail.toDataURL() : '' }));
}
function displays() {
  const primary = screen.getPrimaryDisplay().id;
  return screen.getAllDisplays().map((d, i) => ({ id: d.id, label: d.label || `Écran ${i + 1}`, primary: d.id === primary, bounds: d.bounds, scale: d.scaleFactor }));
}
async function miniConfig() {
  const m = cfg.data.minimap;
  const srcs = await screenSources(false);
  const primary = String(screen.getPrimaryDisplay().id);
  const src = srcs.find((s) => s.displayId === String(m.sourceDisplayId || primary)) || srcs[0];
  return { sourceId: src ? src.id : null, crop: m.crop };
}
async function openMinimap() {
  const ds = screen.getAllDisplays();
  const primary = screen.getPrimaryDisplay();
  const target = ds.find((d) => d.id === cfg.data.minimap.displayId) || ds.find((d) => d.id !== primary.id) || primary;
  if (mini && !mini.isDestroyed()) { mini.setBounds(target.workArea); mini.webContents.send('minimap:config', await miniConfig()); mini.focus(); return true; }
  mini = new BrowserWindow({
    x: target.workArea.x, y: target.workArea.y, width: target.workArea.width, height: target.workArea.height,
    backgroundColor: '#000000', title: 'Noob LOL — Mini-carte', frame: false, alwaysOnTop: !!cfg.data.minimap.alwaysOnTop, autoHideMenuBar: true,
    icon: path.join(RENDERER, 'icons', 'icon-512.png'), webPreferences: secureWebPrefs(),
  });
  mini.loadFile(path.join(RENDERER, 'minimap.html'));
  mini.webContents.on('did-finish-load', async () => mini.webContents.send('minimap:config', await miniConfig()));
  mini.on('closed', () => { mini = null; send('minimap:state', false); });
  send('minimap:state', true);
  return true;
}

/* ---------- Encart « Mon build » par-dessus le jeu ----------
   Petite fenêtre transparente, toujours au premier plan, placée par défaut en bas de l'écran du jeu
   entre la barre des compétences et la mini-carte. Elle se déplace à la souris ; sa position est retenue.
   Elle n'affiche que ton propre build (aucune information cachée du jeu). */
const OV_W = 300, OV_H = 118;
function gameDisplay() {
  const id = cfg.data.minimap.sourceDisplayId;
  return screen.getAllDisplays().find((d) => String(d.id) === String(id)) || screen.getPrimaryDisplay();
}
function overlayBounds() {
  const o = cfg.data.overlay || {};
  const onScreen = o.x != null && o.y != null && screen.getAllDisplays().some((d) => o.x + OV_W > d.bounds.x + 20 && o.x < d.bounds.x + d.bounds.width - 20 && o.y + OV_H > d.bounds.y + 20 && o.y < d.bounds.y + d.bounds.height - 20);
  if (onScreen) return { x: Math.round(o.x), y: Math.round(o.y), width: OV_W, height: OV_H };
  const b = gameDisplay().bounds, crop = cfg.data.minimap.crop || { x: 0.857 };
  return { x: Math.round(b.x + crop.x * b.width - OV_W - 16), y: Math.round(b.y + b.height - OV_H - 10), width: OV_W, height: OV_H };
}
function setOverlay(data) {
  overlayData = data || null;
  const want = !!(overlayData && cfg.data.overlay.enabled);
  if (!want) { if (overlay && !overlay.isDestroyed() && overlay.isVisible()) overlay.hide(); return; }
  if (!overlay || overlay.isDestroyed()) {
    overlay = new BrowserWindow(Object.assign(overlayBounds(), {
      frame: false, transparent: true, backgroundColor: '#00000000', resizable: false, maximizable: false, minimizable: false, fullscreenable: false,
      skipTaskbar: true, alwaysOnTop: true, hasShadow: false, show: false, title: 'Noob LOL — Mon build', webPreferences: secureWebPrefs(),
    }));
    overlay.setAlwaysOnTop(true, 'screen-saver');
    /* Seule interaction possible : le faire glisser pour le déplacer (aucun bouton, aucun clic sur les objets) ;
       une fois lâché, il se remet au premier plan au-dessus du jeu */
    overlay.loadFile(path.join(RENDERER, 'overlay.html'));
    overlay.webContents.on('did-finish-load', () => { if (overlay && !overlay.isDestroyed() && overlayData) { overlay.webContents.send('overlay:data', overlayData); overlay.showInactive(); } });
    overlay.on('move', () => {
      clearTimeout(ovSaveT);
      if (overlay && !overlay.isDestroyed()) overlay.setAlwaysOnTop(true, 'screen-saver');
      ovSaveT = setTimeout(() => { if (overlay && !overlay.isDestroyed()) { const b = overlay.getBounds(); cfg.set({ overlay: { x: b.x, y: b.y } }); } }, 400);
    });
    overlay.on('closed', () => { overlay = null; });
    return;
  }
  overlay.webContents.send('overlay:data', overlayData);
  if (!overlay.isVisible()) { overlay.showInactive(); overlay.setAlwaysOnTop(true, 'screen-saver'); }
}

/* ---------- Encart « Ma progression » par-dessus le jeu (comme celui du build : on peut seulement le déplacer) ---------- */
const PV_W = 280, PV_H = 330;
let progSize = null;
const progH = (d) => 66 + 44 * Math.max(1, ((d && d.rows) || []).length);
let progov = null, progovData = null, pvSaveT = null;
function progBounds() {
  const o = (cfg.data.overlay || {}).prog || {};
  const onScreen = o.x != null && o.y != null && screen.getAllDisplays().some((d) => o.x + PV_W > d.bounds.x + 20 && o.x < d.bounds.x + d.bounds.width - 20 && o.y + PV_H > d.bounds.y + 20 && o.y < d.bounds.y + d.bounds.height - 20);
  const h = progSize ? progSize.h : progH(progovData), w = progSize ? progSize.w : PV_W;
  if (onScreen) return { x: Math.round(o.x), y: Math.round(o.y), width: w, height: h };
  const b = gameDisplay().bounds;
  return { x: Math.round(b.x + 12), y: Math.round(b.y + b.height * 0.32), width: w, height: h };
}
function setProgOverlay(data) {
  progovData = data || null;
  const want = !!(progovData && cfg.data.overlay.enabled && ((cfg.data.overlay.prog || {}).enabled !== false));
  if (!want) { if (progov && !progov.isDestroyed() && progov.isVisible()) progov.hide(); return; }
  if (!progov || progov.isDestroyed()) {
    progov = new BrowserWindow(Object.assign(progBounds(), {
      frame: false, transparent: true, backgroundColor: '#00000000', resizable: false, maximizable: false, minimizable: false, fullscreenable: false,
      skipTaskbar: true, alwaysOnTop: true, hasShadow: false, show: false, title: 'Noob LOL — Ma progression', webPreferences: secureWebPrefs(),
    }));
    progov.setAlwaysOnTop(true, 'screen-saver');
    progov.loadFile(path.join(RENDERER, 'progov.html'));
    progov.webContents.on('did-finish-load', () => { if (progov && !progov.isDestroyed() && progovData) { progov.webContents.send('progov:data', progovData); progov.showInactive(); } });
    progov.on('move', () => {
      clearTimeout(pvSaveT);
      if (progov && !progov.isDestroyed()) progov.setAlwaysOnTop(true, 'screen-saver');
      pvSaveT = setTimeout(() => { if (progov && !progov.isDestroyed()) { const b = progov.getBounds(); cfg.set({ overlay: { prog: { x: b.x, y: b.y } } }); } }, 400);
    });
    progov.on('closed', () => { progov = null; });
    return;
  }
  /* Hauteur selon le nombre d'indicateurs affichés */
  progov.webContents.send('progov:data', progovData);
  if (!progov.isVisible()) { progov.showInactive(); progov.setAlwaysOnTop(true, 'screen-saver'); }
}

/* ---------- Infos des joueurs par-dessus l'écran de chargement ----------
   Fenêtre transparente sur tout l'écran du jeu, qui laisse passer les clics : une bande en haut (équipe bleue)
   et une en bas (équipe rouge), au-dessus et au-dessous des cartes de chargement. Elle se ferme dès que la partie commence. */
const withLayout = (d) => Object.assign({}, d, { layout: cfg.data.overlay.layout || null });
function setLoadOverlay(data) {
  loadovData = data || null;
  const want = !!(loadovData && (loadovData.preview || (cfg.data.overlay.enabled && cfg.data.overlay.loading !== false)));
  if (!want) { if (loadov && !loadov.isDestroyed()) { loadov.close(); } loadov = null; return; }
  if (!loadov || loadov.isDestroyed()) {
    const b = gameDisplay().bounds;
    loadov = new BrowserWindow({ x: b.x, y: b.y, width: b.width, height: b.height, frame: false, transparent: true, backgroundColor: '#00000000', resizable: false, movable: false, enableLargerThanScreen: true, thickFrame: false,
      skipTaskbar: true, alwaysOnTop: true, focusable: false, hasShadow: false, show: false, title: 'Noob LOL — Chargement', webPreferences: secureWebPrefs() });
    loadov.setAlwaysOnTop(true, 'screen-saver');
    loadov.setIgnoreMouseEvents(true);
    loadov.loadFile(path.join(RENDERER, 'loadov.html'));
    /* Windows peut réduire une fenêtre à la zone de travail (sans la barre des tâches) : on reprend tout l'écran du jeu */
    const fit = () => { if (loadov && !loadov.isDestroyed()) { const bb = gameDisplay().bounds; loadov.setBounds({ x: bb.x, y: bb.y, width: bb.width, height: bb.height }); } };
    loadov.webContents.on('did-finish-load', () => { if (loadov && !loadov.isDestroyed() && loadovData) { loadov.webContents.send('loadov:data', withLayout(loadovData)); loadov.showInactive(); fit(); setTimeout(fit, 300); } });
    loadov.on('closed', () => { loadov = null; });
    return;
  }
  loadov.webContents.send('loadov:data', withLayout(loadovData));
  if (!loadov.isVisible()) loadov.showInactive();
}

/* ---------- Simulateur de partie (outil de test) ----------
   Ouvre une fenêtre qui joue le rôle du client LoL et du jeu. Tant qu'elle est ouverte, Noob LOL s'y connecte
   au lieu du vrai client ; à la fermeture, tout redevient normal. */
async function openSimulator() {
  if (simWin && !simWin.isDestroyed()) { simWin.focus(); return true; }
  sim = new SimServer();
  const info = await sim.start();
  lcu.simCreds = info.lcu; lcu.creds = null;
  live.port = info.livePort;
  sim.on('action', (a) => { if (simWin && !simWin.isDestroyed()) simWin.webContents.send('sim:action', a); });
  sim.seen = { lcu: 0, live: 0 };
  sim.on('request', (r) => { sim.seen[r.kind || 'lcu'] = Date.now(); });
  simWin = new BrowserWindow({ width: 1280, height: 860, minWidth: 900, minHeight: 600, backgroundColor: '#0b0f1a', title: 'Noob LOL — Simulateur de partie', autoHideMenuBar: true,
    icon: path.join(RENDERER, 'icons', 'icon-512.png'), webPreferences: secureWebPrefs() });
  simWin.loadFile(path.join(RENDERER, 'simulateur.html'));
  simWin.on('closed', () => {
    simWin = null;
    if (sim) sim.stop(); sim = null;
    lcu.simCreds = null; lcu.creds = null; live.port = 2999;
    send('sim:state', false);
  });
  send('sim:state', true);
  return true;
}

/* ---------- IPC (seul pont entre l'interface et le PC) ---------- */
function handlers() {
  const h = (ch, fn) => ipcMain.handle(ch, async (e, ...a) => {
    try { return { ok: true, data: await fn(...a) }; } catch (err) { return { ok: false, error: err.message || String(err), status: err.status }; }
  });
  h('app:info', () => ({ version: app.getVersion(), platforms: PLATFORMS, packaged: app.isPackaged }));
  h('config:get', () => cfg.public());
  h('config:set', (patch) => {
    const before = cfg.data.platform;
    const out = cfg.set(patch);
    if (mini && patch && patch.minimap) miniConfig().then((c) => mini && mini.webContents.send('minimap:config', c));
    if (patch && patch.minimap && 'alwaysOnTop' in patch.minimap && mini) mini.setAlwaysOnTop(!!patch.minimap.alwaysOnTop);
    if (patch && patch.platform && patch.platform !== before && collector.running) { collector.stop(); }
    if (patch && patch.overlay && 'enabled' in patch.overlay) setOverlay(overlayData);
    if (patch && patch.overlay && ('loading' in patch.overlay || 'enabled' in patch.overlay || 'layout' in patch.overlay)) setLoadOverlay(loadovData);
    return out;
  });
  h('config:setKey', async (key) => { cfg.setApiKey(key); if (!key) { keys.set('missing'); return { valid: false }; } await api.status(); return { valid: true }; });
  h('key:status', () => keys.info());
  h('key:renew', () => { keys.openRenew({ BrowserWindow, shell, parent: win }); return true; });
  h('config:testKey', async () => { await api.status(); return { valid: true }; });
  h('lcu:state', () => lcu.state);
  h('lcu:applyRunes', (page) => lcu.applyRunes(page));
  h('lcu:applySpells', (spells) => lcu.applySpells(spells));
  h('live:state', () => live.last);

  /* Sans clé Riot : mon profil lu dans le client LoL (compte connecté, rangs, maîtrises, historique) */
  async function clientProfile() {
    if (!lcu.creds || !lcu.state.summoner) throw new Error('Sans clé Riot, lance le client League of Legends pour voir ton profil et ton historique (ou ajoute une clé dans les Réglages).');
    const sm = lcu.state.summoner;
    const [rk, mast] = await Promise.all([lcu.get('/lol-ranked/v1/current-ranked-stats').catch(() => null), lcu.get('/lol-champion-mastery/v1/local-player/champion-mastery').catch(() => null)]);
    const leagues = ((rk && rk.queues) || []).filter((q) => q.tier && q.tier !== 'NONE' && q.tier !== '').map((q) => ({ queueType: q.queueType, tier: q.tier, rank: q.division && q.division !== 'NA' ? q.division : 'I', leaguePoints: q.leaguePoints || 0, wins: q.wins || 0, losses: q.losses || 0 }));
    const mastery = (Array.isArray(mast) ? mast : (mast && mast.masteries) || []).map((m) => ({ championId: m.championId, championLevel: m.championLevel, championPoints: m.championPoints })).sort((a, b) => b.championPoints - a.championPoints).slice(0, 15);
    const ids = await matchApi.matchIds(sm.puuid, { count: 10 }).catch(() => []);
    const matches = [];
    for (const mid of ids.slice(0, 10)) {
      try {
        const m = await matchApi.match(mid);
        const p = m.info.participants.find((x) => x.puuid === sm.puuid);
        if (p) matches.push({ id: mid, queue: m.info.queueId, created: m.info.gameCreation, duration: m.info.gameDuration, champ: p.championId, champName: p.championName, role: p.teamPosition, win: p.win, k: p.kills, d: p.deaths, a: p.assists, cs: (p.totalMinionsKilled || 0) + (p.neutralMinionsKilled || 0), items: [p.item0, p.item1, p.item2, p.item3, p.item4, p.item5, p.item6], vision: p.visionScore, remake: !!p.gameEndedInEarlySurrender });
      } catch (e) { /* partie illisible : on passe */ }
    }
    return { account: { puuid: sm.puuid, gameName: sm.gameName, tagLine: sm.tagLine }, summoner: { puuid: sm.puuid, summonerLevel: sm.level, profileIconId: sm.icon }, leagues, mastery, matches, source: 'client' };
  }
  const keyDead = (e) => e && (e.status === 401 || e.status === 403) && lcu.creds && lcu.state.summoner;
  h('riot:profile', async (riotId) => {
    if (!cfg.getApiKey()) return clientProfile();
    try { return await apiProfile(riotId); } catch (e) { if (keyDead(e)) return clientProfile(); throw e; }
  });
  async function apiProfile(riotId) {
    const id = riotId && riotId.gameName ? riotId : cfg.data.riotId;
    if (!id || !id.gameName || !id.tagLine) throw new Error('Indique ton Riot ID (ex. Carotte#EUW) dans les Réglages, ou lance le client du jeu.');
    const acc = await api.account(id.gameName, id.tagLine);
    const [summ, leagues, mastery, ids] = await Promise.all([api.summoner(acc.puuid), api.leagues(acc.puuid), api.masteries(acc.puuid, 15), api.matchIds(acc.puuid, { queue: 0, count: 10 }, 5)]);
    const matches = [];
    for (const mid of ids) {
      try {
        const m = await api.match(mid, 5);
        const p = m.info.participants.find((x) => x.puuid === acc.puuid);
        if (p) matches.push({ id: mid, queue: m.info.queueId, created: m.info.gameCreation, duration: m.info.gameDuration, champ: p.championId, champName: p.championName, role: p.teamPosition, win: p.win, k: p.kills, d: p.deaths, a: p.assists, cs: (p.totalMinionsKilled || 0) + (p.neutralMinionsKilled || 0), items: [p.item0, p.item1, p.item2, p.item3, p.item4, p.item5, p.item6], vision: p.visionScore, remake: !!p.gameEndedInEarlySurrender });
      } catch (e) { /* partie illisible : on passe */ }
    }
    return { account: acc, summoner: summ, leagues, mastery, matches };
  }
  /* Mes 20 dernières parties sur la Faille (progression, choix des champions) */
  h('riot:history', async (riotId) => {
    const id = riotId && riotId.gameName ? riotId : cfg.data.riotId;
    if (!cfg.getApiKey()) {
      if (!lcu.creds || !lcu.state.summoner) throw new Error('Sans clé Riot, lance le client League of Legends pour lire ton historique (ou ajoute une clé dans les Réglages).');
      return { puuid: lcu.state.summoner.puuid, games: await hist.get(lcu.state.summoner.puuid, 40), source: 'client' };
    }
    if (!id || !id.gameName || !id.tagLine) throw new Error('Indique ton Riot ID dans les Réglages, ou lance le client du jeu.');
    let acc;
    try { acc = await api.account(id.gameName, id.tagLine); } catch (e) { if (keyDead(e)) return { puuid: lcu.state.summoner.puuid, games: await hist.get(lcu.state.summoner.puuid, 40), source: 'client' }; throw e; }
    return { puuid: acc.puuid, games: await hist.get(acc.puuid, 40) };
  });
  h('riot:masteries', async (puuid) => api.masteries(puuid, 30));

  /* Rangs et niveaux : d'abord le client LoL (sans clé), sinon l'API Riot */
  h('players:info', async (puuids) => {
    const out = {};
    for (const id of (puuids || []).filter(Boolean).slice(0, 10)) {
      const c = infoCache.get(id);
      if (c && Date.now() - c.at < 20 * 60000) { out[id] = c.v; continue; }
      let v = null;
      if (lcu.creds) v = await lcu.playerInfo(id).catch(() => null);
      if (!v && cfg.getApiKey()) {
        try {
          const [sm, lg] = await Promise.all([api.summoner(id), api.leagues(id)]);
          const q = (k) => { const x = (lg || []).find((e) => e.queueType === k); return x ? { tier: x.tier, division: ['MASTER', 'GRANDMASTER', 'CHALLENGER'].includes(x.tier) ? '' : x.rank, lp: x.leaguePoints, wins: x.wins, losses: x.losses } : null; };
          v = { level: sm.summonerLevel, solo: q('RANKED_SOLO_5x5'), flex: q('RANKED_FLEX_SR') };
        } catch (e) { v = null; }
      }
      if (v) infoCache.set(id, { at: Date.now(), v });
      out[id] = v;
    }
    return out;
  });
  /* Dernières parties de chaque joueur (écran de chargement) : historique du client, sinon API Riot (moins de parties) */
  const recentCache = new Map();
  /* Étiquettes de chaque joueur (OTP, débutant avec ce champion, séries, style de jeu…) : list [{ puuid, champ, role }] */
  const tagsCache = new Map();
  h('players:tags', async (list) => {
    const out = {};
    for (const it of (list || []).slice(0, 10)) {
      const id = it && it.puuid, champ = +(it && it.champ) || 0, key = `${id || ''}:${champ}`;
      if (!id || !lcu.creds) { out[key] = id ? null : { hidden: true }; continue; }
      const c = tagsCache.get(key);
      if (c && Date.now() - c.at < 10 * 60000) { out[key] = c.v; continue; }
      const h = await lcu.history(id).catch(() => null);
      let v = null;
      if (h && h.hidden) v = { hidden: true };
      else if (h) { const info = await lcu.playerInfo(id).catch(() => null); v = { tags: playerTags(h.games, id, champ, info, it.role || '') }; }
      if (v) tagsCache.set(key, { at: Date.now(), v });
      out[key] = v;
    }
    return out;
  });
  /* Forme de chaque joueur au chargement : ses 10 dernières parties CLASSÉES avec le champion qu'il joue.
     list : [{ puuid, champ }] (ou des puuid seuls). Historique masqué → { hidden: true } */
  h('players:recent', async (list) => {
    const out = {};
    for (const it of (list || []).slice(0, 10)) {
      const id = typeof it === 'string' ? it : it && it.puuid, champ = typeof it === 'string' ? 0 : +(it && it.champ) || 0;
      const key = `${id || ''}:${champ}`;
      if (!id) { out[key] = { hidden: true }; continue; }
      const c = recentCache.get(key);
      if (c && Date.now() - c.at < 15 * 60000) { out[key] = c.v; continue; }
      let v = null;
      if (lcu.creds) v = await (champ ? lcu.rankedChampStats(id, champ, 10) : lcu.recentStats(id, 10)).catch(() => null);
      if (!v && cfg.getApiKey() && !sim) {
        try {
          const ids = await api.matchIds(id, { queue: 420, count: champ ? 15 : 10 }, 4);
          const L2 = [];
          for (const mid of ids) {
            if (L2.length >= 10) break;
            const m = await api.match(mid, 4).catch(() => null); const p = m && m.info.participants.find((x) => x.puuid === id);
            if (p && !p.gameEndedInEarlySurrender && (!champ || +p.championId === champ)) L2.push({ win: p.win, k: p.kills, d: p.deaths, a: p.assists });
          }
          const sm = (k) => L2.reduce((a, x) => a + x[k], 0);
          v = L2.length ? { games: L2.length, wins: L2.filter((x) => x.win).length, k: sm('k') / L2.length, d: sm('d') / L2.length, a: sm('a') / L2.length, kda: (sm('k') + sm('a')) / Math.max(1, sm('d')), champ, ranked: true } : { games: 0, wins: 0, champ, ranked: true };
        } catch (e) { v = e && (e.status === 403 || e.status === 404) ? { hidden: true } : null; }
      }
      if (v) recentCache.set(key, { at: Date.now(), v });
      out[key] = v;
    }
    /* Diagnostic : ce que le client a répondu pour chaque joueur (à envoyer en cas de souci) */
    try { fs.writeFileSync(path.join(app.getPath('userData'), 'diagnostic-chargement.json'), JSON.stringify({ quand: new Date().toISOString(), partie: lcu.state.game ? lcu.state.game.raw : null, joueurs: lcu.state.game ? lcu.state.game.players.map((p) => ({ equipe: p.team, champ: p.champ, nom: p.name ? 'oui' : 'non', puuid: p.puuid ? 'oui' : 'non', masque: !!p.hidden })) : null, resultats: out, client: lcu.histDiag || {} }, null, 1)); } catch (e) { /* ignoré */ }
    return out;
  });
  h('postgame:get', () => post.data);
  h('postgame:load', (matchId, puuid) => post.load(matchId, puuid || (lcu.state.summoner ? lcu.state.summoner.puuid : '')));

  /* Moteur de base : builds OP.GG (serveur public officiel), repli sur les parties du collecteur si injoignable */
  h('opgg:build', (champ, role, opp) => {
    if (!opgg) opgg = new OpGg({ dir: app.getPath('userData'), version: app.getVersion(), log: (...a) => console.log('[opgg]', ...a) });
    return opgg.build(+champ, role, +opp || 0);
  });
  h('stats:counts', () => db.counts());
  h('stats:champ', (champ, role, days) => db.champ(champ, role, days));
  h('stats:roleDist', (champs) => db.roleDist(champs));
  h('stats:builds', (champ, role, days) => db.builds(champ, role, days));
  h('stats:tier', (role, days, minGames) => db.tier(role, days, minGames));
  h('stats:counters', (enemy, role, days) => db.counters(enemy, role, days));
  h('stats:matchup', (champ, opp, role, days) => db.matchup(champ, opp, role, days));
  h('stats:mainRole', (champ) => db.mainRole(champ));
  /* Partage des statistiques : export dans un fichier « .nooblolstats », import par fusion */
  h('stats:export', async () => {
    db.flush();
    const c = db.counts();
    const day = new Date().toISOString().slice(0, 10);
    const r = await dialog.showSaveDialog(win, { title: 'Exporter mes statistiques', defaultPath: path.join(app.getPath('desktop'), `Statistiques Noob LOL ${String(cfg.data.platform || '').toUpperCase()} ${day}.nooblolstats`), filters: [{ name: 'Statistiques Noob LOL', extensions: ['nooblolstats'] }] });
    if (r.canceled || !r.filePath) return null;
    const meta = { format: 'nooblol-stats', version: 1, app: app.getVersion(), platform: cfg.data.platform, matches: c.matches, picks: c.picks, patches: (c.patches || []).map((p) => p.patch), exportedAt: Date.now() };
    const buf = statsFile.pack(db.exportBuffer(), meta);
    fs.writeFileSync(r.filePath, buf);
    return { path: r.filePath, size: buf.length, matches: c.matches };
  });
  h('stats:inspect', async (file) => {
    if (!file) { const r = await dialog.showOpenDialog(win, { title: 'Importer des statistiques', properties: ['openFile'], filters: [{ name: 'Statistiques Noob LOL', extensions: ['nooblolstats'] }] }); if (r.canceled || !r.filePaths[0]) return null; file = r.filePaths[0]; }
    const { meta } = statsFile.readMeta(fs.readFileSync(file));
    return { file, name: path.basename(file), meta };
  });
  h('stats:import', (file) => {
    const { db: buf } = statsFile.unpack(fs.readFileSync(file));
    const res = db.importBuffer(buf);
    db.flush();
    return Object.assign(res, { counts: db.counts() });
  });
  h('stats:clear', () => { collector.stop(); db.clearStats(); return db.counts(); });
  h('collector:start', () => { collector.start(); return collector.status(); });
  h('collector:stop', () => { colWasRunning = false; collector.stop(); return collector.status(); });
  h('collector:status', () => collector.status());

  h('minimap:displays', () => displays());
  h('minimap:sources', () => screenSources(true));
  h('minimap:source', () => miniConfig());
  h('minimap:open', () => openMinimap());
  h('minimap:close', () => { if (mini && !mini.isDestroyed()) mini.close(); return true; });
  h('minimap:isOpen', () => !!(mini && !mini.isDestroyed()));
  h('overlay:update', (d) => { setOverlay(d); return true; });
  h('progov:update', (d) => { setProgOverlay(d); return true; });
  h('progov:size', (w, h) => { if (progov && !progov.isDestroyed()) { const b = progov.getBounds(); w = Math.max(80, Math.min(600, Math.round(+w || 0))); h = Math.max(40, Math.min(800, Math.round(+h || 0))); if (b.width !== w || b.height !== h) progov.setBounds({ x: b.x, y: b.y, width: w, height: h }); progSize = { w, h }; } return true; });
  h('progov:reset', () => { cfg.set({ overlay: { prog: { x: null, y: null } } }); if (progov && !progov.isDestroyed()) progov.setBounds(progBounds()); return true; });
  h('sim:open', () => openSimulator());
  h('sim:isOpen', () => !!(simWin && !simWin.isDestroyed()));
  h('sim:push', (state) => { if (sim) sim.push(state); return true; });
  h('sim:ports', () => (sim ? { lcu: sim.lcuPort, live: sim.livePort, seen: sim.seen } : null));
  h('stats:pendingFile', () => { const f = pendingStatsFile; pendingStatsFile = null; return f; });
  h('champ:damage', (keys) => dmgTypes.get(keys));
  h('loadov:update', (d) => { setLoadOverlay(d); return true; });
  h('overlay:openItem', (id) => { if (win && !win.isDestroyed()) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); send('open:item', String(id)); } return true; });
  h('overlay:reset', () => { cfg.set({ overlay: { x: null, y: null } }); if (overlay && !overlay.isDestroyed()) overlay.setBounds(overlayBounds()); return true; });
  h('app:openData', () => shell.openPath(app.getPath('userData')));
  /* Base de builds NoobStatMotor livrée avec l'appli (fichier .md lisible) */
  h('app:openNsm', () => {
    const f = [path.join(process.resourcesPath || '', 'data', 'nooblol_builds_par_champion.md'), path.join(__dirname, '..', 'data', 'nooblol_builds_par_champion.md')].find((x) => { try { return fs.statSync(x).isFile(); } catch (e) { return false; } });
    return f ? shell.openPath(f) : 'introuvable';
  });
  h('open:external', (url) => { if (/^https:\/\//.test(url)) shell.openExternal(url); return true; });
  h('update:check', () => checkUpdate());
  h('update:state', () => upd);
  h('update:install', () => { try { require('electron-updater').autoUpdater.quitAndInstall(); } catch (e) { /* ignoré */ } return true; });
}

/* Mises à jour (GitHub Releases) : vérification automatique toutes les heures, ou à la demande (Réglages) */
let upd = { state: 'idle', version: '', percent: 0, error: '', checkedAt: 0 };
function setUpd(patch) { upd = Object.assign({}, upd, patch); send('update:state', upd); }
async function checkUpdate() {
  if (!app.isPackaged) { setUpd({ state: 'dev', checkedAt: Date.now() }); return upd; }
  if (upd.state === 'downloaded' || upd.state === 'downloading') return upd;
  setUpd({ state: 'checking', error: '' });
  try {
    const { autoUpdater } = require('electron-updater');
    const r = await autoUpdater.checkForUpdates();
    /* Pas de nouvelle version : l'événement « update-not-available » a déjà mis l'état à jour */
    if (r && r.updateInfo && upd.state === 'checking') setUpd({ state: r.isUpdateAvailable === false ? 'latest' : 'available', version: r.updateInfo.version, checkedAt: Date.now() });
  } catch (e) { setUpd({ state: 'error', error: e.message || String(e), checkedAt: Date.now() }); }
  return upd;
}
function autoUpdate() {
  if (!app.isPackaged) return;
  try {
    const { autoUpdater } = require('electron-updater');
    autoUpdater.on('checking-for-update', () => setUpd({ state: 'checking', error: '' }));
    autoUpdater.on('update-not-available', (info) => setUpd({ state: 'latest', version: (info && info.version) || app.getVersion(), checkedAt: Date.now() }));
    autoUpdater.on('update-available', (info) => setUpd({ state: 'downloading', version: info.version, percent: 0, checkedAt: Date.now() }));
    autoUpdater.on('download-progress', (p) => setUpd({ state: 'downloading', percent: Math.round(p.percent || 0) }));
    autoUpdater.on('error', (e) => setUpd({ state: 'error', error: (e && e.message) || String(e) }));
    autoUpdater.on('update-downloaded', (info) => { setUpd({ state: 'downloaded', version: info.version, percent: 100 }); send('update', { version: info.version }); });
    autoUpdater.checkForUpdates().catch(() => {});
    setInterval(() => autoUpdater.checkForUpdates().catch(() => {}), 60 * 60 * 1000);
  } catch (e) { /* mise à jour indisponible */ }
}

app.whenReady().then(async () => {
  Menu.setApplicationMenu(null);
  cfg = new Config(app.getPath('userData'), safeStorage);
  api = new RiotApi({ getKey: () => cfg.getApiKey(), getPlatform: () => cfg.data.platform });
  const dbFile = path.join(app.getPath('userData'), 'stats.sqlite');
  db = await StatsDb.open(dbFile);
  /* Nouvelle version : remplace la base locale par les statistiques fournies si elles sont plus complètes */
  if (cfg.data.seedChecked !== app.getVersion()) {
    try {
      const r = await applySeed({ db, dbFile, seedFile: seedPath(process.resourcesPath), reopen: () => StatsDb.open(dbFile) });
      db = r.db;
      if (r.replaced) console.log(`statistiques fournies installées : ${r.seed} lignes (avant : ${r.local})`);
    } catch (e) { console.error('statistiques fournies', e); }
    cfg.data.seedChecked = app.getVersion(); cfg.save();
  }
  collector = new Collector({ api, db, getConfig: () => cfg.data });
  collector.on('status', (s) => { if (s.running) colWasRunning = true; send('collector', s); });
  keys = new KeyWatch({ cfg, api });
  keys.on('change', (k) => send('keystatus', k));
  keys.on('renewed', (k) => {
    send('keyrenewed', k);
    /* Le collecteur s'était arrêté à cause de la clé expirée : on le relance */
    if (!collector.running && (colWasRunning || cfg.data.collector.autoStart)) collector.start();
  });
  /* Historique et fin de partie : clé Riot si elle marche, sinon l'historique du client LoL (aucune clé nécessaire) */
  matchApi = withFallback(api, clientMatchApi(lcu, () => cfg.data.platform), () => !!cfg.getApiKey());
  hist = new History({ api: matchApi, dir: app.getPath('userData') });
  dmgTypes = new DamageTypes({ dir: app.getPath('userData'), lcu });
  post = new PostGame({ api: matchApi, getPlatform: () => cfg.data.platform, dir: app.getPath('userData') });
  post.on('update', (d) => send('postgame', d));
  let postFor = null;
  lcu.on('state', (s) => {
    send('lcu', s);
    /* Fin de partie : statistiques complètes */
    if (s.game && s.game.ended && s.game.gameId && postFor !== s.game.gameId) {
      postFor = s.game.gameId;
      /* Partie simulée : Riot n'a pas de statistiques complètes, on garde l'état final de la partie */
      if (sim) post.start({ gameId: 0, live: lastLive, puuid: s.summoner ? s.summoner.puuid : '', hasKey: true, reason: 'Partie simulée : pas de statistiques complètes chez Riot.' });
      else post.start({ gameId: s.game.gameId, live: lastLive, puuid: s.summoner ? s.summoner.puuid : '', hasKey: !!cfg.getApiKey() || !!lcu.creds });
    }
  });
  live.on('data', (d) => {
    if (!d) { setOverlay(null); setProgOverlay(null); }
    /* L'écran de chargement dure tant que la partie n'a pas vraiment commencé (chrono à 0, pas d'événement « GameStart ») */
    else if (loadov && (d.time > 1 || (d.events || []).some((e) => e.name === 'GameStart'))) setLoadOverlay(null);
    /* Diagnostic : événements bruts de la dernière partie (noms des tours, des joueurs…), pour comprendre un compteur qui ne marche pas */
    if (!d && live.lastRawEvents && live.lastRawEvents.length) {
      try { fs.writeFileSync(path.join(app.getPath('userData'), 'diagnostic-evenements.json'), JSON.stringify({ at: new Date().toISOString(), players: (lastLive && lastLive.players || []).map((p) => ({ team: p.team, champ: p.champ, aliases: p.aliases })), events: live.lastRawEvents }, null, 1)); } catch (e) { /* ignoré */ }
      live.lastRawEvents = null;
    }
    if (d) lastLive = d;
    /* Le jeu se ferme sans que le client l'ait signalé (ex. client non détecté) : on garde au moins le dernier état */
    else if (lastLive && !lcu.state.connected) { post.start({ gameId: 0, live: lastLive, puuid: '', hasKey: false }); }
    send('live', d);
  });
  /* Capture d'écran (mini-carte) autorisée uniquement pour nos propres pages. */
  session.defaultSession.setPermissionRequestHandler((wc, perm, cb, details) => cb(perm === 'media' && String(details.requestingUrl || wc.getURL()).startsWith('file://')));
  session.defaultSession.setPermissionCheckHandler((wc, perm, origin) => perm === 'media' && String(origin || '').startsWith('file://'));
  handlers();
  createWindow();
  if (process.argv.includes('--simulateur')) win.webContents.once('did-finish-load', () => openSimulator().catch((e) => console.error('simulateur', e)));
  lcu.start(); live.start();
  if (cfg.data.collector.autoStart && cfg.getApiKey()) collector.start();
  keys.startTimer();
  autoUpdate();
});
/* Double-clic sur un fichier « .nooblolstats » : Noob LOL s'ouvre et propose l'import */
const statsArg = (argv) => (argv || []).find((a) => /\.nooblolstats$/i.test(String(a))) || null;
let pendingStatsFile = statsArg(process.argv);
app.on('second-instance', (e, argv) => {
  if (win) { if (win.isMinimized()) win.restore(); win.focus(); }
  const f = statsArg(argv); if (f) send('stats:openFile', f);
});
app.on('window-all-closed', () => { lcu.stop(); live.stop(); if (collector) collector.stop(); if (db) db.close(); app.quit(); });
