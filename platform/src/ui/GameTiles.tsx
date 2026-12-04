/**
 * 选游戏的卡片：大厅里点一张直接开桌，房间里房主点一张换游戏。
 * 以前是下拉框，有朋友以为只有斗地主（2026-12-04 Owner 反馈），所以把所有游戏都摊开。
 */
import type { AnyGameDef } from '@couju/sdk';

export function playersText(p: { min: number; max: number }): string {
  return p.min === p.max ? `${p.min} 人` : `${p.min}–${p.max} 人`;
}

function TileBody({ def, cta }: { def: AnyGameDef; cta?: string }) {
  return (
    <>
      <span className="game-tile-head">
        <span className="game-name">{def.name}</span>
        <span className="tag">{playersText(def.players)}</span>
      </span>
      {def.blurb && <span className="game-blurb">{def.blurb}</span>}
      {cta && <span className="game-cta">{cta}</span>}
    </>
  );
}

/** 大厅：每个游戏一张，点了就建一桌这个游戏 */
export function GameLaunchTiles({ games, onLaunch }: { games: readonly AnyGameDef[]; onLaunch: (gameId: string) => void }) {
  return (
    <div className="game-grid">
      {games.map((g) => (
        <button key={g.id} className="game-tile" aria-label={`开一桌${g.name}`} onClick={() => onLaunch(g.id)}>
          <TileBody def={g} cta="开一桌 →" />
        </button>
      ))}
    </div>
  );
}

/** 房间里房主选游戏：单选，当前的那张高亮 */
export function GamePicker({
  games,
  selected,
  onPick,
}: {
  games: readonly AnyGameDef[];
  selected: string;
  onPick: (gameId: string) => void;
}) {
  return (
    <div className="game-grid" role="radiogroup" aria-label="游戏">
      {games.map((g) => (
        <button
          key={g.id}
          role="radio"
          aria-checked={g.id === selected}
          aria-label={g.name}
          className="game-tile"
          onClick={() => g.id !== selected && onPick(g.id)}
        >
          <TileBody def={g} />
        </button>
      ))}
    </div>
  );
}
