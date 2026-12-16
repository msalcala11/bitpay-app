import {Analytics} from './analytics.effects';
import {MixpanelWrapper} from '../../lib/Mixpanel';
import {BrazeWrapper} from '../../lib/Braze';
import {AppsFlyerWrapper} from '../../utils/appsFlyer';
import {tradeSourceProperties} from './trade-source';

const mockSet = jest.fn();
const mockIdentify = jest.fn();
jest.mock('@env', () => ({MIXPANEL_PROJECT_TOKEN: 'test-only'}));
jest.mock('../../constants/config', () => ({
  APP_ANALYTICS_ENABLED: true,
  APP_VERSION: '1',
}));
jest.mock('mixpanel-react-native', () => ({
  Mixpanel: jest.fn(() => ({
    init: async () => {},
    identify: (id: string) => mockIdentify(id),
    reset: jest.fn(),
    getPeople: () => ({set: mockSet}),
    track: jest.fn(),
  })),
}));
jest.mock('../../lib/Braze', () => ({
  BrazeWrapper: {init: jest.fn(), identify: jest.fn(), track: jest.fn()},
}));
jest.mock('../../utils/appsFlyer', () => ({
  AppsFlyerWrapper: {init: jest.fn(), track: jest.fn()},
}));
jest.mock('../../managers/LogManager', () => ({
  logManager: {
    warn: jest.fn(),
    debug: jest.fn(),
    error: jest.fn(),
    info: jest.fn(),
  },
}));

const profile = {
  watchlist_assets: ['btc'],
  watchlist_count: 1,
  price_alert_count: 0,
  price_alerts_enabled: true,
};
const identify = (id: string) => (Analytics.identify(id) as any)();
beforeAll(async () => {
  await (Analytics.initialize() as any)(jest.fn());
});
beforeEach(async () => {
  Analytics.watchlistProfile(undefined, profile);
  await MixpanelWrapper.reset();
  jest.clearAllMocks();
});

it('sets only the latest profile after identification, skips duplicates, and does not emit an event', async () => {
  Analytics.watchlistProfile('A', profile);
  const latest = {...profile, price_alert_count: 1};
  Analytics.watchlistProfile('A', latest);
  expect(mockSet).not.toHaveBeenCalled();
  await identify('A');
  Analytics.watchlistProfile('A', {...latest});
  expect(mockSet).toHaveBeenCalledTimes(1);
  expect(mockSet).toHaveBeenCalledWith(latest);
  expect(BrazeWrapper.track).not.toHaveBeenCalled();
  expect(AppsFlyerWrapper.track).not.toHaveBeenCalled();
});

it('guards account transitions, account merges and logout', async () => {
  await identify('A');
  Analytics.watchlistProfile('B', profile);
  expect(mockSet).not.toHaveBeenCalled();
  await identify('B');
  Analytics.startMergingUser();
  const disabled = {...profile, price_alerts_enabled: false};
  Analytics.watchlistProfile('B', disabled);
  expect(mockSet).toHaveBeenCalledTimes(1);
  Analytics.endMergingUser();
  expect(mockSet).toHaveBeenLastCalledWith(disabled);
  await MixpanelWrapper.reset();
  Analytics.watchlistProfile('B', profile);
  expect(mockSet).toHaveBeenCalledTimes(2);
});

it('ignores a stale identify completing after another user was identified', async () => {
  let release!: () => void;
  const wait = new Promise<void>(resolve => {
    release = resolve;
  });
  mockIdentify.mockReturnValueOnce(wait);
  const stale = identify('A');
  await Promise.resolve();
  await identify('B');
  release();
  await stale;
  Analytics.watchlistProfile('A', profile);
  expect(mockSet).not.toHaveBeenCalled();
  Analytics.watchlistProfile('B', profile);
  expect(mockSet).toHaveBeenCalledTimes(1);
});

it('contains SDK failures and lets the next profile write retry', async () => {
  await identify('A');
  mockSet.mockImplementationOnce(() => {
    throw new Error('offline');
  });
  expect(() => Analytics.watchlistProfile('A', profile)).not.toThrow();
  Analytics.watchlistProfile('A', profile);
  expect(mockSet).toHaveBeenCalledTimes(2);
});

it.each(['PriceAlertPush', 'Watchlist', 'HomeRoot'] as const)(
  'preserves %s on trade events',
  source => {
    expect(tradeSourceProperties(source)).toEqual({source});
  },
);
it('leaves unrelated trade events untagged', () => {
  expect(tradeSourceProperties()).toEqual({});
  expect(tradeSourceProperties('other' as any)).toEqual({});
});

it('does not publish a profile if SDK identification fails', async () => {
  mockIdentify.mockRejectedValueOnce(new Error('identify failed'));
  Analytics.watchlistProfile('A', profile);
  await identify('A');
  expect(mockSet).not.toHaveBeenCalled();
  await identify('A');
  expect(mockSet).toHaveBeenCalledWith(profile);
});
