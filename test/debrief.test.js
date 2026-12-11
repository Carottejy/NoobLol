const test = require('node:test');
const assert = require('node:assert');
const DB = require('../renderer/debrief');

/* Partie synthétique au format match-v5 : 10 joueurs, une image par minute, positions et or réglables */
function game({ minutes = 30, win = false, me = 4, queue = 420, role = 'BOTTOM', events = [], gold = (m, pid) => 500 + m * 400, pos = (m, pid) => (pid <= 5 ? { x: 3000, y: 3000 } : { x: 12000, y: 12000 }), stats = {} } = {}) {
  const roles = ['TOP', 'JUNGLE', 'MIDDLE', 'BOTTOM', 'UTILITY'];
  const participants = Array.from({ length: 10 }, (_, i) => {
    const pid = i + 1, team = pid <= 5 ? 100 : 200;
    return Object.assign({ participantId: pid, teamId: team, puuid: 'p' + pid, championId: 100 + pid, teamPosition: roles[i % 5], win: team === 100 ? win : !win,
      kills: 3, deaths: 4, assists: 5, totalDamageDealtToChampions: 15000, goldEarned: 11000, totalMinionsKilled: 180, neutralMinionsKilled: 4,
      visionScore: 20, wardsPlaced: 10, wardsKilled: 2, damageDealtToBuildings: 2000 }, pid === me ? Object.assign({ teamPosition: role }, stats) : {});
  });
  if (role !== 'BOTTOM') { const swap = participants.find((p) => p.teamId === 100 && p.teamPosition === role && p.participantId !== me); if (swap) swap.teamPosition = 'BOTTOM'; }
  const frames = Array.from({ length: minutes + 1 }, (_, m) => ({
    timestamp: m * 60000,
    participantFrames: Object.fromEntries(participants.map((p) => [String(p.participantId), { totalGold: gold(m, p.participantId), xp: m * 600, level: Math.min(18, 1 + Math.floor(m / 2)), minionsKilled: m * 7, jungleMinionsKilled: 0, position: pos(m, p.participantId) }])),
    events: events.filter((e) => Math.floor(e.timestamp / 60000) === m),
  }));
  return { match: { metadata: { matchId: 'EUW1_1', participants: participants.map((p) => p.puuid) }, info: { gameDuration: minutes * 60, mapId: 11, queueId: queue, gameVersion: '16.24.1', gameCreation: 1000, participants } }, timeline: { info: { frameInterval: 60000, frames } } };
}
const name = (id) => `Champ${id}`;

test('débrief : défaite, mort isolée avant un dragon = moment clé, coût et piste', () => {
  const ev = [
    { type: 'CHAMPION_KILL', timestamp: 18 * 60000 + 42000, killerId: 7, victimId: 4, assistingParticipantIds: [8], position: { x: 9800, y: 4400 } },
    { type: 'ELITE_MONSTER_KILL', timestamp: 19 * 60000 + 10000, killerId: 7, killerTeamId: 200, monsterType: 'DRAGON', position: { x: 9866, y: 4414 } },
    { type: 'BUILDING_KILL', timestamp: 19 * 60000 + 48000, killerId: 9, teamId: 100, buildingType: 'TOWER_BUILDING', laneType: 'BOT_LANE', towerType: 'OUTER_TURRET', position: { x: 10504, y: 1029 } },
  ];
  /* Je suis seul en rivière basse, mes alliés dans ma base ; l'équipe adverse prend de l'avance après 18 min */
  const pos = (m, pid) => (pid === 4 ? { x: 9800, y: 4400 } : pid <= 5 ? { x: 2000, y: 2000 } : pid === 7 || pid === 8 ? { x: 9900, y: 4500 } : { x: 12000, y: 12000 });
  const gold = (m, pid) => 500 + m * 400 + (pid > 5 && m >= 19 ? 400 : 0);
  const { match, timeline } = game({ events: ev, pos, gold });
  const R = DB.debrief(match, timeline, 'p4', { champName: name });
  assert.ok(!R.error, R.message);
  const d = R.deaths[0];
  assert.ok(d.tags.includes('caught_out') && d.tags.includes('pre_objective_death') && !d.tags.includes('overextended'), d.tags.join());
  assert.strictEqual(d.zone, 'river_bot');
  assert.deepStrictEqual(d.objectivesLostWithin90s, ['DRAGON', 'TOWER_BOT_OUTER']);
  assert.strictEqual(d.severity, 85);
  assert.strictEqual(R.moments.mode, 'negative');
  assert.ok(R.moments.key.start <= 18 * 60 + 42 && R.moments.key.end > 18 * 60 + 42);
  assert.ok(R.cost.objectivesLost.includes('DRAGON'));
  assert.ok(['caught_out', 'pre_objective_death', 'overextended'].includes(R.focus.tag));
  assert.ok(R.text.momentCle.faits.some((f) => /Mort à 18:42/.test(f) && /Champ107 et Champ108/.test(f)), R.text.momentCle.faits.join(' | '));
  assert.ok(R.text.momentCle.estimations.some((e) => /aurais été seul/.test(e)));
  assert.ok(R.numbersOk, 'aucun chiffre inventé : ' + R.badNumbers.join());
  /* Partie suivante sans mort de ce type : piste respectée */
  const clean = DB.analyze(DB.extract(game({}).match, game({}).timeline, 'p4'), { champName: name });
  assert.strictEqual(DB.checkFocus(R.focus, clean), true);
  assert.strictEqual(DB.checkFocus(R.focus, R), false);
});

