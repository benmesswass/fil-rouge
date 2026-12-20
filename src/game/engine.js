'use strict';

// Règles de Fil Rouge, sans I/O : fonctions pures sur un objet "game".
// 48 fils bleus (1 à 12, 4 de chaque) + quelques fils rouges (piège) et jaunes.
// Chaque joueur voit sa propre rangée, triée par valeur ; celles des autres sont cachées.
const { GameError } = require('../errors');

const BLUE_MAX = 12;
const COPIES = 4;

function shuffle(list, rng) {
  const a = list.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// Fils rouges et jaunes : une position de tri publique ("entre 4 et 5"), comme les marqueurs du plateau.
function makeWires({ reds, yellows }, rng) {
  const wires = [];
  for (let v = 1; v <= BLUE_MAX; v++) for (let k = 0; k < COPIES; k++) wires.push({ color: 'blue', value: v, sort: v });
  const slots = (n, offset) => shuffle([...Array(BLUE_MAX - 1).keys()].map((i) => i + 1), rng).slice(0, n).map((b) => b + offset);
  for (const sort of slots(reds, 0.5)) wires.push({ color: 'red', value: null, sort });
  for (const sort of slots(yellows, 0.1)) wires.push({ color: 'yellow', value: null, sort });
  return wires.map((w, i) => ({ ...w, id: i, cut: false, info: null }));
}

function createGame({ players, names, reds = 1, yellows = 0, tolerated = 4, rng = Math.random }) {
  if (players.length < 2) throw new GameError('NOT_ENOUGH_PLAYERS', 'Il faut au moins 2 démineurs.');
  const wires = shuffle(makeWires({ reds, yellows }, rng), rng);
  const hands = Object.fromEntries(players.map((id) => [id, []]));
  wires.forEach((w, i) => hands[players[i % players.length]].push(w));
  for (const id of players) hands[id].sort((a, b) => a.sort - b.sort);
  return {
    players: players.slice(), // ordre de jeu, en commençant par le capitaine
    names: { ...names },
    hands,
    reds: wires.filter((w) => w.color === 'red').map((w) => w.sort).sort((a, b) => a - b),
    yellows: wires.filter((w) => w.color === 'yellow').map((w) => w.sort).sort((a, b) => a - b),
    tolerated,
    mistakes: 0,
    step: 'setup', // setup (jetons info de départ) → play → over
    setupDone: {},
    turn: 0,
    status: 'playing', // playing | won | lost
    lostReason: null,
    log: [],
  };
}

const nameOf = (g, id) => g.names[id] || '?';
const label = (v) => (v === 'yellow' ? 'jaune' : String(v));
const matches = (w, v) => (v === 'yellow' ? w.color === 'yellow' : w.color === 'blue' && w.value === v);
const allWires = (g) => g.players.flatMap((id) => g.hands[id]);
const uncut = (ws) => ws.filter((w) => !w.cut);
const currentPlayer = (g) => g.players[g.turn];
const bad = (message = 'Coup invalide.') => { throw new GameError('INVALID_MOVE', message); };

function requireTurn(g, id) {
  if (g.status !== 'playing' || g.step !== 'play') throw new GameError('BAD_PHASE', "Ce n'est pas le moment.");
  if (currentPlayer(g) !== id) throw new GameError('NOT_YOUR_TURN', "Ce n'est pas ton tour.");
}

function checkValue(v) {
  if (v !== 'yellow' && !(Number.isInteger(v) && v >= 1 && v <= BLUE_MAX)) bad('Valeur invalide.');
}

// Mise en place : chacun révèle la valeur d'un de ses fils bleus (jeton info).
function placeSetupInfo(g, id, index) {
  if (g.step !== 'setup') throw new GameError('BAD_PHASE', "Ce n'est pas le moment.");
  if (!g.players.includes(id)) throw new GameError('NOT_PLAYING', 'Tu ne joues pas cette mission.');
  if (g.setupDone[id]) bad('Tu as déjà placé ton jeton.');
  const hand = g.hands[id];
  const hasBlue = hand.some((w) => w.color === 'blue');
  if (index === null && !hasBlue) {
    g.setupDone[id] = true;
  } else {
    const w = hand[index];
    if (!w || w.color !== 'blue') bad('Choisis un de tes fils bleus.');
    w.info = w.value;
    g.setupDone[id] = true;
    g.log.push(`${nameOf(g, id)} montre un ${w.value}.`);
  }
  if (g.players.every((p) => g.setupDone[p])) {
    g.step = 'play';
    g.turn = 0;
    skipEmpty(g);
  }
}

// Coupe à deux : désigner un fil d'un coéquipier et annoncer une valeur qu'on possède.
function dualCut(g, id, { target, index, value }) {
  requireTurn(g, id);
  checkValue(value);
  if (target === id || !g.players.includes(target)) bad('Choisis un fil chez un coéquipier.');
  const tw = g.hands[target][index];
  if (!tw || tw.cut) bad('Ce fil est déjà coupé.');
  const mine = uncut(g.hands[id]).find((w) => matches(w, value));
  if (!mine) bad(`Tu dois avoir un fil ${label(value)} pour l'annoncer.`);

  const who = nameOf(g, id);
  const them = nameOf(g, target);
  if (matches(tw, value)) {
    tw.cut = true;
    mine.cut = true;
    g.log.push(`${who} coupe un ${label(value)} avec ${them}.`);
    return afterAction(g);
  }
  if (tw.color === 'red') {
    tw.cut = true;
    g.status = 'lost';
    g.lostReason = 'red';
    g.log.push(`${who} annonce ${label(value)} chez ${them}… c'était le fil rouge. BOUM !`);
    return afterAction(g);
  }
  g.mistakes += 1;
  tw.info = tw.color === 'yellow' ? 'yellow' : tw.value;
  g.log.push(`Raté : ${who} annonce ${label(value)} chez ${them}, c'était un ${label(tw.info)}.`);
  if (g.mistakes > g.tolerated) {
    g.status = 'lost';
    g.lostReason = 'detonator';
    g.log.push('Le détonateur arrive au bout. BOUM !');
  }
  return afterAction(g);
}

// Coupe en solo : seulement si on détient TOUS les fils restants de cette valeur.
function soloCut(g, id, value) {
  requireTurn(g, id);
  checkValue(value);
  const remaining = uncut(allWires(g)).filter((w) => matches(w, value));
  const mine = uncut(g.hands[id]).filter((w) => matches(w, value));
  if (mine.length < 2 || mine.length !== remaining.length) bad(`Tu n'as pas tous les fils ${label(value)} restants.`);
  for (const w of mine) w.cut = true;
  g.log.push(`${nameOf(g, id)} coupe seul ${mine.length} fils ${label(value)}.`);
  return afterAction(g);
}

// Révéler ses fils rouges : seulement s'il ne reste que des rouges dans sa rangée.
function revealRed(g, id) {
  requireTurn(g, id);
  const left = uncut(g.hands[id]);
  if (!left.length || left.some((w) => w.color !== 'red')) bad('Il te reste des fils qui ne sont pas rouges.');
  for (const w of left) w.cut = true;
  g.log.push(`${nameOf(g, id)} révèle ${left.length > 1 ? 'ses fils rouges' : 'son fil rouge'}.`);
  return afterAction(g);
}

function afterAction(g) {
  if (g.status === 'playing' && uncut(allWires(g)).length === 0) {
    g.status = 'won';
    g.log.push('Tous les fils sont coupés : bombe désamorcée !');
  }
  if (g.status !== 'playing') {
    g.step = 'over';
    return;
  }
  g.turn = (g.turn + 1) % g.players.length;
  skipEmpty(g);
}

// Un démineur dont la rangée est vide passe son tour.
function skipEmpty(g) {
  for (let i = 0; i < g.players.length; i++) {
    if (uncut(g.hands[currentPlayer(g)]).length) return;
    g.turn = (g.turn + 1) % g.players.length;
  }
}

// Options utiles au joueur dont c'est le tour (calculées côté serveur, pour l'interface).
function optionsFor(g, id) {
  const mine = uncut(g.hands[id] || []);
  const announce = [...new Set(mine.filter((w) => w.color !== 'red').map((w) => (w.color === 'yellow' ? 'yellow' : w.value)))];
  const remaining = uncut(allWires(g));
  const solo = announce.filter((v) => {
    const n = mine.filter((w) => matches(w, v)).length;
    return n >= 2 && n === remaining.filter((w) => matches(w, v)).length;
  });
  const canReveal = mine.length > 0 && mine.every((w) => w.color === 'red');
  return { announce, solo, canReveal };
}

// Valeurs bleues entièrement coupées (les 4 exemplaires).
function validated(g) {
  const cut = allWires(g).filter((w) => w.color === 'blue' && w.cut);
  return [...Array(BLUE_MAX).keys()].map((i) => i + 1).filter((v) => cut.filter((w) => w.value === v).length === COPIES);
}

module.exports = {
  BLUE_MAX, createGame, placeSetupInfo, dualCut, soloCut, revealRed, optionsFor, validated, currentPlayer,
};
