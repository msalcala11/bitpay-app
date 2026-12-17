import {
  coinSymbol,
  selectorKey,
  type CoinCatalog,
} from '../../store/watchlist/coins';
import {
  orderByMarketCap,
  type AssetMetadata,
} from '../../store/watchlist/asset-metadata';
import type {WatchlistCoin} from '../../store/watchlist/watchlist.models';

const BROWSE_PRIORITY_COUNT = 20;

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

const buildIndex = (catalog: CoinCatalog) => {
  const coins = orderByMarketCap(catalog.coins, catalog.metadata);
  const symbols = new Set<string>();
  const ambiguous = new Set<string>();
  for (const {symbol} of coins) {
    if (symbols.has(symbol)) ambiguous.add(symbol);
    symbols.add(symbol);
  }
  return coins.map(coin => ({
    coin,
    watched: false,
    label: labelFor(coin, ambiguous.has(coin.symbol)),
    terms: [coin, ...(coin.aliases || [])].map(({name, symbol}) => ({
      name: normalize(name),
      symbol: normalize(symbol),
    })),
  }));
};

// The registry replaces the catalog when token lists or market data change.
// Keep membership out of the cached rows so edits never invalidate the index.
const indexes = new WeakMap<CoinCatalog, ReturnType<typeof buildIndex>>();

export const indexWatchlistCoins = (
  catalog: CoinCatalog,
  items: WatchlistCoin[],
) => {
  let rows = indexes.get(catalog);
  if (!rows) {
    rows = buildIndex(catalog);
    indexes.set(catalog, rows);
  }
  if (!items.length) return rows;
  const watched = new Set(items.map(item => catalog.groupKey(item.selector)));
  return rows.map(row =>
    watched.has(row.coin.displayKey) ? {...row, watched: true} : row,
  );
};

export const searchWatchlistCoins = (
  rows: ReturnType<typeof indexWatchlistCoins>,
  query: string,
  metadata?: AssetMetadata,
) => {
  const text = normalize(query);
  if (!text) {
    // Count visible rows only. Keep every remaining row in its original market order.
    const top: typeof rows = [];
    const rest: typeof rows = [];
    for (const row of rows) {
      if (row.watched) continue;
      if (
        top.length < BROWSE_PRIORITY_COUNT &&
        metadata?.[selectorKey(row.coin.selector)]?.isRehypothecated !== true
      ) {
        top.push(row);
      } else {
        rest.push(row);
      }
    }
    return top.length === BROWSE_PRIORITY_COUNT ? top.concat(rest) : top;
  }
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
