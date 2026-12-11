/* Débrief de partie (Faille de l'invocateur) : 100 % calculé par du code déterministe, sans IA.
   Entrées : la partie et sa chronologie au format match-v5 (client LoL ou API Riot), le puuid du joueur.
   Étapes : extract() → GameFeatures ; analyze() → tags de morts, notes S à D, moment clé, coût de l'erreur, piste ;
   write() → texte du débrief par modèles de phrases. Chaque nombre du texte vient de l'analyse (checkNumbers le vérifie).
   Les positions entre deux images de la chronologie (une par minute), les temps de mort et les joueurs en vie
   sont des estimations, signalées comme telles. */
(function (root) {
  'use strict';

  /* ---------- Réglages : tous les seuils et poids au même endroit ---------- */
  const CFG = {
    queues: [400, 420, 430, 440, 480, 490],
    minDurationSec: 300,
    nearRadius: 2000,
    wardRadius: 1500, wardRecentSec: 90,
    preObjectiveSec: 60, objectiveLostSec: 90, goodTradeSec: 30, diveKillSec: 10, lateGameSec: 25 * 60,
    goldDeficit: -1000, towerRadius: 900, backGroupSec: 10,
    severity: { base: 50, objectiveLost: 20, caughtOut: 15, late: 10, goodTrade: -30 },
    window: { len: 90, step: 15, negative: -1.5, secondary: 3 },
    impact: { goldPer: 1000, DRAGON: 1, HORDE: 0.5 / 3, HERALD: 1, TOWER: 1, INHIBITOR: 2, BARON: 3, SOUL: 4, ELDER: 4, kill: 0.3 },
    grades: { S: 85, A: 70, B: 55, C: 40 },
    weights: {
      default: { laning: 20, combats: 25, survie: 18, revenus: 13, vision: 12, objectifs: 12 },
      UTILITY: { laning: 10, combats: 20, survie: 18, revenus: 5, vision: 32, objectifs: 15 },
    },
    /* Repères par poste : [valeur notée 0, valeur notée 100], interpolation linéaire, bornée */
    bench: {
      default: { cs10: [-15, 15], gold10: [-800, 800], xp10: [-600, 600], cs15: [-20, 20], gold15: [-1200, 1200], kp: [0.3, 0.7], dmg: [0.12, 0.32], deaths: [9, 2], sev: [80, 30], gpm: [300, 480], cspm: [5, 8.5], vspm: [0.5, 1.4], wpm: [0.25, 0.7], wkpm: [0.03, 0.25], tower: [800, 7000], presence: [0.2, 0.8] },
      JUNGLE: { cs10: [-15, 15], gold10: [-900, 900], xp10: [-700, 700], cs15: [-20, 20], gold15: [-1300, 1300], kp: [0.4, 0.8], dmg: [0.1, 0.25], deaths: [9, 2], sev: [80, 30], gpm: [300, 450], cspm: [4, 7], vspm: [0.8, 1.8], wpm: [0.3, 0.8], wkpm: [0.08, 0.4], tower: [500, 4000], presence: [0.4, 0.9] },
      UTILITY: { cs10: [-12, 12], gold10: [-500, 500], xp10: [-500, 500], cs15: [-15, 15], gold15: [-800, 800], kp: [0.45, 0.8], dmg: [0.05, 0.18], deaths: [9, 2], sev: [80, 30], gpm: [200, 320], cspm: [0.3, 1.5], vspm: [1.3, 3.0], wpm: [0.8, 1.6], wkpm: [0.1, 0.5], tower: [300, 2500], presence: [0.3, 0.85] },
    },
    /* Durée de mort de base par niveau (secondes, approximatif) ; allongée en fin de partie */
    deathTimer: [6, 6, 8, 8, 10, 12, 16, 21, 26, 32.5, 35, 37.5, 40, 42.5, 45, 47.5, 50, 52.5],
  };

  /* Pistes : tag dominant → action + critère mesurable, vérifiable automatiquement à la partie suivante */
  const FOCUS = {
    pre_objective_death: { action: '60 s avant un dragon, un Héraut ou le Baron, reste avec au moins un allié et pose une balise dans la rivière.', metric: '0 mort dans les 60 s avant un objectif pris par l\'équipe adverse', check: (A) => A.deaths.filter((d) => d.tags.includes('pre_objective_death')).length === 0 },
    caught_out: { action: 'Après 14 min, ne traverse pas la rivière ou la jungle adverse seul sans vision.', metric: '0 mort isolé (aucun allié proche, 2 ennemis ou plus)', check: (A) => A.deaths.filter((d) => d.tags.includes('caught_out')).length === 0 },
    overextended: { action: 'Avant d\'avancer dans la moitié adverse de la carte, regarde la mini-carte et pose une balise devant toi.', metric: '0 mort dans la moitié adverse sans vision alliée', check: (A) => A.deaths.filter((d) => d.tags.includes('overextended')).length === 0 },
    outnumbered_fight: { action: 'Avant d\'engager, compte les adversaires visibles : s\'ils sont 2 de plus que vous, recule.', metric: '0 mort en infériorité numérique (2 adversaires de plus)', check: (A) => A.deaths.filter((d) => d.tags.includes('outnumbered_fight')).length === 0 },
    gold_deficit_fight: { action: 'En retard de plus de 1 000 pièces d\'or sur ton adversaire, n\'engage pas le duel : farme sous ta tour jusqu\'au prochain objet.', metric: '0 mort en duel avec plus de 1 000 pièces d\'or de retard', check: (A) => A.deaths.filter((d) => d.tags.includes('gold_deficit_fight')).length === 0 },
    tower_dive_failed: { action: 'Ne plonge sous une tour adverse que si la vague de sbires est avec toi et que l\'adversaire est à moins d\'un tiers de ses PV.', metric: '0 mort sous une tour adverse sans élimination', check: (A) => A.deaths.filter((d) => d.tags.includes('tower_dive_failed')).length === 0 },
    late_game_throw: { action: 'Après 25 min, ne sors plus seul : reste groupé avec ton équipe autour des objectifs.', metric: '0 mort après 25 min suivie d\'un Baron ou d\'un inhibiteur perdu', check: (A) => A.deaths.filter((d) => d.tags.includes('late_game_throw')).length === 0 },
    vision: { action: 'Achète une balise de contrôle à chaque retour à la base et pose-la près du prochain objectif.', metric: 'vision', check: (A, p) => A.F.vision.vspm >= p.target },
    revenus: { action: 'Entre deux combats, retourne prendre la vague de sbires la plus proche au lieu d\'attendre au milieu de la carte.', metric: 'cs', check: (A, p) => A.F.endStats.cspm >= p.target },
    survie: { action: 'Garde ton sort de déplacement (Saut éclair…) pour fuir, et recule dès que tu ne vois plus le jungler adverse.', metric: 'deaths', check: (A, p) => A.F.endStats.kda[1] <= p.target },
  };

  /* ---------- Outils ---------- */
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const lerp01 = (v, [lo, hi]) => clamp(((v - lo) / ((hi - lo) || 1)) * 100, 0, 100);
  const dist = (a, b) => (a && b ? Math.hypot(a.x - b.x, a.y - b.y) : Infinity);
  const mmss = (t) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;
  const LANE_OF_ROLE = { TOP: 'top', MIDDLE: 'mid', BOTTOM: 'bot', UTILITY: 'bot', JUNGLE: null };

  /* Zones de la carte (0 à ~15 000 sur x et y), du point de vue de l'équipe du joueur */
  function zoneOf(x, y, teamId) {
    if (x == null || y == null) return 'unknown';
    const blue = teamId !== 200;
    if (x + y < 5600) return blue ? 'base_ally' : 'base_enemy';
    if (x + y > 24300) return blue ? 'base_enemy' : 'base_ally';
    if ((x < 2300 && y > 4000) || (y > 12600 && x < 10900)) return 'top';
    if ((y < 2300 && x > 4000) || (x > 12600 && y < 10900)) return 'bot';
    if (Math.abs(x - y) < 1300) return 'mid';
    if (Math.abs(x + y - 14900) < 1700) return y > x ? 'river_top' : 'river_bot';
    return (x + y < 14900) === blue ? 'jungle_ally' : 'jungle_enemy';
  }
  const ZONE_FR = { top: 'la voie du haut', mid: 'la voie du milieu', bot: 'la voie du bas', river_top: 'la rivière haute', river_bot: 'la rivière basse', jungle_ally: 'ta jungle', jungle_enemy: 'la jungle adverse', base_ally: 'ta base', base_enemy: 'la base adverse', unknown: 'un endroit inconnu' };
  const enemyHalf = (p, teamId) => (p ? (teamId === 200 ? p.x + p.y < 14900 : p.x + p.y > 14900) : false);

  /* Tours de la Faille (positions standard), par équipe propriétaire */
  const TOWERS = {
    100: [[981, 10441], [1512, 6699], [1169, 4287], [5846, 6396], [5048, 4812], [3651, 3696], [10504, 1029], [6919, 1483], [4281, 1253], [1748, 2270], [2177, 1807]],
    200: [[4318, 13875], [7943, 13411], [10481, 13650], [8955, 8510], [9767, 10113], [11134, 11207], [13866, 4505], [13327, 8226], [13624, 10572], [12611, 13084], [13052, 12612]],
  };

  const OBJ_FR = { DRAGON: 'dragon', ELDER: 'dragon ancestral', SOUL: 'âme du dragon', BARON: 'Baron Nashor', HERALD: 'Héraut de la Faille', HORDE: 'larve du Néant', ATAKHAN: 'Atakhan' };
  const LANE_FR = { TOP: 'du haut', MID: 'du milieu', BOT: 'du bas' };
  const TOWER_FR = { OUTER: 'extérieure', INNER: 'intérieure', BASE: 'd\'inhibiteur', NEXUS: 'du Nexus' };
  const andList = (xs) => (xs.length > 1 ? `${xs.slice(0, -1).join(', ')} et ${xs[xs.length - 1]}` : xs[0] || '');
  const fem = (code) => /^(TOWER|SOUL|HORDE)/.test(code);
  const nb = (n) => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, '\u202f');
  function objName(code) {
    const m = /^TOWER_(\w+?)_(\w+)$/.exec(code);
    if (m) return `tour ${TOWER_FR[m[2]] || ''} ${m[2] === 'NEXUS' ? '' : LANE_FR[m[1]] || ''}`.replace(/\s+/g, ' ').trim();
    const i = /^INHIBITOR_(\w+)$/.exec(code);
    if (i) return `inhibiteur ${LANE_FR[i[1]] || ''}`.trim();
    return OBJ_FR[code] || code.toLowerCase();
  }

  /* ---------- 1. Extraction : match + chronologie → GameFeatures ---------- */
  function extract(match, timeline, puuid, opts = {}) {
    const info = (match && match.info) || {};
    let dur = info.gameDuration || 0;
    if (!info.gameEndTimestamp && dur > 100000) dur = Math.round(dur / 1000);
    const ps = info.participants || [];
    const meIdx = ((match.metadata || {}).participants || []).indexOf(puuid);
    const me = ps.find((p) => p.puuid && p.puuid === puuid) || (meIdx >= 0 ? ps[meIdx] : null);
    if (!me) return { error: 'player', message: 'Joueur introuvable dans cette partie.' };
    if (info.mapId && info.mapId !== 11) return { error: 'queue', message: 'Le débrief ne concerne que la Faille de l\'invocateur.' };
    if (info.queueId && !CFG.queues.includes(info.queueId)) return { error: 'queue', message: 'Mode de jeu non pris en charge (ARAM, Arena… : le débrief concerne la Faille de l\'invocateur).' };
    if (dur < CFG.minDurationSec || me.gameEndedInEarlySurrender) return { error: 'remake', message: 'Partie trop courte (remake) : pas de débrief.' };
    const frames = (timeline && timeline.info && timeline.info.frames) || [];
    if (frames.length < 3) return { error: 'timeline', message: 'Chronologie de la partie indisponible : pas de débrief possible.' };

    const myTeam = me.teamId, enTeam = myTeam === 100 ? 200 : 100;
    const role = me.teamPosition || me.individualPosition || '';
    const opp = ps.find((p) => p.teamId !== myTeam && role && p.teamPosition === role) || null;
    const teamOf = {}; ps.forEach((p) => { teamOf[p.participantId] = p.teamId; });
    const pf = (f, id) => (f.participantFrames || {})[String(id)] || {};
    const ts = (f, i) => (f.timestamp != null ? f.timestamp / 1000 : i * 60);

    /* Séries par minute */
    const teamGold = (f, t) => ps.filter((p) => p.teamId === t).reduce((s, p) => s + (pf(f, p.participantId).totalGold || 0), 0);
    const cs = (f, id) => (pf(f, id).minionsKilled || 0) + (pf(f, id).jungleMinionsKilled || 0);
    const series = {
      t: frames.map(ts),
      teamGoldDiff: frames.map((f) => teamGold(f, myTeam) - teamGold(f, enTeam)),
      laneGoldDiff: opp ? frames.map((f) => (pf(f, me.participantId).totalGold || 0) - (pf(f, opp.participantId).totalGold || 0)) : [],
      csDiff: opp ? frames.map((f) => cs(f, me.participantId) - cs(f, opp.participantId)) : [],
      xpDiff: opp ? frames.map((f) => (pf(f, me.participantId).xp || 0) - (pf(f, opp.participantId).xp || 0)) : [],
    };
    const at = (arr, t) => {
      if (!arr.length) return 0;
      const T = series.t; let i = 0;
      while (i < T.length - 1 && T[i + 1] <= t) i++;
      if (i >= arr.length - 1) return arr[arr.length - 1];
      const r = clamp((t - T[i]) / ((T[i + 1] - T[i]) || 60), 0, 1);
      return arr[i] + (arr[i + 1] - arr[i]) * r;
    };
    const lane = (m) => (opp && frames[m] ? { csDiff: series.csDiff[m], goldDiff: series.laneGoldDiff[m], xpDiff: series.xpDiff[m] } : null);

    /* Événements (temps en secondes) */
    const ev = [];
    frames.forEach((f) => (f.events || []).forEach((e) => ev.push(Object.assign({}, e, { t: (e.timestamp || 0) / 1000 }))));
    ev.sort((a, b) => a.t - b.t);
    const kills = ev.filter((e) => e.type === 'CHAMPION_KILL').map((e) => ({ t: e.t, killer: e.killerId || 0, victim: e.victimId, assists: e.assistingParticipantIds || [], pos: e.position || null, team: teamOf[e.killerId] || (teamOf[e.victimId] === 100 ? 200 : 100) }));
    /* Positions interpolées entre deux images (estimation) ; un joueur mort est hors jeu */
    const posAt = (id, t) => {
      let i = 0;
      while (i < frames.length - 1 && ts(frames[i + 1], i + 1) <= t) i++;
      const a = pf(frames[i], id).position, b = frames[i + 1] ? pf(frames[i + 1], id).position : null;
      if (!a) return null;
      if (!b) return { x: a.x, y: a.y };
      const r = clamp((t - ts(frames[i], i)) / 60, 0, 1);
      return { x: a.x + (b.x - a.x) * r, y: a.y + (b.y - a.y) * r };
    };
    const levelAt = (id, t) => { const i = clamp(Math.floor(t / 60), 0, frames.length - 1); return pf(frames[i], id).level || 1; };
    const timerOf = (id, t) => { const lvl = clamp(levelAt(id, t), 1, 18); const base = CFG.deathTimer[lvl - 1]; const m = t / 60; return Math.round(base * (m > 15 ? 1 + Math.min(0.5, (m - 15) * 0.0425) : 1)); };
    const deadAt = (id, t) => kills.some((k) => k.victim === id && k.t <= t && t < k.t + timerOf(id, k.t));

    /* Objectifs et structures, avec l'équipe qui les prend */
    const objectives = [];
    const dragons = { 100: 0, 200: 0 };
    ev.forEach((e) => {
      if (e.type === 'ELITE_MONSTER_KILL') {
        const team = e.killerTeamId || teamOf[e.killerId] || 0;
        let type = String(e.monsterType || '').toUpperCase();
        if (type === 'RIFTHERALD') type = 'HERALD';
        if (type === 'BARON_NASHOR') type = 'BARON';
        if (type === 'DRAGON' && /ELDER/i.test(e.monsterSubType || '')) type = 'ELDER';
        else if (type === 'DRAGON' && team) { dragons[team]++; if (dragons[team] === 4) type = 'SOUL'; }
        objectives.push({ t: e.t, type, team, pos: e.position || null });
      } else if (e.type === 'BUILDING_KILL') {
        const owner = e.teamId || 0, team = owner ? (owner === 100 ? 200 : 100) : (teamOf[e.killerId] || 0);
        const ln = String(e.laneType || '').replace('_LANE', '');
        const type = /INHIBITOR/.test(e.buildingType || '') ? 'INHIBITOR' : 'TOWER';
        const code = type === 'TOWER' ? `TOWER_${ln}_${String(e.towerType || '').replace('_TURRET', '')}` : `INHIBITOR_${ln}`;
        objectives.push({ t: e.t, type, code, team, pos: e.position || null });
      }
    });
    objectives.forEach((o) => {
      if (!o.code) o.code = o.type;
      const alive = (t) => ps.filter((p) => p.teamId === t && !deadAt(p.participantId, o.t)).length;
      o.aliveAllies = alive(myTeam); o.aliveEnemies = alive(enTeam);
    });

    /* Balises (position estimée = celle du joueur qui la pose), retours à la base */
    const wards = ev.filter((e) => e.type === 'WARD_PLACED' && e.creatorId && !/UNDEFINED|TEEMO/i.test(e.wardType || '')).map((e) => ({ t: e.t, by: e.creatorId, team: teamOf[e.creatorId], pos: e.position || posAt(e.creatorId, e.t) }));
    const buys = ev.filter((e) => e.type === 'ITEM_PURCHASED' && e.participantId === me.participantId);
    const backs = [];
    buys.forEach((b) => {
      const last = backs[backs.length - 1];
      const cost = opts.itemCost ? opts.itemCost(b.itemId) || 0 : 0;
      if (last && b.t - last.tEnd <= CFG.backGroupSec) { last.tEnd = b.t; last.goldSpent += cost; last.items.push(b.itemId); } else backs.push({ t: b.t, tEnd: b.t, goldSpent: cost, items: [b.itemId] });
    });

    /* Morts du joueur */
    const deaths = kills.filter((k) => k.victim === me.participantId).map((k) => {
      const pos = k.pos || posAt(me.participantId, k.t);
      const near = (team) => ps.filter((p) => p.teamId === team && p.participantId !== me.participantId && !deadAt(p.participantId, k.t - 1) && dist(posAt(p.participantId, k.t), pos) <= CFG.nearRadius).map((p) => p.participantId);
      const involved = [k.killer].concat(k.assists).filter((id) => teamOf[id] === enTeam);
      const enemiesNear = [...new Set(near(enTeam).concat(involved))];
      const lost = objectives.filter((o) => o.team === enTeam && o.t > k.t && o.t <= k.t + CFG.objectiveLostSec).map((o) => o.code);
      return { t: Math.round(k.t), pos: pos ? { x: Math.round(pos.x), y: Math.round(pos.y) } : null, zone: zoneOf(pos && pos.x, pos && pos.y, myTeam), killer: k.killer, assists: k.assists, involved,
        alliesNear: near(myTeam).length, enemiesNear: enemiesNear.length, goldDiffBefore: Math.round(at(series.laneGoldDiff, k.t - 5)), teamGoldDiffBefore: Math.round(at(series.teamGoldDiff, k.t - 5)),
        estDeathTimerSec: timerOf(me.participantId, k.t), objectivesLostWithin90s: lost };
    });

    /* Statistiques de fin */
    const teamPs = ps.filter((p) => p.teamId === myTeam);
    const teamKills = teamPs.reduce((s, p) => s + (p.kills || 0), 0), teamDmg = teamPs.reduce((s, p) => s + (p.totalDamageDealtToChampions || 0), 0);
    const min = Math.max(1, dur / 60);
    const majors = objectives.filter((o) => o.team === myTeam && ['DRAGON', 'SOUL', 'ELDER', 'BARON', 'HERALD', 'HORDE', 'ATAKHAN'].includes(o.type));
    const presence = majors.length ? majors.filter((o) => !deadAt(me.participantId, o.t) && dist(posAt(me.participantId, o.t), o.pos || posAt(me.participantId, o.t)) <= 3000).length / majors.length : null;
    return {
      meta: { matchId: (match.metadata || {}).matchId || '', queue: info.queueId || 0, durationSec: dur, patch: String(info.gameVersion || '').split('.').slice(0, 2).join('.'), win: !!me.win, created: info.gameCreation || 0 },
      player: { participantId: me.participantId, teamId: myTeam, championId: me.championId, role, lane: LANE_OF_ROLE[role] || null },
      opponent: opp ? { participantId: opp.participantId, championId: opp.championId } : null,
      participants: ps.map((p) => ({ participantId: p.participantId, teamId: p.teamId, championId: p.championId, role: p.teamPosition || '' })),
      series, laning: { at10: lane(10), at15: lane(15) },
      kills, deaths, objectives, wards, backs,
      vision: { wardsPlaced: me.wardsPlaced || 0, wardsKilled: me.wardsKilled || 0, controlWards: me.visionWardsBoughtInGame || me.detectorWardsPlaced || 0, visionScore: me.visionScore || 0, vspm: (me.visionScore || 0) / min },
      endStats: { kda: [me.kills || 0, me.deaths || 0, me.assists || 0], damageShare: teamDmg ? (me.totalDamageDealtToChampions || 0) / teamDmg : 0, killParticipation: teamKills ? ((me.kills || 0) + (me.assists || 0)) / teamKills : 0,
        gpm: (me.goldEarned || 0) / min, cspm: ((me.totalMinionsKilled || 0) + (me.neutralMinionsKilled || 0)) / min, towerDamage: me.damageDealtToBuildings || me.damageDealtToTurrets || 0, presence, wpm: (me.wardsPlaced || 0) / min, wkpm: (me.wardsKilled || 0) / min },
      _at: at, _posAt: posAt, _timerOf: timerOf,
    };
  }

  /* ---------- 2. Analyse : tags de morts, notes, moment clé, coût, piste ---------- */
  function tagDeaths(F) {
    const me = F.player, en = me.teamId === 100 ? 200 : 100;
    const out = [];
    F.deaths.forEach((d, i) => {
      const tags = [];
      const inLane = me.lane ? d.zone === me.lane : d.zone === 'jungle_ally';
      if (d.alliesNear === 0 && d.involved.length >= 2 && !inLane) tags.push('caught_out');
      if (enemyHalf(d.pos, me.teamId) && !F.wards.some((w) => w.team === me.teamId && d.t - w.t >= 0 && d.t - w.t <= CFG.wardRecentSec && dist(w.pos, d.pos) <= CFG.wardRadius)) tags.push('overextended');
      if (F.objectives.some((o) => o.team === en && ['DRAGON', 'SOUL', 'ELDER', 'BARON', 'HERALD', 'HORDE', 'ATAKHAN'].includes(o.type) && o.t > d.t && o.t <= d.t + CFG.preObjectiveSec)) tags.push('pre_objective_death');
      /* alliés proches = le joueur + les alliés autour */
      if (d.enemiesNear >= (d.alliesNear + 1) + 2) tags.push('outnumbered_fight');
      const duel = F.opponent && d.killer === F.opponent.participantId && d.involved.length === 1;
      if (duel && d.goldDiffBefore < CFG.goldDeficit) tags.push('gold_deficit_fight');
      const win = (team) => F.kills.filter((k) => k.team === team && k.t >= d.t - 5 && k.t <= d.t + CFG.goodTradeSec).length + F.objectives.filter((o) => o.team === team && o.t >= d.t && o.t <= d.t + CFG.goodTradeSec).length;
      if (win(me.teamId) > win(en)) tags.push('good_trade');
      const destroyed = F.objectives.filter((o) => o.type === 'TOWER' && o.t < d.t && o.pos);
      const tower = d.pos && (TOWERS[en] || []).some(([x, y]) => Math.hypot(d.pos.x - x, d.pos.y - y) <= CFG.towerRadius && !destroyed.some((o) => Math.hypot(o.pos.x - x, o.pos.y - y) < 400));
      if (tower && !F.kills.some((k) => k.team === me.teamId && Math.abs(k.t - d.t) <= CFG.diveKillSec)) tags.push('tower_dive_failed');
      if (d.t > CFG.lateGameSec && F.objectives.some((o) => o.team === en && (o.type === 'BARON' || o.type === 'INHIBITOR') && o.t > d.t && o.t <= d.t + CFG.objectiveLostSec)) tags.push('late_game_throw');
      if (out.some((p) => p.zone === d.zone && p.tags.some((t) => t !== 'good_trade' && tags.includes(t)))) tags.push('repeated_pattern');
      const S = CFG.severity;
      const sev = clamp(S.base + (d.objectivesLostWithin90s.length ? S.objectiveLost : 0) + (tags.includes('caught_out') ? S.caughtOut : 0) + (d.t > CFG.lateGameSec ? S.late : 0) + (tags.includes('good_trade') ? S.goodTrade : 0), 0, 100);
      out.push(Object.assign({}, d, { i, tags, severity: sev }));
    });
    return out;
  }

  function grade(score) { const G = CFG.grades; return score >= G.S ? 'S' : score >= G.A ? 'A' : score >= G.B ? 'B' : score >= G.C ? 'C' : 'D'; }
  function grades(F, deaths) {
    const B = CFG.bench[F.player.role] || CFG.bench.default;
    const W = CFG.weights[F.player.role] || CFG.weights.default;
    const E = F.endStats, avg = (xs) => { const v = xs.filter((x) => x != null); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null; };
    const L10 = F.laning.at10, L15 = F.laning.at15;
    const cat = {
      laning: avg(L10 ? [lerp01(L10.csDiff, B.cs10), lerp01(L10.goldDiff, B.gold10), lerp01(L10.xpDiff, B.xp10)].concat(L15 ? [lerp01(L15.csDiff, B.cs15), lerp01(L15.goldDiff, B.gold15)] : []) : []),
      combats: avg([lerp01(E.killParticipation, B.kp), lerp01(E.damageShare, B.dmg)]),
      survie: avg([lerp01(E.kda[1], B.deaths), deaths.length ? lerp01(avg(deaths.map((d) => d.severity)), B.sev) : 100]),
      revenus: avg([lerp01(E.gpm, B.gpm), lerp01(E.cspm, B.cspm)]),
      vision: avg([lerp01(F.vision.vspm, B.vspm), lerp01(E.wpm, B.wpm), lerp01(E.wkpm, B.wkpm)]),
      objectifs: avg([lerp01(E.towerDamage, B.tower), E.presence == null ? null : lerp01(E.presence, B.presence)]),
    };
    let tot = 0, wsum = 0;
    Object.keys(cat).forEach((k) => { if (cat[k] != null) { tot += cat[k] * W[k]; wsum += W[k]; } });
    const out = {};
    Object.keys(cat).forEach((k) => { out[k] = cat[k] == null ? null : { score: Math.round(cat[k]), grade: grade(cat[k]) }; });
    out.global = wsum ? { score: Math.round(tot / wsum), grade: grade(tot / wsum) } : null;
    return out;
  }

  /* Fenêtres de 90 s : score d'impact pour l'équipe du joueur, et implication du joueur */
  function windows(F) {
    const me = F.player, W = CFG.window, I = CFG.impact;
    const out = [];
    for (let s = 0; s + 30 <= F.meta.durationSec; s += W.step) {
      const e = Math.min(F.meta.durationSec, s + W.len);
      let score = (F._at(F.series.teamGoldDiff, e) - F._at(F.series.teamGoldDiff, s)) / I.goldPer;
      const objs = F.objectives.filter((o) => o.t >= s && o.t < e);
      objs.forEach((o) => { const w = I[o.type] || 0; score += o.team === me.teamId ? w : -w; });
      const ks = F.kills.filter((k) => k.t >= s && k.t < e);
      ks.forEach((k) => { score += k.team === me.teamId ? I.kill : -I.kill; });
      const mine = (k) => k.victim === me.participantId || k.killer === me.participantId || k.assists.includes(me.participantId);
      const involved = ks.some(mine) || ks.some((k) => k.pos && dist(F._posAt(me.participantId, k.t), k.pos) <= CFG.nearRadius) || objs.some((o) => o.pos && dist(F._posAt(me.participantId, o.t), o.pos) <= CFG.nearRadius);
      out.push({ start: s, end: e, score: Math.round(score * 100) / 100, involved, died: ks.some((k) => k.victim === me.participantId), objs, kills: ks });
    }
    return out;
  }
  function pickMoments(F, ws) {
    const inv = ws.filter((w) => w.involved);
    const worst = (inv.length ? inv : ws).slice().sort((a, b) => a.score - b.score)[0];
    let mode = 'negative', key = worst;
    if (F.meta.win && (!worst || worst.score > CFG.window.negative)) { mode = 'positive'; key = (inv.length ? inv : ws).slice().sort((a, b) => b.score - a.score)[0]; }
    if (!key) return { mode, key: null, secondary: [] };
    const taken = [key];
    const pool = ws.filter((w) => w.involved && (mode === 'negative' ? w.score < 0 : w.score > 0)).sort((a, b) => (mode === 'negative' ? a.score - b.score : b.score - a.score));
    for (const w of pool) { if (taken.length > CFG.window.secondary) break; if (taken.every((x) => Math.abs(x.start - w.start) >= CFG.window.len)) taken.push(w); }
    return { mode, key, secondary: taken.slice(1), notInvolved: !key.involved };
  }

  function costOf(F, key, deaths) {
    const before = Math.round(F._at(F.series.teamGoldDiff, Math.max(0, key.start - 30)));
    const after = Math.round(F._at(F.series.teamGoldDiff, Math.min(F.meta.durationSec, key.start + CFG.objectiveLostSec)));
    const en = F.player.teamId === 100 ? 200 : 100;
    const lost = F.objectives.filter((o) => o.team === en && o.t >= key.start && o.t <= key.start + CFG.objectiveLostSec).map((o) => o.code);
    const won = F.objectives.filter((o) => o.team === F.player.teamId && o.t >= key.start && o.t <= key.start + CFG.objectiveLostSec).map((o) => o.code);
    const deadSec = deaths.filter((d) => d.t >= key.start && d.t < key.end).reduce((s, d) => s + Math.min(d.estDeathTimerSec, Math.max(0, key.end + CFG.objectiveLostSec - d.t)), 0);
    return { teamGoldDiffBefore: before, teamGoldDiffAfter: after, objectivesLost: lost, objectivesWon: won, estDeadSec: Math.round(deadSec) };
  }

  function chooseFocus(F, deaths, G) {
    const B = CFG.bench[F.player.role] || CFG.bench.default;
    const sum = {};
    deaths.forEach((d) => d.tags.filter((t) => t !== 'good_trade' && t !== 'repeated_pattern' && FOCUS[t]).forEach((t) => { sum[t] = (sum[t] || 0) + d.severity + (d.tags.includes('repeated_pattern') ? 20 : 0); }));
    const top = Object.entries(sum).sort((a, b) => b[1] - a[1])[0];
    if (top) { const f = FOCUS[top[0]]; return { tag: top[0], action: f.action, metric: f.metric, params: {} }; }
    /* Pas de mort typée : la catégorie la plus faible */
    const weak = ['vision', 'revenus', 'survie'].filter((k) => G[k] && (k !== 'revenus' || F.player.role !== 'UTILITY')).sort((a, b) => G[a].score - G[b].score)[0];
    if (weak === 'vision') { const target = Math.round(B.vspm[1] * 10) / 10; return { tag: 'vision', action: FOCUS.vision.action, metric: `score de vision d'au moins ${String(target).replace('.', ',')} par minute`, params: { target } }; }
    if (weak === 'revenus') { const target = Math.round(Math.max(F.endStats.cspm + 0.5, B.cspm[0] + 1) * 10) / 10; return { tag: 'revenus', action: FOCUS.revenus.action, metric: `au moins ${String(target).replace('.', ',')} CS par minute`, params: { target } }; }
    const target = Math.max(2, Math.min(5, F.endStats.kda[1] - 1));
    return { tag: 'survie', action: FOCUS.survie.action, metric: `${target} morts au maximum`, params: { target } };
  }
  /* Vérifie, sur l'analyse de la partie suivante, si la piste donnée a été respectée */
  function checkFocus(focus, A) {
    const f = focus && FOCUS[focus.tag];
    if (!f || !A) return null;
    try { return !!f.check(A, focus.params || {}); } catch (e) { return null; }
  }

  function positives(F, G, champName) {
    const out = [], L = F.laning.at10, E = F.endStats;
    const oppN = F.opponent ? champName(F.opponent.championId) : '';
    if (L && L.csDiff >= 8) out.push({ s: 80, text: `+${L.csDiff} CS à 10 min contre ${oppN}` });
    if (L && L.goldDiff >= 500) out.push({ s: 75, text: `+${L.goldDiff} pièces d'or d'avance à 10 min contre ${oppN}` });
    if (E.killParticipation >= 0.6) out.push({ s: 70, text: `Participation aux éliminations de ${Math.round(E.killParticipation * 100)} %` });
    if (E.kda[1] <= 3) out.push({ s: 72, text: `Seulement ${E.kda[1]} mort${E.kda[1] > 1 ? 's' : ''} dans la partie` });
    if (G.vision && G.vision.score >= 70) out.push({ s: 65, text: `Score de vision de ${F.vision.visionScore} (${String(Math.round(F.vision.vspm * 10) / 10).replace('.', ',')} par minute)` });
    if (E.damageShare >= 0.28 && F.player.role !== 'UTILITY') out.push({ s: 66, text: `${Math.round(E.damageShare * 100)} % des dégâts de ton équipe` });
    return out.sort((a, b) => b.s - a.s).slice(0, 2).map((x) => x.text);
  }

  function analyze(F, opts = {}) {
    if (!F || F.error) return F;
    const champName = opts.champName || ((id) => `champion ${id}`);
    const deaths = tagDeaths(F);
    const G = grades(F, deaths);
    const ws = windows(F);
    const M = pickMoments(F, ws);
    const cost = M.key ? costOf(F, M.key, deaths) : null;
    const focus = chooseFocus(F, deaths, G);
    const A = { F, deaths, grades: G, windows: ws, moments: M, cost, focus, positives: positives(F, G, champName) };
    A.summary = summarize(A, champName, opts);
    return A;
  }

  /* ---------- 3. Résumé compact (ce que la rédaction a le droit d'utiliser) ---------- */
  function summarize(A, champName, opts) {
    const F = A.F, M = A.moments, key = M.key;
    const nameOf = (id) => { const p = F.participants.find((x) => x.participantId === id); return p ? champName(p.championId) : 'un sbire ou une tour'; };
    const facts = [], estimates = [];
    const tags = new Set();
    if (key) {
      const myDeaths = A.deaths.filter((d) => d.t >= key.start && d.t < key.end);
      key.kills.forEach((k) => {
        if (k.victim === F.player.participantId) {
          const d = myDeaths.find((x) => Math.abs(x.t - k.t) < 1) || {};
          (d.tags || []).forEach((t) => tags.add(t));
          facts.push(`Mort à ${mmss(k.t)}${d.zone ? ` dans ${ZONE_FR[d.zone]}` : ''}, tué par ${andList([k.killer].concat(k.assists).filter((id) => id).map(nameOf))}`);
          if (d.zone) estimates.push(`${d.alliesNear === 0 ? 'Tu aurais été seul : aucun allié' : d.alliesNear === 1 ? 'Il y aurait eu un seul allié' : `Il y aurait eu ${d.alliesNear} alliés`} à moins de ${nb(CFG.nearRadius)} unités, contre ${d.enemiesNear} adversaire${d.enemiesNear > 1 ? 's' : ''} (positions interpolées)`);
          if (d.estDeathTimerSec) estimates.push(`Tu serais resté mort environ ${d.estDeathTimerSec} s`);
        } else if (k.killer === F.player.participantId) facts.push(`Tu élimines ${nameOf(k.victim)} à ${mmss(k.t)}`);
        else if (k.assists.includes(F.player.participantId)) facts.push(`Tu participes à l'élimination de ${nameOf(k.victim)} à ${mmss(k.t)}`);
      });
      F.objectives.filter((o) => o.t >= key.start && o.t <= key.start + CFG.objectiveLostSec).forEach((o) => {
        facts.push(`${objName(o.code).replace(/^./, (c) => c.toUpperCase())} ${o.team === F.player.teamId ? 'pris' : 'perdu'}${fem(o.code) ? 'e' : ''} ${o.team === F.player.teamId ? 'par ton équipe' : 'face à l\'équipe adverse'} à ${mmss(o.t)}`);
        if (o.team !== F.player.teamId && /DRAGON|SOUL|ELDER|BARON|HERALD/.test(o.type)) estimates.push(`Quand ${fem(o.code) ? 'l\'' : 'le '}${objName(o.code)} a été pris, il y aurait eu environ ${o.aliveAllies} allié${o.aliveAllies > 1 ? 's' : ''} en vie contre ${o.aliveEnemies}`);
      });
    }
    const prev = opts.previousFocus || null;
    return {
      player: { champion: champName(F.player.championId), role: F.player.role, win: F.meta.win, duration: mmss(F.meta.durationSec), kda: F.endStats.kda },
      opponent: F.opponent ? champName(F.opponent.championId) : '',
      grades: Object.fromEntries(Object.entries(A.grades).filter(([k, v]) => v && k !== 'global').map(([k, v]) => [k, v.grade])),
      mode: M.mode,
      keyMoment: key ? { start: mmss(key.start), end: mmss(key.end), t: key.start, score: key.score, facts: facts.slice(0, 5), estimates: [...new Set(estimates)].slice(0, 3), cost: A.cost, tags: [...tags], involved: !M.notInvolved } : null,
      secondaryMoments: M.secondary.map((w) => ({ t: mmss(w.start), sec: w.start, summary: momentLine(F, w, nameOf) })),
      positives: A.positives,
      suggestedFocus: { tag: A.focus.tag, action: A.focus.action, metric: A.focus.metric },
      history: prev ? { previousFocus: prev.action, previousMetric: prev.metric, previousFocusRespected: prev.respected } : null,
    };
  }
  function momentLine(F, w, nameOf) {
    const me = F.player.participantId;
    const parts = [];
    const died = w.kills.filter((k) => k.victim === me).length, mineK = w.kills.filter((k) => k.killer === me).length;
    if (died) parts.push(died > 1 ? `${died} morts pour toi` : 'ta mort');
    if (mineK) parts.push(mineK > 1 ? `${mineK} éliminations pour toi` : 'une élimination pour toi');
    w.objs.forEach((o) => parts.push(`${objName(o.code)} ${o.team === F.player.teamId ? 'pris' : 'perdu'}${fem(o.code) ? 'e' : ''}`));
    if (!parts.length) parts.push(w.score < 0 ? 'combat perdu' : 'combat gagné');
    return parts.slice(0, 3).join(', ').replace(/^./, (c) => c.toUpperCase());
  }

  /* ---------- 4. Rédaction par modèles de phrases (sans IA) ---------- */
  const TAG_FR = {
    caught_out: 'pris seul, sans allié proche', overextended: 'trop avancé dans la moitié adverse sans vision', pre_objective_death: 'mort juste avant un objectif',
    outnumbered_fight: 'combat en infériorité numérique', gold_deficit_fight: 'duel engagé avec un gros retard d\'or', good_trade: 'échange finalement favorable',
    tower_dive_failed: 'plongée ratée sous une tour adverse', late_game_throw: 'mort coûteuse en fin de partie', repeated_pattern: 'même erreur qu\'avant dans la même zone',
  };
  const sgn = (n) => (n > 0 ? `+${nb(n)}` : n < 0 ? `−${nb(Math.abs(n))}` : '0');
  function write(S) {
    const K = S.keyMoment;
    const pos = S.mode === 'positive';
    const titre = !K ? 'Débrief de ta partie' : pos ? `${S.player.win ? 'Victoire' : 'Partie'} : ce qui a marché vers ${K.start}` : `Le tournant de ta partie : ${K.start}`;
    let resume = '', coutErreur = '';
    if (K) {
      const tagTxt = K.tags.filter((t) => t !== 'good_trade').map((t) => TAG_FR[t]).filter(Boolean);
      resume = pos
        ? `Entre ${K.start} et ${K.end}, ton équipe prend l'avantage${K.involved ? ' et tu y participes' : ''}. C'est le moment qui a le plus fait pencher la partie en ta faveur.`
        : `Entre ${K.start} et ${K.end}, la partie bascule contre ton équipe${K.involved ? ' et tu es au cœur de l\'action' : ''}.${tagTxt.length ? ` En résumé : ${tagTxt.slice(0, 2).join(', ')}.` : ''}`;
      const C = K.cost || {};
      const lost = (C.objectivesLost || []).map(objName), won = (C.objectivesWon || []).map(objName);
      coutErreur = pos
        ? `Écart d'or de ton équipe : ${sgn(C.teamGoldDiffBefore)} avant, ${sgn(C.teamGoldDiffAfter)} juste après.${won.length ? ` Pris dans la foulée : ${won.join(', ')}.` : ''}`
        : `Écart d'or de ton équipe passé de ${sgn(C.teamGoldDiffBefore)} à ${sgn(C.teamGoldDiffAfter)}.${lost.length ? ` Perdu dans les ${CFG.objectiveLostSec} s : ${lost.join(', ')}.` : ' Pas d\'objectif perdu dans la foulée.'}`;
    }
    const H = S.history;
    const bravo = H && H.previousFocusRespected === true ? 'Bravo : la piste de ta partie précédente est respectée. ' : H && H.previousFocusRespected === false ? 'La piste de ta partie précédente n\'est pas encore acquise : on continue. ' : '';
    return {
      titre,
      momentCle: K ? { horodatage: K.start, resume, faits: K.facts, estimations: K.estimates } : null,
      coutErreur,
      pisteATester: { action: S.suggestedFocus.action, critereDeReussite: S.suggestedFocus.metric },
      suiviPiste: bravo.trim(),
      pointsPositifs: S.positives.slice(0, 2),
      limites: 'La chronologie n\'a qu\'une image par minute : positions, temps de mort et joueurs en vie sont estimés, et les intentions ou le placement exact en combat ne sont pas visibles.',
    };
  }

  /* Contrôle : chaque nombre du texte doit exister dans le résumé (aucun chiffre inventé) */
  function checkNumbers(out, S) {
    const nums = (s) => (String(s).replace(/(\d)[\u202f\u00a0 ](?=\d{3}\b)/g, '$1').match(/\d+(?:[.,]\d+)?/g) || []).map((x) => x.replace(',', '.'));
    const allowed = new Set(nums(JSON.stringify(S)).concat(nums(JSON.stringify(CFG))));
    const bad = nums(JSON.stringify(out)).filter((n) => !allowed.has(n));
    return { ok: !bad.length, bad };
  }

  function debrief(match, timeline, puuid, opts = {}) {
    const F = extract(match, timeline, puuid, opts);
    if (F.error) return F;
    const A = analyze(F, opts);
    const text = write(A.summary);
    const chk = checkNumbers(text, A.summary);
    return Object.assign(A, { text, numbersOk: chk.ok, badNumbers: chk.bad });
  }

  const api = { CFG, FOCUS, extract, analyze, write, debrief, checkFocus, checkNumbers, zoneOf, objName, mmss, ZONE_FR, TAG_FR };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Debrief = api;
})(typeof window !== 'undefined' ? window : this);
