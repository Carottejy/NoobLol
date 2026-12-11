/* Étiquettes de joueurs (façon Porofessor) calculées sur l'historique public du client LoL.
   Chaque étiquette : { t: texte, k: 'pos' | 'neg' | 'neu', champ?: champion à afficher après le texte, sub?: détail au survol, w: importance }.
   Les plus importantes passent en premier (l'appli n'en montre que quelques-unes par joueur). */
const NOT_SR = new Set([450, 1700, 1710, 1900, 1810, 1820, 1830, 1840, 2400, 900, 1010, 1020, 1300]);

function mine(g, puuid) {
  const id = (g.participantIdentities || []).find((x) => x.player && x.player.puuid === puuid);
  const p = (g.participants || []).find((x) => (id ? x.participantId === id.participantId : true));
  return p && p.stats ? p : null;
}
/* Poste joué dans une partie : timeline du client (voie + rôle), sinon Châtiment = jungle */
function roleOf(p) {
  const tl = p.timeline || {}, lane = String(tl.lane || '').toUpperCase(), r = String(tl.role || '').toUpperCase();
  if (p.spell1Id === 11 || p.spell2Id === 11 || lane === 'JUNGLE') return 'jungle';
  if (lane === 'TOP') return 'top';
  if (lane === 'MIDDLE' || lane === 'MID') return 'mid';
  if (lane === 'BOTTOM' || lane === 'BOT') return /SUPPORT/.test(r) ? 'support' : 'adc';
  return '';
}
const f1 = (x) => x.toFixed(1).replace('.', ',');