test('débrief : victoire sans moment négatif → « ce qui a marché »', () => {
  const ev = [
    { type: 'CHAMPION_KILL', timestamp: 14 * 60000, killerId: 4, victimId: 9, assistingParticipantIds: [5], position: { x: 11000, y: 2000 } },
    { type: 'ELITE_MONSTER_KILL', timestamp: 14 * 60000 + 30000, killerId: 2, killerTeamId: 100, monsterType: 'DRAGON', position: { x: 9866, y: 4414 } },
  ];
  const pos = (m, pid) => (pid === 4 || pid === 5 || pid === 2 ? { x: 10500, y: 2500 } : pid <= 5 ? { x: 3000, y: 3000 } : { x: 12000, y: 12000 });
  const gold = (m, pid) => 500 + m * 400 + (pid <= 5 && m >= 15 ? 300 : 0);
  const { match, timeline } = game({ win: true, events: ev, pos, gold, stats: { deaths: 1, kills: 8, assists: 9 } });
  const R = DB.debrief(match, timeline, 'p4', { champName: name });
  assert.strictEqual(R.moments.mode, 'positive');
  assert.match(R.text.titre, /ce qui a marché/);
  assert.ok(R.text.pointsPositifs.length >= 1 && R.text.pointsPositifs.length <= 2);
  assert.ok(R.numbersOk, R.badNumbers.join());
});

test('débrief : support (poids de la vision) et notes S à D', () => {
  const low = game({ role: 'UTILITY', stats: { visionScore: 15, wardsPlaced: 8 } });
  const high = game({ role: 'UTILITY', stats: { visionScore: 95, wardsPlaced: 45, wardsKilled: 12 } });
  const a = DB.analyze(DB.extract(low.match, low.timeline, 'p4'), { champName: name });
  const b = DB.analyze(DB.extract(high.match, high.timeline, 'p4'), { champName: name });
  assert.ok(['S', 'A', 'B', 'C', 'D'].includes(a.grades.vision.grade));
  assert.ok(b.grades.vision.score > a.grades.vision.score && b.grades.global.score > a.grades.global.score);
  assert.strictEqual(a.F.player.role, 'UTILITY');
});

test('débrief : remake, mode non pris en charge, chronologie absente', () => {
  const short = game({ minutes: 4 });
  assert.strictEqual(DB.debrief(short.match, short.timeline, 'p4').error, 'remake');
  const aram = game({ queue: 450 });
  assert.strictEqual(DB.debrief(aram.match, aram.timeline, 'p4').error, 'queue');
  const g = game({});
  assert.strictEqual(DB.debrief(g.match, null, 'p4').error, 'timeline');
  assert.strictEqual(DB.debrief(g.match, g.timeline, 'inconnu').error, 'player');
});

test('débrief : contrôle « aucun chiffre inventé »', () => {
  assert.strictEqual(DB.checkNumbers({ a: 'Mort à 18:42, écart −1\u202f400' }, { x: '18:42', y: -1400 }).ok, true);
  assert.strictEqual(DB.checkNumbers({ a: 'Mort à 18:42, écart −1\u202f234' }, { x: '18:42', y: -1400 }).ok, false);
  assert.strictEqual(DB.checkNumbers({ a: 'Mort à 18:42' }, { x: 'Mort à 18:42' }).ok, true);
  assert.strictEqual(DB.zoneOf(9800, 4400, 100), 'river_bot');
  assert.strictEqual(DB.objName('TOWER_BOT_OUTER'), 'tour extérieure du bas');
  assert.strictEqual(DB.objName('TOWER_MID_NEXUS'), 'tour du Nexus');
});
