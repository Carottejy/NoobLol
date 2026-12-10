/* Lecture (seule) du client League of Legends lancé sur ce PC.
   Le client expose une API locale protégée par un mot de passe écrit dans son fichier « lockfile ».
   Noob LOL ne fait que LIRE : phase de jeu, joueur connecté, sélection des champions. Aucun clic n'est fait à ta place. */
const fs = require('fs');
const path = require('path');
const https = require('https');
const { execFile } = require('child_process');
const { EventEmitter } = require('events');

/* Le certificat du client est auto-signé : on ne l'accepte QUE pour 127.0.0.1. */
const localAgent = new https.Agent({ rejectUnauthorized: false, keepAlive: true });

function localGet(port, pathname, auth, timeout = 2500) { return localRequest(port, 'GET', pathname, auth, undefined, timeout); }
function localRequest(port, method, pathname, auth, body, timeout = 4000) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = https.request({ host: '127.0.0.1', port, path: pathname, method, agent: localAgent, timeout,
      headers: Object.assign({ Accept: 'application/json' }, data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {}, auth ? { Authorization: 'Basic ' + Buffer.from('riot:' + auth).toString('base64') } : {}) }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        if (res.statusCode === 404 && method === 'GET') return resolve(null);
        if (res.statusCode >= 400) { let msg = ''; try { msg = JSON.parse(body).message || ''; } catch (e) { /* ignoré */ } return reject(Object.assign(new Error(msg || 'HTTP ' + res.statusCode), { status: res.statusCode })); }
        try { resolve(body ? JSON.parse(body) : null); } catch (e) { resolve(body); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

/* Résumé de l'historique du client : victoires et KDA moyen des n dernières parties (hors parties annulées) */
function summarizeHistory(j, puuid, n = 10) {
  const games = ((j && j.games && j.games.games) || (j && j.games) || []).filter((g) => g && (g.gameDuration || 0) >= 300);
  const out = [];
  for (const g of games) {
    if (out.length >= n) break;
    const ids = g.participantIdentities || [];
    const id = ids.find((x) => x.player && x.player.puuid === puuid);
    const p = (g.participants || []).find((x) => id ? x.participantId === id.participantId : true);
    if (!p || !p.stats) continue;
    out.push({ win: !!p.stats.win, k: p.stats.kills || 0, d: p.stats.deaths || 0, a: p.stats.assists || 0, champ: p.championId || 0 });
  }
  if (!out.length) return null;
  const sum = (k) => out.reduce((s, x) => s + x[k], 0);
  return { games: out.length, wins: out.filter((x) => x.win).length, k: sum('k') / out.length, d: sum('d') / out.length, a: sum('a') / out.length, kda: (sum('k') + sum('a')) / Math.max(1, sum('d')) };
}

const RANKED = new Set([420, 440]);
function champOf(g, puuid) {
  const ids = g.participantIdentities || [];
  const id = ids.find((x) => x.player && x.player.puuid === puuid);
  const p = (g.participants || []).find((x) => (id ? x.participantId === id.participantId : true));
  return p ? +p.championId : 0;
}
/* Statistiques des n dernières parties classées avec ce champion (remakes exclus) */
function summarizeRanked(games, puuid, champ, n = 10) {
  const out = [];
  for (const g of games.filter((x) => x && RANKED.has(x.queueId) && (x.gameDuration || 0) >= 300).sort((a, b) => (b.gameCreation || 0) - (a.gameCreation || 0))) {
    if (out.length >= n) break;
    const ids = g.participantIdentities || [];
    const id = ids.find((x) => x.player && x.player.puuid === puuid);
    const p = (g.participants || []).find((x) => (id ? x.participantId === id.participantId : true));
    if (!p || !p.stats || +p.championId !== +champ) continue;
    out.push({ win: !!p.stats.win, k: p.stats.kills || 0, d: p.stats.deaths || 0, a: p.stats.assists || 0 });
  }
  if (!out.length) return { games: 0, wins: 0, champ: +champ, ranked: true };
  const sum = (k) => out.reduce((s, x) => s + x[k], 0);
  return { games: out.length, wins: out.filter((x) => x.win).length, k: sum('k') / out.length, d: sum('d') / out.length, a: sum('a') / out.length, kda: (sum('k') + sum('a')) / Math.max(1, sum('d')), champ: +champ, ranked: true };
}

function parseLockfile(txt) {
  const p = String(txt || '').trim().split(':');
  if (p.length < 5) return null;
  return { port: +p[2], password: p[3], protocol: p[4] };
}
function parseCommandLine(cmd) {
  const port = (String(cmd).match(/--app-port=(\d+)/) || [])[1];
  const pass = (String(cmd).match(/--remoting-auth-token=([\w-]+)/) || [])[1];
  return port && pass ? { port: +port, password: pass, protocol: 'https' } : null;
}

const POS = { top: 'top', jungle: 'jungle', middle: 'mid', bottom: 'adc', utility: 'support' };

/* Simplifie la session de sélection renvoyée par le client. */
function simplifySession(s) {
  if (!s) return null;
  const me = s.localPlayerCellId;
  const pick = (p) => ({ cellId: p.cellId, champ: p.championId || p.championPickIntent || 0, locked: !!p.championId, intent: !p.championId && !!p.championPickIntent,
    role: POS[p.assignedPosition] || '', spells: [p.spell1Id || 0, p.spell2Id || 0], isMe: p.cellId === me,
    puuid: p.puuid && !/^0+(-0+)*$/.test(p.puuid) ? p.puuid : '', name: p.gameName || '', tag: p.tagLine || '' });
  const bans = [].concat(((s.bans || {}).myTeamBans) || [], ((s.bans || {}).theirTeamBans) || []);
  (s.actions || []).flat().forEach((a) => { if (a.type === 'ban' && a.completed && a.championId) bans.push(a.championId); });
  /* Champion actuellement survolé par moi (avant validation) */
  let hover = 0;
  (s.actions || []).flat().forEach((a) => { if (a.actorCellId === me && a.type === 'pick' && a.championId) hover = a.championId; });
  const myTeam = (s.myTeam || []).map(pick);
  const mine = myTeam.find((p) => p.isMe);
  if (mine && !mine.champ && hover) mine.champ = hover;
  return {
    myTeam, theirTeam: (s.theirTeam || []).map(pick), bans: Array.from(new Set(bans.filter(Boolean))),
    timer: s.timer ? { phase: s.timer.phase, left: Math.round((s.timer.adjustedTimeLeftInPhase || 0) / 1000), at: Date.now() } : null,
    myRole: mine ? mine.role : '', benchEnabled: !!s.benchEnabled, isCustom: !!s.isCustomGame,
  };
}

/* Session de partie (gameflow) : équipes avec puuid et champion */
function simplifyGame(gs) {
  const gd = gs.gameData || {};
  const map = (arr, team) => (arr || []).map((p) => ({ puuid: p.puuid || '', champ: p.championId || 0, team, name: p.gameName || p.summonerName || '', tag: p.tagLine || '',
    role: POS[String(p.selectedPosition || p.assignedPosition || '').toLowerCase()] || '', spells: [p.spell1Id || 0, p.spell2Id || 0],
    aliases: [...new Set([p.gameName, p.summonerName, p.internalName, p.gameName && p.tagLine ? `${p.gameName}#${p.tagLine}` : ''].filter(Boolean))] }));
  const players = map(gd.teamOne, 'ORDER').concat(map(gd.teamTwo, 'CHAOS'));
  /* Joueurs au profil masqué : le client peut les omettre des équipes ou y cacher leur champion.
     On les complète avec la liste des champions choisis (playerChampionSelections), pour toujours avoir 10 joueurs. */
  const sels = (gd.playerChampionSelections || []).filter((x) => x && x.championId);
  sels.forEach((x) => {
    if (players.some((p) => p.champ === x.championId)) return;
    const blank = players.find((p) => !p.champ && ((x.puuid && p.puuid === x.puuid) || (!x.puuid && (p.spells[0] === x.spell1Id && p.spells[1] === x.spell2Id))));
    if (blank) { blank.champ = x.championId; blank.hidden = !blank.name; return; }
    const n1 = players.filter((p) => p.team === 'ORDER').length, n2 = players.filter((p) => p.team === 'CHAOS').length;
    if (n1 >= 5 && n2 >= 5) return;
    players.push({ puuid: x.puuid && !/^0+(-0+)*$/.test(x.puuid) ? x.puuid : '', champ: x.championId, team: n1 <= n2 ? 'ORDER' : 'CHAOS', name: '', tag: '', role: '', spells: [x.spell1Id || 0, x.spell2Id || 0], aliases: [], hidden: true });
  });
  players.forEach((p) => { if (!p.name && !p.puuid) p.hidden = true; });
  return { gameId: gd.gameId || 0, queueId: (gd.queue || {}).id || 0, players, ended: false,
    /* résumé pour le diagnostic du chargement */
    raw: { equipe1: (gd.teamOne || []).length, equipe2: (gd.teamTwo || []).length, selections: (gd.playerChampionSelections || []).length,
      cachés: (gd.teamOne || []).concat(gd.teamTwo || []).filter((p) => !p.puuid || !(p.gameName || p.summonerName)).map((p) => ({ cles: Object.keys(p).slice(0, 20), champ: p.championId || 0 })) } };
}

class LcuWatcher extends EventEmitter {
  constructor(getPath, opts = {}) {
    super();
    this.getPath = getPath;
    this.creds = null;
    this.state = { connected: false, phase: 'None', summoner: null, champSelect: null };
    this.timer = null;
    this.platform = opts.platform || process.platform;
  }
  start() { if (!this.timer) this.loop(); }
  stop() { clearTimeout(this.timer); this.timer = null; }
  emitState() { this.emit('state', this.state); }

  async findCreds() {
    /* Simulateur de partie actif : on se connecte à lui plutôt qu'au vrai client */
    if (this.simCreds) return this.simCreds;
    const dirs = [this.getPath(), 'C:\\Riot Games\\League of Legends', 'D:\\Riot Games\\League of Legends', 'E:\\Riot Games\\League of Legends', '/Applications/League of Legends.app/Contents/LoL'].filter(Boolean);
    for (const d of dirs) {
      try { const c = parseLockfile(fs.readFileSync(path.join(d, 'lockfile'), 'utf8')); if (c) return c; } catch (e) { /* pas ici */ }
    }
    if (this.platform !== 'win32') return null;
    /* Secours : lire la ligne de commande du client (installation non standard). */
    return new Promise((resolve) => {
      execFile('powershell.exe', ['-NoProfile', '-Command', "(Get-CimInstance Win32_Process -Filter \"name='LeagueClientUx.exe'\").CommandLine"], { windowsHide: true, timeout: 5000 },
        (err, out) => resolve(err ? null : parseCommandLine(out)));
    });
  }
  get(p) { return localGet(this.creds.port, p, this.creds.password); }
  req(method, p, body) { if (!this.creds) throw new Error('Client LoL non détecté.'); return localRequest(this.creds.port, method, p, this.creds.password, body); }

  /* ---- Actions déclenchées par un clic de l'utilisateur (comme Blitz / Porofessor) ----
     Créer une page de runes et choisir les sorts d'invocateur. Jamais de choix de champion. */
  async applyRunes(page) {
    const ids = (page.selectedPerkIds || []).map(Number).filter(Boolean);
    if (!page.primaryStyleId || !page.subStyleId || ids.length !== 9) throw new Error('Page de runes incomplète.');
    const body = { name: String(page.name || 'Noob LOL').slice(0, 50), primaryStyleId: +page.primaryStyleId, subStyleId: +page.subStyleId, selectedPerkIds: ids, current: true };
    const pages = (await this.req('GET', '/lol-perks/v1/pages')) || [];
    /* On remplace d'abord une ancienne page Noob LOL */
    for (const p of pages) if (p.isDeletable && /^Noob LOL/.test(p.name || '')) await this.req('DELETE', `/lol-perks/v1/pages/${p.id}`).catch(() => {});
    try { return await this.req('POST', '/lol-perks/v1/pages', body); } catch (e) {
      /* Plus de place : on remplace la page actuellement sélectionnée si elle est modifiable */
      const cur = await this.req('GET', '/lol-perks/v1/currentpage').catch(() => null);
      if (cur && cur.isDeletable) { await this.req('DELETE', `/lol-perks/v1/pages/${cur.id}`); return this.req('POST', '/lol-perks/v1/pages', body); }
      throw new Error('Impossible de créer la page de runes : ' + e.message);
    }
  }
  async applySpells(spells) {
    if (this.state.phase !== 'ChampSelect') throw new Error('Possible uniquement pendant la sélection des champions.');
    const [a, b] = spells.map(Number);
    if (!a || !b) throw new Error('Sorts incomplets.');
    return this.req('PATCH', '/lol-champ-select/v1/session/my-selection', { spell1Id: a, spell2Id: b });
  }

  /* Ses dernières parties, lues dans l'historique du client (aucune clé Riot nécessaire) */
  async recentStats(puuid, n = 10) {
    const j = await this.get(`/lol-match-history/v1/products/lol/${encodeURIComponent(puuid)}/matches?begIndex=0&endIndex=${Math.max(0, n * 2 - 1)}`);
    return summarizeHistory(j, puuid, n);
  }
  /* Les n dernières parties CLASSÉES (solo/duo et flexible) jouées avec ce champion.
     Historique masqué par le joueur (le client refuse) → { hidden: true } */
  /* Historique public d'un joueur (jusqu'à 100 parties), par tranches de 20 comme le client l'accepte. Gardé 10 min.
     Historique masqué (refusé ou vide) → { hidden: true } */
  async history(puuid) {
    this.histCache = this.histCache || new Map();
    const c = this.histCache.get(puuid);
    if (c && Date.now() - c.at < 10 * 60000) return c.v;
    const all = [], seen = new Set(), diag = { puuid, pages: [] };
    this.histDiag = this.histDiag || {}; this.histDiag[puuid] = diag;
    let v = null;
    for (let b = 0; b < 100; b += 20) {
      let j;
      try { j = await this.get(`/lol-match-history/v1/products/lol/${encodeURIComponent(puuid)}/matches?begIndex=${b}&endIndex=${b + 19}`); } catch (err) { diag.pages.push({ b, erreur: err.status || String(err.message || err) }); if (!all.length) v = { hidden: true, why: err.status || 'erreur' }; break; }
      const games = (j && j.games && j.games.games) || (j && Array.isArray(j.games) ? j.games : []) || [];
      diag.pages.push({ b, recu: games.length, cles: j ? Object.keys(j).slice(0, 8) : null, files: games.slice(0, 20).map((g) => `${g.queueId}:${champOf(g, puuid)}`) });
      /* aucune partie dès la première tranche : historique masqué (un joueur classé a forcément des parties) */
      if (!all.length && !games.length) { v = { hidden: true, why: j ? 'vide' : 'absent' }; break; }
      const fresh = games.filter((g) => g && !seen.has(g.gameId));
      fresh.forEach((g) => seen.add(g.gameId));
      all.push(...fresh);
      if (games.length < 20 || !fresh.length) break;
    }
    if (!v) v = { games: all };
    this.histCache.set(puuid, { at: Date.now(), v });
    return v;
  }
  async rankedChampStats(puuid, champ, n = 10) {
    const h = await this.history(puuid);
    if (h.hidden) return { hidden: true, why: h.why };
    return summarizeRanked(h.games, puuid, champ, n);
  }
  /* Rang et niveau d'un joueur, lus dans le client (aucune clé Riot nécessaire) */
  async playerInfo(puuid) {
    const [rk, sm] = await Promise.all([this.get(`/lol-ranked/v1/ranked-stats/${puuid}`).catch(() => null), this.get(`/lol-summoner/v2/summoners/puuid/${puuid}`).catch(() => null)]);
    if (!rk && !sm) return null;
    const q = (k) => { const x = ((rk || {}).queueMap || {})[k]; return x && x.tier && x.tier !== 'NONE' ? { tier: x.tier, division: x.division && x.division !== 'NA' ? x.division : '', lp: x.leaguePoints || 0, wins: x.wins || 0, losses: x.losses || 0 } : null; };
    return { level: sm ? sm.summonerLevel : null, name: sm ? sm.gameName : '', tag: sm ? sm.tagLine : '', solo: q('RANKED_SOLO_5x5'), flex: q('RANKED_FLEX_SR') };
  }

  async loop() {
    let delay = 3000;
    try {
      if (!this.creds) this.creds = await this.findCreds();
      if (!this.creds) { if (this.state.connected) { this.state = { connected: false, phase: 'None', summoner: null, champSelect: null }; this.emitState(); } }
      else {
        const phase = await this.get('/lol-gameflow/v1/gameflow-phase');
        const changed = !this.state.connected || phase !== this.state.phase;
        this.state.connected = true;
        this.state.phase = phase || 'None';
        if (!this.state.summoner || changed) {
          const s = await this.get('/lol-summoner/v1/current-summoner').catch(() => null);
          if (s) this.state.summoner = { gameName: s.gameName || s.displayName || '', tagLine: s.tagLine || '', puuid: s.puuid, level: s.summonerLevel, icon: s.profileIconId };
        }
        if (this.state.phase === 'ChampSelect') {
          this.state.champSelect = simplifySession(await this.get('/lol-champ-select/v1/session').catch(() => null));
          delay = 1000;
        } else this.state.champSelect = null;
        /* Lancement / chargement de la partie : on suit la phase de près pour l'encart de l'écran de chargement */
        if (/GameStart|InProgress|Reconnect/.test(this.state.phase)) delay = Math.min(delay, 1500);
        /* Partie lancée : identifiant de la partie et joueurs (puuid) pour les rangs et les stats de fin de partie */
        if (/GameStart|InProgress|Reconnect/.test(this.state.phase) && (changed || !this.state.game)) {
          const gs = await this.get('/lol-gameflow/v1/session').catch(() => null);
          if (gs && gs.gameData) this.state.game = simplifyGame(gs);
        }
        if (this.state.phase === 'ChampSelect' || this.state.phase === 'Lobby') this.state.game = this.state.game && this.state.game.ended ? this.state.game : null;
        if (/WaitingForStats|PreEndOfGame|EndOfGame/.test(this.state.phase) && this.state.game) this.state.game.ended = true;
        this.emitState();
      }
    } catch (e) {
      /* Client fermé ou redémarré : on oublie le mot de passe et on recherche. */
      this.creds = null;
      if (this.state.connected) { this.state = { connected: false, phase: 'None', summoner: null, champSelect: null }; this.emitState(); }
    }
    this.timer = setTimeout(() => this.loop(), delay);
  }
}

module.exports = { summarizeRanked, LcuWatcher, localGet, localRequest, parseLockfile, parseCommandLine, simplifySession, simplifyGame, summarizeHistory };
