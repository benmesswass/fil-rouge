(() => {
  'use strict';

  // ---------- état et outils ----------
  const app = document.getElementById('app');
  const toastEl = document.getElementById('toast');
  const connEl = document.getElementById('conn');
  const socket = io(); // HTTP d'abord puis WebSocket : marche aussi derrière les réseaux qui bloquent les WebSockets

  let S = null; // dernière vue reçue du serveur (null = pas dans une partie)
  const ui = { sel: null, value: null, setupIdx: null, leaveArmed: false, logOpen: false };

  const PATH_CODE = ((location.pathname.match(/^\/r\/([a-z]{4})\/?$/i) || [])[1] || '').toUpperCase() || null;
  const LS = {
    get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
    set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* navigation privée */ } },
    del: (k) => { try { localStorage.removeItem(k); } catch { /* idem */ } },
  };
  const session = {
    get: () => { try { return JSON.parse(LS.get('filrouge.session')); } catch { return null; } },
    set: (s) => LS.set('filrouge.session', JSON.stringify(s)),
    clear: () => LS.del('filrouge.session'),
  };

  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  // ---------- boucle virale : analytics, WhatsApp, QR code, autres jeux ----------
  const GAME_SLUG = 'fil-rouge';
  const SITE_URL = 'https://filrouge-kn6h.onrender.com';
  const OTHER_GAMES = [{"slug": "minuit-au-village", "name": "Minuit au Village", "url": "https://minuitauvillage.onrender.com"}, {"slug": "agents-doubles", "name": "Agents Doubles", "url": "https://agentsdoubles.onrender.com"}, {"slug": "coup-de-crayon", "name": "Coup de Crayon", "url": "https://coupdecrayon.onrender.com"}];
  const track = (name, params = {}) => {
    try { window.trackEvent?.(name, { game: GAME_SLUG, ...params }); } catch { /* analytics optionnel */ }
  };
  const inviteUrl = () => `${location.origin}/r/${S.code}`;
  const waUrl = (text) => `https://wa.me/?text=${encodeURIComponent(text)}`;
  const VIRAL_TEXTS = { inviteWhats: "Inviter sur WhatsApp", qrCaption: "Ou fais scanner ce QR code par tes amis.", shareWhats: "Partager sur WhatsApp", otherGames: "Rejouer à un autre jeu", hub: "Tous les jeux du Salon", waInvite: "Rejoins mon équipe de déminage sur Fil Rouge (code {c}) :", waResult: "On vient de finir une partie de Fil Rouge entre amis ! À toi de jouer :" };
  const viralText = (k) => (VIRAL_TEXTS[k] || k).replace('{c}', S?.code || '');
  // QR code d'invitation généré sur l'appareil (qrcode-generator vendored dans
  // public/qrcode.js, aucune API externe) : à montrer à la tablée.
  let qrCache = { code: null, svg: '' };
  function qrSvg() {
    if (qrCache.code === S.code) return qrCache.svg;
    let svg = '';
    try {
      const qr = window.qrcode(0, 'M');
      qr.addData(inviteUrl());
      qr.make();
      const n = qr.getModuleCount();
      const m = 2; // marge blanche (zone de silence) en modules
      const size = n + m * 2;
      let d = '';
      for (let r = 0; r < n; r++) {
        let c = 0;
        while (c < n) {
          if (qr.isDark(r, c)) {
            let w = 1;
            while (c + w < n && qr.isDark(r, c + w)) w++;
            d += `M${c + m} ${r + m}h${w}v1h-${w}z`;
            c += w;
          } else c++;
        }
      }
      svg = `<svg viewBox="0 0 ${size} ${size}" role="img" aria-label="QR code d'invitation"><rect width="${size}" height="${size}" fill="#fff"/><path d="${d}" fill="#111"/></svg>`;
    } catch { svg = ''; }
    qrCache = { code: S.code, svg };
    return svg;
  }
  function inviteExtras() {
    const qr = qrSvg();
    return `<a class="btn block wa" href="${waUrl(`${viralText('waInvite')} ${inviteUrl()}`)}" target="_blank" rel="noopener" data-wa="lobby">${viralText('inviteWhats')}</a>
      ${qr ? `<div class="qr">${qr}</div><p class="muted small">${viralText('qrCaption')}</p>` : ''}`;
  }
  function resultExtras() {
    const utm = 'utm_source=jeu&utm_medium=resultat&utm_campaign=cross-sell';
    const links = OTHER_GAMES.map((g) => `<a class="btn ghost block" href="${g.url}/?${utm}" data-other-game="${esc(g.slug)}">${esc(g.name)}</a>`).join('');
    return `<div class="cross-sell">
      <a class="btn block wa" href="${waUrl(`${viralText('waResult')} ${SITE_URL}/?${utm}`)}" target="_blank" rel="noopener" data-wa="result">${viralText('shareWhats')}</a>
      <h3>${viralText('otherGames')}</h3>
      ${links}
      <a class="btn ghost block" href="https://salondesjeux.onrender.com/?${utm}" data-other-game="hub">${viralText('hub')}</a>
    </div>`;
  }
  // Transitions de partie -> événements analytics (une fois par transition).
  function trackPhase(prev, st) {
    if (!prev || !st) return;
    const players = st.players.filter((p) => !p.spectator && !p.left).length;
    if (prev.phase === 'lobby' && st.phase !== 'lobby') track('game_started', { players });
    if (prev.game?.status === 'playing' && st.game && st.game.status !== 'playing') track('game_finished', { players });
  }
  document.addEventListener('click', (e) => {
    const wa = e.target.closest?.('[data-wa]');
    if (wa) track('invite_shared', { method: 'whatsapp', from: wa.dataset.wa });
    const other = e.target.closest?.('[data-other-game]');
    if (other) track('other_game_click', { target: other.dataset.otherGame });
  });
  if (PATH_CODE && session.get()?.code !== PATH_CODE) track('invite_landed');

  const frText = (s) => esc(String(s).replace(/ ([:;!?])/g, '\u00a0$1'));
  const isHost = () => S.hostId === S.you;
  const nameOf = (id) => S.game?.names?.[id] || S.players.find((p) => p.id === id)?.name || '?';
  const valLabel = (v) => (v === 'yellow' ? 'Jaune' : String(v));
  const between = (sort) => `entre ${Math.floor(sort)} et ${Math.floor(sort) + 1}`;

  function toast(msg) {
    toastEl.textContent = msg;
    toastEl.classList.add('show');
    clearTimeout(toast.t);
    toast.t = setTimeout(() => toastEl.classList.remove('show'), 3200);
  }

  // Appel au serveur : { ok, ... } ou { ok:false, error:{code,message} } (affiché en toast).
  function send(event, data = {}, { silent = false } = {}) {
    return new Promise((resolve) => {
      socket.timeout(8000).emit(event, data, (err, res) => {
        const r = err ? { ok: false, error: { code: 'TIMEOUT', message: 'Le serveur ne répond pas. Réessaie.' } } : res;
        if (!r.ok && !silent) toast(r.error.message);
        resolve(r);
      });
    });
  }

  // ---------- illustrations ----------
  const POSTER = `<svg class="poster" viewBox="0 0 400 230" role="img" aria-label="Une bombe à minuterie reliée par des fils bleus, jaune et rouge, et une pince coupante">
    <rect width="400" height="230" fill="#1d292e"/>
    <g opacity=".18" stroke="#9fb0b5"><path d="M0 40h400M0 80h400M0 120h400M0 160h400M0 200h400M40 0v230M80 0v230M120 0v230M160 0v230M200 0v230M240 0v230M280 0v230M320 0v230M360 0v230"/></g>
    <rect x="118" y="34" width="164" height="96" rx="14" fill="#0f1619" stroke="#3a4b52" stroke-width="3"/>
    <rect x="138" y="52" width="124" height="44" rx="6" fill="#2a0f0c"/>
    <text x="200" y="86" text-anchor="middle" font-family="Barlow Condensed, Arial Narrow, sans-serif" font-weight="700" font-size="38" fill="#ff5b45" letter-spacing="3">00:47</text>
    <circle cx="146" cy="114" r="5" fill="#ff5b45"/><circle cx="162" cy="114" r="5" fill="#3a4b52"/><circle cx="178" cy="114" r="5" fill="#3a4b52"/>
    <g fill="none" stroke-width="7" stroke-linecap="round">
      <path d="M150 130c-10 40-70 30-90 90" stroke="#4ea4ff"/>
      <path d="M180 130c0 40-30 50-40 90" stroke="#ffd23d"/>
      <path d="M220 130c0 30 40 40 50 90" stroke="#4ea4ff"/>
      <path d="M250 130c20 30 80 30 100 90" stroke="#ff5b45"/>
    </g>
    <g transform="translate(300 150) rotate(-35)">
      <path d="M0 0l-14-60 10-2 12 56z" fill="#e6e9e4"/><path d="M8 0l18-58 9 4-18 56z" fill="#e6e9e4"/>
      <rect x="-12" y="0" width="12" height="46" rx="6" fill="#ff5b45"/><rect x="8" y="0" width="12" height="46" rx="6" fill="#ff5b45"/>
      <circle cx="4" cy="-2" r="5" fill="#9fb0b5"/>
    </g>
  </svg>`;

  const SKULL = '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M12 2a9 9 0 0 0-9 9c0 3 1.5 5 3 6v3h3v-2h2v2h2v-2h2v2h3v-3c1.5-1 3-3 3-6a9 9 0 0 0-9-9zm-3.5 12a2 2 0 1 1 0-4 2 2 0 0 1 0 4zm7 0a2 2 0 1 1 0-4 2 2 0 0 1 0 4z"/></svg>';

  function rulesBlock(open = false) {
    return `<details class="rules" ${open ? 'open' : ''}><summary>Comment on joue ?</summary>
      <p class="small">Jeu coopératif : toute l'équipe gagne ou saute ensemble.</p>
      <ol>
        <li>48 fils bleus (de 1 à 12, quatre de chaque) et quelques fils rouges et jaunes sont distribués. Chacun voit sa rangée, triée dans l'ordre ; celles des autres sont cachées.</li>
        <li>Au début, chacun montre la valeur d'un de ses fils bleus.</li>
        <li>À ton tour, <b>coupe à deux</b> : désigne un fil chez un coéquipier et annonce une valeur que tu as toi-même. Si c'est juste, vos deux fils sont coupés. Si c'est faux, le détonateur avance et la vraie valeur est révélée.</li>
        <li><b>Coupe solo</b> : si tu as tous les fils restants d'une valeur, coupe-les seul.</li>
        <li>S'il ne te reste que des fils rouges, <b>révèle-les</b>.</li>
      </ol>
      <h4>Gagné ou perdu ?</h4>
      <ul>
        <li>Gagné quand tous les fils sont coupés.</li>
        <li>Perdu si quelqu'un désigne un fil rouge, ou si le détonateur dépasse le nombre d'erreurs tolérées.</li>
      </ul>
      <p class="muted small">Interdit de dire ce qu'on a dans sa rangée ou de faire des allusions : on déduit en silence !</p>
    </details>`;
  }

  // ---------- écrans ----------
  function home() {
    const s = session.get();
    const name = LS.get('filrouge.name') || '';
    return `<section class="home">
      ${POSTER}
      <h1>Fil Rouge</h1>
      <p class="lead">Désamorcez la bombe en équipe : coupez les bons fils, évitez le rouge. De 2 à 5 démineurs, chacun sur son téléphone.</p>
      <form class="stack" novalidate>
        <div class="stack tight"><label for="name-in">Ton pseudo</label>
          <input type="text" id="name-in" maxlength="20" autocomplete="nickname" enterkeyhint="go" placeholder="Ex. Wass" value="${esc(name)}"></div>
        ${PATH_CODE
          ? `<button class="btn block" data-act="join" data-code="${PATH_CODE}">Rejoindre la partie ${PATH_CODE}</button>
             <button class="btn ghost block" data-act="create">Créer ma propre partie</button>`
          : `<button class="btn block" data-act="create">Créer une partie</button>
             <p class="or">ou rejoindre avec un code</p>
             <div class="row"><input type="text" id="code-in" class="grow" maxlength="4" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="ABCD" aria-label="Code de la partie">
             <button class="btn ghost" data-act="join">Rejoindre</button></div>`}
      </form>
      ${s?.code && s.code !== PATH_CODE ? `<button class="resume" data-act="resume">Reprendre la partie <b>${esc(s.code)}</b></button>` : ''}
      ${rulesBlock()}
      <p class="foot"><a href="https://filrouge-kn6h.onrender.com/regles/">Règles complètes</a> · <a href="https://filrouge-kn6h.onrender.com/faq/">Questions</a><br>Projet personnel, gratuit et non commercial, sans lien avec un éditeur de jeux. <a href="#" data-cookies>Cookies</a></p>
    </section>`;
  }

  function lobby() {
    const host = isHost();
    const active = S.players.filter((p) => !p.spectator && !p.left);
    const n = active.length;
    const ok = n >= S.limits.min && n <= S.limits.max;
    const rec = S.record;
    return `<section>
      <div class="invite">
        <p class="muted">Code de la partie</p>
        <div class="big-code">${esc(S.code)}</div>
        <button class="btn block" data-act="share">Inviter des démineurs</button>
        ${inviteExtras()}
      </div>
      ${rec.played ? `<p class="record">Bombes désamorcées ce soir : <b>${rec.won} / ${rec.played}</b></p>` : ''}
      <div class="section">
        <div class="spread"><h3>Démineurs</h3><span class="muted">${n} / ${S.limits.max}</span></div>
        <ul class="plist">${S.players.filter((p) => !p.left).map((p) => playerRow(p, host)).join('')}</ul>
        ${n < S.limits.min ? `<p class="muted small">Il faut au moins ${S.limits.min} démineurs.</p>` : ''}
      </div>
      <div class="section">
        <h3>La bombe</h3>
        ${setting('reds', 'Fils rouges (piège mortel)', (v) => String(v), host)}
        ${setting('yellows', 'Fils jaunes (à couper par paires)', (v) => String(v), host)}
        ${setting('tolerated', 'Erreurs tolérées avant explosion', (v) => String(v), host)}
        <p class="muted small">Première partie : 1 rouge, 0 jaune, 4 erreurs. Pour corser : plus de rouges, moins d'erreurs.</p>
      </div>
      <div class="section">
        ${host ? `<button class="btn block" data-act="start" ${ok ? '' : 'disabled'}>Lancer la mission</button>` : '<p class="waiting">L\'hôte prépare la bombe…</p>'}
      </div>
      ${rulesBlock()}
    </section>`;
  }

  function playerRow(p, host) {
    const tags = [
      p.id === S.hostId ? '<span class="tag">hôte</span>' : '',
      p.id === S.you ? '<span class="tag you">toi</span>' : '',
      p.spectator ? '<span class="tag">prochaine mission</span>' : '',
      p.connected ? '' : '<span class="tag">hors ligne</span>',
    ].join('');
    const canKick = host && p.id !== S.you && (S.phase === 'lobby' || S.game?.status !== 'playing');
    return `<li class="${p.connected ? '' : 'off'}"><span class="dot"></span><span class="pname">${esc(p.name)}</span>${tags}
      ${canKick ? `<button class="kick" data-act="kick" data-id="${esc(p.id)}" aria-label="Retirer ${esc(p.name)}">Retirer</button>` : ''}</li>`;
  }

  function setting(key, label, f, host) {
    const val = S.settings[key];
    if (!host) return `<div class="spread"><span>${label}</span><b>${f(val)}</b></div>`;
    const opts = S.settingChoices[key].map((v) => `<button data-act="setting" data-key="${key}" data-v="${v}" class="${v === val ? 'on' : ''}" aria-pressed="${v === val}">${f(v)}</button>`).join('');
    return `<div class="setting"><span>${label}</span><div class="seg">${opts}</div></div>`;
  }

  // Un fil : tuile colorée si on la connaît, cachée sinon ; jeton info au-dessus.
  function tile(w, owner, index, { big = false, pickable = false, selected = false } = {}) {
    const cls = ['tile', big ? 'big' : '', w.color ? `c-${w.color}` : 'c-hidden', w.cut ? 'is-cut' : '', selected ? 'sel' : '', pickable ? 'pick' : ''].join(' ');
    const face = w.color === 'blue' ? w.value : w.color === 'red' ? 'R' : w.color === 'yellow' ? 'J' : '';
    const info = w.info !== null && w.info !== undefined && !w.cut ? `<span class="info ${w.info === 'yellow' ? 'i-yellow' : ''}">${w.info === 'yellow' ? 'J' : w.info}</span>` : '';
    const aria = w.color ? `${w.cut ? 'coupé, ' : ''}${w.color === 'blue' ? `bleu ${w.value}` : w.color === 'red' ? 'rouge' : 'jaune'}` : `fil caché${w.info ? `, jeton ${valLabel(w.info)}` : ''}`;
    const tag = pickable ? 'button' : 'span';
    return `<${tag} class="${cls}" ${pickable ? `data-act="pickTile" data-owner="${esc(owner)}" data-i="${index}"` : ''} aria-label="${esc(aria)}">${info}<span class="face">${face}</span></${tag}>`;
  }

  function board(g) {
    const cells = Array.from({ length: g.tolerated + 1 }, (_, i) => {
      const last = i === g.tolerated;
      const hit = i < g.mistakes || (last && g.lostReason === 'detonator');
      return `<span class="cell ${hit ? 'hit' : ''} ${last ? 'skull' : ''}">${last ? SKULL : ''}</span>`;
    }).join('');
    const markers = [
      ...g.reds.map((s) => `<span class="marker m-red">Rouge ${between(s)}</span>`),
      ...g.yellows.map((s) => `<span class="marker m-yellow">Jaune ${between(s)}</span>`),
    ].join('');
    const valid = Array.from({ length: 12 }, (_, i) => `<span class="vcell ${g.validated.includes(i + 1) ? 'done' : ''}">${i + 1}</span>`).join('');
    return `<div class="board">
      <div class="spread"><span class="label">Détonateur</span><span class="muted small">${g.mistakes} erreur${g.mistakes > 1 ? 's' : ''} sur ${g.tolerated} tolérée${g.tolerated > 1 ? 's' : ''}</span></div>
      <div class="dial" role="img" aria-label="${g.mistakes} erreurs sur ${g.tolerated}">${cells}</div>
      ${markers ? `<div class="markers">${markers}</div>` : ''}
      <div class="valid" aria-label="Valeurs entièrement coupées">${valid}</div>
    </div>`;
  }

  function rack(g, h, { mine = false } = {}) {
    const isTurn = g.turn === h.id;
    const left = h.wires.filter((w) => !w.cut).length;
    const myTurn = g.step === 'play' && g.turn === S.you && g.status === 'playing';
    const setupMine = g.step === 'setup' && mine && !g.setupDone[S.you];
    const tiles = h.wires.map((w, i) => {
      const pickable = !w.cut && ((myTurn && !mine) || (setupMine && w.color === 'blue'));
      const selected = (ui.sel && ui.sel.owner === h.id && ui.sel.index === i) || (mine && ui.setupIdx === i);
      return tile(w, h.id, i, { big: mine, pickable, selected });
    }).join('');
    const status = g.step === 'setup' ? (g.setupDone[h.id] ? '<span class="tag">prêt</span>' : '<span class="tag">choisit…</span>') : '';
    return `<div class="rack ${mine ? 'mine' : ''} ${isTurn ? 'turn' : ''}">
      <div class="spread"><b class="rname">${esc(nameOf(h.id))}${mine ? ' <span class="tag you">toi</span>' : ''}${isTurn ? ' <span class="tag go">joue</span>' : ''}</b>${status}<span class="muted small">${left} fil${left > 1 ? 's' : ''}</span></div>
      <div class="tiles">${tiles}</div>
    </div>`;
  }

  function actions(g) {
    if (g.status !== 'playing') return '';
    const o = g.options;
    if (!o) return '<p class="waiting">Tu observes cette mission. Tu joueras à la suivante.</p>';
    if (g.step === 'setup') {
      if (g.setupDone[S.you]) return '<p class="waiting">En attente des autres démineurs…</p>';
      const mine = g.hands.find((h) => h.id === S.you).wires;
      const noBlue = !mine.some((w) => w.color === 'blue');
      if (noBlue) return '<div class="panel"><p>Tu n\'as aucun fil bleu à montrer.</p><button class="btn block" data-act="setupSkip">Continuer</button></div>';
      const w = ui.setupIdx !== null ? mine[ui.setupIdx] : null;
      return `<div class="panel"><p class="kicker">Mise en place</p><p>Touche un de tes fils bleus pour montrer sa valeur à l'équipe.</p>
        <button class="btn block" data-act="setupConfirm" ${w ? '' : 'disabled'}>${w ? `Montrer mon ${w.value}` : 'Choisis un fil'}</button></div>`;
    }
    if (g.turn !== S.you) return `<p class="waiting">${esc(nameOf(g.turn))} réfléchit… Pas d'indice à voix haute !</p>`;
    const values = o.announce.slice().sort((a, b) => (a === 'yellow' ? 99 : a) - (b === 'yellow' ? 99 : b));
    const picker = ui.sel
      ? `<p>Fil n°${ui.sel.index + 1} de <b>${esc(nameOf(ui.sel.owner))}</b> : quelle valeur annonces-tu ?</p>
         <div class="values">${values.map((v) => `<button class="val ${v === 'yellow' ? 'v-yellow' : ''} ${ui.value === v ? 'on' : ''}" data-act="pickValue" data-v="${v}">${valLabel(v)}</button>`).join('')}</div>
         <button class="btn block danger" data-act="cut" ${ui.value !== null ? '' : 'disabled'}>${ui.value !== null ? `Couper en annonçant ${valLabel(ui.value)}` : 'Choisis une valeur'}</button>`
      : '<p>Touche un fil chez un coéquipier pour tenter une <b>coupe à deux</b>.</p>';
    const solo = o.solo.map((v) => `<button class="btn ghost" data-act="solo" data-v="${v}">Coupe solo : ${valLabel(v)}</button>`).join('');
    const reveal = o.canReveal ? '<button class="btn block danger" data-act="revealRed">Révéler mes fils rouges</button>' : '';
    return `<div class="panel"><p class="kicker you">À toi de jouer</p>${reveal}${picker}${solo ? `<div class="row">${solo}</div>` : ''}</div>`;
  }

  function logBlock(g) {
    const items = g.log.slice().reverse();
    if (!items.length) return '';
    const shown = ui.logOpen ? items : items.slice(0, 4);
    return `<div class="section"><h3>Journal</h3><ol class="log">${shown.map((t) => `<li>${frText(t)}</li>`).join('')}</ol>
      ${items.length > 4 ? `<button class="btn ghost small" data-act="toggleLog">${ui.logOpen ? 'Réduire' : `Tout afficher (${items.length})`}</button>` : ''}</div>`;
  }

  function game() {
    const g = S.game;
    const meIdx = g.order.indexOf(S.you);
    const others = meIdx < 0 ? g.order : [...g.order.slice(meIdx + 1), ...g.order.slice(0, meIdx)];
    const mineHand = g.hands.find((h) => h.id === S.you);
    const over = g.status !== 'playing';
    const banner = over
      ? `<div class="result ${g.status}"><h2>${g.status === 'won' ? 'Bombe désamorcée !' : 'BOUM !'}</h2>
          <p>${g.status === 'won' ? `Bravo l'équipe, avec ${g.mistakes} erreur${g.mistakes > 1 ? 's' : ''}.` : g.lostReason === 'red' ? 'Quelqu\'un a désigné un fil rouge.' : 'Trop d\'erreurs : le détonateur est arrivé au bout.'}</p>
          <p class="small">Bombes désamorcées ce soir : <b>${S.record.won} / ${S.record.played}</b></p></div>
         ${isHost() ? '<button class="btn block" data-act="reset">Nouvelle mission</button>' : '<p class="waiting">L\'hôte peut lancer une nouvelle mission.</p>'}
      ${resultExtras()}`
      : '';
    return `<section class="stack">
      ${banner}
      ${board(g)}
      ${others.map((id) => rack(g, g.hands.find((h) => h.id === id))).join('')}
      ${mineHand ? rack(g, mineHand, { mine: true }) : ''}
      ${actions(g)}
      ${logBlock(g)}
    </section>`;
  }

  function render() {
    const keep = {};
    app.querySelectorAll('input[id]').forEach((el) => { keep[el.id] = el.value; });
    const focused = document.activeElement?.id;
    app.innerHTML = S
      ? `<header class="bar"><span class="brand"><i aria-hidden="true"></i>Fil Rouge</span><span class="code-chip">${esc(S.code)}</span>
          <button class="btn ghost small" data-act="leave">${ui.leaveArmed ? 'Sûr ?' : 'Quitter'}</button></header>${S.phase === 'lobby' ? lobby() : game()}`
      : home();
    for (const [id, value] of Object.entries(keep)) { const el = document.getElementById(id); if (el) el.value = value; }
    if (focused) document.getElementById(focused)?.focus({ preventScroll: true });
  }

  // ---------- actions ----------
  function readName() {
    const el = document.getElementById('name-in');
    const v = el?.value.trim();
    if (!v) { toast('Choisis un pseudo.'); el?.focus(); }
    return v;
  }

  function enterRoom(res, name) {
    session.set({ code: res.code, token: res.token, name });
    LS.set('filrouge.name', name);
    if (location.pathname !== `/r/${res.code}`) history.replaceState(null, '', `/r/${res.code}`);
  }

  async function doCreate() {
    const name = readName();
    if (!name) return;
    const r = await send('room:create', { name });
    if (r.ok) { enterRoom(r, name); track('room_created'); }
  }

  async function doJoin(codeArg) {
    const name = readName();
    if (!name) return;
    const code = (codeArg || document.getElementById('code-in')?.value || '').trim().toUpperCase();
    if (!/^[A-Z]{4}$/.test(code)) return toast('Entre le code à 4 lettres.');
    const s = session.get();
    const r = await send('room:join', { code, name, token: s?.code === code ? s.token : undefined });
    if (r.ok) { enterRoom(r, name); track('player_joined', { via: codeArg ? 'invite' : 'code' }); }
  }

  async function rejoin(s, quiet) {
    const r = await send('room:join', { code: s.code, name: s.name, token: s.token }, { silent: true });
    if (r.ok) return session.set({ ...s, token: r.token });
    if (r.error.code === 'ROOM_NOT_FOUND') {
      session.clear();
      S = null;
      history.replaceState(null, '', '/');
      if (!quiet) toast("Cette partie n'existe plus.");
      render();
    }
    return undefined;
  }

  function backHome() {
    session.clear();
    S = null;
    ui.leaveArmed = false;
    history.replaceState(null, '', '/');
    render();
  }

  async function share() {
    const url = inviteUrl();
    try {
      if (navigator.share) {
        await navigator.share({ title: 'Fil Rouge', text: `Rejoins mon équipe de déminage (code ${S.code})`, url });
        track('invite_shared', { method: 'share' });
        return;
      }
    } catch (e) {
      if (e.name === 'AbortError') return;
    }
    try {
      await navigator.clipboard.writeText(url);
      track('invite_shared', { method: 'copy' });
      toast('Lien copié !');
    } catch {
      toast(url);
    }
  }

  const parseValue = (v) => (v === 'yellow' ? 'yellow' : Number(v));

  const handlers = {
    create: () => doCreate(),
    join: (b) => doJoin(b.dataset.code),
    resume: () => rejoin(session.get(), false),
    share: () => share(),
    leave: async () => {
      if (!ui.leaveArmed) {
        ui.leaveArmed = true;
        render();
        setTimeout(() => { if (ui.leaveArmed) { ui.leaveArmed = false; if (S) render(); } }, 3000);
        return;
      }
      await send('room:leave');
      backHome();
    },
    kick: (b) => send('lobby:kick', { playerId: b.dataset.id }),
    setting: (b) => send('lobby:setSettings', { settings: { [b.dataset.key]: Number(b.dataset.v) } }),
    start: () => send('game:start'),
    pickTile: (b) => {
      const owner = b.dataset.owner;
      const index = Number(b.dataset.i);
      if (S.game.step === 'setup') {
        ui.setupIdx = ui.setupIdx === index ? null : index;
      } else {
        const same = ui.sel && ui.sel.owner === owner && ui.sel.index === index;
        ui.sel = same ? null : { owner, index };
      }
      render();
      // Sur téléphone, les boutons sont sous la rangée : on les amène à l'écran.
      if (ui.sel || ui.setupIdx !== null) document.querySelector('.panel')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    },
    pickValue: (b) => { const v = parseValue(b.dataset.v); ui.value = ui.value === v ? null : v; render(); },
    cut: async () => {
      if (!ui.sel || ui.value === null) return;
      const r = await send('game:dualCut', { move: { target: ui.sel.owner, index: ui.sel.index, value: ui.value } });
      if (r.ok) { ui.sel = null; ui.value = null; render(); }
    },
    solo: (b) => send('game:soloCut', { value: parseValue(b.dataset.v) }),
    revealRed: () => send('game:revealRed'),
    setupConfirm: async () => {
      const r = await send('game:setupInfo', { index: ui.setupIdx });
      if (r.ok) { ui.setupIdx = null; render(); }
    },
    setupSkip: () => send('game:setupInfo', { index: null }),
    toggleLog: () => { ui.logOpen = !ui.logOpen; render(); },
    reset: () => send('game:reset'),
  };

  app.addEventListener('click', (e) => {
    const b = e.target.closest('[data-act]');
    if (!b || b.disabled) return;
    e.preventDefault();
    handlers[b.dataset.act]?.(b);
  });
  app.addEventListener('submit', (e) => {
    e.preventDefault();
    if (PATH_CODE) doJoin(PATH_CODE);
    else if (document.getElementById('code-in')?.value.trim()) doJoin();
    else doCreate();
  });

  // Écran allumé pendant la mission (si le navigateur le permet).
  let wakeLock = null;
  async function keepAwake() {
    if (wakeLock || !S || S.phase === 'lobby' || !('wakeLock' in navigator) || document.visibilityState !== 'visible') return;
    try {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    } catch { /* refusé : sans gravité */ }
  }
  document.addEventListener('click', keepAwake);
  document.addEventListener('visibilitychange', keepAwake);

  // ---------- temps réel ----------
  let connTimer = null;
  socket.on('connect', () => {
    clearTimeout(connTimer);
    connEl.hidden = true;
    const s = session.get();
    if (s && (S || s.code === PATH_CODE)) rejoin(s, !S);
  });
  socket.on('disconnect', () => {
    clearTimeout(connTimer);
    connTimer = setTimeout(() => { if (S) connEl.hidden = false; }, 1500);
  });

  socket.on('state', (st) => {
    const prev = S;
    S = st;
    trackPhase(prev, st);
    const turnChanged = prev?.game?.turn !== st.game?.turn || prev?.game?.step !== st.game?.step;
    if (!prev || prev.phase !== st.phase || turnChanged) {
      ui.sel = null;
      ui.value = null;
      ui.setupIdx = null;
    }
    if (!prev || prev.phase !== st.phase) { ui.leaveArmed = false; ui.logOpen = false; window.scrollTo(0, 0); }
    if (turnChanged && st.game?.turn === st.you && st.game.status === 'playing') {
      navigator.vibrate?.([120, 80, 120]);
      toast('À toi de jouer !');
    }
    if (prev?.game?.status === 'playing' && st.game?.status && st.game.status !== 'playing') navigator.vibrate?.(st.game.status === 'won' ? [80, 60, 80] : [400]);
    render();
  });

  socket.on('kicked', () => {
    toast("L'hôte t'a retiré de la partie.");
    backHome();
  });

  render();
})();
