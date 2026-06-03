import { GameCard } from './GameCard';
import './PlayerArea.css';

// PlayerArea ahora solo se usa para MI mano (la lógica de render de rivales
// se movió al GameBoard con opp-panel). Se mantiene por compatibilidad
// con PeekPhase si se necesitara en el futuro.
export function PlayerArea({
  player, isCurrentPlayer, isMe, onCardClick,
  selectableIndices = [], selectedIndex, groupIndices = [],
  spyHighlight = null, swapHighlight = null, swapLandedIdx = null
}) {
  const cols = (() => {
    const n = player.cards?.length || 6;
    if (n <= 2) return n;
    if (n <= 4) return Math.ceil(n / 2);
    return 3;
  })();

  return (
    <div className={`player-area ${isCurrentPlayer ? 'active' : ''} ${isMe ? 'me' : ''}`}>
      <div className="player-cards" style={{ '--cols': cols }}>
        {player.cards?.map((card, i) => {
          const isSelected  = selectedIndex === i || groupIndices.includes(i);
          const isSpy       = spyHighlight === i;
          const isSwap      = swapHighlight === i;
          const isLanded    = swapLandedIdx === i;

          let wrapClass = 'card-wrap';
          let overlayIcon = null;

          if (isSpy)        { wrapClass += ' card-spy-glow';    overlayIcon = <div className="card-overlay-icon spy-eye">👁</div>; }
          else if (isSwap)  { wrapClass += ' card-swap-glow';   overlayIcon = <div className="card-overlay-icon swap-label">SWAP</div>; }
          else if (isLanded){ wrapClass += ' card-swap-landed'; overlayIcon = <div className="card-overlay-icon swap-landed-label">↓ aquí</div>; }
          else if (isSelected){ wrapClass += ' card-selected-glow'; }

          return (
            <div key={card.id || i} className={wrapClass}>
              {overlayIcon}
              <GameCard
                card={card}
                size="md"
                peeked={card.peeked}
                selectable={selectableIndices.includes(i)}
                onClick={() => onCardClick && onCardClick(i, player)}
              />
            </div>
          );
        })}
      </div>
    </div>
  );
}
