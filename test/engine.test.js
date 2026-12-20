'use strict';

// Règles critiques : distribution, coupe à deux, coupe solo, fil rouge, détonateur, victoire.
const test = require('node:test');
const assert = require('node:assert/strict');
const engine = require('../src/game/engine');

const W = (color, value, sort) => ({ id: Math.random(), color, value, sort: sort ?? value, cut: false, info: null });
const blue = (v) => W('blue', v);
const red = (sort) => W('red', null, sort);
const yellow = (sort) => W('yellow', null, sort);

// Partie à mains fixées, déjà en phase de jeu (tour du joueur a).
function game(hands, { tolerated = 2 } = {}) {
  const players = Object.keys(hands);
  const g = engine.createGame({ players, names: Object.fromEntries(players.map((p) => [p, p.toUpperCase()])), reds: 0, yellows: 0, tolerated });
  g.hands = hands;
  g.step = 'play';
  g.turn = 0;
  return g;
}

test('distribution : 48 bleus + rouges + jaunes, mains triées, aucun fil perdu', () => {
  const g = engine.createGame({ players: ['a', 'b', 'c'], names: {}, reds: 2, yellows: 2 });
  const all = Object.values(g.hands).flat();
  assert.equal(all.length, 52);
  assert.equal(all.filter((w) => w.color === 'red').length, 2);
  for (const hand of Object.values(g.hands)) {
    assert.ok(hand.every((w, i) => i === 0 || hand[i - 1].sort <= w.sort), 'main triée');
  }
  assert.ok(Math.max(...Object.values(g.hands).map((h) => h.length)) - Math.min(...Object.values(g.hands).map((h) => h.length)) <= 1);
});

test('mise en place : un jeton info chacun, puis la partie commence au capitaine', () => {
  const g = engine.createGame({ players: ['a', 'b'], names: {}, reds: 1, yellows: 0 });
  const i = g.hands.a.findIndex((w) => w.color === 'blue');
  engine.placeSetupInfo(g, 'a', i);
  assert.equal(g.hands.a[i].info, g.hands.a[i].value);
  assert.throws(() => engine.placeSetupInfo(g, 'a', i), { code: 'INVALID_MOVE' });
  engine.placeSetupInfo(g, 'b', g.hands.b.findIndex((w) => w.color === 'blue'));
  assert.equal(g.step, 'play');
  assert.equal(engine.currentPlayer(g), 'a');
});

test('coupe à deux réussie : les deux fils sont coupés, le tour passe', () => {
  const g = game({ a: [blue(3), blue(7)], b: [blue(3), blue(9)] });
  engine.dualCut(g, 'a', { target: 'b', index: 0, value: 3 });
  assert.equal(g.hands.b[0].cut, true);
  assert.equal(g.hands.a[0].cut, true);
  assert.equal(engine.currentPlayer(g), 'b');
});

test("on ne peut annoncer qu'une valeur qu'on possède, et seulement à son tour", () => {
  const g = game({ a: [blue(3)], b: [blue(5)] });
  assert.throws(() => engine.dualCut(g, 'a', { target: 'b', index: 0, value: 5 }), { code: 'INVALID_MOVE' });
  assert.throws(() => engine.dualCut(g, 'b', { target: 'a', index: 0, value: 5 }), { code: 'NOT_YOUR_TURN' });
});

test('erreur : le détonateur avance et un jeton montre la vraie valeur', () => {
  const g = game({ a: [blue(3), blue(4)], b: [blue(8), blue(9)] });
  engine.dualCut(g, 'a', { target: 'b', index: 0, value: 3 });
  assert.equal(g.mistakes, 1);
  assert.equal(g.hands.b[0].info, 8);
  assert.equal(g.hands.b[0].cut, false);
  assert.equal(g.status, 'playing');
});

test('trop d\'erreurs : la bombe explose', () => {
  const g = game({ a: [blue(3), blue(4)], b: [blue(8), blue(9)] }, { tolerated: 0 });
  engine.dualCut(g, 'a', { target: 'b', index: 0, value: 3 });
  assert.equal(g.status, 'lost');
  assert.equal(g.lostReason, 'detonator');
});

test('désigner le fil rouge : explosion immédiate', () => {
  const g = game({ a: [blue(3)], b: [red(2.5), blue(3)] }, { tolerated: 5 });
  engine.dualCut(g, 'a', { target: 'b', index: 0, value: 3 });
  assert.equal(g.status, 'lost');
  assert.equal(g.lostReason, 'red');
});

test('fils jaunes : on annonce "jaune" ; une erreur pose un jeton jaune', () => {
  const g = game({ a: [yellow(2.1), blue(5)], b: [blue(2), yellow(6.1)] });
  engine.dualCut(g, 'a', { target: 'b', index: 0, value: 'yellow' });
  assert.equal(g.hands.b[0].info, 2);
  g.turn = 0;
  engine.dualCut(g, 'a', { target: 'b', index: 1, value: 'yellow' });
  assert.equal(g.hands.b[1].cut, true);
  assert.equal(g.hands.a[0].cut, true);
});

test('coupe solo : seulement avec TOUS les fils restants de la valeur', () => {
  const g = game({ a: [blue(6), blue(6), blue(7)], b: [blue(6), blue(6), blue(7)] });
  assert.throws(() => engine.soloCut(g, 'a', 6), { code: 'INVALID_MOVE' }); // b a encore des 6
  g.hands.b[0].cut = true;
  g.hands.b[1].cut = true;
  engine.soloCut(g, 'a', 6);
  assert.ok(g.hands.a.filter((w) => w.value === 6).every((w) => w.cut));
});

test("révéler ses rouges : seulement s'il ne reste que des rouges ; tout coupé = victoire", () => {
  const g = game({ a: [red(4.5), blue(2)], b: [blue(2)] });
  assert.throws(() => engine.revealRed(g, 'a'), { code: 'INVALID_MOVE' });
  engine.dualCut(g, 'a', { target: 'b', index: 0, value: 2 });
  // b n'a plus de fil : son tour est sauté, retour à a
  assert.equal(engine.currentPlayer(g), 'a');
  engine.revealRed(g, 'a');
  assert.equal(g.status, 'won');
});

test("options proposées au joueur : valeurs annonçables, coupes solo possibles", () => {
  const g = game({ a: [blue(1), blue(1), red(5.5), yellow(8.1)], b: [blue(4)] });
  const o = engine.optionsFor(g, 'a');
  assert.deepEqual(o.announce.sort(), [1, 'yellow'].sort());
  assert.deepEqual(o.solo, [1]);
  assert.equal(o.canReveal, false);
});
