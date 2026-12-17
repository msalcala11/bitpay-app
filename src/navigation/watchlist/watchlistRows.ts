import {SupportedCurrencyOptions} from '../../constants/SupportedCurrencyOptions';
import type {
  WatchlistAsset,
  WatchlistCoin,
} from '../../store/watchlist/watchlist.models';
import {isWatchlistImage, type CoinCatalog} from '../../store/watchlist/coins';
import {getCoinCatalog} from '../../store/watchlist/coin-registry';
import {
  getFiatRateSeriesCacheKey,
  type Rates,
  type FiatRateSeriesCache,
} from '../../store/rate/rate.models';
import {TOKEN_PRICE_REFERENCE_MAX_AGE_MS} from '../../store/wallet/effects/rates/tokenPriceGuard';
import buildHomeExchangeRateItems from '../tabs/home/homeExchangeRates';
import {getAssetCurrentDisplayQuoteRate} from '../../utils/portfolio/displayCurrency';
import {getFiatRateChangeForTimeframe} from '../../utils/portfolio/rate';
import {
  getCurrencyAbbreviation,
  calculatePercentageDifference,
} from '../../utils/helper-methods';
import type {ExchangeRateItemProps} from '../tabs/home/components/exchange-rates/ExchangeRateItem';

export const watchlistImage = ({image}: Pick<WatchlistCoin, 'image'>) => {
  if (!isWatchlistImage(image)) return '';
  if ('uri' in image) return image.uri;
  return (
    SupportedCurrencyOptions.find(
      option => option.currencyAbbreviation === image.builtin,
    )?.img || ''
  );
};
export const watchlistAsset = (
  coin: WatchlistCoin,
  catalog: CoinCatalog = getCoinCatalog(),
) => {
  const resolved = catalog.resolveAsset(coin.selector);
  if (resolved) return resolved.asset;
  const selector = coin.selector;
  return 'coin' in selector
    ? {
        currencyAbbreviation: selector.coin,
        chain: selector.coin === 'pol' ? 'matic' : selector.coin,
      }
    : {currencyAbbreviation: coin.symbol.toLowerCase(), ...selector};
};

const historicalQuote = (
  asset: WatchlistAsset,
  fiatCode: string,
  cache: FiatRateSeriesCache,
  livePrice?: number,
) => {
  const coin = asset.currencyAbbreviation;
  const key = getFiatRateSeriesCacheKey(fiatCode, coin, '1D', asset);
  const points = cache[key]?.points;
  if (!points?.length) return;

  const latest = points[points.length - 1];
  const nowMs = Date.now();
  const ageMs = nowMs - latest.ts;
  if (
    !Number.isFinite(latest.rate) ||
    latest.rate <= 0 ||
    !(ageMs >= 0 && ageMs <= TOKEN_PRICE_REFERENCE_MAX_AGE_MS)
  ) {
    return;
  }

  const currentPrice = livePrice ?? latest.rate;
  // The chart helper clamps to the first point. Require coverage back to yesterday.
  const dayAgo = nowMs - 24 * 60 * 60 * 1000;
  if (points[0].ts > dayAgo + TOKEN_PRICE_REFERENCE_MAX_AGE_MS) {
    return {currentPrice};
  }
  const change = getFiatRateChangeForTimeframe({
    fiatRateSeriesCache: cache,
    fiatCode,
    currencyAbbreviation: coin,
    identity: asset,
    timeframe: '1D',
    currentRate: currentPrice,
    nowMs,
  });
  return {
    currentPrice,
    average: change && Number(change.percentChange.toFixed(2)),
  };
};

export const buildWatchlistRows = (
  items: WatchlistCoin[],
  rates: Rates,
  lastDayRates: Rates,
  quoteCurrency: string,
  fiatRateSeriesCache: FiatRateSeriesCache,
): ExchangeRateItemProps[] => {
  const builtInRows = buildHomeExchangeRateItems({
    rates,
    lastDayRates,
    quoteCurrency,
    fiatRateSeriesCache,
    exchangeRateCurrencies: SupportedCurrencyOptions.map(
      option => option.currencyAbbreviation,
    ),
    supportedCurrencyOptions: SupportedCurrencyOptions,
    isStableCoinCurrencyName: () => false,
  });
  return items.map(coin => {
    const asset = watchlistAsset(coin);
    const builtin = builtInRows.find(row => {
      if (row.chain !== asset.chain) return false;
      if (!row.tokenAddress || !asset.tokenAddress)
        return !row.tokenAddress && !asset.tokenAddress;
      return asset.chain === 'sol'
        ? row.tokenAddress === asset.tokenAddress
        : row.tokenAddress.toLowerCase() === asset.tokenAddress.toLowerCase();
    });
    const livePrice = builtin
      ? builtin.currentPrice
      : getAssetCurrentDisplayQuoteRate({...asset, rates, quoteCurrency});
    const key = getCurrencyAbbreviation(
      asset.tokenAddress || asset.currencyAbbreviation,
      asset.chain,
    );
    const previous = lastDayRates[key]?.find(
      rate => rate.code.toUpperCase() === quoteCurrency.toUpperCase(),
    )?.rate;
    const average = builtin
      ? builtin.average
      : livePrice && previous
      ? calculatePercentageDifference(livePrice, previous)
      : undefined;
    const fallback =
      livePrice == null || average == null
        ? historicalQuote(asset, quoteCurrency, fiatRateSeriesCache, livePrice)
        : undefined;
    return {
      ...asset,
      id: coin.id,
      currencyName: coin.name,
      currencyAbbreviation: coin.symbol,
      img: watchlistImage(coin),
      currentPrice: livePrice ?? fallback?.currentPrice,
      average: average ?? fallback?.average,
    };
  });
};
