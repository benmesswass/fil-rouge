# Fil Rouge

Jeu coopératif de déminage en ligne, de 2 à 5 joueurs : chacun sur son téléphone, on rejoint avec un lien ou un code à 4 lettres, sans compte.

48 fils bleus (1 à 12, quatre de chaque) plus quelques fils rouges et jaunes sont distribués. Chacun voit sa rangée triée, celles des autres sont cachées. À tour de rôle :

- **Coupe à deux** : désigne un fil chez un coéquipier et annonce une valeur que tu possèdes. Juste : les deux fils sont coupés. Faux : le détonateur avance et la vraie valeur est révélée. Fil rouge : explosion.
- **Coupe solo** : si tu as tous les fils restants d'une valeur, coupe-les seul.
- **Révéler ses rouges** : s'il ne te reste que des fils rouges.

Gagné quand tout est coupé ; perdu sur un fil rouge ou quand le détonateur dépasse les erreurs tolérées. L'hôte règle le nombre de fils rouges, de fils jaunes et d'erreurs tolérées.

## Lancer en local

```bash
npm install
npm start      # http://localhost:3000
npm test       # règles + mission complète à 3 clients
```

## Mettre en ligne (Render, gratuit)

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/benmesswass/fil-rouge)

Offre gratuite : le serveur s'endort après 15 min sans visite (premier chargement ~50 s) et une mission en cours est perdue s'il redémarre.

## Architecture

Monolithe modulaire, état en mémoire, même socle que Minuit au Village.

```
src/game/engine.js        règles pures : distribution, coupes, détonateur, victoire
src/rooms/roomService.js  salles, hôte, réglages, capitaine tournant, vue personnelle par joueur
src/transport/            API Socket.io : validation des entrées, erreurs typées
src/observability.js      logs JSON structurés + compteurs (/healthz)
public/                   client mobile en JS natif, sans build
test/                     node:test
```

Le serveur fait autorité : un fil non coupé d'un autre joueur n'est jamais envoyé (ni couleur ni valeur), vérifié par le test d'intégration.

### Contrat d'API (Socket.io)

Chaque événement répond `{ ok: true, ... }` ou `{ ok: false, error: { code, message } }` ; l'état complet arrive par l'événement `state`.

| Événement | Données |
|---|---|
| `room:create` / `room:join` / `room:leave` | `{ name }` / `{ code, name, token? }` / – |
| `lobby:setSettings` (hôte) | `{ settings: { reds, yellows, tolerated } }` |
| `lobby:kick` (hôte) | `{ playerId }` |
| `game:start` / `game:reset` (hôte) | – |
| `game:setupInfo` | `{ index }` (ou `null` sans fil bleu) |
| `game:dualCut` | `{ move: { target, index, value } }` (`value` : 1–12 ou `"yellow"`) |
| `game:soloCut` | `{ value }` |
| `game:revealRed` | – |

Codes d'erreur : `ROOM_NOT_FOUND`, `NAME_REQUIRED`, `NAME_TAKEN`, `ROOM_FULL`, `NOT_HOST`, `NOT_IN_ROOM`, `NOT_PLAYING`, `NOT_ENOUGH_PLAYERS`, `BAD_PHASE`, `BAD_SETTINGS`, `NOT_YOUR_TURN`, `INVALID_MOVE`, `INVALID_INPUT`, `INTERNAL`.
