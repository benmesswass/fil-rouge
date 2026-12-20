'use strict';

// Test d'intégration : vrai serveur, 3 vrais clients Socket.io, une mission jouée jusqu'au bout.
// Vérifie le contrat API, qu'aucun fil caché ne fuite, la reconnexion et le bilan de la soirée.
const test = require('node:test');
const assert = require('node:assert/strict');
const { io: connect } = require('socket.io-client');
const { createApp } = require('../src/server');
const { createLogger } = require('../src/observability');

const logs = [];
const logger = createLogger({ level: 'info', out: { write: (line) => logs.push(JSON.parse(line)) } });

function seeded(seed) {
  return () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t ^= t + Math.imul(t ^ (t >>> 7), 61 | t); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
function client(url) {
  const c = connect(url, { transports: ['websocket'], forceNew: true });
  c.states = [];
  c.on('state', (s) => c.states.push(s));
  return c;
}
const call = (c, event, data = {}) => new Promise((resolve) => c.emit(event, data, resolve));
const last = (c) => c.states.at(-1);
function waitFor(c, predicate, label, ms = 4000) {
  return new Promise((resolve, reject) => {
    const check = () => { const s = last(c); if (s && predicate(s)) { clearInterval(t); clearTimeout(l); resolve(s); } };
    const t = setInterval(check, 5);
    const l = setTimeout(() => { clearInterval(t); reject(new Error(`timeout: ${label}`)); }, ms);
    check();
  });
}

test('une mission complète à 3 démineurs', async (t) => {
  const { server, close, service } = createApp({ logger, rng: seeded(7) });
  await new Promise((r) => server.listen(0, r));
  const url = `http://localhost:${server.address().port}`;
  const clients = [client(url), client(url), client(url)];
  t.after(async () => { for (const x of clients) x.close(); await close(); });
  const [a, b, c] = clients;

  const created = await call(a, 'room:create', { name: 'Alice' });
  const code = created.code;
  const joins = { [created.playerId]: a };
  for (const [x, name] of [[b, 'Bob'], [c, 'Chloé']]) { const r = await call(x, 'room:join', { code, name }); joins[r.playerId] = x; }
  assert.equal((await call(b, 'game:start')).error.code, 'NOT_HOST');
  assert.equal((await call(a, 'lobby:setSettings', { settings: { reds: 1, yellows: 2, tolerated: 6 } })).ok, true);
  assert.equal((await call(a, 'lobby:setSettings', { settings: { reds: 9 } })).error.code, 'BAD_SETTINGS');
  assert.equal((await call(a, 'game:start')).ok, true);

  // Mise en place : chacun montre un fil bleu
  for (const x of clients) {
    const s = await waitFor(x, (v) => v.game?.step === 'setup', 'setup');
    const mine = s.game.hands.find((h) => h.id === s.you).wires;
    assert.equal((await call(x, 'game:setupInfo', { index: mine.findIndex((w) => w.color === 'blue') })).ok, true);
  }

  // Aucune vue ne montre la couleur/valeur d'un fil caché d'un autre joueur
  const noLeak = () => {
    for (const x of clients) for (const s of x.states) {
      if (!s.game || s.game.status !== 'playing') continue;
      for (const h of s.game.hands) if (h.id !== s.you) for (const w of h.wires) if (!w.cut) assert.ok(w.color === null && w.value === null);
    }
  };

  // Partie jouée "en trichant" côté test : on lit les vraies mains dans le service pour viser juste.
  const room = service.getRoom(code);
  for (let guard = 0; guard < 200 && room.game.status === 'playing'; guard++) {
    const g = room.game;
    const me = g.players[g.turn];
    const x = joins[me];
    const s = await waitFor(x, (v) => v.game?.turn === me, 'mon tour');
    const opt = s.game.options;
    if (opt.canReveal) { assert.equal((await call(x, 'game:revealRed')).ok, true); continue; }
    if (opt.solo.length) { assert.equal((await call(x, 'game:soloCut', { value: opt.solo[0] })).ok, true); continue; }
    let move = null;
    for (const target of g.players.filter((p) => p !== me)) {
      g.hands[target].forEach((w, index) => {
        if (move || w.cut || w.color === 'red') return;
        const v = w.color === 'yellow' ? 'yellow' : w.value;
        if (opt.announce.includes(v)) move = { target, index, value: v };
      });
    }
    assert.ok(move, 'un coup sûr existe toujours');
    const r = await call(x, 'game:dualCut', { move });
    assert.equal(r.ok, true, JSON.stringify(r));
  }
  const end = await waitFor(a, (v) => v.game?.status !== 'playing', 'fin');
  assert.equal(end.game.status, 'won');
  assert.deepEqual(end.record, { won: 1, played: 1 });
  noLeak();

  // Une erreur typée : jouer hors de son tour après la fin
  assert.equal((await call(b, 'game:revealRed')).error.code, 'BAD_PHASE');

  // Reconnexion par jeton et retour au salon
  assert.equal((await call(a, 'game:reset')).ok, true);
  await waitFor(c, (v) => v.phase === 'lobby', 'salon');
  assert.deepEqual(logs.filter((l) => l.level === 'error'), []);
  assert.ok(logs.some((l) => l.msg === 'game.finished'));
});
