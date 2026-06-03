import { useState, useEffect, useRef, Component } from 'react';
import { useAuth } from '../../context/AuthContext';
import { GameCard } from './GameCard';
import { TurnTimer } from './TurnTimer';
import { playSound } from '../../utils/sounds';
import './GameBoard.css';

const FLOW = {
  IDLE: 'idle',
  HOLDING_DRAW_CARD: 'holding',
  CONFIRM_SWAP: 'confirm_swap',
  CONFIRM_DISCARD: 'confirm_discard',
  MUST_FLIP: 'must_flip',
  CONFIRM_FLIP: 'confirm_flip',
  GROUP_SELECT: 'group_select',
  SPY_SELECT: 'spy_select',
  SWAP_MY_SELECT: 'swap_my_select',
  SWAP_THEIR_SELECT: 'swap_their_select',
  SWAP_CONFIRM: 'swap_confirm',
};

// ── Error Boundary: catches render crashes so the board never goes blank ──────
class GameBoardErrorBoundary extends Component {
  constructor(props) { super(props); this.state = { error: null }; }
  static getDerivedStateFromError(error) { return { error }; }
  componentDidCatch(err) { console.error('[GameBoard] render error:', err); }
  render() {
    if (this.state.error) {
      return (
        <div className="board-error-fallback">
          <p>😵 Algo salió mal en el tablero</p>
          <p className="board-error-detail">{String(this.state.error)}</p>
          <button className="btn btn-primary btn-sm" onClick={() => this.setState({ error: null })}>
            🔄 Reintentar
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

export function GameBoard(props) {
  return (
    <GameBoardErrorBoundary>
      <GameBoardInner {...props} />
    </GameBoardErrorBoundary>
  );
}

function GameBoardInner({ socket, gameState, roomCode, onToast }) {
  const { user } = useAuth();
  const [flow, setFlow] = useState(FLOW.IDLE);
  const [drawnCard, setDrawnCard] = useState(null);
  const [drawnSource, setDrawnSource] = useState(null);
  const [selectedMy, setSelectedMy] = useState(null);
  const [selectedTheir, setSelectedTheir] = useState(null);
  const [spiedCard, setSpiedCard] = useState(null);
  const [groupIndices, setGroupIndices] = useState([]);
  const [actionLog, setActionLog] = useState([]);
  const [spyAnim, setSpyAnim] = useState(null);
  const [swapAnim, setSwapAnim] = useState(null);
  const [swapFlash, setSwapFlash] = useState(null);
  const [discardFlash, setDiscardFlash] = useState(false);
  const [drawFlash, setDrawFlash] = useState(null);
  const [floatingDraw, setFloatingDraw] = useState(null);

  const myPlayer = gameState?.players?.find(p => p.id === user?.id);
  const myIndex = gameState?.players?.findIndex(p => p.id === user?.id);
  const isMyTurn = gameState?.currentPlayerIndex === myIndex;
  const currentPlayer = gameState?.players?.[gameState?.currentPlayerIndex];
  const phase = gameState?.phase;

  useEffect(() => {
    if (!socket) return;
    socket.on('card_drawn', ({ card, source }) => {
      setDrawnCard(card); setDrawnSource(source);
      setFlow(FLOW.HOLDING_DRAW_CARD); playSound('cardDraw');
    });
    socket.on('must_flip_card', () => {
      setDrawnCard(null); setDrawnSource(null); setFlow(FLOW.MUST_FLIP);
    });
    socket.on('spy_result', ({ card }) => {
      setSpiedCard({ ...card, faceUp: true }); playSound('spy'); resetFlow();
    });
    socket.on('spy_animation', ({ targetPlayerId, cardIndex }) => {
      setSpyAnim({ targetPlayerId, cardIndex });
    });
    socket.on('spy_used', () => { setSpyAnim(null); addLog('👁 Espionaje completado'); });
    socket.on('action_pending', ({ action, playerId }) => {
      addLog(`🎴 ${nameOf(playerId)} jugó ${action}`);
    });
    socket.on('swap_done', ({ byPlayerId, targetPlayerId, myCardIndex, theirCardIndex }) => {
      playSound('swap');
      setSwapAnim({ p1Id: byPlayerId, p1Idx: myCardIndex, p2Id: targetPlayerId, p2Idx: theirCardIndex });
      setTimeout(() => setSwapAnim(null), 3000);
      addLog(`🔄 ${nameOf(byPlayerId)} ↔ ${nameOf(targetPlayerId)}`);
    });
    socket.on('go_again', ({ byPlayerId }) => {
      addLog(`⚡ ${nameOf(byPlayerId)} juega de nuevo!`);
    });
    socket.on('arschmallows_called', ({ username }) => {
      playSound('arschmallows'); addLog(`🍡 ${username} cantó ARSCHMALLOWS!`);
    });
    socket.on('turn_timeout', () => {
      if (isMyTurn) onToast?.('⏱ Tiempo agotado!', 'error');
      resetFlow(); setDrawFlash(null); setFloatingDraw(null);
    });
    socket.on('turn_changed', () => {
      resetFlow(); setDrawFlash(null); setFloatingDraw(null);
    });
    socket.on('action_cancelled', ({ playerId }) => {
      // If another player somehow triggered a cancel (shouldn't happen), just re-sync
      addLog(`↩ Acción cancelada`);
    });
    socket.on('opponent_drew', ({ playerId, source }) => {
      setDrawFlash({ source, playerId });
      setFloatingDraw({ source, playerName: nameOf(playerId) });
      addLog(source === 'discard' ? `📤 ${nameOf(playerId)} tomó del descarte` : `🃏 ${nameOf(playerId)} tomó del mazo`);
    });
    socket.on('opponent_placed_card', ({ playerId, cardIdx, action }) => {
      setDrawFlash(null); setFloatingDraw(null);
      if (action === 'swap') {
        setSwapFlash({ playerId, cardIdx });
        setTimeout(() => setSwapFlash(null), 2500);
      } else {
        setDiscardFlash(true);
        setTimeout(() => setDiscardFlash(false), 1500);
      }
    });
    socket.on('group_discarded', ({ playerId }) => addLog(`🃏 ${nameOf(playerId)} descartó un grupo`));
    socket.on('group_discard_penalty', ({ playerId }) => {
      if (playerId === user.id) onToast?.('❌ Grupo inválido — carta de penalización', 'error', 3500);
      else addLog(`❌ ${nameOf(playerId)} falló grupo`);
    });

    return () => {
      ['card_drawn','must_flip_card','spy_result','spy_animation','spy_used',
       'action_pending','swap_done','go_again','arschmallows_called',
       'turn_timeout','turn_changed','opponent_drew','opponent_placed_card',
       'group_discarded','group_discard_penalty','action_cancelled'].forEach(e => socket.off(e));
    };
  }, [socket, isMyTurn, gameState]);

  useEffect(() => {
    if (isMyTurn && phase === 'PLAYING') {
      playSound('yourTurn');
      onToast?.('⚡ Tu turno!', 'info', 2000);
    }
  }, [gameState?.currentPlayerIndex]);

  function addLog(msg) { setActionLog(prev => [msg, ...prev].slice(0, 5)); }
  function nameOf(id) { return gameState?.players?.find(p => p.id === id)?.username || '?'; }
  function resetFlow() {
    setFlow(FLOW.IDLE); setDrawnCard(null); setDrawnSource(null);
    setSelectedMy(null); setSelectedTheir(null); setGroupIndices([]);
  }

  // ── Actions ──────────────────────────────────────────────────────────────
  function handlePileClick(source) {
    if (!isMyTurn) return;
    if (flow === FLOW.HOLDING_DRAW_CARD && source === 'discard') { setFlow(FLOW.CONFIRM_DISCARD); return; }
    if (flow === FLOW.IDLE) socket?.emit('draw_card', { source });
  }
  function confirmDiscard() {
    socket?.emit('discard_drawn_card');
    setFlow(FLOW.MUST_FLIP); setDrawnCard(null); setDrawnSource(null);
  }
  function confirmSwapDrawn() {
    if (selectedMy === null) return;
    socket?.emit('swap_drawn_with_own', { cardIndex: selectedMy });
    playSound('cardFlip'); resetFlow();
  }
  function confirmFlip() {
    if (selectedMy === null) return;
    socket?.emit('flip_own_card', { cardIndex: selectedMy });
    playSound('cardFlip'); resetFlow();
  }
  function useActionCard() {
    if (!drawnCard || drawnCard.type !== 'ACTION') return;
    socket?.emit('play_action', { action: drawnCard.action });
    const action = drawnCard.action;
    setDrawnCard(null); setDrawnSource(null);
    if (action === 'SPY') setFlow(FLOW.SPY_SELECT);
    else if (action === 'SWAP') { setSelectedMy(null); setSelectedTheir(null); setFlow(FLOW.SWAP_MY_SELECT); }
    else { socket?.emit('resolve_go_again'); resetFlow(); }
  }
  function handleSpySelect(pId, idx) { setSelectedTheir({ playerId: pId, idx }); }
  function confirmSpy() {
    if (!selectedTheir) return;
    socket?.emit('resolve_spy', { targetPlayerId: selectedTheir.playerId, cardIndex: selectedTheir.idx });
    setSelectedTheir(null);
  }
  function handleSwapMySelect(idx) { setSelectedMy(idx); setSelectedTheir(null); setFlow(FLOW.SWAP_THEIR_SELECT); }
  function handleSwapTheirSelect(pId, idx) { setSelectedTheir({ playerId: pId, idx }); setFlow(FLOW.SWAP_CONFIRM); }
  function confirmSwap() {
    socket?.emit('resolve_swap', { myCardIndex: selectedMy, targetPlayerId: selectedTheir.playerId, theirCardIndex: selectedTheir.idx });
    resetFlow();
  }
  function toggleGroupCard(idx) {
    setGroupIndices(prev => prev.includes(idx) ? prev.filter(i => i !== idx) : [...prev, idx]);
  }
  function confirmGroupDiscard() {
    if (groupIndices.length < 2) { onToast?.('Selecciona al menos 2 cartas', 'error'); return; }
    socket?.emit('group_discard', { cardIndices: groupIndices }); resetFlow();
  }
  // FIX 2: Cancel SPY/SWAP — tells server to rollback pending action
  function cancelAction() {
    socket?.emit('cancel_action');
    resetFlow();
  }
  function callArschmallows() {
    if (!isMyTurn || flow !== FLOW.IDLE || drawnCard || gameState?.callerIndex != null) return;
    socket?.emit('call_arschmallows'); playSound('arschmallows');
  }

  // ── Card click routing ───────────────────────────────────────────────────
  function handleMyCardClick(idx) {
    if (!isMyTurn) return;
    const card = myPlayer?.cards?.[idx];
    if (!card || card.faceUp) return;
    if (flow === FLOW.HOLDING_DRAW_CARD) { setSelectedMy(idx); setFlow(FLOW.CONFIRM_SWAP); }
    else if (flow === FLOW.CONFIRM_SWAP) { setSelectedMy(idx); }
    else if (flow === FLOW.MUST_FLIP) { setSelectedMy(idx); setFlow(FLOW.CONFIRM_FLIP); }
    else if (flow === FLOW.CONFIRM_FLIP) { setSelectedMy(idx); }
    else if (flow === FLOW.GROUP_SELECT) toggleGroupCard(idx);
    else if ([FLOW.SWAP_MY_SELECT, FLOW.SWAP_THEIR_SELECT, FLOW.SWAP_CONFIRM].includes(flow)) handleSwapMySelect(idx);
    else if (flow === FLOW.SPY_SELECT) handleSpySelect(user.id, idx);
  }
  function handleOpponentCardClick(idx, player) {
    if (!isMyTurn) return;
    const card = player?.cards?.[idx];
    if (!card || card.faceUp) return;
    if (flow === FLOW.SPY_SELECT) handleSpySelect(player.id, idx);
    else if ([FLOW.SWAP_THEIR_SELECT, FLOW.SWAP_CONFIRM].includes(flow)) handleSwapTheirSelect(player.id, idx);
  }

  function getMySelectable() {
    if (!isMyTurn || !myPlayer) return [];
    const fd = myPlayer.cards?.map((c, i) => !c.faceUp ? i : null).filter(i => i !== null) || [];
    const active = [FLOW.HOLDING_DRAW_CARD, FLOW.CONFIRM_SWAP, FLOW.MUST_FLIP, FLOW.CONFIRM_FLIP,
                    FLOW.GROUP_SELECT, FLOW.SWAP_MY_SELECT, FLOW.SWAP_THEIR_SELECT, FLOW.SWAP_CONFIRM, FLOW.SPY_SELECT];
    return active.includes(flow) ? fd : [];
  }
  function getOpponentSelectable(player) {
    if (!isMyTurn) return [];
    const fd = player.cards?.map((c, i) => !c.faceUp ? i : null).filter(i => i !== null) || [];
    return [FLOW.SPY_SELECT, FLOW.SWAP_THEIR_SELECT, FLOW.SWAP_CONFIRM].includes(flow) ? fd : [];
  }

  function getHint() {
    const ga = gameState?.goAgainCount > 0 ? ` ⚡×${gameState.goAgainCount}` : '';
    if (!isMyTurn) return `Turno de ${currentPlayer?.username || '...'}`;
    if (flow === FLOW.IDLE) return `Toca el mazo o el descarte${ga}`;
    if (flow === FLOW.HOLDING_DRAW_CARD) {
      if (drawnCard?.type === 'ACTION') return `🎴 ${drawnCard.action} — Úsala o intercámbiala`;
      return 'Elige tu carta para intercambiar, o descarta';
    }
    if (flow === FLOW.CONFIRM_DISCARD) return '¿Descartar esta carta?';
    if (flow === FLOW.CONFIRM_SWAP) return selectedMy !== null ? '✓ Confirma el intercambio' : 'Elige tu carta';
    if (flow === FLOW.MUST_FLIP) return 'Revela una carta de tu mano';
    if (flow === FLOW.CONFIRM_FLIP) return '✓ Confirma revelar';
    if (flow === FLOW.GROUP_SELECT) return `${groupIndices.length} sel. — 3+ mismo valor ó 2+ acción`;
    if (flow === FLOW.SPY_SELECT) return selectedTheir ? '✓ Confirma espiar' : '👁 Toca cualquier carta boca abajo';
    if (flow === FLOW.SWAP_MY_SELECT) return '🔄 Elige TU carta';
    if (flow === FLOW.SWAP_THEIR_SELECT) return '🔄 Elige carta de un rival';
    if (flow === FLOW.SWAP_CONFIRM) return '✓ Confirma el SWAP';
    return '';
  }

  if (!gameState) return <div className="peek-phase"><div className="peek-title"><h2>⏳ Conectando...</h2></div></div>;
  if (phase === 'PEEK') return <PeekPhase socket={socket} gameState={gameState} myPlayer={myPlayer} />;

  const opponents = gameState?.players?.filter(p => p.id !== user?.id) || [];
  const drawPileGlowing = drawFlash?.source === 'draw';
  const discardPileGlowing = drawFlash?.source === 'discard';

  // ── Distribuir rivales: 1 arriba, laterales ─────────────────────────────
  // Layout exacto: fila-top (1 centrado) + fila-mid (left | centro | right)
  // n=1: top=1, left=0, right=0
  // n=2: top=1, left=0, right=1
  // n=3: top=1, left=1, right=1
  // n=4: top=2, left=1, right=1
  // n=5: top=3, left=1, right=1
  function distributeOpponents(opps) {
    const n = opps.length;
    if (n === 0) return { topRow: [], left: [], right: [] };
    if (n === 1) return { topRow: [opps[0]], left: [], right: [] };
    if (n === 2) return { topRow: [opps[0]], left: [], right: [opps[1]] };
    if (n === 3) return { topRow: [opps[1]], left: [opps[0]], right: [opps[2]] };
    if (n === 4) return { topRow: [opps[1], opps[2]], left: [opps[0]], right: [opps[3]] };
    return { topRow: [opps[1], opps[2], opps[3]], left: [opps[0]], right: [opps[4]] };
  }

  const { topRow, left, right } = distributeOpponents(opponents);

  // ── Render grilla de cartas del rival ────────────────────────────────────
  function renderOppCards(player) {
    const cards = player?.cards || [];
    const n = cards.length;
    const cols = n <= 2 ? n : n <= 4 ? 2 : 3;
    const isSelectable = [FLOW.SPY_SELECT, FLOW.SWAP_THEIR_SELECT, FLOW.SWAP_CONFIRM].includes(flow);
    return (
      <div className="opp-card-grid" style={{ '--opp-cols': cols }}>
        {cards.map((card, i) => {
          const isSpy    = spyAnim?.targetPlayerId === player.id && spyAnim.cardIndex === i;
          const isSwap   = swapAnim && ((swapAnim.p1Id === player.id && swapAnim.p1Idx === i) || (swapAnim.p2Id === player.id && swapAnim.p2Idx === i));
          const isLanded = swapFlash?.playerId === player.id && swapFlash.cardIdx === i;
          const isSel    = selectedTheir?.playerId === player.id && selectedTheir.idx === i;
          let cls = 'card-wrap';
          if (isSpy) cls += ' card-spy-glow';
          else if (isSwap) cls += ' card-swap-glow';
          else if (isLanded) cls += ' card-swap-landed';
          else if (isSel) cls += ' card-selected-glow';
          return (
            <div key={card.id || i} className={cls} onClick={() => handleOpponentCardClick(i, player)}>
              {isSpy  && <div className="card-overlay-icon spy-eye">👁</div>}
              {isSwap && <div className="card-overlay-icon swap-label">SWAP</div>}
              <GameCard card={card} size="sm" selectable={isSelectable && !card.faceUp} />
            </div>
          );
        })}
      </div>
    );
  }

  // ── Render panel completo de un rival ─────────────────────────────────────
  function renderOpp(player, side) {
    const isActive   = gameState?.players?.[gameState?.currentPlayerIndex]?.id === player.id;
    const isSelectable = [FLOW.SPY_SELECT, FLOW.SWAP_THEIR_SELECT, FLOW.SWAP_CONFIRM].includes(flow);
    return (
      <div key={player.id}
        className={`opp-panel opp-${side} ${isActive ? 'opp-active' : ''} ${isSelectable ? 'opp-selectable' : ''}`}>
        <div className="opp-info">
          <span className="opp-name">{player.username}</span>
          <span className="opp-score">{player.totalScore ?? 0}pts</span>
          {isActive && <span className="opp-turn-badge">⚡</span>}
        </div>
        {renderOppCards(player)}
      </div>
    );
  }

  return (
    <div className="game-board">

      {/* ── 1. Header ──────────────────────────────────────────────────────── */}
      <div className="game-header">
        <span className="round-badge">R {gameState?.round || 1}/6</span>
        {gameState?.callerIndex != null && <span className="courtesy-badge">🍡 Cortesía</span>}
        {gameState?.goAgainCount > 0 && <span className="goagain-badge">⚡×{gameState.goAgainCount}</span>}
        {phase === 'PLAYING' && (
          <TurnTimer turnStartedAt={gameState?.turnStartedAt} timeLimit={gameState?.turnTimeLimit || 45} isMyTurn={isMyTurn} />
        )}
        <div className="action-log">{actionLog[0] && <span className="log-entry">{actionLog[0]}</span>}</div>
      </div>

      {/* ── 2. Arena ───────────────────────────────────────────────────────── */}
      <div className="arena">

        {/* Fila A: rival top (centrado) */}
        {topRow.length > 0 && (
          <div className={`arena-top-row ${topRow.length > 1 ? 'multi' : ''}`}>
            {topRow.map(p => renderOpp(p, 'top'))}
          </div>
        )}

        {/* Fila B: left | mesa central | right */}
        <div className="arena-mid-row">

          {/* Columna izquierda */}
          {left.length > 0 && (
            <div className="arena-left">
              {left.map(p => renderOpp(p, 'side'))}
            </div>
          )}

          {/* Mesa central */}
          <div className="arena-center">
            <div className="table-center">
              <div className="table-piles">
                {/* Mazo */}
                <div className="pile-area" onClick={() => handlePileClick('draw')}>
                  <div className={`pile draw-pile ${isMyTurn && flow === FLOW.IDLE ? 'pile-clickable' : ''} ${drawPileGlowing ? 'pile-flash-yellow' : ''} ${flow === FLOW.HOLDING_DRAW_CARD ? 'pile-dim' : ''}`}>
                    <span className="pile-emoji">🃏</span>
                    <span className="pile-count">{gameState?.drawPileCount || 0}</span>
                  </div>
                  <span className="pile-label">Mazo</span>
                </div>

                {/* Carta robada */}
                {drawnCard ? (
                  <div className="drawn-card-area">
                    <div className="drawn-card-glow"><GameCard card={drawnCard} size="md" /></div>
                    {drawnCard.type === 'ACTION' && (
                      <button className="btn btn-primary btn-sm drawn-action-btn" onClick={useActionCard}>
                        ⚡ Usar {drawnCard.action}
                      </button>
                    )}
                  </div>
                ) : (
                  <div className="drawn-card-placeholder" />
                )}

                {/* Descarte */}
                <div className="pile-area" onClick={() => handlePileClick('discard')}>
                  <div className={`pile discard-pile ${isMyTurn && flow === FLOW.IDLE && gameState?.topDiscard ? 'pile-clickable' : ''} ${isMyTurn && flow === FLOW.HOLDING_DRAW_CARD ? 'pile-clickable-discard' : ''} ${discardPileGlowing ? 'pile-flash-yellow' : ''} ${discardFlash ? 'pile-flash-red' : ''}`}>
                    {gameState?.topDiscard ? <GameCard card={gameState.topDiscard} size="sm" /> : <span className="pile-emoji">⬜</span>}
                  </div>
                  <span className="pile-label">Descarte</span>
                </div>
              </div>

              {/* Floating draw notification */}
              {floatingDraw && (
                <div className={`floating-draw-anim floating-draw-${floatingDraw.source}`}>
                  <span className="floating-draw-card">🃏</span>
                  <span className="floating-draw-text">{floatingDraw.playerName} tiene una carta</span>
                </div>
              )}
            </div>
          </div>

          {/* Columna derecha */}
          {right.length > 0 && (
            <div className="arena-right">
              {right.map(p => renderOpp(p, 'side'))}
            </div>
          )}
        </div>
      </div>

      {/* ── 3. Hint bar ────────────────────────────────────────────────────── */}
      <div className={`hint-bar ${isMyTurn ? 'my-turn' : ''}`}>{getHint()}</div>

      {/* ── 4. Botones de acción ───────────────────────────────────────────── */}
      <div className="my-actions">
        {isMyTurn && flow === FLOW.IDLE && (
          <>
            {gameState?.callerIndex == null && (
              <button className="btn btn-primary arschmallows-btn" onClick={callArschmallows}>🍡 ¡Arschmallows!</button>
            )}
            <button className="btn btn-ghost btn-sm" onClick={() => { setFlow(FLOW.GROUP_SELECT); setGroupIndices([]); }}>🃏 Grupo</button>
          </>
        )}
        {isMyTurn && flow === FLOW.CONFIRM_DISCARD && (
          <div className="confirm-bar">
            <span className="confirm-hint">¿Descartar?</span>
            <button className="btn btn-danger btn-sm" onClick={confirmDiscard}>✓ Sí</button>
            <button className="btn btn-ghost btn-sm" onClick={() => setFlow(FLOW.HOLDING_DRAW_CARD)}>✗ No</button>
          </div>
        )}
        {isMyTurn && flow === FLOW.CONFIRM_SWAP && selectedMy !== null && (
          <div className="confirm-bar">
            <button className="btn btn-primary btn-sm" onClick={confirmSwapDrawn}>↔ Intercambiar #{selectedMy + 1}</button>
            <button className="btn btn-ghost btn-sm" onClick={() => { setSelectedMy(null); setFlow(FLOW.HOLDING_DRAW_CARD); }}>✗ Cambiar</button>
          </div>
        )}
        {isMyTurn && flow === FLOW.CONFIRM_FLIP && selectedMy !== null && (
          <div className="confirm-bar">
            <button className="btn btn-primary btn-sm" onClick={confirmFlip}>👁 Revelar #{selectedMy + 1}</button>
            <button className="btn btn-ghost btn-sm" onClick={() => { setSelectedMy(null); setFlow(FLOW.MUST_FLIP); }}>✗ Cambiar</button>
          </div>
        )}
        {isMyTurn && flow === FLOW.GROUP_SELECT && (
          <div className="confirm-bar">
            <span className="confirm-count">{groupIndices.length}</span>
            <button className="btn btn-primary btn-sm" onClick={confirmGroupDiscard} disabled={groupIndices.length < 2}>✓ Descartar</button>
            <button className="btn btn-ghost btn-sm" onClick={resetFlow}>✗ Cancelar</button>
          </div>
        )}
        {isMyTurn && flow === FLOW.SPY_SELECT && (
          <div className="confirm-bar">
            {selectedTheir && <button className="btn btn-primary btn-sm" onClick={confirmSpy}>👁 Espiar</button>}
            <button className="btn btn-ghost btn-sm" onClick={() => { setSelectedTheir(null); if (!selectedTheir) cancelAction(); }}>
              {selectedTheir ? '✗ Cambiar' : '✗ Cancelar'}
            </button>
          </div>
        )}
        {isMyTurn && [FLOW.SWAP_MY_SELECT, FLOW.SWAP_THEIR_SELECT, FLOW.SWAP_CONFIRM].includes(flow) && (
          <div className="confirm-bar">
            <span className="swap-status">
              {selectedMy !== null ? `✓ tuya (${selectedMy + 1})` : '…tuya'} 🔄 {selectedTheir !== null ? '✓ rival' : '…rival'}
            </span>
            {selectedMy !== null && selectedTheir !== null && (
              <button className="btn btn-primary btn-sm" onClick={confirmSwap}>🔄 ¡Confirmar!</button>
            )}
            <button className="btn btn-ghost btn-sm" onClick={cancelAction}>✗ Cancelar</button>
          </div>
        )}
      </div>

      {/* ── 5. Mi mano ─────────────────────────────────────────────────────── */}
      <div className="my-area">
        <div className="my-area-header">
          <span className="my-name">{myPlayer?.username || user?.username} <span className="my-you">(tú)</span></span>
          <span className="my-score">{myPlayer?.totalScore ?? 0} pts</span>
          {isMyTurn && <span className="my-turn-indicator">⚡ Tu turno</span>}
        </div>
        <div className="my-cards" style={{
          '--my-cols': (() => { const n = myPlayer?.cards?.length || 6; return n <= 2 ? n : n <= 4 ? 2 : 3; })()
        }}>
          {myPlayer?.cards?.map((card, i) => {
            const isSelected  = selectedMy === i || groupIndices.includes(i);
            const isSpy       = spyAnim?.targetPlayerId === user?.id && spyAnim.cardIndex === i;
            const isSwap      = swapAnim && (swapAnim.p1Id === user?.id && swapAnim.p1Idx === i || swapAnim.p2Id === user?.id && swapAnim.p2Idx === i);
            const isLanded    = swapFlash?.playerId === user?.id && swapFlash.cardIdx === i;
            const isSelectable = getMySelectable().includes(i);
            let cls = 'card-wrap';
            if (isSpy) cls += ' card-spy-glow';
            else if (isSwap) cls += ' card-swap-glow';
            else if (isLanded) cls += ' card-swap-landed';
            else if (isSelected) cls += ' card-selected-glow';
            return (
              <div key={card.id || i} className={cls} onClick={() => handleMyCardClick(i)}>
                {isSpy  && <div className="card-overlay-icon spy-eye">👁</div>}
                {isSwap && <div className="card-overlay-icon swap-label">SWAP</div>}
                <GameCard card={card} size="md" selectable={isSelectable} selected={isSelected} />
              </div>
            );
          })}
        </div>
      </div>

      {/* ── SPY modal ──────────────────────────────────────────────────────── */}
      {spiedCard && (
        <div className="spy-popup">
          <div className="spy-popup-inner">
            <p className="spy-popup-title">👁 Solo tú puedes ver esto</p>
            <p style={{ fontSize: '0.72rem', color: 'var(--text-muted)', marginTop: '-8px' }}>Los demás esperan</p>
            <GameCard card={spiedCard} size="lg" />
            <button className="btn btn-primary btn-sm" onClick={() => { setSpiedCard(null); socket?.emit('close_spy_modal'); }}>✓ Listo</button>
          </div>
        </div>
      )}

      <EmotePicker socket={socket} gameState={gameState} userId={user?.id} />
    </div>
  );
}

// ── Peek Phase ────────────────────────────────────────────────────────────────
function PeekPhase({ socket, gameState, myPlayer }) {
  const [peekedCards, setPeekedCards] = useState({});
  const [confirmed, setConfirmed] = useState(false);
  function peekCard(idx) {
    if (Object.keys(peekedCards).length >= 2 || peekedCards[idx]) return;
    socket?.emit('peek_card', { cardIndex: idx });
    socket?.once('card_peeked', ({ card, index }) => setPeekedCards(prev => ({ ...prev, [index]: card })));
  }
  const waitingCount = gameState?.players?.filter(p => !p.peekConfirmed).length || 0;
  return (
    <div className="peek-phase">
      <div className="peek-title"><h2>👀 Mira 2 de tus cartas</h2><p>¡Recuérdalas bien!</p></div>
      <div className="peek-cards">
        {myPlayer?.cards?.map((card, i) => (
          <div key={i} className={`peek-card-wrap ${peekedCards[i] ? 'peeked' : ''} ${Object.keys(peekedCards).length >= 2 && !peekedCards[i] ? 'disabled' : ''}`}
            onClick={() => !confirmed && peekCard(i)}>
            <GameCard card={peekedCards[i] ? { ...peekedCards[i], faceUp: true } : card} size="lg" peeked={!!peekedCards[i]} />
          </div>
        ))}
      </div>
      {!confirmed
        ? <button className="btn btn-primary btn-lg" onClick={() => { socket?.emit('confirm_peek'); setConfirmed(true); }} disabled={Object.keys(peekedCards).length < 2}>✓ ¡Las recuerdo!</button>
        : <div className="waiting-text">⏳ Esperando a {waitingCount}...</div>}
    </div>
  );
}

// ── Emote Picker ──────────────────────────────────────────────────────────────
const EMOTES = [
  { id: 'laugh', emoji: '😂' }, { id: 'wow', emoji: '😮' }, { id: 'sad', emoji: '😢' },
  { id: 'angry', emoji: '😡' }, { id: 'cool', emoji: '😎' }, { id: 'fire', emoji: '🔥' },
  { id: 'gg', emoji: '🏆' }, { id: 'skull', emoji: '💀' }, { id: 'marshmallow', emoji: '🍡' },
];
function EmotePicker({ socket, gameState, userId }) {
  const [open, setOpen] = useState(false);
  const [bubbles, setBubbles] = useState([]);
  const [cooldown, setCooldown] = useState(false);
  const cdRef = useRef(false);
  useEffect(() => {
    if (!socket) return;
    socket.on('emote', ({ playerId, username, emoteId }) => {
      const e = EMOTES.find(x => x.id === emoteId);
      if (!e) return;
      const id = `${playerId}_${Date.now()}`;
      setBubbles(prev => [...prev, { id, playerId, username, emoji: e.emoji }]);
      setTimeout(() => setBubbles(prev => prev.filter(b => b.id !== id)), 3500);
    });
    return () => socket.off('emote');
  }, [socket]);
  function sendEmote(emoteId) {
    if (cdRef.current) return;
    socket?.emit('emote', { emoteId });
    setOpen(false);
    cdRef.current = true; setCooldown(true);
    setTimeout(() => { cdRef.current = false; setCooldown(false); }, 3000);
  }
  return (
    <>
      {bubbles.map((b, i) => (
        <div key={b.id} className="emote-bubble" style={b.playerId === userId ? { bottom: '160px', right: `${70 + i * 55}px` } : { top: `${90 + i * 8}px`, left: `${25 + (i % 3) * 65}px` }}>
          <span className="emote-bubble-emoji">{b.emoji}</span>
          <span className="emote-bubble-name">{b.username}</span>
        </div>
      ))}
      <button className={`emote-trigger-btn ${cooldown ? 'cooldown' : ''}`} onClick={() => setOpen(o => !o)}>{cooldown ? '⏳' : '😄'}</button>
      {open && <div className="emote-panel">{EMOTES.map(e => <button key={e.id} className="emote-option" onClick={() => sendEmote(e.id)}>{e.emoji}</button>)}</div>}
    </>
  );
}
