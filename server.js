const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static(path.join(__dirname, 'public')));

app.get('/lobby', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'lobby.html'));
});
app.get('/join/:code', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'lobby.html'));
});

const rooms = new Map();

const CARDS = ['Duke', 'Assassin', 'Contessa', 'Captain', 'Ambassador'];

// Which card each action claims (challengeable actions only)
const ACTION_CLAIMS = {
  tax: 'Duke',
  steal: 'Captain',
  assassinate: 'Assassin',
  exchange: 'Ambassador',
};

function createDeck() {
  const deck = [];
  CARDS.forEach(c => { for (let i = 0; i < 3; i++) deck.push(c); });
  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck;
}

function buildGameState(room, forPlayerId) {
  const current = room.players[room.currentPlayerIdx];
  const state = {
    currentPlayer: current.username,
    isYourTurn: current.id === forPlayerId,
    players: room.players.map(p => ({
      username: p.username,
      coins: p.coins,
      cardCount: p.cards.length,
      cards: p.id === forPlayerId ? p.cards : null,
      isYou: p.id === forPlayerId,
    })),
  };
  // Tell all clients who is currently choosing a card to lose
  if (room.waitingForDiscard) {
    const p = room.players.find(q => q.id === room.waitingForDiscard.targetId);
    if (p) state.discardingPlayer = p.username;
  } else if (room.pendingChallengeDiscard) {
    const p = room.players.find(q => q.id === room.pendingChallengeDiscard.loserId);
    if (p) state.discardingPlayer = p.username;
  }
  return state;
}

function generateRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code;
  do {
    code = '';
    for (let i = 0; i < 6; i++) code += chars[Math.floor(Math.random() * chars.length)];
  } while (rooms.has(code));
  return code;
}

function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
}

function broadcastUpdate(room) {
  room.players.forEach(p => {
    const sock = io.sockets.sockets.get(p.id);
    if (sock) sock.emit('gameUpdate', buildGameState(room, p.id));
  });
}

// Open a challenge window. phase must have:
//   type ('action'|'block'), action, claimedCard (string or array),
//   accusedId, accusedUsername, actorIdx, actorId, targetId, targetUsername
function openChallengeWindow(room, phase) {
  room.challengePhase = phase;
  const challengers = room.players.filter(p => p.id !== phase.accusedId);
  phase.waitingFor = new Set(challengers.map(p => p.id));
  const claimedDisplay = Array.isArray(phase.claimedCard)
    ? phase.claimedCard.join(' or ')
    : phase.claimedCard;
  io.to(room.code).emit('challengeWindowOpen', {
    type: phase.type,
    action: phase.action,
    claimedCard: claimedDisplay,
    accusedName: phase.accusedUsername,
  });
}

// Called when all players pass on an action challenge — proceed with the action
function proceedAfterActionChallengePassed(room, phase) {
  if (phase.action === 'tax') {
    const actor = room.players.find(p => p.id === phase.actorId);
    if (actor) actor.coins = Math.min(10, actor.coins + 3);
    room.currentPlayerIdx = (phase.actorIdx + 1) % room.players.length;
    broadcastUpdate(room);
  } else if (phase.action === 'exchange') {
    const actor = room.players.find(p => p.id === phase.actorId);
    if (actor) {
      const drawn = [];
      for (let i = 0; i < 3 && room.deck.length > 0; i++) drawn.push(room.deck.pop());
      room.waitingForExchange = { playerId: actor.id, drawn };
      const sock = io.sockets.sockets.get(actor.id);
      if (sock) sock.emit('exchangeOptions', { yourCards: actor.cards, drawnCards: drawn });
    }
  } else if (phase.action === 'steal' || phase.action === 'assassinate') {
    // Now open block phase for the target
    const target = room.players.find(p => p.id === phase.targetId);
    if (!target) {
      room.currentPlayerIdx = (phase.actorIdx + 1) % room.players.length;
      broadcastUpdate(room);
      return;
    }
    const actor = room.players.find(p => p.id === phase.actorId);
    const blockedBy = phase.action === 'steal' ? ['Captain', 'Ambassador'] : ['Contessa'];
    room.blockPhase = {
      action: phase.action,
      actorIdx: phase.actorIdx,
      actorId: phase.actorId,
      targetId: target.id,
      targetUsername: target.username,
      waitingFor: new Set([target.id]),
    };
    io.to(room.code).emit('blockPhaseStart', {
      action: phase.action,
      actorName: actor ? actor.username : '',
      targetName: target.username,
      blockedBy,
      blockerUsernames: [target.username],
    });
  }
}

