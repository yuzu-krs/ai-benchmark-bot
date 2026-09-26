import { ALL_RANKING_BOARDS, buildRankedBoards } from "./boards.js";
import { buildDailyRankingEmbed, compareWithPrevious, type BoardView } from "./embeds.js";
import { errorFields, type Logger } from "./logger.js";
import {
  fetchOpenRouterModels,
  resolveRankingPricing,
  type OpenRouterCatalog
} from "./openrouter.js";
import type { StateStore } from "./state.js";
import { localDateKey } from "./time.js";
import type {
  EmbedPayload,
  RankedModel,
  RankingBoard,
  RankingEmbedMeta,
  RankingSnapshot
} from "./types.js";

export interface RankingDeps {
  timeZone: string;
  store: StateStore;
  logger: Logger;
  send(embed: EmbedPayload): Promise<void>;
  fetchFn?: typeof globalThis.fetch;
  huggingFaceToken?: string;
  /** Artificial Analysis key; unset omits both AA boards instead of failing them. */
  aaApiKey?: string;
  now?: () => Date;
  /** Base delay for transient-source retries inside each board fetch. */
  retryDelayMs?: number;
}

export interface RankingResult {
  dateKey: string;
  posted: boolean;
  boards: Partial<Record<RankingBoard, "ok" | "failed">>;
  /** Boards whose source is not configured (e.g. no AA key); never failures. */
  skipped: readonly RankingBoard[];
}

/**
 * Fetches every configured board in parallel, then posts the daily ranking
 * embed only when something changed: any board's entity set or ranks moved
 * against its snapshot, or any board fetch failed. A quiet day still saves
 * fresh snapshots and the day flag but posts nothing — and fetches no pricing
 * catalog. A failed board is reported inside the embed and keeps its previous
 * snapshot so the next comparison stays meaningful; a failed pricing fetch
 * only costs the prices, never the post itself.
 */
export async function runDailyRanking(deps: RankingDeps): Promise<RankingResult> {
  const now = deps.now?.() ?? new Date();
  const dateKey = localDateKey(now, deps.timeZone);
  const { boards: specs, embedMeta } = buildRankedBoards({
    fetchFn: deps.fetchFn,
    logger: deps.logger,
    ...(deps.retryDelayMs !== undefined ? { retryDelayMs: deps.retryDelayMs } : {}),
    ...(deps.huggingFaceToken ? { huggingFaceToken: deps.huggingFaceToken } : {}),
    ...(deps.aaApiKey ? { aaApiKey: deps.aaApiKey } : {})
  });
  const configured = new Set(specs.map((spec) => spec.board));
  const skipped = ALL_RANKING_BOARDS.filter((board) => !configured.has(board));
  if (skipped.length > 0) {
    deps.logger.info("ranking boards skipped; source not configured", { boards: skipped });
  }

  const results = await Promise.allSettled(specs.map((spec) => spec.fetch()));

  const succeeded = new Map<RankingBoard, { entries: RankedModel[]; previous?: RankingSnapshot }>();
  const changedBoards: RankingBoard[] = [];
  const boards: Partial<Record<RankingBoard, "ok" | "failed">> = {};
  results.forEach((result, index) => {
    const spec = specs[index];
    if (!spec) return;
    if (result.status === "fulfilled") {
      boards[spec.board] = "ok";
      const previous = deps.store.loadRanking(spec.board);
      if (rankingChanged(result.value, previous)) changedBoards.push(spec.board);
      succeeded.set(spec.board, { entries: result.value, ...(previous ? { previous } : {}) });
    } else {
      boards[spec.board] = "failed";
      deps.logger.error("ranking fetch failed", {
        leaderboard: spec.leaderboardId,
        ...errorFields(result.reason)
      });
    }
  });

  // A failed board always posts — fetch trouble is worth surfacing even when
  // the surviving boards are unchanged.
  const anyFailed = Object.values(boards).includes("failed");
  if (!anyFailed && changedBoards.length === 0) {
    const savedAt = now.toISOString();
    for (const [board, { entries }] of succeeded) {
      deps.store.saveRanking(board, entries, savedAt);
    }
    deps.store.saveLastPosted(dateKey, savedAt);
    deps.logger.info("daily ranking unchanged; skipped posting", {
      dateKey,
      boards,
      ...(skipped.length > 0 ? { skipped } : {})
    });
    return { dateKey, posted: false, boards, skipped };
  }

  // Unconditional: returns {} when no source ran, so the embed keeps its
  // meta-less shape whenever nothing succeeded.
  const [pricingCatalog, meta] = await Promise.all([fetchPricingCatalog(deps), embedMeta()]);

  const views: BoardView[] = specs.map((spec) => {
    const outcome = succeeded.get(spec.board);
    if (!outcome) {
      return { board: spec.board, title: spec.displayName, emoji: spec.emoji };
    }
    const prices = pricingCatalog
      ? resolveRankingPricing(pricingCatalog, outcome.entries.map((entry) => entry.name))
      : undefined;
    return {
      board: spec.board,
      title: spec.displayName,
      emoji: spec.emoji,
      entries: compareWithPrevious(outcome.entries, outcome.previous, prices)
    };
  });

  // A send failure propagates to the caller: nothing is saved, so the next
  // scheduler tick retries the whole ranking for the same day.
  await deps.send(
    buildDailyRankingEmbed({ boards: views, now, timeZone: deps.timeZone, meta })
  );

  const savedAt = now.toISOString();
  for (const [board, { entries }] of succeeded) {
    deps.store.saveRanking(board, entries, savedAt);
  }
  deps.store.saveLastPosted(dateKey, savedAt);
  deps.logger.info("daily ranking posted", {
    dateKey,
    boards,
    ...(skipped.length > 0 ? { skipped } : {})
  });
  return { dateKey, posted: true, boards, skipped };
}

/**
 * A board changed when its entity set gained or lost members or any member's
 * rank moved. A board with no snapshot yet counts as changed, so a first run
 * (or a newly enabled board) posts once to establish itself. Score-only drift
 * keeps the day quiet: ordering and composition are what the digest reports.
 */
function rankingChanged(entries: RankedModel[], previous?: RankingSnapshot): boolean {
  if (!previous) return true;
  const previousRanks = new Map(previous.entries.map((entry) => [entry.entityKey, entry.rank]));
  if (previousRanks.size !== entries.length) return true;
  return entries.some((entry) => previousRanks.get(entry.entityKey) !== entry.rank);
}

/**
 * Loads the pricing catalog, degrading to "no prices" (with a warn log) on
 * any failure so a pricing outage never blocks the daily post.
 */
function fetchPricingCatalog(deps: RankingDeps): Promise<OpenRouterCatalog | undefined> {
  return fetchOpenRouterModels({
    fetchFn: deps.fetchFn,
    ...(deps.logger ? { logger: deps.logger } : {}),
    ...(deps.retryDelayMs !== undefined ? { retryDelayMs: deps.retryDelayMs } : {})
  }).catch((error: unknown) => {
    deps.logger.warn(
      "OpenRouter pricing unavailable; posting ranking without prices",
      errorFields(error)
    );
    return undefined;
  });
}
