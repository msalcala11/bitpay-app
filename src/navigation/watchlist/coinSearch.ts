import {
  coinSymbol,
  type CoinCatalog,
  type WatchlistSearchEntry,
} from '../../store/watchlist/coins';
import type {WatchlistCoin} from '../../store/watchlist/watchlist.models';

const normalize = (text: string) => text.toLowerCase().replace(/\s+/g, '');

const labelFor = ({symbol, selector}: WatchlistCoin, ambiguous: boolean) => {
  if (!ambiguous || 'coin' in selector) return symbol;
  const {chain, tokenAddress} = selector;
  const address =
    tokenAddress.length > 12
      ? `${tokenAddress.slice(0, 6)}…${tokenAddress.slice(-4)}`
      : tokenAddress;
  return `${symbol} · ${chain.toUpperCase()} · ${address}`;
};

// Compute membership and search terms once per catalog or watchlist change.
export const indexWatchlistCoins = (
  coins: WatchlistSearchEntry[],
  items: WatchlistCoin[],
  groupKey: CoinCatalog['groupKey'],
) => {
  const watched = new Set(items.map(item => groupKey(item.selector)));
  const symbols = new Set<string>();
  const ambiguous = new Set<string>();
  for (const {symbol} of coins) {
    if (symbols.has(symbol)) ambiguous.add(symbol);
    symbols.add(symbol);
  }
  return coins.map(coin => ({
    coin,
    watched: watched.has(coin.displayKey),
    label: labelFor(coin, ambiguous.has(coin.symbol)),
    terms: [coin, ...(coin.aliases || [])].map(({name, symbol}) => ({
      name: normalize(name),
      symbol: normalize(symbol),
    })),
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
    if (
      row.terms.some(
        ({name, symbol}) =>
          symbol === text || symbol === alias || name === text,
      )
    ) {
      exact.push(row);
    } else if (
      row.terms.some(
        ({name, symbol}) => name.includes(text) || symbol.includes(text),
      )
    ) {
      matches.push(row);
    }
  }
  return exact.concat(matches);
};