// Called when all players pass on a block challenge — block succeeds, action fails
function proceedAfterBlockChallengePassed(room, phase) {
  io.to(room.code).emit('blockPhaseEnd');
  // Assassinate 3-coin cost is still spent even if blocked
  room.currentPlayerIdx = (phase.actorIdx + 1) % room.players.length;
  broadcastUpdate(room);
}

function resolveBlockableAction(room, phase) {
  const actor = room.players.find(p => p.id === phase.actorId);
  if (phase.action === 'foreignAid') {
    if (actor) actor.coins = Math.min(10, actor.coins + 2);
    room.currentPlayerIdx = (phase.actorIdx + 1) % room.players.length;
    broadcastUpdate(room);
  } else if (phase.action === 'steal') {
    const target = room.players.find(p => p.id === phase.targetId);
    if (actor && target) {
      const amount = Math.min(target.coins, 2);
      target.coins -= amount;
      actor.coins = Math.min(10, actor.coins + amount);
    }
    room.currentPlayerIdx = (phase.actorIdx + 1) % room.players.length;
    broadcastUpdate(room);
  } else if (phase.action === 'assassinate') {
    const target = room.players.find(p => p.id === phase.targetId);
    if (target) {
      room.waitingForDiscard = { targetId: target.id, assassinIdx: phase.actorIdx };
      const targetSock = io.sockets.sockets.get(target.id);
      if (targetSock) targetSock.emit('chooseCardToDiscard', { cards: target.cards });
      const actorSock = io.sockets.sockets.get(phase.actorId);
      if (actorSock) actorSock.emit('awaitingDiscard', { targetName: phase.targetUsername });
      broadcastUpdate(room);
    }
  }
}

function checkGameOver(room) {
  if (room.players.length === 1) {
    room.state = 'over';
    io.to(room.code).emit('gameOver', { winner: room.players[0].username });
    return true;
  }
  return false;
}

