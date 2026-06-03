const socket = io();

// Determine mode from URL
const urlParams = new URLSearchParams(window.location.search);
const isHost = urlParams.get('mode') === 'host';
const joinCode = isHost ? null : window.location.pathname.split('/').pop().toUpperCase();

let username = sessionStorage.getItem('coup_username');
let roomCode = null;
let gameState = null;
let pendingTargetedAction = null;
let pendingDiscard = false;
let waitingForDiscard = false;
let pendingBlock = false;
let pendingBlockResponse = false;
let pendingChallengeWait = false;    // actor/accused waiting for others to challenge/pass
let pendingChallengeResponse = false; // non-accused seeing Challenge/Pass buttons
let pendingReveal = false;            // accused choosing card to reveal
let pendingChallengeDiscard = false;  // challenge loser choosing card to lose

const screens = {
  username: document.getElementById('screen-username'),
  lobby:    document.getElementById('screen-lobby'),
  game:     document.getElementById('screen-game'),
};

const els = {
  usernameCta:  document.getElementById('username-tagline'),
  usernameBtn:  document.getElementById('username-btn'),
  usernameInput: document.getElementById('username-input'),
  usernameForm: document.getElementById('username-form'),
  usernameError: document.getElementById('username-error'),
  codeDisplay:  document.getElementById('room-code-display'),
  shareLink:    document.getElementById('share-link'),
  btnCopy:      document.getElementById('btn-copy'),
  playerList:   document.getElementById('player-list'),
  statusMsg:    document.getElementById('lobby-status'),
  lobbyError:   document.getElementById('lobby-error'),
  btnStart:     document.getElementById('btn-start'),
};

function show(name) {
  Object.values(screens).forEach(s => s.classList.remove('active'));
  screens[name].classList.add('active');
}

// Set username screen copy based on mode
if (isHost) {
  els.usernameCta.textContent = 'Bluff. Betray. Survive.';
  els.usernameBtn.textContent = 'Host Game';
} else {
  els.usernameCta.textContent = "You've been invited!";
  els.usernameBtn.textContent = 'Join Game';
}

// ── Entry point ──
if (username) {
  proceed();
} else {
  show('username');
}

els.usernameForm.addEventListener('submit', e => {
  e.preventDefault();
  const val = els.usernameInput.value.trim();
  if (!val) return;
  username = val;
  sessionStorage.setItem('coup_username', username);
  els.usernameError.classList.add('hidden');
  proceed();
});

// ── Core actions ──
function proceed() {
  if (isHost) {
    socket.emit('createRoom', { username }, ({ success, code, error }) => {
      if (!success) return showLobbyError(error);
      roomCode = code;
      show('lobby');
      setupLobbyHeader(code);
    });
  } else {
    socket.emit('joinRoom', { username, code: joinCode }, ({ success, error }) => {
      if (!success) {
        show('username');
        els.usernameError.textContent = error;
        els.usernameError.classList.remove('hidden');
        return;
      }
      roomCode = joinCode;
      show('lobby');
      setupLobbyHeader(joinCode);
    });
  }
}

function setupLobbyHeader(code) {
  els.codeDisplay.textContent = code;
  const url = `${window.location.origin}/join/${code}`;
  els.shareLink.value = url;
}

// ── Copy link ──
els.btnCopy.addEventListener('click', () => {
  if (!els.shareLink.value) return;
  navigator.clipboard.writeText(els.shareLink.value).then(() => {
    els.btnCopy.textContent = 'Copied!';
    setTimeout(() => (els.btnCopy.textContent = 'Copy'), 2000);
  });
});

// ── Socket events ──
socket.on('roomUpdate', (room) => {
  renderPlayers(room.players);
  const count = room.players.length;
  els.statusMsg.textContent =
    count < 2
      ? 'Waiting for at least one more player…'
      : `${count} player${count > 1 ? 's' : ''} in lobby`;

  const isMe = p => p.username.toLowerCase() === username.toLowerCase();
  const amHost = room.players.some(p => isMe(p) && p.isHost);
  els.btnStart.classList.toggle('hidden', !amHost);
  if (amHost) {
    els.btnStart.disabled = count < 2;
    els.btnStart.title = count < 2 ? 'Need at least 2 players' : '';
  }
});

