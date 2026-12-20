'use strict';

// Module "salles" : joueurs, hôte, réglages, enchaînement des missions.
// Le serveur fait autorité : viewFor ne donne à chacun que ce qu'il a le droit de voir.
const crypto = require('crypto');
const { GameError } = require('../errors');
const engine = require('../game/engine');

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const MIN_PLAYERS = 2;
const MAX_PLAYERS = 5;
const MAX_IN_ROOM = 12; // joueurs + spectateurs
const DEFAULT_SETTINGS = { reds: 1, yellows: 0, tolerated: 4 };
const SETTING_CHOICES = { reds: [0, 1, 2, 3], yellows: [0, 2, 4], tolerated: [2, 3, 4, 5, 6] };

function createRoomService({ logger, metrics, onChange = () => {}, onKick = () => {}, rng = Math.random, timing = {} } = {}) {
  const hostGraceMs = timing.hostGraceMs ?? 30000;
  const idleMs = timing.idleMs ?? 2 * 60 * 60 * 1000;
  const rooms = new Map();

  const fail = (code, message) => { throw new GameError(code, message); };

  function mustRoom(code) {
    const room = rooms.get(code);
    if (!room) fail('ROOM_NOT_FOUND', "Cette partie n'existe pas (ou plus).");
    return room;
  }

  function mustPlayer(room, id) {
    const p = room.players.get(id);
    if (!p) fail('NOT_IN_ROOM', "Tu ne fais pas partie de cette partie.");
    return p;
  }

  function requireHost(room, id) {
    mustPlayer(room, id);
    if (room.hostId !== id) fail('NOT_HOST', "Seul l'hôte peut faire ça.");
  }

  function requirePhase(room, ...phases) {
    if (!phases.includes(room.phase)) fail('BAD_PHASE', "Ce n'est pas le moment.");
  }

  const activePlayers = (room) => room.order.map((id) => room.players.get(id)).filter((p) => !p.spectator && !p.left);

  function changed(room) {
    room.lastActivity = Date.now();
    onChange(room);
  }

  function newCode() {
    for (;;) {
      let code = '';
      for (let i = 0; i < 4; i++) code += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
      if (!rooms.has(code)) return code;
    }
  }

  function nameTaken(room, name, exceptId) {
    const n = name.toLowerCase();
    return [...room.players.values()].some((p) => p.id !== exceptId && !p.left && p.name.toLowerCase() === n);
  }

  function addPlayer(room, name, socketId) {
    if (room.players.size >= MAX_IN_ROOM) fail('ROOM_FULL', 'La partie est pleine.');
    const lobby = room.phase === 'lobby';
    if (lobby && activePlayers(room).length >= MAX_PLAYERS) fail('ROOM_FULL', `${MAX_PLAYERS} démineurs maximum.`);
    const p = {
      id: crypto.randomBytes(6).toString('hex'),
      token: crypto.randomBytes(16).toString('hex'),
      name,
      socketId,
      connected: true,
      spectator: !lobby, // arrivé pendant une mission : joue à la suivante
      left: false,
    };
    room.players.set(p.id, p);
    room.order.push(p.id);
    return p;
  }

  function removePlayer(room, id) {
    room.players.delete(id);
    room.order = room.order.filter((x) => x !== id);
  }

  function transferHost(room) {
    const candidates = room.order.map((id) => room.players.get(id)).filter((p) => p.id !== room.hostId && !p.left);
    const next = candidates.find((p) => p.connected) || candidates[0];
    if (!next) return;
    logger.info('room.host_transferred', { room: room.code, from: room.hostId, to: next.id });
    room.hostId = next.id;
  }

  function deleteRoom(room) {
    clearTimeout(room.hostTimer);
    rooms.delete(room.code);
    logger.info('room.deleted', { room: room.code });
  }

  // ---------- salle ----------
  function createRoom(name, socketId) {
    const room = {
      code: newCode(),
      lastActivity: Date.now(),
      hostId: null,
      players: new Map(),
      order: [],
      settings: { ...DEFAULT_SETTINGS },
      phase: 'lobby', // lobby | game
      game: null,
      captainIndex: -1,
      record: { won: 0, played: 0 }, // bilan de la soirée
      hostTimer: null,
    };
    const player = addPlayer(room, name, socketId);
    room.hostId = player.id;
    rooms.set(room.code, room);
    metrics.inc('rooms_created');
    logger.info('room.created', { room: room.code, playerId: player.id });
    changed(room);
    return { room, player };
  }

  function joinRoom(code, name, token, socketId) {
    const room = mustRoom(code);
    const known = token && [...room.players.values()].find((p) => p.token === token);
    if (known) {
      Object.assign(known, { socketId, connected: true, left: false });
      if (name && room.phase === 'lobby' && name !== known.name && !nameTaken(room, name, known.id)) known.name = name;
      if (room.hostId === known.id) clearTimeout(room.hostTimer);
      logger.info('player.rejoined', { room: code, playerId: known.id });
      changed(room);
      return { room, player: known, rejoined: true };
    }
    if (!name) fail('NAME_REQUIRED', 'Choisis un pseudo.');
    if (nameTaken(room, name)) fail('NAME_TAKEN', 'Ce pseudo est déjà pris dans cette partie.');
    const player = addPlayer(room, name, socketId);
    metrics.inc('players_joined');
    logger.info('player.joined', { room: code, playerId: player.id, spectator: player.spectator });
    changed(room);
    return { room, player, rejoined: false };
  }

  function leave(code, id) {
    const room = rooms.get(code);
    const p = room?.players.get(id);
    if (!p) return;
    const playing = room.phase === 'game' && room.game.status === 'playing' && room.game.players.includes(id);
    if (playing) Object.assign(p, { left: true, connected: false, socketId: null });
    else removePlayer(room, id);
    if (room.hostId === id) transferHost(room);
    logger.info('player.left', { room: code, playerId: id });
    if (![...room.players.values()].some((x) => !x.left)) return deleteRoom(room);
    changed(room);
  }

  function disconnect(code, id, socketId) {
    const room = rooms.get(code);
    const p = room?.players.get(id);
    if (!p || p.socketId !== socketId) return;
    p.connected = false;
    p.socketId = null;
    if (room.hostId === id) {
      clearTimeout(room.hostTimer);
      room.hostTimer = setTimeout(() => {
        const host = room.players.get(room.hostId);
        if (rooms.get(room.code) === room && (!host || !host.connected)) { transferHost(room); changed(room); }
      }, hostGraceMs);
      room.hostTimer.unref?.();
    }
    changed(room);
  }

  function setSettings(code, id, settings) {
    const room = mustRoom(code);
    requireHost(room, id);
    requirePhase(room, 'lobby');
    for (const [key, value] of Object.entries(settings)) {
      if (!SETTING_CHOICES[key]?.includes(value)) fail('BAD_SETTINGS', 'Réglage invalide.');
    }
    Object.assign(room.settings, settings);
    changed(room);
  }

  function kick(code, id, targetId) {
    const room = mustRoom(code);
    requireHost(room, id);
    if (room.phase === 'game' && room.game.status === 'playing') fail('BAD_PHASE', 'Attends la fin de la mission.');
    const target = mustPlayer(room, targetId);
    if (targetId === id) fail('INVALID_TARGET', 'Tu ne peux pas te retirer toi-même.');
    removePlayer(room, targetId);
    logger.info('player.kicked', { room: code, playerId: targetId });
    if (target.socketId) onKick(target.socketId);
    changed(room);
  }

  // ---------- mission ----------
  function startGame(code, id) {
    const room = mustRoom(code);
    requireHost(room, id);
    requirePhase(room, 'lobby');
    const players = activePlayers(room);
    if (players.length < MIN_PLAYERS) fail('NOT_ENOUGH_PLAYERS', `Il faut au moins ${MIN_PLAYERS} démineurs.`);
    // Le rôle de capitaine (premier à jouer) tourne d'une mission à l'autre.
    room.captainIndex = (room.captainIndex + 1) % players.length;
    const ordered = [...players.slice(room.captainIndex), ...players.slice(0, room.captainIndex)];
    room.game = engine.createGame({
      players: ordered.map((p) => p.id),
      names: Object.fromEntries(ordered.map((p) => [p.id, p.name])),
      ...room.settings,
      rng,
    });
    room.phase = 'game';
    metrics.inc('games_started');
    logger.info('game.started', { room: code, players: players.length, settings: room.settings });
    changed(room);
  }

  function play(code, id, action) {
    const room = mustRoom(code);
    requirePhase(room, 'game');
    const g = room.game;
    const before = g.status;
    action(g);
    if (before === 'playing' && g.status !== 'playing') {
      room.record.played += 1;
      if (g.status === 'won') room.record.won += 1;
      metrics.inc(g.status === 'won' ? 'games_won' : 'games_lost');
      logger.info('game.finished', { room: code, status: g.status, reason: g.lostReason, mistakes: g.mistakes });
    }
    changed(room);
  }

  const setupInfo = (code, id, index) => play(code, id, (g) => engine.placeSetupInfo(g, id, index));
  const dualCut = (code, id, move) => play(code, id, (g) => engine.dualCut(g, id, move));
  const soloCut = (code, id, value) => play(code, id, (g) => engine.soloCut(g, id, value));
  const revealRed = (code, id) => play(code, id, (g) => engine.revealRed(g, id));

  function resetToLobby(code, id) {
    const room = mustRoom(code);
    requireHost(room, id);
    if (room.phase === 'lobby') return;
    for (const p of [...room.players.values()]) {
      if (p.left) removePlayer(room, p.id);
      else p.spectator = false;
    }
    room.phase = 'lobby';
    room.game = null;
    logger.info('room.reset', { room: code });
    changed(room);
  }

  // ---------- vue par joueur (contrat envoyé au client) ----------
  function viewFor(room, id) {
    const view = {
      code: room.code,
      phase: room.phase,
      hostId: room.hostId,
      you: id,
      players: room.order.map((pid) => {
        const p = room.players.get(pid);
        return { id: pid, name: p.name, connected: p.connected, spectator: p.spectator, left: p.left };
      }),
      settings: room.settings,
      settingChoices: SETTING_CHOICES,
      limits: { min: MIN_PLAYERS, max: MAX_PLAYERS },
      record: room.record,
      game: null,
    };
    const g = room.game;
    if (!g) return view;
    const over = g.status !== 'playing';
    view.game = {
      step: g.step,
      status: g.status,
      lostReason: g.lostReason,
      order: g.players,
      names: g.names,
      turn: g.step === 'play' ? engine.currentPlayer(g) : null,
      mistakes: g.mistakes,
      tolerated: g.tolerated,
      reds: g.reds,
      yellows: g.yellows,
      validated: engine.validated(g),
      setupDone: g.setupDone,
      // Un fil non coupé d'un autre joueur ne montre ni sa couleur ni sa valeur (sauf jeton info).
      hands: g.players.map((pid) => ({
        id: pid,
        wires: g.hands[pid].map((w) => {
          const visible = w.cut || pid === id || over;
          return { cut: w.cut, info: w.info, color: visible ? w.color : null, value: visible ? w.value : null };
        }),
      })),
      options: g.players.includes(id) ? engine.optionsFor(g, id) : null,
      log: g.log.slice(-40),
    };
    return view;
  }

  // ---------- exploitation ----------
  function sweep() {
    const limit = Date.now() - idleMs;
    for (const room of [...rooms.values()]) {
      const someoneHere = [...room.players.values()].some((p) => p.connected);
      if (!someoneHere && room.lastActivity < limit) deleteRoom(room);
    }
  }

  function stats() {
    let connected = 0;
    const phases = {};
    for (const room of rooms.values()) {
      phases[room.phase] = (phases[room.phase] || 0) + 1;
      for (const p of room.players.values()) if (p.connected) connected += 1;
    }
    return { rooms: rooms.size, connectedPlayers: connected, phases };
  }

  function shutdown() {
    for (const room of rooms.values()) clearTimeout(room.hostTimer);
  }

  return {
    createRoom, joinRoom, leave, disconnect, setSettings, kick,
    startGame, setupInfo, dualCut, soloCut, revealRed, resetToLobby,
    viewFor, getRoom: (code) => rooms.get(code), sweep, stats, shutdown,
  };
}

module.exports = { createRoomService, DEFAULT_SETTINGS, SETTING_CHOICES, MIN_PLAYERS, MAX_PLAYERS };