/* games : parties du client (format historique) ; info : { level, solo, flex } ; champ : champion joué maintenant ; role : poste actuel */
function playerTags(games, puuid, champ, info, role, now = Date.now()) {
  const sr = (games || []).filter((g) => g && (g.gameDuration || 0) >= 300 && !NOT_SR.has(g.queueId) && (g.mapId === undefined || g.mapId === 11))
    .sort((a, b) => (b.gameCreation || 0) - (a.gameCreation || 0))
    .map((g) => ({ g, p: mine(g, puuid) })).filter((x) => x.p)
    .map((x) => Object.assign(x, { r: roleOf(x.p), min: Math.max(1, (x.g.gameDuration || 1800) / 60), s: x.p.stats }));
  const tags = [];
  const T = (t, k, w, extra) => tags.push(Object.assign({ t, k, w }, extra || {}));
  const last40 = sr.slice(0, 40), last20 = sr.slice(0, 20);

  /* ---- Champions ---- */
  const cnt = {};
  last40.forEach((x) => { cnt[x.p.championId] = (cnt[x.p.championId] || 0) + 1; });
  const top = Object.entries(cnt).sort((a, b) => b[1] - a[1])[0];
  if (top && last40.length >= 10) {
    const share = top[1] / last40.length;
    if (share >= 0.6) T('OTP', 'pos', 88, { champ: +top[0], sub: `${Math.round(share * 100)} % de ses ${last40.length} dernières parties` });
    else if (share >= 0.3 && top[1] >= 6) T('<3', 'pos', 62, { champ: +top[0], sub: `son champion préféré (${top[1]} parties sur ${last40.length})` });
  }
  if (champ) {
    const onChamp = sr.filter((x) => +x.p.championId === +champ);
    if (sr.length >= 15 && onChamp.length === 0) T('1ère partie', 'neg', 95, { sub: 'aucune partie récente avec ce champion' });
    else if (sr.length >= 15 && onChamp.length <= 2) T('Peu joué avec', 'neg', 72, { champ: +champ, sub: `${onChamp.length} partie${onChamp.length > 1 ? 's' : ''} récente${onChamp.length > 1 ? 's' : ''}` });
    else if (onChamp.length >= 6) {
      const wr = onChamp.filter((x) => x.s.win).length / onChamp.length;
      const kda = onChamp.reduce((t, x) => t + (x.s.kills || 0) + (x.s.assists || 0), 0) / Math.max(1, onChamp.reduce((t, x) => t + (x.s.deaths || 0), 0));
      if (onChamp.length >= 8 && wr >= 0.6) T('Excellent', 'pos', 84, { champ: +champ, sub: `${Math.round(wr * 100)} % de victoires sur ${onChamp.length} parties` });
      else if (onChamp.length >= 8 && wr <= 0.38) T('Mauvais avec', 'neg', 84, { champ: +champ, sub: `${Math.round(wr * 100)} % de victoires sur ${onChamp.length} parties` });
      else if (kda >= 4) T('Bon KDA avec', 'pos', 58, { champ: +champ, sub: `KDA ${f1(kda)} sur ${onChamp.length} parties` });
    }
  }
  /* Joue hors de son poste habituel */
  if (role) {
    const known = last20.filter((x) => x.r);
    if (known.length >= 10) {
      const n = known.filter((x) => x.r === role).length;
      if (n / known.length <= 0.1) T('Hors de son rôle', 'neg', 78, { sub: `${n} partie${n > 1 ? 's' : ''} à ce poste sur ${known.length}` });
      else if (n / known.length >= 0.8) T('Spécialiste du poste', 'pos', 40, { sub: `${Math.round((100 * n) / known.length)} % de ses parties à ce poste` });
    }
  }

  /* ---- Forme ---- */
  if (sr.length) {
    const w0 = !!sr[0].s.win; let n = 0;
    for (const x of sr) { if (!!x.s.win !== w0) break; n++; }
    if (n >= 3) T(w0 ? `${n} victoires d'affilée` : `${n} défaites d'affilée`, w0 ? 'pos' : 'neg', w0 ? 70 : 80);
  }
  if (last20.length >= 10) {
    const wr = last20.filter((x) => x.s.win).length / last20.length;
    if (wr >= 0.65) T('Victorieux', 'pos', 60, { sub: `${Math.round(wr * 100)} % de victoires sur ses ${last20.length} dernières parties` });
    else if (wr <= 0.35) T('En mauvaise passe', 'neg', 60, { sub: `${Math.round(wr * 100)} % de victoires sur ses ${last20.length} dernières parties` });
  }

  /* ---- Style de jeu : parties au poste actuel si possible, sinon les 20 dernières ---- */
  const atRole = role ? sr.filter((x) => x.r === role).slice(0, 20) : [];
  const S = atRole.length >= 6 ? atRole : last20;
  const R = atRole.length >= 6 ? role : (role || '');
  if (S.length >= 6) {
    const avg = (f) => S.reduce((t, x) => t + f(x), 0) / S.length;
    const st = (x, k) => +x.s[k] || 0;
    const k = avg((x) => st(x, 'kills')), d = avg((x) => st(x, 'deaths')), a = avg((x) => st(x, 'assists'));
    const kpm = avg((x) => (st(x, 'kills') + st(x, 'assists')) / x.min);
    const fb = avg((x) => (x.s.firstBloodKill || x.s.firstBloodAssist ? 1 : 0));
    const cs = avg((x) => (st(x, 'totalMinionsKilled') + st(x, 'neutralMinionsKilled')) / x.min);
    const vis = avg((x) => st(x, 'visionScore') / x.min);
    const gold = avg((x) => st(x, 'goldEarned') / x.min);
    const dmg = avg((x) => st(x, 'totalDamageDealtToChampions') / x.min);
    const tower = avg((x) => st(x, 'damageDealtToTurrets'));
    const towers = avg((x) => st(x, 'turretKills'));
    const invade = avg((x) => st(x, 'neutralMinionsKilledEnemyJungle'));
    const cc = avg((x) => st(x, 'timeCCingOthers') / x.min);
    const obj = avg((x) => st(x, 'damageDealtToObjectives'));
    const penta = S.some((x) => st(x, 'pentaKills') > 0), quadra = S.some((x) => st(x, 'quadraKills') > 0);
    const sup = R === 'support' || (!R && cs < 2.5), jg = R === 'jungle';
    const has = (key) => S.some((x) => key in x.s);

    if (fb >= 0.35 || kpm >= 0.6) T(jg ? 'Jungler agressif' : 'Laner agressif', 'pos', 56, { sub: fb >= 0.35 ? `premier sang dans ${Math.round(fb * 100)} % des parties` : 'beaucoup d\'éliminations' });
    else if (!sup && !jg && k <= 2.5 && d <= 4.5 && fb <= 0.12) T('Laner passif', 'neg', 52, { sub: 'peu d\'éliminations, joue prudent' });
    else if (jg && kpm <= 0.35) T('Jungler farmeur', 'neu', 40, { sub: 'participe peu aux combats' });
    if (jg && has('neutralMinionsKilledEnemyJungle') && invade >= 8) T('Invader', 'neu', 58, { sub: `${f1(invade)} monstres volés dans la jungle adverse par partie` });
    if (d >= 7) T('Meurt souvent', 'neg', 64, { sub: `${f1(d)} morts par partie` });
    else if (d <= 3 && S.length >= 8) T('Meurt rarement', 'pos', 46, { sub: `${f1(d)} morts par partie` });
    if (!sup) {
      if (jg ? cs >= 6.8 : cs >= 7.5) T('Bon CSer', 'pos', 54, { sub: `${f1(cs)} CS/min` });
      else if (!jg && cs > 0 && cs <= 5) T('Farm faible', 'neg', 50, { sub: `${f1(cs)} CS/min` });
    }
    if (has('damageDealtToTurrets')) {
      if (tower >= 5000 || towers >= 1.5) T('Destructeur de tours', 'pos', 48, { sub: `${Math.round(tower).toLocaleString('fr-FR')} dégâts aux tours par partie` });
      if ((R === 'top' || R === 'mid') && tower >= 3500 && a / Math.max(1, k + a) <= 0.45 && a <= 6) T('Split pusher', 'neu', 50, { sub: 'pousse seul sur une voie plutôt que de grouper' });
    }
    if ((R === 'mid' && a >= 8) || (sup && a / avg((x) => x.min) >= 0.45 && kpm >= 0.5)) T('Roam beaucoup', 'neu', 52, { sub: `${f1(a)} assistances par partie : quitte souvent sa voie` });
    if (!sup && has('totalDamageDealtToChampions') && dmg >= 950) T('Gros dégâts', 'pos', 44, { sub: `${Math.round(dmg)} dégâts aux champions par minute` });
    if (has('goldEarned') && gold >= 470) T('Millionnaire', 'pos', 38, { sub: `${Math.round(gold)} or par minute` });
    if (has('timeCCingOthers') && cc >= 1.6) T('Beaucoup de contrôles', 'neu', 36, { sub: 'immobilise souvent ses adversaires' });
    if (jg && has('damageDealtToObjectives') && obj >= 28000) T('Chasseur d\'objectifs', 'pos', 42, { sub: 'dragons, Héraut et Nashor' });
    if (penta) T('Pentakill récent', 'pos', 66);
    else if (quadra) T('Quadrakill récent', 'pos', 48);
    if (vis >= (sup ? 2.6 : 1.6)) T('Bonne vision', 'pos', 34, { sub: `score de vision ${f1(vis)} par minute` });
    else if (vis > 0 && vis <= (sup ? 1.4 : 0.55)) T('Peu de vision', 'neg', 34, { sub: `score de vision ${f1(vis)} par minute` });
  }

  /* ---- Activité et classement ---- */
  if (sr.length && now - (sr[0].g.gameCreation || now) > 14 * 86400000) T('Retour de pause', 'neg', 74, { sub: `dernière partie il y a ${Math.round((now - sr[0].g.gameCreation) / 86400000)} jours` });
  if (sr.length && sr.length < 10) T('Peu de parties récentes', 'neu', 30);
  const q = info && (info.solo || info.flex);
  const rg = q ? (q.wins || 0) + (q.losses || 0) : 0, rwr = rg ? q.wins / rg : 0;
  if (info && info.level && info.level < 60 && rg >= 15 && rwr >= 0.65) T('Smurf possible', 'pos', 92, { sub: `niveau ${info.level}, ${Math.round(rwr * 100)} % en classée` });
  else if (rg >= 50 && rwr >= 0.58) T('Gagne beaucoup', 'pos', 52, { sub: `${Math.round(rwr * 100)} % en classée cette saison` });
  else if (rg >= 50 && rwr <= 0.43) T('Saison difficile', 'neg', 52, { sub: `${Math.round(rwr * 100)} % en classée cette saison` });
  if (rg >= 300) T('Très actif en classée', 'neu', 24, { sub: `${rg} parties cette saison` });
  return tags.sort((x, y) => y.w - x.w);
}

module.exports = { playerTags, roleOf };