function renderPlayers(players) {
  els.playerList.innerHTML = '';
  players.forEach(p => {
    const li = document.createElement('li');
    li.innerHTML = `<span>${esc(p.username)}</span>${p.isHost ? '<span class="crown" title="Host">♛</span>' : ''}`;
    if (p.username.toLowerCase() === username.toLowerCase()) {
      li.style.borderColor = 'var(--gold)';
    }
    els.playerList.appendChild(li);
  });
}

els.btnStart.addEventListener('click', () => {
  socket.emit('startGame', { code: roomCode }, ({ success, error }) => {
    if (!success) showLobbyError(error);
  });
});

socket.on('gameStarted', (state) => {
  show('game');
  renderGame(state);
});

socket.on('gameUpdate', (state) => {
  renderGame(state);
});

document.getElementById('action-area').addEventListener('click', e => {
  const btn = e.target.closest('.btn-action');
  if (!btn || !roomCode) return;

  if (btn.dataset.blockResponse !== undefined) {
    const response = btn.dataset.blockResponse;
    // Clear buttons immediately; blockPhaseEnd will fully reset state for all players
    document.querySelector('#action-area .action-buttons').innerHTML = '';
    document.querySelector('#action-area .section-label').textContent =
      response === 'block' ? 'Blocking…' : 'Waiting for others…';
    socket.emit(response === 'block' ? 'blockAction' : 'allowAction', { code: roomCode }, ({ success, error }) => {
      if (!success) {
        console.error('Block response failed:', error);
        pendingBlockResponse = false;
        restoreMainActions();
      }
    });
    return;
  }

  if (btn.dataset.challengeResponse !== undefined) {
    const response = btn.dataset.challengeResponse;
    document.querySelector('#action-area .action-buttons').innerHTML = '';
    document.querySelector('#action-area .section-label').textContent =
      response === 'challenge' ? 'Challenge issued…' : 'Waiting for others…';
    socket.emit(response === 'challenge' ? 'issueChallenge' : 'passChallenge', { code: roomCode }, ({ success, error }) => {
      if (!success) {
        console.error('Challenge response failed:', error);
        pendingChallengeResponse = false;
        restoreMainActions();
      }
    });
    return;
  }

  if (btn.dataset.reveal !== undefined) {
    const cardIdx = parseInt(btn.dataset.reveal, 10);
    pendingReveal = false;
    document.querySelector('#action-area .action-buttons').innerHTML = '';
    document.querySelector('#action-area .section-label').textContent = 'Revealing card…';
    socket.emit('revealCard', { code: roomCode, cardIdx }, ({ success, error }) => {
      if (!success) console.error('Reveal failed:', error);
    });
    return;
  }

  if (btn.dataset.challengeDiscard !== undefined) {
    const cardIdx = parseInt(btn.dataset.challengeDiscard, 10);
    pendingChallengeDiscard = false;
    document.querySelector('#action-area .action-buttons').innerHTML = '';
    document.querySelector('#action-area .section-label').textContent = 'Losing card…';
    socket.emit('discardAfterChallenge', { code: roomCode, cardIdx }, ({ success, error }) => {
      if (!success) console.error('Challenge discard failed:', error);
    });
    return;
  }

  if (btn.dataset.discard !== undefined) {
    const cardIdx = parseInt(btn.dataset.discard, 10);
    pendingDiscard = false;
    restoreMainActions();
    socket.emit('discardCard', { code: roomCode, cardIdx }, ({ success, error }) => {
      if (!success) console.error('Discard failed:', error);
    });
    return;
  }

  if (btn.dataset.target !== undefined) {
    if (pendingTargetedAction) submitTargetedAction(btn.dataset.target);
    return;
  }

  if (btn.id === 'cancel-target') {
    restoreMainActions();
    return;
  }

  const action = btn.dataset.action;
  if (!action) return;

  if (action === 'steal' || action === 'assassinate' || action === 'coup') {
    showTargetPicker(action);
    return;
  }

  if (action === 'foreignAid') {
    pendingBlock = true;
    document.querySelector('#action-area .section-label').textContent = 'Waiting for players to respond…';
    document.querySelector('#action-area .action-buttons').innerHTML = '';
    socket.emit('takeAction', { code: roomCode, action }, ({ success, error }) => {
      if (!success) { pendingBlock = false; restoreMainActions(); console.error('Action failed:', error); }
    });
    return;
  }

  if (action === 'tax' || action === 'exchange') {
    pendingChallengeWait = true;
    document.querySelector('#action-area .section-label').textContent = 'Waiting for challenge response…';
    document.querySelector('#action-area .action-buttons').innerHTML = '';
    socket.emit('takeAction', { code: roomCode, action }, ({ success, error }) => {
      if (!success) { pendingChallengeWait = false; restoreMainActions(); console.error('Action failed:', error); }
    });
    return;
  }

  btn.disabled = true;
  socket.emit('takeAction', { code: roomCode, action }, ({ success, error }) => {
    btn.disabled = false;
    if (!success) console.error('Action failed:', error);
  });
});

