/* Simulateur de partie (outil de test) : deux petits serveurs HTTPS locaux qui imitent
   - l'API locale du client League of Legends (salon, sélection des champions, runes, sorts, rangs),
   - l'API « Live Client Data » du jeu (données de la partie en cours).
   Noob LOL s'y connecte exactement comme au vrai client : on peut tout tester sans lancer le jeu.
   Toute la simulation (équipes, picks, partie…) est calculée dans la fenêtre du simulateur, qui envoie
   ici l'état à servir ; les actions de Noob LOL (page de runes, sorts) sont renvoyées à la fenêtre. */
const https = require('https');
const crypto = require('crypto');
const { EventEmitter } = require('events');

let CERT = null;
function cert() {
  if (CERT) return CERT;
  const selfsigned = require('selfsigned');
  const p = selfsigned.generate([{ name: 'commonName', value: '127.0.0.1' }], { days: 3650, keySize: 2048 });
  CERT = { key: p.private, cert: p.cert };
  return CERT;
}

class SimServer extends EventEmitter {
  constructor() {
    super();
    this.password = crypto.randomBytes(12).toString('hex');
    this.state = { phase: 'None', summoner: null, session: null, gameflow: null, live: null, players: {} };
    this.perks = [{ id: 1, name: 'Page de base', isDeletable: true, current: true, primaryStyleId: 8000, subStyleId: 8100, selectedPerkIds: [] }];
    this.nextPerk = 2;
    this.lcu = null; this.live = null;
    this.lcuPort = 0; this.livePort = 0;
  }
  push(state) { this.state = Object.assign({}, this.state, state || {}); }

  async start() {
    const c = cert();
    this.lcu = https.createServer(c, (req, res) => this.handleLcu(req, res));
    this.live = https.createServer(c, (req, res) => this.handleLive(req, res));
    await new Promise((r) => this.lcu.listen(0, '127.0.0.1', r));
    await new Promise((r) => this.live.listen(0, '127.0.0.1', r));
    this.lcuPort = this.lcu.address().port; this.livePort = this.live.address().port;
    return { lcu: { port: this.lcuPort, password: this.password, protocol: 'https' }, livePort: this.livePort };
  }
  stop() { try { this.lcu && this.lcu.close(); } catch (e) { /* ignoré */ } try { this.live && this.live.close(); } catch (e) { /* ignoré */ } this.lcu = this.live = null; }

