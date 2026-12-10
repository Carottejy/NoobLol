const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { OpGg, parseDsl, parseText, normalize } = require('../main/opgg');
const F = (f) => fs.readFileSync(path.join(__dirname, 'fixtures', f), 'utf8');

test('OP.GG : lecture du format compact « class »', () => {
  const r = parseDsl('class A: x,y\nclass B: z\n\nA(1,[B("é\\"t"),null],true)');
  assert.deepStrictEqual(r, { x: 1, y: [{ z: 'é"t' }, null] });
  const a = parseText(F('opgg-analysis-aatrox.txt'));
  assert.strictEqual(a.champion, 'Aatrox');
  assert.strictEqual(a.data.runes.primary_rune_ids[0], 8010);
});

test('OP.GG : analyse générale → build normalisé', () => {
  const o = normalize(parseText(F('opgg-analysis-aatrox.txt')), 'top', 0);
  assert.strictEqual(o.src, 'opgg');
  assert.strictEqual(o.games, 2335);
  assert.strictEqual(o.runes[0].runes, '8000:8010,9111,9105,8299|8400:8453,8473');
  assert.strictEqual(o.runes[0].shards, '5008,5008,5001');
  assert.strictEqual(o.spells[0].spells, '4,14');
  assert.deepStrictEqual(o.core[0].items, [6692, 6610, 6333]);
  assert.strictEqual(o.boots[0].item, 3047);
  assert.strictEqual(o.skills.order, 'Q > E > W');
  assert.strictEqual(o.vs, false);
});

test('OP.GG : guide de match-up → build contre l\'adversaire', () => {
  const o = normalize(parseText(F('opgg-matchup-aatrox-darius.json')), 'top', 122);
  assert.strictEqual(o.vs, true);
  assert.strictEqual(o.muGames, 62);
  assert.strictEqual(o.muWins, 25);
  assert.ok(o.runes.length >= 2);
  assert.ok(o.later.length >= 3 && !o.later.some((x) => o.core[0].items.includes(x.item)));
  assert.ok(o.pool.length >= 10);
  assert.match(o.tip, /Darius/);
  assert.strictEqual(o.laneAdv, 'EVEN');
});

test('OP.GG : noms attendus et repli sur l\'analyse si le match-up échoue', async () => {
  assert.strictEqual(OpGg.upper('Nunu & Willump'), 'NUNU_WILLUMP');
  assert.strictEqual(OpGg.upper("Kai'Sa"), 'KAISA');
  assert.strictEqual(OpGg.upper('Dr. Mundo'), 'DR_MUNDO');
  const calls = [];
  const fetchImpl = async (url, o) => {
    const b = JSON.parse(o.body); calls.push(b.params.name);
    const ok = (text) => ({ ok: true, status: 200, text: async () => JSON.stringify({ jsonrpc: '2.0', id: b.id, result: { content: [{ type: 'text', text }] } }) });
    if (b.params.name === 'lol_list_champions') return ok('class L: data\nclass D: champions\nclass C: champion_id,key,name\n\nL(D([C(266,"Aatrox","Aatrox"),C(122,"Darius","Darius")]))');
    if (b.params.name === 'lol_get_lane_matchup_guide') return { ok: true, status: 200, text: async () => JSON.stringify({ jsonrpc: '2.0', id: b.id, error: { code: -32600, message: 'Invalid' } }) };
    assert.strictEqual(b.params.arguments.champion, 'AATROX');
    assert.match(b.params.arguments.client_app, /^NoobLOL\//);
    return ok(F('opgg-analysis-aatrox.txt'));
  };
  const og = new OpGg({ version: '9.9.9', fetchImpl });
  const v = await og.build(266, 'top', 122);
  assert.deepStrictEqual(calls, ['lol_list_champions', 'lol_get_lane_matchup_guide', 'lol_get_champion_analysis']);
  assert.strictEqual(v.vs, false);
  assert.strictEqual(v.muGames, 62);
  await og.build(266, 'top', 122);
  assert.strictEqual(calls.length, 3, 'deuxième appel servi par le cache');
});