io.on('connection', (socket) => {
  socket.on('createRoom', ({ username }, callback) => {
    const code = generateRoomCode();
    const room = {
      code,
      host: socket.id,
      players: [{ id: socket.id, username, isHost: true }],
      state: 'waiting',
    };
    rooms.set(code, room);
    socket.join(code);
    callback({ success: true, code });
    io.to(code).emit('roomUpdate', sanitize(room));
  });

  socket.on('joinRoom', ({ username, code }, callback) => {
    const room = rooms.get(code.toUpperCase());
    if (!room) return callback({ success: false, error: 'Room not found.' });
    if (room.state !== 'waiting') return callback({ success: false, error: 'Game already in progress.' });
    if (room.players.length >= 6) return callback({ success: false, error: 'Room is full (max 6 players).' });
    if (room.players.some(p => p.username.toLowerCase() === username.toLowerCase())) {
      return callback({ success: false, error: 'That username is already taken in this room.' });
    }
    room.players.push({ id: socket.id, username, isHost: false });
    socket.join(room.code);
    callback({ success: true, code: room.code });
    io.to(room.code).emit('roomUpdate', sanitize(room));
  });

  socket.on('startGame', ({ code }, callback) => {
    const room = rooms.get(code);
    if (!room) return callback({ success: false, error: 'Room not found.' });
    if (room.host !== socket.id) return callback({ success: false, error: 'Only the host can start.' });
    if (room.players.length < 2) return callback({ success: false, error: 'Need at least 2 players to start.' });

    room.state = 'playing';
    room.currentPlayerIdx = 0;
    const deck = createDeck();
    room.players.forEach(p => {
      p.cards = [deck.pop(), deck.pop()];
      p.coins = 2;
    });
    room.deck = deck;

    room.players.forEach(p => {
      const sock = io.sockets.sockets.get(p.id);
      if (sock) sock.emit('gameStarted', buildGameState(room, p.id));
    });
    callback({ success: true });
  });

  socket.on('takeAction', ({ code, action, target: targetUsername }, callback) => {
    const room = rooms.get(code);
    if (!room) return callback({ success: false, error: 'Room not found.' });
    if (room.waitingForDiscard || room.waitingForExchange || room.blockPhase ||
        room.challengePhase || room.pendingReveal || room.pendingChallengeDiscard) {
      return callback({ success: false, error: 'Waiting for another player.' });
    }

    const player = room.players[room.currentPlayerIdx];
    if (player.id !== socket.id) return callback({ success: false, error: 'Not your turn.' });

    if (action === 'income') {
      player.coins = Math.min(10, player.coins + 1);

    } else if (action === 'foreignAid') {
      // No action challenge — foreign aid itself has no character claim
      const blockers = room.players.filter(p => p.id !== socket.id);
      room.blockPhase = {
        action: 'foreignAid', actorIdx: room.currentPlayerIdx, actorId: socket.id,
        targetId: null, targetUsername: null,
        waitingFor: new Set(blockers.map(p => p.id)),
      };
      io.to(room.code).emit('blockPhaseStart', {
        action: 'foreignAid', actorName: player.username, targetName: null,
        blockedBy: ['Duke'], blockerUsernames: blockers.map(p => p.username),
      });
      return callback({ success: true });

    } else if (action === 'tax') {
      openChallengeWindow(room, {
        type: 'action', action: 'tax', claimedCard: 'Duke',
        accusedId: socket.id, accusedUsername: player.username,
        actorIdx: room.currentPlayerIdx, actorId: socket.id,
        targetId: null, targetUsername: null,
      });
      return callback({ success: true });

    } else if (action === 'steal') {
      const target = room.players.find(p => p.username === targetUsername);
      if (!target) return callback({ success: false, error: 'Target not found.' });
      openChallengeWindow(room, {
        type: 'action', action: 'steal', claimedCard: 'Captain',
        accusedId: socket.id, accusedUsername: player.username,
        actorIdx: room.currentPlayerIdx, actorId: socket.id,
        targetId: target.id, targetUsername: target.username,
      });
      return callback({ success: true });

    } else if (action === 'assassinate') {
      const target = room.players.find(p => p.username === targetUsername);
      if (!target) return callback({ success: false, error: 'Target not found.' });
      if (player.coins < 3) return callback({ success: false, error: 'Need at least 3 coins.' });
      player.coins -= 3;
      openChallengeWindow(room, {
        type: 'action', action: 'assassinate', claimedCard: 'Assassin',
        accusedId: socket.id, accusedUsername: player.username,
        actorIdx: room.currentPlayerIdx, actorId: socket.id,
        targetId: target.id, targetUsername: target.username,
      });
      broadcastUpdate(room);
      return callback({ success: true });

    } else if (action === 'coup') {
      const target = room.players.find(p => p.username === targetUsername);
      if (!target) return callback({ success: false, error: 'Target not found.' });
      if (player.coins < 7) return callback({ success: false, error: 'Need at least 7 coins.' });
      player.coins -= 7;
      room.waitingForDiscard = { targetId: target.id, assassinIdx: room.currentPlayerIdx };
      const targetSock = io.sockets.sockets.get(target.id);
      if (targetSock) targetSock.emit('chooseCardToDiscard', { cards: target.cards });
      broadcastUpdate(room);
      return callback({ success: true });

    } else if (action === 'exchange') {
      openChallengeWindow(room, {
        type: 'action', action: 'exchange', claimedCard: 'Ambassador',
        accusedId: socket.id, accusedUsername: player.username,
        actorIdx: room.currentPlayerIdx, actorId: socket.id,
        targetId: null, targetUsername: null,
      });
      return callback({ success: true });

    } else {
      return callback({ success: false, error: 'Unknown action.' });
    }

    room.currentPlayerIdx = (room.currentPlayerIdx + 1) % room.players.length;
    broadcastUpdate(room);
    callback({ success: true });
  });

  // ── Challenge handlers ──

  socket.on('issueChallenge', ({ code }, callback) => {
    const room = rooms.get(code);
    if (!room || !room.challengePhase) return callback({ success: false, error: 'No active challenge window.' });
    const phase = room.challengePhase;
    if (!phase.waitingFor.has(socket.id)) return callback({ success: false, error: 'You cannot challenge this.' });
    const challenger = room.players.find(p => p.id === socket.id);
    delete room.challengePhase;
    room.pendingReveal = { ...phase, challengerId: socket.id, waitingFor: undefined };
    io.to(room.code).emit('challengeIssued', {
      challengerName: challenger ? challenger.username : '?',
      accusedName: phase.accusedUsername,
      claimedCard: Array.isArray(phase.claimedCard) ? phase.claimedCard.join(' or ') : phase.claimedCard,
    });
    const accused = room.players.find(p => p.id === phase.accusedId);
    const accusedSock = io.sockets.sockets.get(phase.accusedId);
    if (accusedSock && accused) {
      accusedSock.emit('chooseCardToReveal', { cards: accused.cards });
    }
    callback({ success: true });
  });

  socket.on('passChallenge', ({ code }, callback) => {
    const room = rooms.get(code);
    if (!room || !room.challengePhase) return callback({ success: false, error: 'No active challenge window.' });
    const phase = room.challengePhase;
    if (!phase.waitingFor.has(socket.id)) return callback({ success: false, error: 'You cannot pass this.' });
    phase.waitingFor.delete(socket.id);
    if (phase.waitingFor.size > 0) return callback({ success: true });
    // All passed
    delete room.challengePhase;
    io.to(room.code).emit('challengeWindowEnd');
    if (phase.type === 'action') {
      proceedAfterActionChallengePassed(room, phase);
    } else {
      proceedAfterBlockChallengePassed(room, phase);
    }
    callback({ success: true });
  });

  socket.on('revealCard', ({ code, cardIdx }, callback) => {
    const room = rooms.get(code);
    if (!room || !room.pendingReveal) return callback({ success: false, error: 'No pending reveal.' });
    if (room.pendingReveal.accusedId !== socket.id) return callback({ success: false, error: 'Not your reveal.' });

    const phase = room.pendingReveal;
    const accused = room.players.find(p => p.id === socket.id);
    if (!accused || cardIdx < 0 || cardIdx >= accused.cards.length) {
      return callback({ success: false, error: 'Invalid card.' });
    }

    const revealedCard = accused.cards[cardIdx];
    const claimedCards = Array.isArray(phase.claimedCard) ? phase.claimedCard : [phase.claimedCard];
    const accusedWins = claimedCards.includes(revealedCard);
    delete room.pendingReveal;

    const challenger = room.players.find(p => p.id === phase.challengerId);
    io.to(room.code).emit('challengeResult', {
      outcome: accusedWins ? 'accusedWins' : 'challengerWins',
      accusedName: phase.accusedUsername,
      challengerName: challenger ? challenger.username : '?',
      revealedCard,
      claimedCard: claimedCards.join(' or '),
    });

    if (accusedWins) {
      // Shuffle card back, give accused a replacement
      accused.cards.splice(cardIdx, 1);
      room.deck.push(revealedCard);
      shuffle(room.deck);
      accused.cards.push(room.deck.pop());
      // Challenger must now lose a card
      room.pendingChallengeDiscard = { loserId: phase.challengerId, phase, accusedWon: true };
      const challengerSock = io.sockets.sockets.get(phase.challengerId);
      if (challengerSock && challenger) {
        challengerSock.emit('challengeLoserChooseDiscard', { cards: challenger.cards });
      }
      broadcastUpdate(room);
    } else {
      // Accused loses the revealed card
      accused.cards.splice(cardIdx, 1);
      const accusedIdx = room.players.indexOf(accused);

      if (accused.cards.length === 0) {
        broadcastUpdate(room);
        room.players.splice(accusedIdx, 1);
        if (checkGameOver(room)) return callback({ success: true });
      }

      // Fix actorIdx if a player before it was removed
      let fixedActorIdx = phase.actorIdx;
      if (accused.cards.length === 0 && accusedIdx <= fixedActorIdx) fixedActorIdx--;

      if (phase.type === 'action') {
        // Action fails — refund coins for assassinate
        if (phase.action === 'assassinate') {
          const actor = room.players.find(p => p.id === phase.actorId);
          if (actor) actor.coins = Math.min(10, actor.coins + 3);
        }
        room.currentPlayerIdx = (fixedActorIdx + 1) % room.players.length;
        broadcastUpdate(room);
      } else {
        // Block challenge won — block fails, action proceeds
        // If accused was eliminated AND is the assassination target, skip resolveBlockableAction
        const targetGone = accused.cards.length === 0 && phase.targetId === phase.accusedId;
        if (targetGone) {
          room.currentPlayerIdx = (fixedActorIdx + 1) % room.players.length;
          broadcastUpdate(room);
        } else {
          resolveBlockableAction(room, { ...phase, actorIdx: fixedActorIdx });
        }
      }
    }
    callback({ success: true });
  });

  socket.on('discardAfterChallenge', ({ code, cardIdx }, callback) => {
    const room = rooms.get(code);
    if (!room || !room.pendingChallengeDiscard) return callback({ success: false, error: 'No pending discard.' });
    if (room.pendingChallengeDiscard.loserId !== socket.id) return callback({ success: false, error: 'Not your discard.' });

    const { phase } = room.pendingChallengeDiscard;
    const loser = room.players.find(p => p.id === socket.id);
    if (!loser || cardIdx < 0 || cardIdx >= loser.cards.length) {
      return callback({ success: false, error: 'Invalid card.' });
    }

    loser.cards.splice(cardIdx, 1);
    delete room.pendingChallengeDiscard;

    const loserIdx = room.players.indexOf(loser);
    if (loser.cards.length === 0) {
      broadcastUpdate(room);
      room.players.splice(loserIdx, 1);
      if (checkGameOver(room)) return callback({ success: true });
    }

    // Accused won challenge — now proceed with the original action
    if (phase.type === 'action') {
      proceedAfterActionChallengePassed(room, phase);
    } else {
      // Block challenge: accused (blocker) won → block succeeds → action fails
      proceedAfterBlockChallengePassed(room, phase);
    }
    callback({ success: true });
  });

  // ── Block handlers ──

  socket.on('blockAction', ({ code }, callback) => {
    const room = rooms.get(code);
    if (!room || !room.blockPhase) return callback({ success: false, error: 'No active block phase.' });
    const phase = room.blockPhase;
    if (!phase.waitingFor.has(socket.id)) return callback({ success: false, error: 'You cannot block this.' });
    const blocker = room.players.find(p => p.id === socket.id);
    const claimedCard = phase.action === 'steal' ? ['Captain', 'Ambassador']
      : phase.action === 'foreignAid' ? 'Duke' : 'Contessa';
    const savedPhase = {
      action: phase.action, actorIdx: phase.actorIdx, actorId: phase.actorId,
      targetId: phase.targetId, targetUsername: phase.targetUsername,
    };
    delete room.blockPhase;
    // Open challenge window for the block — any player can challenge
    openChallengeWindow(room, {
      type: 'block',
      action: savedPhase.action,
      claimedCard,
      accusedId: socket.id,
      accusedUsername: blocker ? blocker.username : '?',
      actorIdx: savedPhase.actorIdx,
      actorId: savedPhase.actorId,
      targetId: savedPhase.targetId,
      targetUsername: savedPhase.targetUsername,
    });
    callback({ success: true });
  });

  socket.on('allowAction', ({ code }, callback) => {
    const room = rooms.get(code);
    if (!room || !room.blockPhase) return callback({ success: false, error: 'No active block phase.' });
    const phase = room.blockPhase;
    if (!phase.waitingFor.has(socket.id)) return callback({ success: false, error: 'You cannot allow this.' });
    phase.waitingFor.delete(socket.id);
    if (phase.waitingFor.size > 0) return callback({ success: true });
    delete room.blockPhase;
    io.to(room.code).emit('blockPhaseEnd');
    resolveBlockableAction(room, phase);
    callback({ success: true });
  });

  // ── Discard / exchange handlers ──

  socket.on('discardCard', ({ code, cardIdx }, callback) => {
    const room = rooms.get(code);
    if (!room || !room.waitingForDiscard) return callback({ success: false, error: 'No pending discard.' });
    if (room.waitingForDiscard.targetId !== socket.id) return callback({ success: false, error: 'Not your choice.' });

    const player = room.players.find(p => p.id === socket.id);
    if (!player || cardIdx < 0 || cardIdx >= player.cards.length) {
      return callback({ success: false, error: 'Invalid card.' });
    }

    player.cards.splice(cardIdx, 1);
    let { assassinIdx } = room.waitingForDiscard;
    delete room.waitingForDiscard;

    if (player.cards.length === 0) {
      broadcastUpdate(room);
      const eliminatedIdx = room.players.indexOf(player);
      room.players.splice(eliminatedIdx, 1);
      if (eliminatedIdx < assassinIdx) assassinIdx--;
      if (checkGameOver(room)) return callback({ success: true });
    }

    room.currentPlayerIdx = (assassinIdx + 1) % room.players.length;
    broadcastUpdate(room);
    callback({ success: true });
  });

  socket.on('exchangeChoice', ({ code, yourCardIdx, drawnCardIdx }, callback) => {
    const room = rooms.get(code);
    if (!room || !room.waitingForExchange) return callback({ success: false, error: 'No pending exchange.' });
    if (room.waitingForExchange.playerId !== socket.id) return callback({ success: false, error: 'Not your exchange.' });

    const player = room.players.find(p => p.id === socket.id);
    const { drawn } = room.waitingForExchange;
    if (!player || yourCardIdx < 0 || yourCardIdx >= player.cards.length
        || drawnCardIdx < 0 || drawnCardIdx >= drawn.length) {
      return callback({ success: false, error: 'Invalid selection.' });
    }

    const discarded = player.cards.splice(yourCardIdx, 1)[0];
    player.cards.push(drawn[drawnCardIdx]);
    const returned = drawn.filter((_, i) => i !== drawnCardIdx);
    returned.push(discarded);
    room.deck.push(...returned);
    shuffle(room.deck);

    delete room.waitingForExchange;
    room.currentPlayerIdx = (room.currentPlayerIdx + 1) % room.players.length;
    broadcastUpdate(room);
    callback({ success: true });
  });

  socket.on('disconnect', () => {
    for (const [code, room] of rooms) {
      const idx = room.players.findIndex(p => p.id === socket.id);
      if (idx === -1) continue;

      room.players.splice(idx, 1);

      if (room.players.length === 0) {
        rooms.delete(code);
        break;
      }

      if (room.host === socket.id) {
        room.host = room.players[0].id;
        room.players[0].isHost = true;
      }

      io.to(code).emit('roomUpdate', sanitize(room));
      break;
    }
  });
});

function sanitize(room) {
  return {
    code: room.code,
    state: room.state,
    players: room.players.map(p => ({ username: p.username, isHost: p.isHost })),
  };
}

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Coup server: http://localhost:${PORT}`));