  send(res, code, body) {
    const data = body === undefined ? '' : JSON.stringify(body);
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(data);
  }
  readBody(req) { return new Promise((resolve) => { let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => { try { resolve(b ? JSON.parse(b) : null); } catch (e) { resolve(null); } }); }); }

  async handleLcu(req, res) {
    const auth = req.headers.authorization || '';
    if (auth !== 'Basic ' + Buffer.from('riot:' + this.password).toString('base64')) return this.send(res, 401, { message: 'Non autorisé' });
    const url = (req.url || '').split('?')[0];
    const S = this.state, m = req.method;
    this.emit('request', { kind: 'lcu', method: m, url });
    if (m === 'GET' && url === '/lol-gameflow/v1/gameflow-phase') return this.send(res, 200, S.phase || 'None');
    if (m === 'GET' && url === '/lol-summoner/v1/current-summoner') return S.summoner ? this.send(res, 200, S.summoner) : this.send(res, 404, { message: 'introuvable' });
    if (m === 'GET' && url === '/lol-champ-select/v1/session') return S.phase === 'ChampSelect' && S.session ? this.send(res, 200, S.session) : this.send(res, 404, { message: 'Pas de sélection en cours' });
    if (m === 'GET' && url === '/lol-gameflow/v1/session') return S.gameflow ? this.send(res, 200, S.gameflow) : this.send(res, 404, { message: 'Pas de partie' });
    if (m === 'GET' && url === '/lol-ranked/v1/current-ranked-stats') { const p = S.summoner && S.players[S.summoner.puuid]; return this.send(res, 200, { queues: p && p.tier ? [{ queueType: 'RANKED_SOLO_5x5', tier: p.tier, division: p.division || 'I', leaguePoints: p.lp || 0, wins: p.wins || 0, losses: p.losses || 0 }] : [] }); }
    let mm = url.match(/^\/lol-ranked\/v1\/ranked-stats\/(.+)$/);
    if (m === 'GET' && mm) { const p = S.players[decodeURIComponent(mm[1])]; return p ? this.send(res, 200, { queueMap: { RANKED_SOLO_5x5: p.tier ? { tier: p.tier, division: p.division || 'NA', leaguePoints: p.lp || 0, wins: p.wins || 0, losses: p.losses || 0 } : { tier: 'NONE', division: 'NA' }, RANKED_FLEX_SR: { tier: 'NONE', division: 'NA' } } }) : this.send(res, 404, {}); }
    mm = url.match(/^\/lol-summoner\/v2\/summoners\/puuid\/(.+)$/);
    if (m === 'GET' && mm) { const p = S.players[decodeURIComponent(mm[1])]; return p ? this.send(res, 200, { summonerLevel: p.level, gameName: p.gameName, tagLine: p.tagLine, puuid: decodeURIComponent(mm[1]) }) : this.send(res, 404, {}); }
    /* Historique des parties d'un joueur (format du client) */
    mm = url.match(/^\/lol-match-history\/v1\/products\/lol\/([^/]+)\/matches$/);
    if (m === 'GET' && mm) {
      const id = decodeURIComponent(mm[1]), p = S.players[id];
      if (!p) return this.send(res, 404, {});
      /* Historique masqué par le joueur : le client refuse */
      if (p.hidden) return this.send(res, 403, { message: 'Historique masqué' });
      const base = 9000 + 100 * Object.keys(S.players).indexOf(id);
      const games = (p.history || []).map((g, i) => ({ gameId: base + i, platformId: 'EUW1', gameCreation: Date.now() - (i + 1) * 3600000, gameDuration: g.dur || 1800, queueId: i % 4 === 3 ? 400 : i % 2 ? 440 : 420, gameMode: 'CLASSIC',
        participantIdentities: [{ participantId: 1, player: { puuid: id, gameName: p.gameName, tagLine: p.tagLine } }],
        participants: [{ participantId: 1, championId: g.champ || (i % 3 !== 2 ? p.champ || 0 : 0), stats: { win: !!g.win, kills: g.k, deaths: g.d, assists: g.a, totalMinionsKilled: 110 + ((i * 37 + id.length * 11) % 150), neutralMinionsKilled: (i * 7) % 20, visionScore: 10 + ((i * 13 + id.length) % 30), firstBloodKill: (i + id.length) % 4 === 0,
          goldEarned: 9000 + ((i * 53 + id.length * 17) % 7000), totalDamageDealtToChampions: 14000 + ((i * 911 + id.length * 97) % 22000), damageDealtToTurrets: (i * 733 + id.length * 211) % 9000, turretKills: (i + id.length) % 3,
          neutralMinionsKilledEnemyJungle: (id.length % 3 === 0 ? 9 : 1) + (i % 5), timeCCingOthers: 20 + ((i * 7 + id.length) % 60), pentaKills: i === 5 && id.length % 4 === 0 ? 1 : 0 },
          timeline: { lane: ['TOP', 'JUNGLE', 'MIDDLE', 'BOTTOM', 'BOTTOM'][(id.length + (i % 7 === 6 ? 1 : 0)) % 5], role: (id.length % 5) === 4 ? 'DUO_SUPPORT' : 'SOLO' } }] }));
      return this.send(res, 200, { accountId: 0, games: { gameCount: games.length, games } });
    }
    /* Détail complet d'une partie de l'historique (comme l'onglet Historique du client) : le joueur + 9 autres */
    mm = url.match(/^\/lol-match-history\/v1\/games\/(\d+)$/);
    if (m === 'GET' && mm) {
      const gid = +mm[1], keys = Object.keys(S.players), id = keys[Math.floor((gid - 9000) / 100)], p = S.players[id];
      for (const _ of p ? [1] : []) {
        const i = (gid - 9000) % 100, g = (p.history || [])[i];
        if (!g) continue;
        const dur = g.dur || 1800, roles = ['TOP', 'JUNGLE', 'MIDDLE', 'BOTTOM', 'BOTTOM'];
        const parts = [], idents = [];
        for (let k = 0; k < 10; k++) {
          const mine = k === 0, team = k < 5 ? 100 : 200, win = mine ? !!g.win : (k < 5 ? !!g.win : !g.win);
          const kk = mine ? g.k : (k * 3) % 9, dd = mine ? g.d : (k * 5) % 8, aa = mine ? g.a : (k * 7) % 12;
          parts.push({ participantId: k + 1, teamId: team, championId: mine ? (g.champ || 1) : [86, 238, 103, 21, 89, 3, 19, 90, 99, 157][k], spell1Id: k % 5 === 1 ? 11 : 4, spell2Id: k % 5 === 4 ? 3 : 14,
            timeline: { lane: roles[k % 5], role: k % 5 === 4 ? 'DUO_SUPPORT' : k % 5 === 3 ? 'DUO_CARRY' : 'SOLO' },
            stats: { win, kills: kk, deaths: dd, assists: aa, totalMinionsKilled: k % 5 === 4 ? 30 : 180 + k * 5, neutralMinionsKilled: k % 5 === 1 ? 140 : 8, goldEarned: 9000 + kk * 400, totalDamageDealtToChampions: 12000 + kk * 1500, visionScore: 18 + k, wardsPlaced: 8 + k, champLevel: 15,
              item0: 3020, item1: 6655, item2: 0, item3: 0, item4: 0, item5: 0, item6: 3340, perkPrimaryStyle: 8100, perkSubStyle: 8300, perk0: 8112, perk1: 8126, perk2: 8138, perk3: 8135, perk4: 8304, perk5: 8347, statPerk0: 5008, statPerk1: 5008, statPerk2: 5011 } });
          idents.push({ participantId: k + 1, player: mine ? { puuid: id, gameName: p.gameName, tagLine: p.tagLine } : { puuid: 'autre-' + k, gameName: 'Joueur' + k, tagLine: 'EUW' } });
        }
        return this.send(res, 200, { gameId: gid, platformId: 'EUW1', gameCreation: Date.now() - (i + 1) * 3600000, gameDuration: dur, queueId: 420, gameMode: 'CLASSIC', mapId: 11, gameVersion: '16.21.1',
          participants: parts, participantIdentities: idents, teams: [{ teamId: 100, win: g.win ? 'Win' : 'Fail', towerKills: 7, dragonKills: 2, baronKills: 1, firstDargon: true }, { teamId: 200, win: g.win ? 'Fail' : 'Win', towerKills: 3, dragonKills: 1 }] });
      }
      return this.send(res, 404, {});
    }
    /* Chronologie d'une partie de l'historique (une image par minute, événements) pour le débrief */
    mm = url.match(/^\/lol-match-history\/v1\/game-timelines\/(\d+)$/);
    if (m === 'GET' && mm) {
      const gid = +mm[1], keys = Object.keys(S.players), id = keys[Math.floor((gid - 9000) / 100)], p = S.players[id];
      const g = p && (p.history || [])[(gid - 9000) % 100];
      if (!g) return this.send(res, 404, {});
      const mins = Math.floor((g.dur || 1800) / 60), win = !!g.win;
      const lanePos = [[1500, 12500], [4500, 8500], [7400, 7400], [12500, 2200], [12300, 2000]];
      const posOf = (k, mn) => { const [x, y] = lanePos[k % 5]; const red = k >= 5; const j = ((k * 37 + mn * 53) % 900) - 450; return red ? { x: Math.min(14500, x + 600 + j), y: Math.min(14500, y + 600 - j) } : { x: Math.max(300, x - 600 + j), y: Math.max(300, y - 600 - j) }; };
      const ev = [], at = (mn, sec) => mn * 60000 + sec * 1000;
      ev.push({ type: 'CHAMPION_KILL', timestamp: at(6, 20), killerId: 9, victimId: 1, assistingParticipantIds: [], position: { x: 11800, y: 2600 } });
      ev.push({ type: 'ELITE_MONSTER_KILL', timestamp: at(8, 5), killerId: 2, monsterType: 'HORDE', position: { x: 4900, y: 10400 } });
      ev.push({ type: 'CHAMPION_KILL', timestamp: at(9, 10), killerId: 1, victimId: 9, assistingParticipantIds: [5], position: { x: 12000, y: 2400 } });
      ev.push({ type: 'CHAMPION_KILL', timestamp: at(16, 42), killerId: 7, victimId: 1, assistingParticipantIds: [8], position: { x: 9900, y: 5200 } });
      ev.push({ type: 'ELITE_MONSTER_KILL', timestamp: at(17, 10), killerId: 7, monsterType: 'DRAGON', monsterSubType: 'FIRE_DRAGON', position: { x: 9866, y: 4414 } });
      ev.push({ type: 'BUILDING_KILL', timestamp: at(17, 48), killerId: 9, teamId: 100, buildingType: 'TOWER_BUILDING', laneType: 'BOT_LANE', towerType: 'OUTER_TURRET', position: { x: 10504, y: 1029 } });
      ev.push({ type: 'CHAMPION_KILL', timestamp: at(22, 30), killerId: 1, victimId: 8, assistingParticipantIds: [2, 3], position: { x: 7600, y: 7200 } });
      ev.push({ type: 'ELITE_MONSTER_KILL', timestamp: at(23, 0), killerId: 2, monsterType: 'DRAGON', monsterSubType: 'WATER_DRAGON', position: { x: 9866, y: 4414 } });
      if (mins > 27) { ev.push({ type: 'CHAMPION_KILL', timestamp: at(26, 15), killerId: 6, victimId: 1, assistingParticipantIds: [7, 10], position: { x: 6200, y: 9800 } }); ev.push({ type: 'ELITE_MONSTER_KILL', timestamp: at(27, 5), killerId: 7, monsterType: 'BARON_NASHOR', position: { x: 5007, y: 10471 } }); }
      for (let mn = 1; mn < mins; mn += 3) ev.push({ type: 'WARD_PLACED', timestamp: at(mn, 30), creatorId: 5, wardType: 'YELLOW_TRINKET' });
      const frames = [];
      for (let mn = 0; mn <= mins; mn++) {
        const pf = {};
        for (let k = 0; k < 10; k++) {
          const lead = (k < 5 ? 1 : -1) * (win ? 1 : -1) * Math.max(0, mn - 18) * 45 - (k === 0 && mn >= 17 && mn < 22 ? 300 : 0);
          pf[String(k + 1)] = { participantId: k + 1, totalGold: 500 + mn * 390 + lead + k * 3, currentGold: 300, xp: mn * 640 + (k === 0 ? 40 : 0), level: Math.min(18, 1 + Math.floor(mn / 1.7)), minionsKilled: k % 5 === 4 ? mn : mn * (k === 0 ? 7 : 6.5), jungleMinionsKilled: k % 5 === 1 ? mn * 4 : 0, position: posOf(k, mn) };
        }
        frames.push({ timestamp: mn * 60000, participantFrames: pf, events: ev.filter((e) => Math.floor(e.timestamp / 60000) === mn) });
      }
      return this.send(res, 200, { frameInterval: 60000, frames });
    }
    /* Données de jeu d'un champion (type de dégâts officiel), fournies par la fenêtre du simulateur */
    mm = url.match(/^\/lol-game-data\/assets\/v1\/champions\/(\d+)\.json$/);
    if (m === 'GET' && mm) { const t = (S.damage || {})[mm[1]]; return t ? this.send(res, 200, { id: +mm[1], tacticalInfo: { damageType: t } }) : this.send(res, 404, {}); }
    /* Pages de runes */
    if (m === 'GET' && url === '/lol-perks/v1/pages') return this.send(res, 200, this.perks);
    if (m === 'GET' && url === '/lol-perks/v1/currentpage') return this.send(res, 200, this.perks.find((p) => p.current) || null);
    if (m === 'POST' && url === '/lol-perks/v1/pages') {
      const body = (await this.readBody(req)) || {};
      if (this.perks.length >= 3) return this.send(res, 400, { message: 'Nombre maximum de pages atteint' });
      this.perks.forEach((p) => { p.current = false; });
      const page = Object.assign({ id: this.nextPerk++, isDeletable: true, current: true }, body);
      this.perks.push(page);
      this.emit('action', { type: 'runes', page });
      return this.send(res, 200, page);
    }
    mm = url.match(/^\/lol-perks\/v1\/pages\/(\d+)$/);
    if (m === 'DELETE' && mm) { this.perks = this.perks.filter((p) => p.id !== +mm[1]); return this.send(res, 204); }
    /* Sorts d'invocateur pendant la sélection */
    if (m === 'PATCH' && url === '/lol-champ-select/v1/session/my-selection') {
      if (S.phase !== 'ChampSelect') return this.send(res, 404, { message: 'Pas de sélection en cours' });
      const body = (await this.readBody(req)) || {};
      this.emit('action', { type: 'spells', spells: [body.spell1Id || 0, body.spell2Id || 0] });
      return this.send(res, 204);
    }
    return this.send(res, 404, { message: 'Point d\'accès non simulé : ' + url });
  }

  handleLive(req, res) {
    const url = (req.url || '').split('?')[0];
    this.emit('request', { kind: 'live', url });
    const L = this.state.live;
    if (!L) return this.send(res, 404, { message: 'Pas de partie en cours' });
    if (url === '/liveclientdata/allgamedata') return this.send(res, 200, L);
    if (url === '/liveclientdata/eventdata') return this.send(res, 200, L.events || { Events: [] });
    if (url === '/liveclientdata/activeplayer') return this.send(res, 200, L.activePlayer || {});
    if (url === '/liveclientdata/playerlist') return this.send(res, 200, L.allPlayers || []);
    return this.send(res, 404, {});
  }
}

module.exports = { SimServer };
