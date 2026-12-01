/**
 * GameItem — renders a single game scoreboard card.
 *
 * Supports compact (single-row) and comfort (two-row with team logos)
 * display modes. Scores update in place via CDC.
 * Clickable when game.link is available (opens in new tab).
 */
import { memo } from "react";
import { clsx } from "clsx";
import { Star } from "lucide-react";
import { isLive, isFinal, getWinner, gameStatusLabel, displayTeamCode, sameGame } from "../../utils/gameHelpers";
import { FEED_CARD, FEED_CARD_INTERACTIVE, FEED_CARD_STATIC } from "../../components/feedCard";
import TeamLogo from "../../components/TeamLogo";
import { openLinkOnClick } from "../../lib/openExternal";
import type { Game, FeedMode } from "../../types";

interface GameItemProps {
  game: Game;
  mode: FeedMode;
  isFavorite?: boolean;
}

function formatScore(score: number | string | null | undefined): string {
  if (score == null || score === "") return "-";
  return String(score);
}

/** Wraps children in an <a> tag if the game has a link, otherwise a <div>. */
function CardWrapper({
  link,
  children,
  className,
}: {
  link: string;
  children: React.ReactNode;
  className: string;
}) {
  if (link) {
    return (
      <a
        href={link}
        onClick={openLinkOnClick}
        onAuxClick={openLinkOnClick}
        rel="noopener noreferrer"
        className={className}
      >
        {children}
      </a>
    );
  }
  return <div className={className}>{children}</div>;
}

// ── Component ───────────────────────────────────────────────────

export const GameItem = memo(function GameItem({
  game,
  mode,
  isFavorite = false,
}: GameItemProps) {
  const live = isLive(game);
  const final_ = isFinal(game);
  const winner = getWinner(game);
  const hasLink = !!game.link;

  if (mode === "compact") {
    return (
      <CardWrapper
        link={game.link}
        className={clsx(
          "flex items-center gap-2 px-3 py-1.5 bg-surface text-xs",
          hasLink && "hover:bg-surface-hover cursor-pointer",
        )}
      >
        <TeamLogo src={game.away_team_logo} alt={game.away_team_name} size="md" />
        <span
          className={clsx(
            "font-mono font-medium min-w-[28px]",
            final_ && winner === "home" ? "text-fg-3" : "text-fg",
            winner === "away" && "font-bold",
          )}
        >
          {displayTeamCode(game.away_team_code, game.away_team_name)}
        </span>
        <span
          className={clsx(
            "font-mono tabular-nums",
            final_ && winner === "home" ? "text-fg-3" : "text-fg",
            winner === "away" && "font-bold",
          )}
        >
          {formatScore(game.away_team_score)}
        </span>
        <span className="text-fg-3 font-mono">&ndash;</span>
        <span
          className={clsx(
            "font-mono tabular-nums",
            final_ && winner === "away" ? "text-fg-3" : "text-fg",
            winner === "home" && "font-bold",
          )}
        >
          {formatScore(game.home_team_score)}
        </span>
        <span
          className={clsx(
            "font-mono font-medium min-w-[28px]",
            final_ && winner === "away" ? "text-fg-3" : "text-fg",
            winner === "home" && "font-bold",
          )}
        >
          {displayTeamCode(game.home_team_code, game.home_team_name)}
        </span>
        <TeamLogo src={game.home_team_logo} alt={game.home_team_name} size="md" />
        {isFavorite && (
          <Star size={10} className="text-warning/80 fill-warning/50 shrink-0" />
        )}
        <span
          className={clsx(
            "ml-auto text-[9px] font-mono uppercase tracking-wider",
            live && "text-live font-bold",
            !live && "text-fg-3",
          )}
        >
          {live && (
            <span className="inline-block w-1 h-1 rounded-full bg-live mr-1 align-middle " />
          )}
          {gameStatusLabel(game)}
        </span>
      </CardWrapper>
    );
  }

  // Comfort mode
  return (
    <CardWrapper
      link={game.link}
      className={clsx(
        FEED_CARD,
        hasLink ? FEED_CARD_INTERACTIVE : FEED_CARD_STATIC,
        "relative overflow-hidden",
        // Accent border layered on the shell: favorite+live > live > favorite
        isFavorite && live
          ? "border-l-2 border-l-warning/70"
          : live
            ? "border-l-2 border-l-live/40"
            : isFavorite
              ? "border-l-2 border-l-warning/40"
              : null,
      )}
    >
      <div className="flex min-w-0 items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <TeamLogo src={game.away_team_logo} alt={game.away_team_name} size="lg" />
          <span
            className={clsx(
              "min-w-0 truncate text-sm",
              final_ && winner === "home" ? "text-fg-3" : "text-fg",
              winner === "away" && "font-semibold",
            )}
          >
            {game.away_team_name}
          </span>
        </div>
        <span
          className={clsx(
            "shrink-0 text-sm font-mono font-bold tabular-nums",
            final_ && winner === "home" ? "text-fg-3" : "text-fg",
          )}
        >
          {formatScore(game.away_team_score)}
        </span>
      </div>

      <div className="flex min-w-0 items-center justify-between gap-2 mt-0.5">
        <div className="flex min-w-0 items-center gap-2">
          <TeamLogo src={game.home_team_logo} alt={game.home_team_name} size="lg" />
          <span
            className={clsx(
              "min-w-0 truncate text-sm",
              final_ && winner === "away" ? "text-fg-3" : "text-fg",
              winner === "home" && "font-semibold",
            )}
          >
            {game.home_team_name}
          </span>
        </div>
        <span
          className={clsx(
            "shrink-0 text-sm font-mono font-bold tabular-nums",
            final_ && winner === "away" ? "text-fg-3" : "text-fg",
          )}
        >
          {formatScore(game.home_team_score)}
        </span>
      </div>

      <div className="mt-1.5 flex items-center justify-between">
        {isFavorite && (
          <Star size={10} className="text-warning/80 fill-warning/50" />
        )}
        <div className={clsx("flex items-center gap-1.5", !isFavorite && "ml-auto")}>
          {live && (
            <span className="inline-block w-1 h-1 rounded-full bg-live " />
          )}
          <span
            className={clsx(
              "text-[9px] font-mono uppercase tracking-wider",
              live && "text-live font-bold",
              !live && "text-fg-3",
            )}
          >
            {gameStatusLabel(game)}
          </span>
        </div>
      </div>
    </CardWrapper>
  );
}, (prev, next) =>
  prev.mode === next.mode &&
  prev.isFavorite === next.isFavorite &&
  sameGame(prev.game, next.game)
);