function renderGame(state) {
  gameState = state;
  const me = state.players.find(p => p.isYou);
  const others = state.players.filter(p => !p.isYou);

  // Turn banner
  const banner = document.getElementById('turn-banner');
  if (state.isYourTurn) {
    banner.textContent = 'Your turn — choose an action below';
    banner.classList.add('your-turn');
  } else {
    banner.textContent = `Waiting for ${esc(state.currentPlayer)}…`;
    banner.classList.remove('your-turn');
  }

  // Your info
  document.getElementById('your-name').textContent = me.username;
  document.getElementById('your-coins').textContent = me.coins;

  // Your cards
  const yourCardsEl = document.getElementById('your-cards');
  yourCardsEl.innerHTML = '';
  me.cards.forEach(card => {
    const div = document.createElement('div');
    div.className = `game-card game-card-${card.toLowerCase()}`;
    div.textContent = card;
    yourCardsEl.appendChild(div);
  });

  // While another player is choosing which card to lose, show a waiting notice
  if (state.discardingPlayer && state.discardingPlayer !== username) {
    const area = document.getElementById('action-area');
    area.classList.remove('action-hidden');
    area.querySelector('.section-label').textContent = `Waiting for ${esc(state.discardingPlayer)} to choose a card to lose…`;
    area.querySelector('.action-buttons').innerHTML = '';
  // Action buttons — skip if any async phase is in progress for this player
  } else if (!pendingDiscard && !pendingBlockResponse && !pendingChallengeResponse &&
      !pendingReveal && !pendingChallengeDiscard) {
    if (pendingBlock || pendingChallengeWait) {
      // Actor waiting — clear only when turn moves on (action resolved)
      if (!state.isYourTurn) {
        pendingBlock = false;
        pendingChallengeWait = false;
        document.getElementById('action-area').classList.add('action-hidden');
      }
    } else {
      if (state.isYourTurn) {
        if (!waitingForDiscard) restoreMainActions();
        document.getElementById('action-area').classList.remove('action-hidden');
      } else {
        waitingForDiscard = false;
        document.getElementById('action-area').classList.add('action-hidden');
      }
    }
  }

  // Other players
  const othersList = document.getElementById('others-list');
  othersList.innerHTML = '';
  others.forEach(p => {
    const isCurrent = p.username === state.currentPlayer;
    const div = document.createElement('div');
    div.className = `other-player${isCurrent ? ' is-current' : ''}`;
    const blanks = Array(p.cardCount).fill('<div class="game-card game-card-hidden"></div>').join('');
    div.innerHTML = `
      <div class="other-player-info">
        <span class="player-name-sm">${esc(p.username)}</span>
        <span class="coin-badge">${p.coins} coins</span>
        ${isCurrent ? '<span class="turn-indicator">taking turn</span>' : ''}
      </div>
      <div class="cards-row">${blanks}</div>`;
    othersList.appendChild(div);
  });
}

function showLobbyError(msg) {
  els.lobbyError.textContent = msg;
  els.lobbyError.classList.remove('hidden');
}

