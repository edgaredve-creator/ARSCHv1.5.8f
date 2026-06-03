// socket/socketHandler.js
// All game actions validated server-side. Clients only send intents.

const roomManager = require('../game/RoomManager');
const { verifyToken } = require('../middleware/auth');
const db = require('../db/database');
const { v4: uuidv4 } = require('uuid');

const TURN_TIMER_INTERVAL = 1000; // ms

// ── Logger ────────────────────────────────────────────────────────────────────
function log(event, data = {}) {
  const ts = new Date().toISOString();
  console.log(JSON.stringify({ ts, event, ...data }));
}

module.exports = function setupSockets(io) {
  const timers = new Map();

  function startTurnTimer(roomCode) {
    if (timers.has(roomCode)) clearInterval(timers.get(roomCode));
    const interval = setInterval(() => {
      try {
        const room = roomManager.rooms.get(roomCode);
        if (!room?.engine) { clearInterval(interval); return; }

        const result = room.engine.checkTurnTimeout();
        if (result?.timeout) {
          log('turn_timeout', { roomCode, nextPlayerIndex: result.nextPlayerIndex });
          io.to(roomCode).emit('turn_timeout', {
            nextPlayerIndex: result.nextPlayerIndex,
            state: room.engine.getPublicState(),
          });
          emitPersonalizedState(io, room, roomCode);
          // If timeout triggered a round end
          if (result.roundEnd) {
            room.phase = 'ROUND_END';
            room._lastRoundResult = result;
            stopTurnTimer(roomCode);
            io.to(roomCode).emit('round_end', {
              round: result.round,
              scores: result.scores,
              callerIndex: result.callerIndex,
              calledByPlayer: result.calledByPlayer,
              nextStartIndex: result.nextStartIndex,
            });
          }
        }
      } catch (err) {
        log('timer_error', { roomCode, error: err.message });
      }
    }, TURN_TIMER_INTERVAL);
    timers.set(roomCode, interval);
  }

  function stopTurnTimer(roomCode) {
    if (timers.has(roomCode)) {
      clearInterval(timers.get(roomCode));
      timers.delete(roomCode);
    }
  }

  function emitPersonalizedState(io, room, roomCode) {
    if (!room?.engine) return;
    room.players.forEach(p => {
      const socketId = p.socketId;
      if (socketId) {
        const s = io.sockets.sockets.get(socketId);
        if (s) {
          try {
            s.emit('game_state', room.engine.getStateForPlayer(p.id));
          } catch (err) {
            log('emit_state_error', { playerId: p.id, error: err.message });
          }
        }
      }
    });
  }

  function saveGameResult(room, finalResult) {
    try {
      const gameId = uuidv4();
      const players = room.players.map(p => ({ id: p.id, username: p.username }));
      db.saveGameResult({
        id: gameId,
        room_code: room.code,
        winner_id: finalResult.winner?.id,
        winner_username: finalResult.winner?.username,
        players,
        scores: finalResult.finalScores,
      });
    } catch (e) {
      log('save_result_error', { error: e.message });
    }
  }

  function handleTurnResult(io, room, result) {
    if (result.roundEnd) {
      room.phase = 'ROUND_END';
      room._lastRoundResult = result;
      stopTurnTimer(room.code);
      emitPersonalizedState(io, room, room.code);
      io.to(room.code).emit('round_end', {
        round: result.round,
        scores: result.scores,
        callerIndex: result.callerIndex,
        calledByPlayer: result.calledByPlayer,
        nextStartIndex: result.nextStartIndex,
      });
    } else if (result.gameOver) {
      stopTurnTimer(room.code);
      saveGameResult(room, result);
      room.phase = 'GAME_OVER';
      emitPersonalizedState(io, room, room.code);
      io.to(room.code).emit('game_over', {
        winner: result.winner,
        finalScores: result.finalScores,
      });
    } else {
      emitPersonalizedState(io, room, room.code);
      io.to(room.code).emit('turn_changed', {
        currentPlayerIndex: room.engine.state.currentPlayerIndex,
        turnStartedAt: room.engine.state.turnStartedAt,
      });
    }
  }

  // ── Guard helper: validate room + user, emit error on failure ─────────────
  function guard(socket, needsEngine = false) {
    const room = roomManager.getRoomBySocket(socket.id);
    const user = roomManager.getUserBySocket(socket.id);
    if (!user) { socket.emit('error', { error: 'Not authenticated' }); return null; }
    if (!room) { socket.emit('error', { error: 'Not in a room' }); return null; }
    if (needsEngine && !room.engine) { socket.emit('error', { error: 'Game not started' }); return null; }
    return { room, user };
  }

  io.on('connection', (socket) => {
    log('socket_connected', { socketId: socket.id });

    // ── Auth ────────────────────────────────────────────────────────────────
    socket.on('auth', ({ token }) => {
      try {
        const user = verifyToken(token);
        if (!user) { socket.emit('auth_error', { error: 'Invalid token' }); return; }
        roomManager.registerUser(socket.id, user);
        socket.emit('auth_ok', { user });
        log('auth_ok', { userId: user.id, username: user.username });
      } catch (err) {
        log('auth_error', { error: err.message });
        socket.emit('auth_error', { error: 'Auth failed' });
      }
    });

    // ── Room Management ──────────────────────────────────────────────────────
    socket.on('create_room', () => {
      try {
        const ctx = guard(socket);
        if (!ctx) return;
        const room = roomManager.createRoom(socket.id, ctx.user);
        socket.join(room.code);
        socket.emit('room_created', { roomCode: room.code, room: sanitizeRoom(room) });
        log('room_created', { roomCode: room.code, userId: ctx.user.id });
      } catch (err) {
        log('create_room_error', { error: err.message });
        socket.emit('error', { error: 'Error al crear la sala' });
      }
    });

    socket.on('join_room', ({ roomCode }) => {
      try {
        const user = roomManager.getUserBySocket(socket.id);
        if (!user) { socket.emit('error', { error: 'Not authenticated' }); return; }

        const result = roomManager.joinRoom(socket.id, user, roomCode);
        if (result.error) {
          if (result.error === 'Room not found') {
            socket.emit('room_not_found', { roomCode });
          } else {
            socket.emit('error', { error: result.error });
          }
          return;
        }

        socket.join(result.room.code);
        socket.emit('room_joined', {
          roomCode: result.room.code,
          room: sanitizeRoom(result.room),
          reconnected: result.reconnected || false,
        });
        socket.to(result.room.code).emit('player_joined', {
          player: { id: user.id, username: user.username, avatar: user.avatar },
          room: sanitizeRoom(result.room),
        });

        if (result.reconnected && result.room.engine) {
          socket.emit('game_state', result.room.engine.getStateForPlayer(user.id));
          log('player_reconnected', { userId: user.id, roomCode: result.room.code });
        } else {
          log('player_joined', { userId: user.id, roomCode: result.room.code });
        }
      } catch (err) {
        log('join_room_error', { error: err.message });
        socket.emit('error', { error: 'Error al unirse a la sala' });
      }
    });

    socket.on('leave_room', () => { handleDisconnect(socket); });
    socket.on('get_rooms', () => {
      socket.emit('room_list', { rooms: roomManager.getRoomList() });
    });

    // ── Lobby ────────────────────────────────────────────────────────────────
    socket.on('set_ready', ({ ready }) => {
      try {
        const ctx = guard(socket);
        if (!ctx) return;
        if (ctx.room.phase !== 'LOBBY') return;
        const player = ctx.room.players.find(p => p.id === ctx.user.id);
        if (!player) return;
        player.ready = ready;
        io.to(ctx.room.code).emit('lobby_update', { room: sanitizeRoom(ctx.room) });
      } catch (err) {
        log('set_ready_error', { error: err.message });
      }
    });

    // FIX 3: All players must be ready before host can start
    socket.on('start_game', () => {
      try {
        const ctx = guard(socket);
        if (!ctx) return;
        const { room, user } = ctx;

        if (room.hostId !== user.id) { socket.emit('error', { error: 'Solo el host puede iniciar' }); return; }
        if (room.phase !== 'LOBBY') { socket.emit('error', { error: 'Partida ya iniciada' }); return; }

        // FIX 3: validate all players ready
        const notReady = room.players.filter(p => !p.ready);
        if (notReady.length > 0) {
          const names = notReady.map(p => p.username).join(', ');
          socket.emit('error', { error: `Esperando a: ${names}` });
          return;
        }

        const result = roomManager.startGame(room.code);
        if (result.error) { socket.emit('error', { error: result.error }); return; }

        room.phase = 'PEEK';
        io.to(room.code).emit('game_started', { room: sanitizeRoom(room) });
        emitPersonalizedState(io, room, room.code);
        log('game_started', { roomCode: room.code, players: room.players.map(p => p.username) });
      } catch (err) {
        log('start_game_error', { error: err.message });
        socket.emit('error', { error: 'Error al iniciar partida' });
      }
    });

    // ── Peek Phase ──────────────────────────────────────────────────────────
    socket.on('peek_card', ({ cardIndex }) => {
      try {
        const ctx = guard(socket, true);
        if (!ctx) return;
        const result = ctx.room.engine.peekCard(ctx.user.id, cardIndex);
        if (result.error) { socket.emit('error', { error: result.error }); return; }
        socket.emit('card_peeked', { card: result.card, index: result.index });
      } catch (err) {
        log('peek_card_error', { error: err.message });
        socket.emit('error', { error: 'Error al espiar carta' });
      }
    });

    socket.on('confirm_peek', () => {
      try {
        const ctx = guard(socket, true);
        if (!ctx) return;
        const result = ctx.room.engine.confirmPeek(ctx.user.id);
        if (result.error) { socket.emit('error', { error: result.error }); return; }

        io.to(ctx.room.code).emit('peek_confirmed', { playerId: ctx.user.id });

        if (result.startGame) {
          ctx.room.phase = 'PLAYING';
          io.to(ctx.room.code).emit('play_started', {});
          emitPersonalizedState(io, ctx.room, ctx.room.code);
          startTurnTimer(ctx.room.code);
          log('play_started', { roomCode: ctx.room.code });
        }
      } catch (err) {
        log('confirm_peek_error', { error: err.message });
        socket.emit('error', { error: 'Error al confirmar peek' });
      }
    });

    // ── Gameplay ────────────────────────────────────────────────────────────
    socket.on('draw_card', ({ source }) => {
      try {
        const ctx = guard(socket, true);
        if (!ctx) return;

        const result = ctx.room.engine.drawFromPile(ctx.user.id, source || 'draw');
        if (result.error) { socket.emit('error', { error: result.error }); return; }

        log('draw_card', { userId: ctx.user.id, roomCode: ctx.room.code, source });
        socket.emit('card_drawn', { card: result.card, source });
        socket.to(ctx.room.code).emit('opponent_drew', {
          playerId: ctx.user.id,
          source,
          card: source === 'discard' ? result.card : { faceUp: false },
        });
        emitPersonalizedState(io, ctx.room, ctx.room.code);
      } catch (err) {
        log('draw_card_error', { error: err.message });
        socket.emit('error', { error: 'Error al robar carta' });
      }
    });

    // FIX 1: swap wrapped in try/catch, state always re-emitted on error
    socket.on('swap_drawn_with_own', ({ cardIndex }) => {
      try {
        const ctx = guard(socket, true);
        if (!ctx) return;

        if (cardIndex == null || typeof cardIndex !== 'number') {
          socket.emit('error', { error: 'Índice de carta inválido' }); return;
        }

        const result = ctx.room.engine.swapDrawnWithOwn(ctx.user.id, cardIndex);
        if (result.error) {
          socket.emit('error', { error: result.error });
          // Re-sync state so client doesn't get stuck
          emitPersonalizedState(io, ctx.room, ctx.room.code);
          return;
        }

        log('swap_drawn', { userId: ctx.user.id, roomCode: ctx.room.code, cardIndex });
        socket.to(ctx.room.code).emit('opponent_placed_card', {
          playerId: ctx.user.id,
          cardIdx: cardIndex,
          action: 'swap',
        });
        handleTurnResult(io, ctx.room, result);
      } catch (err) {
        log('swap_drawn_error', { error: err.message });
        socket.emit('error', { error: 'Error al intercambiar carta' });
        // Force re-sync on crash
        const room = roomManager.getRoomBySocket(socket.id);
        if (room?.engine) emitPersonalizedState(io, room, room.code);
      }
    });

    socket.on('discard_drawn_card', () => {
      try {
        const ctx = guard(socket, true);
        if (!ctx) return;

        const result = ctx.room.engine.discardDrawnCard(ctx.user.id);
        if (result.error) { socket.emit('error', { error: result.error }); return; }

        log('discard_drawn', { userId: ctx.user.id, roomCode: ctx.room.code });
        socket.emit('must_flip_card', {});
        io.to(ctx.room.code).emit('card_discarded', { playerId: ctx.user.id });
        emitPersonalizedState(io, ctx.room, ctx.room.code);
      } catch (err) {
        log('discard_drawn_error', { error: err.message });
        socket.emit('error', { error: 'Error al descartar' });
      }
    });

    socket.on('flip_own_card', ({ cardIndex }) => {
      try {
        const ctx = guard(socket, true);
        if (!ctx) return;

        if (cardIndex == null || typeof cardIndex !== 'number') {
          socket.emit('error', { error: 'Índice de carta inválido' }); return;
        }

        const result = ctx.room.engine.flipOwnCard(ctx.user.id, cardIndex);
        if (result.error) {
          socket.emit('error', { error: result.error });
          emitPersonalizedState(io, ctx.room, ctx.room.code);
          return;
        }

        log('flip_card', { userId: ctx.user.id, roomCode: ctx.room.code, cardIndex });
        socket.to(ctx.room.code).emit('opponent_placed_card', {
          playerId: ctx.user.id,
          cardIdx: cardIndex,
          action: 'flip',
        });
        handleTurnResult(io, ctx.room, result);
      } catch (err) {
        log('flip_card_error', { error: err.message });
        socket.emit('error', { error: 'Error al revelar carta' });
        const room = roomManager.getRoomBySocket(socket.id);
        if (room?.engine) emitPersonalizedState(io, room, room.code);
      }
    });

    socket.on('play_action', ({ action }) => {
      try {
        const ctx = guard(socket, true);
        if (!ctx) return;

        const result = ctx.room.engine.playActionCard(ctx.user.id, action);
        if (result.error) { socket.emit('error', { error: result.error }); return; }

        log('play_action', { userId: ctx.user.id, roomCode: ctx.room.code, action });
        io.to(ctx.room.code).emit('action_pending', {
          playerId: ctx.user.id,
          action,
          pendingAction: result.pendingAction,
        });
        emitPersonalizedState(io, ctx.room, ctx.room.code);
      } catch (err) {
        log('play_action_error', { error: err.message });
        socket.emit('error', { error: 'Error al jugar carta de acción' });
      }
    });

    socket.on('resolve_spy', ({ targetPlayerId, cardIndex }) => {
      try {
        const ctx = guard(socket, true);
        if (!ctx) return;

        const result = ctx.room.engine.resolveSpyAction(ctx.user.id, targetPlayerId, cardIndex);
        if (result.error) { socket.emit('error', { error: result.error }); return; }

        log('resolve_spy', { userId: ctx.user.id, targetPlayerId, cardIndex });
        socket.emit('spy_result', { card: result.spiedCard, targetPlayerId, cardIndex });
        socket.to(ctx.room.code).emit('spy_animation', {
          byPlayerId: ctx.user.id,
          byUsername: ctx.user.username,
          targetPlayerId,
          cardIndex,
        });
      } catch (err) {
        log('resolve_spy_error', { error: err.message });
        socket.emit('error', { error: 'Error al espiar' });
      }
    });

    socket.on('close_spy_modal', () => {
      try {
        const ctx = guard(socket, true);
        if (!ctx) return;

        const result = ctx.room.engine.closeSpyModal(ctx.user.id);
        if (result.error) { socket.emit('error', { error: result.error }); return; }

        io.to(ctx.room.code).emit('spy_used', { byPlayerId: ctx.user.id });
        handleTurnResult(io, ctx.room, result);
      } catch (err) {
        log('close_spy_error', { error: err.message });
        socket.emit('error', { error: 'Error al cerrar espionaje' });
        const room = roomManager.getRoomBySocket(socket.id);
        if (room?.engine) emitPersonalizedState(io, room, room.code);
      }
    });

    // FIX 2: cancel_action — rollback pendingAction, restore drawnCard
    socket.on('cancel_action', () => {
      try {
        const ctx = guard(socket, true);
        if (!ctx) return;

        const result = ctx.room.engine.cancelPendingAction(ctx.user.id);
        if (result.error) { socket.emit('error', { error: result.error }); return; }

        log('cancel_action', { userId: ctx.user.id, roomCode: ctx.room.code });
        // Notify everyone that the action was cancelled
        io.to(ctx.room.code).emit('action_cancelled', { playerId: ctx.user.id });
        emitPersonalizedState(io, ctx.room, ctx.room.code);
        // Re-send card_drawn so the cancelling player gets back to HOLDING_DRAW_CARD state
        if (result.restoredCard) {
          socket.emit('card_drawn', { card: result.restoredCard, source: result.restoredSource });
        }
      } catch (err) {
        log('cancel_action_error', { error: err.message });
        socket.emit('error', { error: 'Error al cancelar acción' });
      }
    });

    socket.on('resolve_swap', ({ myCardIndex, targetPlayerId, theirCardIndex }) => {
      try {
        const ctx = guard(socket, true);
        if (!ctx) return;

        const result = ctx.room.engine.resolveSwapAction(ctx.user.id, myCardIndex, targetPlayerId, theirCardIndex);
        if (result.error) { socket.emit('error', { error: result.error }); return; }

        log('resolve_swap', { userId: ctx.user.id, targetPlayerId, myCardIndex, theirCardIndex });
        io.to(ctx.room.code).emit('swap_done', {
          byPlayerId: ctx.user.id, targetPlayerId, myCardIndex, theirCardIndex,
        });
        handleTurnResult(io, ctx.room, result);
      } catch (err) {
        log('resolve_swap_error', { error: err.message });
        socket.emit('error', { error: 'Error al hacer swap' });
        const room = roomManager.getRoomBySocket(socket.id);
        if (room?.engine) emitPersonalizedState(io, room, room.code);
      }
    });

    socket.on('resolve_go_again', () => {
      try {
        const ctx = guard(socket, true);
        if (!ctx) return;

        const result = ctx.room.engine.resolveGoAgainAction(ctx.user.id);
        if (result.error) { socket.emit('error', { error: result.error }); return; }

        io.to(ctx.room.code).emit('go_again', { byPlayerId: ctx.user.id, count: result.goAgainCount });
        emitPersonalizedState(io, ctx.room, ctx.room.code);
      } catch (err) {
        log('go_again_error', { error: err.message });
        socket.emit('error', { error: 'Error al resolver go again' });
      }
    });

    socket.on('group_discard', ({ cardIndices }) => {
      try {
        const ctx = guard(socket, true);
        if (!ctx) return;

        if (!Array.isArray(cardIndices)) { socket.emit('error', { error: 'Índices inválidos' }); return; }

        const result = ctx.room.engine.attemptGroupDiscard(ctx.user.id, cardIndices);
        if (result.error && !result.groupInvalid) { socket.emit('error', { error: result.error }); return; }

        if (result.groupInvalid) {
          log('group_discard_penalty', { userId: ctx.user.id });
          io.to(ctx.room.code).emit('group_discard_penalty', { playerId: ctx.user.id });
          handleTurnResult(io, ctx.room, result);
          return;
        }

        log('group_discard', { userId: ctx.user.id, count: cardIndices.length });
        io.to(ctx.room.code).emit('group_discarded', { playerId: ctx.user.id, cardIndices });
        socket.emit('group_discard_ok', { newCard: result.drawnCard, newCardIndex: result.newCardIndex });
        handleTurnResult(io, ctx.room, result);
      } catch (err) {
        log('group_discard_error', { error: err.message });
        socket.emit('error', { error: 'Error al descartar grupo' });
        const room = roomManager.getRoomBySocket(socket.id);
        if (room?.engine) emitPersonalizedState(io, room, room.code);
      }
    });

    socket.on('call_arschmallows', () => {
      try {
        const ctx = guard(socket, true);
        if (!ctx) return;

        const result = ctx.room.engine.callArschmallows(ctx.user.id);
        if (result.error) { socket.emit('error', { error: result.error }); return; }

        log('arschmallows_called', { userId: ctx.user.id, username: ctx.user.username });
        io.to(ctx.room.code).emit('arschmallows_called', {
          byPlayerId: ctx.user.id,
          username: ctx.user.username,
          courtesyRound: true,
          callerIndex: result.callerIndex,
        });
        handleTurnResult(io, ctx.room, result);
      } catch (err) {
        log('arschmallows_error', { error: err.message });
        socket.emit('error', { error: 'Error al cantar Arschmallows' });
      }
    });

    socket.on('next_round', () => {
      try {
        const ctx = guard(socket, true);
        if (!ctx) return;
        if (ctx.room.hostId !== ctx.user.id) return;

        const lastResult = ctx.room._lastRoundResult;
        const result = ctx.room.engine.startNextRound(lastResult?.nextStartIndex ?? 0);
        if (result.error) { socket.emit('error', { error: result.error }); return; }

        if (result.gameOver) {
          stopTurnTimer(ctx.room.code);
          saveGameResult(ctx.room, result);
          ctx.room.phase = 'GAME_OVER';
          io.to(ctx.room.code).emit('game_over', {
            winner: result.winner,
            finalScores: result.finalScores,
          });
          return;
        }

        ctx.room.phase = 'PEEK';
        io.to(ctx.room.code).emit('round_started', { round: result.round });
        emitPersonalizedState(io, ctx.room, ctx.room.code);
        log('next_round', { roomCode: ctx.room.code, round: result.round });
      } catch (err) {
        log('next_round_error', { error: err.message });
        socket.emit('error', { error: 'Error al iniciar ronda' });
      }
    });

    socket.on('play_again', () => {
      try {
        const ctx = guard(socket);
        if (!ctx) return;
        ctx.room.phase = 'LOBBY';
        ctx.room.players.forEach(p => { p.ready = false; });
        ctx.room.engine = null;
        io.to(ctx.room.code).emit('back_to_lobby', { room: sanitizeRoom(ctx.room) });
        log('play_again', { roomCode: ctx.room.code });
      } catch (err) {
        log('play_again_error', { error: err.message });
      }
    });

    // ── Emotes ──────────────────────────────────────────────────────────────
    socket.on('emote', ({ emoteId }) => {
      try {
        const ctx = guard(socket);
        if (!ctx) return;
        const VALID = ['laugh','wow','sad','angry','wink','kiss','cool','fire','gg','think','skull','marshmallow'];
        if (!VALID.includes(emoteId)) return;
        io.to(ctx.room.code).emit('emote', {
          playerId: ctx.user.id,
          username: ctx.user.username,
          emoteId,
        });
      } catch (err) {
        log('emote_error', { error: err.message });
      }
    });

    // ── Disconnect ─────────────────────────────────────────────────────────
    socket.on('disconnect', () => {
      log('socket_disconnected', { socketId: socket.id });
      handleDisconnect(socket);
    });

    function handleDisconnect(socket) {
      try {
        const result = roomManager.leaveRoom(socket.id);
        roomManager.unregisterUser(socket.id);
        if (!result || result.disbanded) return;
        const room = result.room;
        if (!room) return;
        const user = roomManager.getUserBySocket(socket.id) || {};
        io.to(result.roomCode).emit('player_disconnected', {
          playerId: user.id,
          username: user.username,
          room: sanitizeRoom(room),
        });
      } catch (err) {
        log('disconnect_error', { error: err.message });
      }
    }
  });
};

function sanitizeRoom(room) {
  return {
    code: room.code,
    hostId: room.hostId,
    phase: room.phase,
    players: room.players.map(p => ({
      id: p.id,
      username: p.username,
      avatar: p.avatar,
      ready: p.ready,
      connected: p.connected !== false,
    })),
  };
}
