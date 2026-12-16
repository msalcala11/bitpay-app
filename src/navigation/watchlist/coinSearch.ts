import {
  coinSymbol,
  selectorKey,
  type WatchlistSearchEntry,
} from '../../store/watchlist/coins';
import type {WatchlistCoin} from '../../store/watchlist/watchlist.models';

const normalize = (text: string) => text.toLowerCase().replace(/\s+/g, '');

// Compute membership and search terms once per catalog or watchlist change.
export const indexWatchlistCoins = (
  coins: WatchlistSearchEntry[],
  items: WatchlistCoin[],
) => {
  const watched = new Set(
    items.flatMap(item => [item.id, selectorKey(item.selector)]),
  );
  return coins.map(coin => ({
    coin,
    watched: watched.has(coin.id) || watched.has(selectorKey(coin.selector)),
    name: normalize(coin.name),
    symbol: coin.symbol.toLowerCase(),
  }));
};

export const searchWatchlistCoins = (
  rows: ReturnType<typeof indexWatchlistCoins>,
  query: string,
) => {
  const text = normalize(query);
  if (!text) return rows.filter(row => !row.watched);
  const alias = coinSymbol(text);
  const exact: typeof rows = [];
  const matches: typeof rows = [];
  for (const row of rows) {
    if (row.symbol === alias || row.name === text) {
      exact.push(row);
    } else if (row.name.includes(text) || row.symbol.includes(text)) {
      matches.push(row);
    }
  }
  return exact.concat(matches);
};
