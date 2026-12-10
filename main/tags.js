/* Étiquettes de joueurs (façon Porofessor) calculées sur l'historique public du client :
   OTP, main d'un champion, débutant avec le champion joué, séries, style de jeu en voie, farm, vision, activité…
   k : 'pos' (point fort), 'neg' (point faible), 'neu' (info). */
const NOT_SR = new Set([450, 1700, 1710, 1900, 1810, 1820, 1830, 1840, 2400, 900, 1010, 1020, 1300]);

function mine(g, puuid) {
  const id = (g.participantIdentities || []).find((x) => x.player && x.player.puuid === puuid);
  const p = (g.participants || []).find((x) => (id ? x.participantId === id.participantId : true));
  return p && p.stats ? p : null;
}

/* games : parties du client (format historique) ; info : { level, solo, flex } ; champ : champion joué maintenant ; role : poste */
function playerTags(games, puuid, champ, info, role, now = Date.now()) {
  const sr = (games || []).filter((g) => g && (g.gameDuration || 0) >= 300 && !NOT_SR.has(g.queueId) && (g.mapId === undefined || g.mapId === 11))
    .sort((a, b) => (b.gameCreation || 0) - (a.gameCreation || 0))
    .map((g) => ({ g, p: mine(g, puuid) })).filter((x) => x.p);
  const tags = [];
  const T = (t, k, extra) => tags.push(Object.assign({ t, k }, extra || {}));
  const last40 = sr.slice(0, 40), last20 = sr.slice(0, 20);
  /* Champions joués */
  const cnt = {};
  last40.forEach((x) => { cnt[x.p.championId] = (cnt[x.p.championId] || 0) + 1; });
  const top = Object.entries(cnt).sort((a, b) => b[1] - a[1])[0];
  if (top && last40.length >= 10) {
    const share = top[1] / last40.length;
    if (share >= 0.6) T('OTP', 'pos', { champ: +top[0] });
    else if (share >= 0.35 && top[1] >= 6) T('Main', 'pos', { champ: +top[0] });
  }
  if (champ) {
    const onChamp = sr.filter((x) => +x.p.championId === +champ);
    if (sr.length >= 15 && onChamp.length <= 1) T('Débutant avec', 'neg', { champ: +champ });
    else if (onChamp.length >= 8) {
      const wr = onChamp.filter((x) => x.p.stats.win).length / onChamp.length;
      if (wr >= 0.6) T('Très bon avec', 'pos', { champ: +champ, sub: `${Math.round(wr * 100)} % sur ${onChamp.length}` });
      else if (wr <= 0.35) T('En difficulté avec', 'neg', { champ: +champ, sub: `${Math.round(wr * 100)} % sur ${onChamp.length}` });
    }
  }
  /* Séries en cours */
  if (sr.length) {
    const w0 = !!sr[0].p.stats.win; let n = 0;
    for (const x of sr) { if (!!x.p.stats.win !== w0) break; n++; }
    if (n >= 3) T(w0 ? `${n} victoires d'affilée` : `${n} défaites d'affilée`, w0 ? 'pos' : 'neg');
  }
  /* Style de jeu (20 dernières parties sur la Faille) */
  if (last20.length >= 8) {
    const avg = (f) => last20.reduce((t, x) => t + f(x), 0) / last20.length;
    const min = (x) => Math.max(1, (x.g.gameDuration || 1800) / 60);
    const k = avg((x) => x.p.stats.kills || 0), d = avg((x) => x.p.stats.deaths || 0);
    const kpm = avg((x) => ((x.p.stats.kills || 0) + (x.p.stats.assists || 0)) / min(x));
    const fb = avg((x) => (x.p.stats.firstBloodKill || x.p.stats.firstBloodAssist ? 1 : 0));
    const cs = avg((x) => ((x.p.stats.totalMinionsKilled || 0) + (x.p.stats.neutralMinionsKilled || 0)) / min(x));
    const vis = avg((x) => (x.p.stats.visionScore || 0) / min(x));
    const support = role === 'support' || cs < 2.5;
    if (fb >= 0.35 || kpm >= 0.6) T('Joueur agressif', 'pos', { sub: fb >= 0.35 ? `premier sang dans ${Math.round(fb * 100)} % des parties` : 'beaucoup d\'éliminations' });
    else if (k <= 2.5 && d <= 4.5 && fb <= 0.12 && !support) T('Laner passif', 'neu', { sub: 'peu d\'éliminations, joue prudent' });
    if (d >= 7) T('Meurt souvent', 'neg', { sub: `${d.toFixed(1).replace('.', ',')} morts par partie` });
    else if (d <= 3 && last20.length >= 10) T('Meurt rarement', 'pos', { sub: `${d.toFixed(1).replace('.', ',')} morts par partie` });
    if (!support && cs >= 7.5) T('Gros farmer', 'pos', { sub: `${cs.toFixed(1).replace('.', ',')} CS/min` });
    else if (!support && role !== 'jungle' && cs > 0 && cs <= 4.5) T('Farm faible', 'neg', { sub: `${cs.toFixed(1).replace('.', ',')} CS/min` });
    if (vis >= 1.6) T('Bonne vision', 'pos');
    else if (!support && vis <= 0.55) T('Peu de vision', 'neg');
  }
  /* Activité et classement */
  if (sr.length && now - (sr[0].g.gameCreation || now) > 14 * 86400000) T('Retour de pause', 'neg', { sub: `dernière partie il y a ${Math.round((now - sr[0].g.gameCreation) / 86400000)} jours` });
  if (sr.length && sr.length < 10) T('Peu de parties récentes', 'neu');
  const q = info && (info.solo || info.flex);
  const rg = q ? (q.wins || 0) + (q.losses || 0) : 0, rwr = rg ? q.wins / rg : 0;
  if (info && info.level && info.level < 60 && rg >= 15 && rwr >= 0.65) T('Smurf possible', 'pos', { sub: `niveau ${info.level}, ${Math.round(rwr * 100)} % en classée` });
  else if (rg >= 50 && rwr >= 0.58) T('Gagne beaucoup', 'pos', { sub: `${Math.round(rwr * 100)} % en classée` });
  else if (rg >= 50 && rwr <= 0.43) T('Saison difficile', 'neg', { sub: `${Math.round(rwr * 100)} % en classée` });
  if (rg >= 300) T('Très actif en classée', 'neu', { sub: `${rg} parties cette saison` });
  return tags;
}

module.exports = { playerTags };