function esc(str) {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ── Target picker (inline inside action-area) ──
const MAIN_ACTION_HTML = document.querySelector('#action-area .action-buttons').innerHTML;

function showTargetPicker(action) {
  pendingTargetedAction = action;
  const label = action === 'steal' ? 'Steal from who?'
    : action === 'assassinate' ? 'Assassinate who? (costs 3 coins)'
    : 'Coup who? (costs 7 coins)';
  document.querySelector('#action-area .section-label').textContent = label;
  const container = document.querySelector('#action-area .action-buttons');
  container.innerHTML = '';
  gameState.players.filter(p => !p.isYou).forEach(p => {
    const btn = document.createElement('button');
    btn.className = 'btn-action';
    btn.dataset.target = p.username;
    btn.innerHTML = `${esc(p.username)} <span class="action-detail">${p.coins} coins · ${p.cardCount} card${p.cardCount !== 1 ? 's' : ''}</span>`;
    container.appendChild(btn);
  });
  const cancel = document.createElement('button');
  cancel.id = 'cancel-target';
  cancel.className = 'btn-action cancel-btn';
  cancel.textContent = 'Cancel';
  container.appendChild(cancel);
}

function restoreMainActions() {
  pendingTargetedAction = null;
  document.querySelector('#action-area .section-label').textContent = 'Choose an Action';
  document.querySelector('#action-area .action-buttons').innerHTML = MAIN_ACTION_HTML;
}

function submitTargetedAction(targetUsername) {
  const action = pendingTargetedAction;
  if (action === 'coup') {
    waitingForDiscard = true;
    document.querySelector('#action-area .section-label').textContent = `Waiting for ${esc(targetUsername)} to lose a card…`;
    document.querySelector('#action-area .action-buttons').innerHTML = '';
  } else if (action === 'steal' || action === 'assassinate') {
    pendingChallengeWait = true;
    document.querySelector('#action-area .section-label').textContent = 'Waiting for challenge response…';
    document.querySelector('#action-area .action-buttons').innerHTML = '';
  } else {
    restoreMainActions();
  }
  socket.emit('takeAction', { code: roomCode, action, target: targetUsername }, ({ success, error }) => {
    if (!success) {
      console.error('Action failed:', error);
      waitingForDiscard = false;
      pendingBlock = false;
      pendingChallengeWait = false;
      restoreMainActions();
    }
  });
}

// ── Exchange flow ──
socket.on('exchangeOptions', ({ yourCards, drawnCards }) => {
  showExchangeModal(yourCards, drawnCards);
});

function showExchangeModal(yourCards, drawnCards) {
  const overlay = document.getElementById('modal-overlay');
  const title   = document.getElementById('modal-title');
  const content = document.getElementById('modal-content');
  let selectedYourIdx = null;

  title.textContent = 'Exchange — click one of your cards to trade away';
  content.innerHTML = '';

  const yourLabel = document.createElement('p');
  yourLabel.className = 'section-label';
  yourLabel.style.marginBottom = '10px';
  yourLabel.textContent = 'Your cards';
  content.appendChild(yourLabel);

  const yourRow = document.createElement('div');
  yourRow.className = 'cards-row';
  yourCards.forEach((card, i) => {
    const div = makeSelectableCard(card, () => {
      yourRow.querySelectorAll('.game-card').forEach(c => c.classList.remove('selected'));
      div.classList.add('selected');
      selectedYourIdx = i;
      title.textContent = 'Exchange — now click a drawn card to take';
    });
    yourRow.appendChild(div);
  });
  content.appendChild(yourRow);

  const drawnLabel = document.createElement('p');
  drawnLabel.className = 'section-label';
  drawnLabel.style.margin = '16px 0 10px';
  drawnLabel.textContent = 'Drawn cards';
  content.appendChild(drawnLabel);

  const drawnRow = document.createElement('div');
  drawnRow.className = 'cards-row';
  drawnCards.forEach((card, i) => {
    const div = makeSelectableCard(card, () => {
      if (selectedYourIdx === null) {
        title.textContent = 'Exchange — pick one of your cards first';
        return;
      }
      overlay.classList.add('hidden');
      socket.emit('exchangeChoice',
        { code: roomCode, yourCardIdx: selectedYourIdx, drawnCardIdx: i },
        ({ success, error }) => { if (!success) console.error('Exchange failed:', error); });
    });
    drawnRow.appendChild(div);
  });
  content.appendChild(drawnRow);

  overlay.classList.remove('hidden');
}

// ── Assassination discard flow ──
socket.on('chooseCardToDiscard', ({ cards }) => {
  pendingDiscard = true;
  const area = document.getElementById('action-area');
  area.classList.remove('action-hidden');
  area.querySelector('.section-label').textContent = "You've been assassinated — choose a card to lose";
  const container = area.querySelector('.action-buttons');
  container.innerHTML = '';
  cards.forEach((card, i) => {
    const btn = document.createElement('button');
    btn.className = 'btn-action';
    btn.dataset.discard = String(i);
    btn.innerHTML = `${esc(card)} <span class="action-detail">lose this card</span>`;
    container.appendChild(btn);
  });
});

function makeSelectableCard(card, onClick) {
  const div = document.createElement('div');
  div.className = `game-card game-card-${card.toLowerCase()} selectable`;
  div.textContent = card;
  div.addEventListener('click', onClick);
  return div;
}

// ── Challenge phase ──

socket.on('challengeWindowOpen', ({ type, action, claimedCard, accusedName }) => {
  // Clear any prior block phase flags before setting challenge flags
  pendingBlock = false;
  pendingBlockResponse = false;
  const isAccused = accusedName === username;
  const area = document.getElementById('action-area');
  area.classList.remove('action-hidden');

  if (isAccused) {
    pendingChallengeWait = true;
    area.querySelector('.section-label').textContent = `You claim ${claimedCard} — waiting for challenges…`;
    area.querySelector('.action-buttons').innerHTML = '';
  } else {
    pendingChallengeResponse = true;
    const actionLabel = action === 'tax' ? 'Tax (Duke)'
      : action === 'steal' ? 'Steal (Captain)'
      : action === 'assassinate' ? 'Assassinate (Assassin)'
      : action === 'exchange' ? 'Exchange (Ambassador)'
      : `block with ${claimedCard}`;
    area.querySelector('.section-label').textContent =
      type === 'action'
        ? `${esc(accusedName)} claims ${claimedCard} for ${actionLabel}`
        : `${esc(accusedName)} is blocking with ${claimedCard}`;
    const container = area.querySelector('.action-buttons');
    container.innerHTML = '';

    const challengeBtn = document.createElement('button');
    challengeBtn.className = 'btn-action';
    challengeBtn.dataset.challengeResponse = 'challenge';
    challengeBtn.innerHTML = `Challenge <span class="action-detail">they don't have ${esc(claimedCard)}</span>`;
    container.appendChild(challengeBtn);

    const passBtn = document.createElement('button');
    passBtn.className = 'btn-action';
    passBtn.dataset.challengeResponse = 'pass';
    passBtn.textContent = 'Pass';
    container.appendChild(passBtn);
  }
});

socket.on('challengeIssued', ({ challengerName, accusedName, claimedCard }) => {
  pendingChallengeResponse = false;
  const area = document.getElementById('action-area');
  area.classList.remove('action-hidden');
  const isAccused = accusedName === username;
  if (!isAccused) {
    area.querySelector('.section-label').textContent =
      `${esc(challengerName)} challenges ${esc(accusedName)}'s claim of ${esc(claimedCard)}`;
    area.querySelector('.action-buttons').innerHTML = '';
  }
  // Accused gets chooseCardToReveal separately
});

socket.on('chooseCardToReveal', ({ cards }) => {
  pendingChallengeWait = false;
  pendingReveal = true;
  const area = document.getElementById('action-area');
  area.classList.remove('action-hidden');
  area.querySelector('.section-label').textContent = 'Choose a card to reveal';
  const container = area.querySelector('.action-buttons');
  container.innerHTML = '';
  cards.forEach((card, i) => {
    const btn = document.createElement('button');
    btn.className = 'btn-action';
    btn.dataset.reveal = String(i);
    btn.innerHTML = `${esc(card)} <span class="action-detail">reveal this</span>`;
    container.appendChild(btn);
  });
});

socket.on('challengeResult', ({ outcome, accusedName, challengerName, revealedCard, claimedCard }) => {
  const area = document.getElementById('action-area');
  area.classList.remove('action-hidden');
  const won = outcome === 'accusedWins';
  const loserName = won ? challengerName : accusedName;
  area.querySelector('.section-label').textContent = won
    ? `${esc(accusedName)} had ${esc(revealedCard)} — ${esc(challengerName)} loses a card`
    : `${esc(accusedName)} did not have ${esc(claimedCard)} — ${esc(accusedName)} loses the card`;
  area.querySelector('.action-buttons').innerHTML = '';
  // challengeLoserChooseDiscard or challengeWindowEnd follow from server
});

socket.on('challengeLoserChooseDiscard', ({ cards }) => {
  pendingChallengeDiscard = true;
  const area = document.getElementById('action-area');
  area.classList.remove('action-hidden');
  area.querySelector('.section-label').textContent = 'You lost the challenge — choose a card to lose';
  const container = area.querySelector('.action-buttons');
  container.innerHTML = '';
  cards.forEach((card, i) => {
    const btn = document.createElement('button');
    btn.className = 'btn-action';
    btn.dataset.challengeDiscard = String(i);
    btn.innerHTML = `${esc(card)} <span class="action-detail">lose this card</span>`;
    container.appendChild(btn);
  });
});

socket.on('challengeWindowEnd', () => {
  pendingChallengeWait = false;
  pendingChallengeResponse = false;
  pendingReveal = false;
  pendingChallengeDiscard = false;
  // gameUpdate or blockPhaseStart follows immediately
});

// ── Block phase ──
socket.on('blockPhaseStart', ({ action, actorName, targetName, blockedBy, blockerUsernames }) => {
  const isActor = actorName === username;
  const isBlocker = blockerUsernames.includes(username);
  if (!isActor && !isBlocker) return;

  const area = document.getElementById('action-area');
  area.classList.remove('action-hidden');

  if (isActor) {
    pendingBlock = true;
    const who = blockerUsernames.length === 1 ? esc(blockerUsernames[0]) : 'players';
    area.querySelector('.section-label').textContent = `Waiting for ${who} to respond…`;
    area.querySelector('.action-buttons').innerHTML = '';
  } else {
    // Blocker — use pendingBlockResponse so renderGame won't clobber this UI
    pendingBlockResponse = true;
    const desc = action === 'foreignAid'
      ? `${esc(actorName)} is taking Foreign Aid`
      : action === 'steal'
        ? `${esc(actorName)} is stealing from you`
        : `${esc(actorName)} is assassinating you`;
    area.querySelector('.section-label').textContent = desc;
    const container = area.querySelector('.action-buttons');
    container.innerHTML = '';

    const blockBtn = document.createElement('button');
    blockBtn.className = 'btn-action';
    blockBtn.dataset.blockResponse = 'block';
    blockBtn.innerHTML = `Block <span class="action-detail">claim ${esc(blockedBy.join(' or '))}</span>`;
    container.appendChild(blockBtn);

    const allowBtn = document.createElement('button');
    allowBtn.className = 'btn-action';
    allowBtn.dataset.blockResponse = 'allow';
    allowBtn.textContent = 'Allow';
    container.appendChild(allowBtn);
  }
});

socket.on('blockPhaseEnd', () => {
  pendingBlock = false;
  pendingBlockResponse = false;
  pendingChallengeWait = false;
  pendingChallengeResponse = false;
  // gameUpdate (or chooseCardToDiscard for assassinate) follows immediately
});

socket.on('actionBlocked', ({ blockerName, action }) => {
  // flags already cleared by blockPhaseEnd which arrives just before this
});

socket.on('awaitingDiscard', ({ targetName }) => {
  pendingBlock = false;
  waitingForDiscard = true;
  document.querySelector('#action-area .section-label').textContent = `Waiting for ${esc(targetName)} to lose a card…`;
  document.querySelector('#action-area .action-buttons').innerHTML = '';
});

// ── Rules toggle ──
document.getElementById('rules-toggle').addEventListener('click', () => {
  document.getElementById('rules-panel').classList.toggle('hidden');
});

// ── Cheat sheet toggle ──
document.getElementById('cheatsheet-toggle').addEventListener('click', () => {
  document.getElementById('cheatsheet').classList.toggle('hidden');
});

// ── Game over ──
socket.on('gameOver', ({ winner }) => {
  pendingDiscard = false;
  waitingForDiscard = false;
  pendingBlock = false;
  pendingBlockResponse = false;
  pendingChallengeWait = false;
  pendingChallengeResponse = false;
  pendingReveal = false;
  pendingChallengeDiscard = false;
  document.getElementById('action-area').classList.add('action-hidden');
  const banner = document.getElementById('turn-banner');
  banner.textContent = winner === username ? 'You win!' : `${esc(winner)} wins!`;
  banner.classList.add('your-turn');
});
