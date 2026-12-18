import {WATCHLIST_MAX_ASSETS} from '../../constants/watchlist';
import {groupsFor} from './watchlist.groups';
import {PriceAlertQueue, AlertEnvironment} from './price-alerts.queue';
import {PriceAlertsError} from '../../api/price-alerts';
import {
  selectorKey,
  DEFAULT_WATCHLIST,
  buildCoinCatalog,
  findWatchlistRow,
} from './coins';
import {SupportedCurrencyOptions} from '../../constants/SupportedCurrencyOptions';
import type {
  PriceAlert,
  PriceAlertRegistration,
  PriceAlertSelector,
  PriceAlertThreshold,
} from '../../api/price-alerts/price-alerts.types';
import type {WatchlistState} from './watchlist.models';

// Exercise every capacity check with a non-default limit.
jest.mock('../../constants/watchlist', () => ({WATCHLIST_MAX_ASSETS: 12}));

const usdCoinMarket = {
  marketId: 'usd-coin',
  marketCapUsd: 1,
  isStableCoin: true,
};
const catalog = buildCoinCatalog(
  SupportedCurrencyOptions,
  {
    tokenOptionsByAddress: {},
    tokenDataByAddress: {},
  },
  {
    'token:eth:0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48': usdCoinMarket,
    'token:matic:0x3c499c542cef5e3811e1192ce70d8cc03d5c3359': usdCoinMarket,
  },
);
const btc = catalog.fromSelector({coin: 'btc'})!;
const usdc = catalog.fromSelector({coin: 'usdc'})!;
const device = 'da85e543-cfc3-4abe-a118-06c389bcca37';
const otherDevice = '3473d5ee-b69f-45c8-905c-b33397b3958e';
const tick = async () => {
  for (let n = 0; n < 20; n++) {
    await Promise.resolve();
  }
};
const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return {promise, resolve, reject};
};
const alert = (
  selector: PriceAlertSelector = {coin: 'btc'},
  thresholdPct: PriceAlertThreshold = 10,
  code = 'USD',
): PriceAlert => ({
  ...selector,
  assetKey: selectorKey(selector),
  thresholdPct,
  code,
});

const harness = () => {
  let state: WatchlistState = {
    items: DEFAULT_WATCHLIST.map(
      symbol => catalog.fromSelector({coin: symbol})!,
    ),
    contexts: {},
    order: 0,
    priceAlertsEnabled: true,
    permissionPromptShown: false,
    permissionAllowed: true,
  };
  let env: AlertEnvironment = {
    context: 'public-key-A|url-A',
    externalUserId: 'braze-A',
    pushEnabled: false,
    currency: 'USD',
  };
  let time = 100000;
  let coins = catalog;
  let registration: PriceAlertRegistration = {registered: false};
  const held = new Map<string, PriceAlert>();
  const calls: string[] = [];
  const api = {
    list: jest.fn(async () => {
      calls.push('list');
      return {registration, alerts: [...held.values()]};
    }),
    register: jest.fn(async values => {
      calls.push('register');
      registration = {...registration, ...values, registered: true};
      return registration;
    }),
    save: jest.fn(async (selector, thresholdPct, code) => {
      calls.push('save:' + selectorKey(selector));
      const saved = alert(selector, thresholdPct, code);
      held.set(selectorKey(selector), saved);
      return saved;
    }),
    remove: jest.fn(async selector => {
      calls.push('remove:' + selectorKey(selector));
      held.delete(selectorKey(selector));
      return {disabled: true as const};
    }),
  };
  const getBrazeDeviceId = jest.fn(async (): Promise<string | null> => device);
  const queue = new PriceAlertQueue({
    getBrazeDeviceId,
    read: () => state,
    write: value => {
      state = value;
    },
    environment: () => env,
    api: () => api,
    catalog: () => coins,
    now: () => time,
  });
  return {
    queue,
    getBrazeDeviceId,
    api,
    held,
    calls,
    get state() {
      return state;
    },
    set state(value) {
      state = value;
    },
    get env() {
      return env;
    },
    set env(value) {
      env = value;
    },
    get context() {
      return state.contexts[env.context!];
    },
    advance: () => {
      time += 60001;
    },
    setCatalog: (value: typeof catalog) => {
      coins = value;
    },
    register: () => {
      registration = {
        registered: true,
        externalUserId: env.externalUserId!,
        brazeDeviceId: device,
        priceAlertsEnabled: state.priceAlertsEnabled,
        pushEnabled: env.pushEnabled ?? false,
      };
    },
  };
};

describe('watchlist rules and price-alert queue', () => {
  it('uses defaults, adds at the bottom, refuses over-limit adds and reorders with one-based analytics', () => {
    const h = harness();
    expect(h.state.items.map(item => item.symbol.toLowerCase())).toEqual(
      DEFAULT_WATCHLIST,
    );
    h.queue.add(usdc);
    expect(h.state.items.at(-1)?.id).toBe(usdc.id);
    expect(h.queue.reorder(usdc.id, 0)).toEqual({
      coin: 'usdc',
      from_position: 9,
      to_position: 1,
      moved_into_top_5: true,
    });
    h.state = {
      ...h.state,
      items: Array.from({length: WATCHLIST_MAX_ASSETS + 1}, (_, i) => ({
        ...btc,
        id: `coin:unknown-${i}`,
        selector: {coin: `unknown-${i}`},
      })),
    };
    expect(() => h.queue.add(usdc)).toThrow(PriceAlertsError);
  });

  it('blocks new rows and alerts at the configured limit but allows alerts on watched coins', async () => {
    const h = harness();
    h.state = {
      ...h.state,
      items: [
        ...h.state.items,
        ...Array.from(
          {length: WATCHLIST_MAX_ASSETS - h.state.items.length},
          (_, i) => ({
            ...btc,
            id: 'coin:extra' + i,
            selector: {coin: 'extra' + i},
          }),
        ),
      ],
    };
    expect(() => h.queue.add(usdc)).toThrow(PriceAlertsError);
    await expect(h.queue.save(usdc, 10)).rejects.toMatchObject({
      code: 'WATCHLIST_FULL',
    });
    expect(h.api.register).not.toHaveBeenCalled();
    expect(h.api.save).not.toHaveBeenCalled();
    await h.queue.save(btc, 10);
    await h.queue.save(btc, 15);
    expect(h.state.items).toHaveLength(WATCHLIST_MAX_ASSETS);
    expect(h.context.alerts[btc.id].alert.thresholdPct).toBe(15);
    h.queue.remove(h.state.items.at(-1)!);
    expect(h.queue.add(usdc)).toBe(true);
  });

  it('only probes once per launch and does not register before a save attempt', async () => {
    const h = harness();
    await h.queue.sync();
    h.advance();
    await h.queue.sync();
    h.env = {...h.env, externalUserId: 'new'};
    await h.queue.preferencesChanged();
    expect(h.api.list).toHaveBeenCalledTimes(1);
    expect(h.getBrazeDeviceId).not.toHaveBeenCalled();
    expect(h.api.register).not.toHaveBeenCalled();
  });

  it('waits for hydration/identity before requesting', async () => {
    const h = harness();
    h.env = {...h.env, context: undefined};
    await h.queue.sync();
    expect(h.calls).toEqual([]);
  });

  it('registers all fields first, then only changed values; an alert implies watching', async () => {
    const h = harness();
    h.state = {...h.state, priceAlertsEnabled: false};
    h.env = {...h.env, pushEnabled: true};
    await h.queue.save(usdc, 5);
    expect(h.api.register).toHaveBeenCalledWith({
      externalUserId: 'braze-A',
      brazeDeviceId: device,
      pushEnabled: true,
      priceAlertsEnabled: false,
    });
    expect(h.state.items.at(-1)?.id).toBe(usdc.id);
    h.env = {...h.env, externalUserId: 'braze-B'};
    await h.queue.preferencesChanged();
    expect(h.api.register).toHaveBeenLastCalledWith({
      externalUserId: 'braze-B',
    });
  });

  it('saves without a target, refreshes changed devices and clears stale IDs without changing preferences', async () => {
    const h = harness();
    h.env = {...h.env, pushEnabled: true};
    h.getBrazeDeviceId.mockResolvedValueOnce(null);
    await h.queue.save(btc, 10);
    expect(h.calls).toEqual(['register', 'save:native:btc']);
    expect(h.api.register).toHaveBeenCalledWith({
      externalUserId: 'braze-A',
      brazeDeviceId: null,
      priceAlertsEnabled: true,
      pushEnabled: true,
    });
    await h.queue.preferencesChanged();
    expect(h.api.register).toHaveBeenLastCalledWith({brazeDeviceId: device});
    await h.queue.preferencesChanged();
    expect(h.api.register).toHaveBeenCalledTimes(2);
    h.getBrazeDeviceId.mockResolvedValueOnce(otherDevice);
    await h.queue.preferencesChanged();
    expect(h.api.register).toHaveBeenLastCalledWith({
      brazeDeviceId: otherDevice,
    });
    h.getBrazeDeviceId.mockResolvedValueOnce(null);
    await h.queue.preferencesChanged();
    expect(h.api.register).toHaveBeenLastCalledWith({brazeDeviceId: null});
    expect(h.api.save).toHaveBeenCalledTimes(1);
  });

  it('discards a late native device result after the signing identity changes', async () => {
    const h = harness();
    const pending = deferred<string>();
    h.getBrazeDeviceId.mockReturnValueOnce(pending.promise);
    const saving = h.queue.save(btc, 5);
    await tick();
    expect(h.getBrazeDeviceId).toHaveBeenCalledTimes(1);
    h.env = {...h.env, context: 'B'};
    await h.queue.preferencesChanged();
    pending.resolve(device);
    await saving;
    expect(h.api.register).not.toHaveBeenCalled();
    expect(h.api.save).not.toHaveBeenCalled();
  });

  it('preserves a 0.1% threshold through a save and a fresh list sync', async () => {
    const h = harness();
    await h.queue.save(btc, 0.1);
    expect(h.api.save).toHaveBeenCalledWith(btc.selector, 0.1, 'USD');
    expect(h.context.alerts[btc.id].alert.thresholdPct).toBe(0.1);
    h.advance();
    await h.queue.sync();
    expect(h.api.list).toHaveBeenCalled();
    expect(h.context.alerts[btc.id].alert.thresholdPct).toBe(0.1);
  });

  it('leaves the mirror unchanged after failed saves and turn-offs', async () => {
    const h = harness();
    await h.queue.save(btc, 10);
    h.api.save.mockRejectedValueOnce(
      new PriceAlertsError('PRICE_ALERTS_LIMIT', 400),
    );
    await expect(h.queue.save(btc, 20)).rejects.toThrow();
    expect(h.context.alerts[btc.id].alert.thresholdPct).toBe(10);
    h.api.remove.mockRejectedValueOnce(new Error('offline'));
    await expect(h.queue.turnOff(btc)).rejects.toThrow();
    expect(h.context.alerts[btc.id].alert.thresholdPct).toBe(10);
    expect(h.context.unknownSelectors['native:btc']).toBe(true);
  });

  it('turns an alert off without removing the watched coin', async () => {
    const h = harness();
    await h.queue.save(btc, 10);
    await h.queue.turnOff(btc);
    expect(h.context.alerts[btc.id]).toBeUndefined();
    expect(h.state.items.some(item => item.id === btc.id)).toBe(true);
  });

  it('sends pending removals before listing and reconciles missing coins without deleting them', async () => {
    const h = harness();
    await h.queue.save(btc, 10);
    h.api.remove.mockRejectedValueOnce(new Error('offline'));
    h.queue.remove(btc);
    await tick();
    h.held.set(selectorKey(usdc.selector), alert(usdc.selector));
    h.calls.length = 0;
    await h.queue.sync();
    expect(h.calls.slice(0, 2)).toEqual(['remove:native:btc', 'list']);
    expect(h.state.items.some(item => item.id === usdc.id)).toBe(true);
    expect(h.context.alerts[usdc.id]).toBeDefined();
    expect(h.api.remove).not.toHaveBeenCalledWith(usdc.selector);
  });

  it('preserves an offline removal after re-add and Not Now', async () => {
    const h = harness();
    await h.queue.save(btc, 10);
    h.api.remove.mockRejectedValueOnce(new Error('offline'));
    h.queue.remove(btc);
    h.queue.add(btc);
    await tick();
    expect(Object.keys(h.context.pendingRemovals)).toEqual(['native:btc']);
    await h.queue.sync();
    expect(h.held.size).toBe(0);
    expect(h.context.alerts[btc.id]).toBeUndefined();
    expect(h.state.items.some(item => item.id === btc.id)).toBe(true);
  });

  it('puts a later save after an outstanding removal', async () => {
    const h = harness();
    await h.queue.save(btc, 10);
    h.api.remove.mockRejectedValueOnce(new Error('offline'));
    h.queue.remove(btc);
    h.queue.add(btc);
    await tick();
    await h.queue.save(btc, 20);
    expect(h.held.get('native:btc')?.thresholdPct).toBe(20);
    expect(h.context.pendingRemovals).toEqual({});
  });

  it('never overlaps a list and a save; a queued save wins', async () => {
    const h = harness();
    h.register();
    const gate = deferred<{
      registration: PriceAlertRegistration;
      alerts: PriceAlert[];
    }>();
    h.api.list.mockReturnValueOnce(gate.promise);
    const syncing = h.queue.sync();
    await tick();
    const saving = h.queue.save(btc, 20);
    await tick();
    expect(h.api.save).not.toHaveBeenCalled();
    gate.resolve({
      registration: {
        registered: true,
        externalUserId: 'braze-A',
        priceAlertsEnabled: true,
        pushEnabled: false,
      },
      alerts: [alert()],
    });
    await syncing;
    await saving;
    expect(h.context.alerts[btc.id].alert.thresholdPct).toBe(20);
  });

  it('does not restore a coin removed during a list, even without a mirrored alert', async () => {
    const h = harness();
    h.register();
    await h.queue.sync();
    h.advance();
    const gate = deferred<{
      registration: PriceAlertRegistration;
      alerts: PriceAlert[];
    }>();
    h.api.list.mockReturnValueOnce(gate.promise);
    const syncing = h.queue.sync();
    await tick();
    h.queue.remove(btc);
    h.held.set('native:btc', alert());
    gate.resolve({registration: h.context.registration!, alerts: [alert()]});
    await syncing;
    await tick();
    expect(h.state.items.some(item => item.id === btc.id)).toBe(false);
    expect(h.context.alerts[btc.id]).toBeUndefined();
    expect(h.held.size).toBe(0);
  });

  it('does not restore a row or clear a newer removal when a save returns', async () => {
    const h = harness();
    await h.queue.save(btc, 10);
    const gate = deferred<PriceAlert>();
    h.api.save.mockReturnValueOnce(gate.promise);
    const saving = h.queue.save(btc, 20);
    await tick();
    h.api.remove.mockRejectedValueOnce(new Error('offline'));
    h.queue.remove(btc);
    gate.resolve(alert({coin: 'btc'}, 20));
    await saving;
    await tick();
    expect(h.state.items.some(item => item.id === btc.id)).toBe(false);
    expect(h.context.alerts[btc.id]).toBeUndefined();
    expect(h.context.pendingRemovals['native:btc']).toBeDefined();
  });

  it('a list cannot undo a newer Turn Off intent', async () => {
    const h = harness();
    await h.queue.save(btc, 10);
    await h.queue.sync();
    h.advance();
    const gate = deferred<{
      registration: PriceAlertRegistration;
      alerts: PriceAlert[];
    }>();
    h.api.list.mockReturnValueOnce(gate.promise);
    const syncing = h.queue.sync();
    await tick();
    const off = h.queue.turnOff(btc);
    gate.resolve({registration: h.context.registration!, alerts: [alert()]});
    await syncing;
    await off;
    expect(h.context.alerts[btc.id]).toBeUndefined();
  });

  it('skips currency work queued before Turn Off', async () => {
    const h = harness();
    await h.queue.save(btc, 10);
    h.env = {...h.env, currency: 'EUR'};
    const currency = h.queue.preferencesChanged();
    const off = h.queue.turnOff(btc);
    await currency;
    await off;
    expect(h.api.save).toHaveBeenCalledTimes(1);
    expect(h.held.size).toBe(0);
  });

  it('does not revive a timed-out Turn Off when the server received it', async () => {
    const h = harness();
    await h.queue.save(btc, 10);
    h.api.remove.mockImplementationOnce(async selector => {
      h.held.delete(selectorKey(selector));
      throw new Error('lost response');
    });
    await expect(h.queue.turnOff(btc)).rejects.toThrow();
    h.env = {...h.env, currency: 'EUR'};
    await h.queue.preferencesChanged();
    expect(h.api.save).toHaveBeenCalledTimes(1);
    await h.queue.sync();
    expect(h.context.alerts[btc.id]).toBeUndefined();
    expect(h.context.unknownSelectors).toEqual({});
  });

  it('re-saves confirmed alerts in the display currency, falling back to USD', async () => {
    const h = harness();
    await h.queue.save(btc, 10);
    h.env = {...h.env, currency: 'EUR'};
    await h.queue.preferencesChanged();
    expect(h.held.get('native:btc')?.code).toBe('EUR');
    h.env = {...h.env, currency: 'CHF'};
    await h.queue.preferencesChanged();
    expect(h.held.get('native:btc')?.code).toBe('USD');
  });

  it('settles an unknown alert before currency re-saves', async () => {
    const h = harness();
    await h.queue.save(btc, 10);
    h.api.save.mockRejectedValueOnce(new Error('lost response'));
    await expect(h.queue.save(btc, 20)).rejects.toThrow();
    h.env = {...h.env, currency: 'EUR'};
    await h.queue.preferencesChanged();
    expect(h.api.save).toHaveBeenCalledTimes(2);
    await h.queue.sync();
    expect(h.held.get('native:btc')?.code).toBe('EUR');
  });

  it('sync preserves existing alerts above the configured limit while blocking new adds', async () => {
    const h = harness();
    h.register();
    h.state = {
      ...h.state,
      items: Array.from({length: WATCHLIST_MAX_ASSETS}, (_, i) => ({
        ...btc,
        id: `coin:unknown-${i}`,
        selector: {coin: `unknown-${i}`},
      })),
    };
    h.held.set('native:btc', alert());
    await h.queue.sync();
    expect(h.state.items).toHaveLength(WATCHLIST_MAX_ASSETS + 1);
    expect(() => h.queue.add(usdc)).toThrow();
  });

  it('keeps a backend-restored nonpreferred selector for edits and removals', async () => {
    const h = harness();
    h.register();
    const polygon = {
      chain: 'matic',
      tokenAddress: '0x3c499c542cef5e3811e1192ce70d8cc03d5c3359',
    };
    h.held.set(selectorKey(polygon), alert(polygon));
    await h.queue.sync();
    await h.queue.save(usdc, 15);
    await h.queue.turnOff(usdc);
    expect(selectorKey(h.api.save.mock.calls[0][0])).toBe(selectorKey(polygon));
    expect(selectorKey(h.api.remove.mock.calls[0][0])).toBe(
      selectorKey(polygon),
    );
  });

  it('defers unresolved tokens until the registry arrives', async () => {
    const h = harness();
    h.register();
    const selector = {chain: 'eth', tokenAddress: '0xabc'};
    h.held.set(selectorKey(selector), alert(selector));
    await h.queue.sync();
    expect(h.context.unresolved).toHaveLength(1);
    expect(h.api.remove).not.toHaveBeenCalled();
    h.setCatalog(
      buildCoinCatalog(SupportedCurrencyOptions, {
        tokenDataByAddress: {},
        tokenOptionsByAddress: {
          '0xabc_e': {
            name: 'New Coin',
            symbol: 'NEW',
            address: '0xabc',
            decimals: 18,
            logoURI: 'new.png',
          },
        },
      }),
    );
    h.queue.catalogChanged();
    expect(h.context.unresolved).toHaveLength(0);
    expect(h.state.items.at(-1)?.name).toBe('New Coin');
  });

  it('keeps a failed removal tied to its own selector when editing an equivalent market', async () => {
    const h = harness();
    h.register();
    const polygon = {
      chain: 'matic',
      tokenAddress: '0x3c499c542cef5e3811e1192ce70d8cc03d5c3359',
    };
    h.queue.add(usdc);
    h.held.set(selectorKey(polygon), alert(polygon));
    h.held.set(selectorKey(usdc.selector), alert(usdc.selector));
    await h.queue.sync();
    expect(selectorKey(h.context.alerts[usdc.id].alert)).toBe(
      selectorKey(usdc.selector),
    );
    h.api.remove.mockRejectedValue(new Error('offline'));
    h.queue.remove(catalog.fromSelector(polygon)!);
    await tick();
    await h.queue.save(usdc, 20);
    expect(h.context.pendingRemovals[selectorKey(polygon)]).toBeDefined();
  });

  it('recovers an unknown registration from a list and collapses preference changes to their latest values', async () => {
    const h = harness();
    await h.queue.save(btc, 10);
    h.env = {...h.env, externalUserId: 'braze-B'};
    h.api.register.mockRejectedValueOnce(new Error('lost response'));
    await h.queue.preferencesChanged();
    expect(h.context.registrationUnknown).toBe(true);
    h.env = {...h.env, externalUserId: 'braze-C', pushEnabled: true};
    const a = h.queue.preferencesChanged();
    const b = h.queue.preferencesChanged();
    await a;
    await b;
    expect(h.api.register).toHaveBeenLastCalledWith({
      externalUserId: 'braze-C',
      pushEnabled: true,
    });
    expect(h.api.register).toHaveBeenCalledTimes(3);
    expect(h.context.registrationUnknown).toBe(false);
  });

  it('only changes a registered toggle when confirmed, and leaves it on after failure', async () => {
    const h = harness();
    await h.queue.save(btc, 10);
    const gate = deferred<PriceAlertRegistration>();
    h.api.register.mockReturnValueOnce(gate.promise);
    const pending = h.queue.setEnabled(false);
    await tick();
    expect(h.state.priceAlertsEnabled).toBe(true);
    gate.reject(new Error('offline'));
    await expect(pending).rejects.toThrow();
    expect(h.state.priceAlertsEnabled).toBe(true);
    await h.queue.setEnabled(false);
    expect(h.state.priceAlertsEnabled).toBe(false);
  });

  it('unregistered settings remain local', async () => {
    const h = harness();
    await h.queue.setEnabled(false);
    expect(h.state.priceAlertsEnabled).toBe(false);
    expect(h.calls).toEqual([]);
  });

  it.each(['public-key-B|url-A', 'public-key-A|url-B'])(
    'isolates registration, mirror, removals and feature status for %s',
    async context => {
      const h = harness();
      await h.queue.save(btc, 10);
      h.api.remove.mockRejectedValueOnce(new Error('offline'));
      h.queue.remove(btc);
      await tick();
      h.env = {...h.env, context};
      await h.queue.preferencesChanged();
      expect(h.context.alerts).toEqual({});
      expect(h.context.pendingRemovals).toEqual({});
      expect(h.context.registration).toBeUndefined();
    },
  );

  it('ignores responses for a previous active context', async () => {
    const h = harness();
    const gate = deferred<{
      registration: PriceAlertRegistration;
      alerts: PriceAlert[];
    }>();
    h.api.list.mockReturnValueOnce(gate.promise);
    const old = h.queue.sync();
    await tick();
    h.env = {...h.env, context: 'B'};
    await h.queue.preferencesChanged();
    gate.resolve({
      registration: {registered: false},
      alerts: [alert(usdc.selector)],
    });
    await old;
    expect(h.state.items.some(item => item.id === usdc.id)).toBe(false);
    expect(h.context.alerts).toEqual({});
  });

  it('hides alerts for the session only when explicitly disabled; unreachable assumes on', async () => {
    const h = harness();
    h.api.list.mockRejectedValueOnce({
      response: {
        status: 400,
        data: {code: 'PRICE_ALERTS_DISABLED', message: 'private'},
      },
    });
    await h.queue.sync();
    expect(h.context.disabled).toBe(true);
    h.queue.add(usdc);
    expect(h.state.items.at(-1)?.id).toBe(usdc.id);
    const unreachable = harness();
    unreachable.api.list.mockRejectedValueOnce(new Error('offline'));
    await unreachable.queue.sync();
    expect(unreachable.context.disabled).toBe(false);
  });
});

describe('intent ordering before queued requests start', () => {
  it('keeps a queued Turn Off through a sync that has not started its list yet', async () => {
    const h = harness();
    await h.queue.save(btc, 10);
    h.env = {...h.env, currency: 'EUR'};
    const sync = h.queue.sync();
    const off = h.queue.turnOff(btc);
    await sync;
    await off;
    expect(h.api.save).toHaveBeenCalledTimes(1);
    expect(h.held.size).toBe(0);
    expect(h.context.alerts[btc.id]).toBeUndefined();
  });

  it('records the returned selector when the first probe discovers registration after removal', async () => {
    const h = harness();
    const gate = deferred<{
      registration: PriceAlertRegistration;
      alerts: PriceAlert[];
    }>();
    h.api.list.mockReturnValueOnce(gate.promise);
    const sync = h.queue.sync();
    await tick();
    h.queue.remove(btc);
    h.held.set('native:btc', alert());
    gate.resolve({
      registration: {
        registered: true,
        externalUserId: 'braze-A',
        pushEnabled: false,
        priceAlertsEnabled: true,
      },
      alerts: [alert()],
    });
    await sync;
    await tick();
    expect(h.state.items.some(item => item.id === btc.id)).toBe(false);
    expect(h.context.alerts[btc.id]).toBeUndefined();
    expect(h.held.size).toBe(0);
  });

  it('keeps a pending selector across a persisted-state restart', async () => {
    const h = harness();
    await h.queue.save(btc, 10);
    h.api.remove.mockRejectedValueOnce(new Error('offline'));
    h.queue.remove(btc);
    await tick();
    const restored = harness();
    restored.state = JSON.parse(JSON.stringify(h.state));
    restored.register();
    restored.held.set('native:btc', alert());
    await restored.queue.sync();
    expect(restored.held.size).toBe(0);
    expect(restored.context.pendingRemovals).toEqual({});
  });
});

it('rechecks the capacity when a queued save actually reaches the backend', async () => {
  const h = harness();
  const gate = deferred<PriceAlertRegistration>();
  h.api.register.mockReturnValueOnce(gate.promise);
  const saving = h.queue.save(usdc, 10);
  await tick();
  h.state = {
    ...h.state,
    items: Array.from({length: WATCHLIST_MAX_ASSETS}, (_, i) => ({
      ...btc,
      id: `coin:unknown-${i}`,
      selector: {coin: `unknown-${i}`},
    })),
  };
  gate.resolve({
    registered: true,
    externalUserId: 'braze-A',
    priceAlertsEnabled: true,
    pushEnabled: false,
  });
  await expect(saving).rejects.toMatchObject({code: 'WATCHLIST_FULL'});
  expect(h.api.save).not.toHaveBeenCalled();
});

it('removes the stored backend selector after Turn Off followed by an in-flight re-enable', async () => {
  const h = harness();
  h.register();
  const polygon = {
    chain: 'matic',
    tokenAddress: '0x3c499c542cef5e3811e1192ce70d8cc03d5c3359',
  };
  h.held.set(selectorKey(polygon), alert(polygon));
  await h.queue.sync();
  await h.queue.turnOff(usdc);
  const gate = deferred<PriceAlert>();
  h.api.save.mockReturnValueOnce(gate.promise);
  const saving = h.queue.save(usdc, 20);
  await tick();
  h.queue.remove(usdc);
  gate.resolve(alert(polygon, 20));
  await saving;
  await tick();
  expect(selectorKey(h.api.remove.mock.calls.at(-1)![0])).toBe(
    selectorKey(polygon),
  );
});

const polygonUsdc = {
  chain: 'matic',
  tokenAddress: '0x3c499c542cef5e3811e1192ce70d8cc03d5c3359',
};
const lateTokenCatalog = (polygonLoaded: boolean) =>
  buildCoinCatalog(SupportedCurrencyOptions, {
    tokenDataByAddress: {},
    tokenOptionsByAddress: {
      '0xlate_e': {
        name: 'Late Token',
        symbol: 'LATE',
        address: '0xlate',
        decimals: 18,
        logoURI: 'late.png',
      },
      ...(polygonLoaded
        ? {
            '0xlate_m': {
              name: 'Late Token',
              symbol: 'LATE',
              address: '0xlate',
              decimals: 18,
              logoURI: 'late.png',
            },
          }
        : {}),
    },
  });

it('preserves the newest saved market version across alert edits and list responses', async () => {
  const h = harness();
  const source = 'https://example.test/bws/api/v1/assetmetadata/';
  let updatedAt = 20;
  h.setCatalog({...catalog, getMarketVersion: () => ({source, updatedAt})});
  h.register();
  await h.queue.save(usdc, 5);
  const version = () =>
    h.state.items.find(item => item.id === usdc.id)?.marketVersion;
  expect(version()).toEqual({source, updatedAt: 20});
  updatedAt = 10;
  await h.queue.save(usdc, 15);
  await h.queue.sync();
  expect(h.api.list).toHaveBeenCalled();
  expect(version()).toEqual({source, updatedAt: 20});
  updatedAt = 30;
  h.advance();
  await h.queue.sync();
  expect(version()).toEqual({source, updatedAt: 30});
});

describe('exact contract removals', () => {
  it('never turns off Ethereum USDC from the Polygon chart while the market match is unconfirmed', async () => {
    const h = harness();
    const stale = {...catalog, isMetadataConfirmed: () => false};
    h.setCatalog(stale);
    h.register();
    h.held.set(selectorKey(usdc.selector), alert(usdc.selector));
    await h.queue.sync();
    const asset = {
      ...polygonUsdc,
      currencyAbbreviation: 'usdc',
      network: 'livenet',
    };
    const target =
      findWatchlistRow(stale, h.state.items, asset) || stale.match(asset)!;
    await h.queue.turnOff(target);
    expect(h.api.remove).not.toHaveBeenCalled();
    expect(h.context.alerts[usdc.id]).toBeDefined();

    const exact = findWatchlistRow(stale, h.state.items, usdc.selector);
    expect(exact?.id).toBe(usdc.id);
    await h.queue.turnOff(exact!);
    expect(h.api.remove).toHaveBeenCalledWith(
      expect.objectContaining(usdc.selector),
    );
  });

  it('only edits and removes the requested contract when metadata expires', async () => {
    const h = harness();
    let confirmed = true;
    const c = {...catalog, isMetadataConfirmed: () => confirmed};
    h.setCatalog(c);
    h.register();
    await h.queue.save(usdc, 5);
    expect(findWatchlistRow(c, h.state.items, polygonUsdc)?.id).toBe(usdc.id);
    confirmed = false;
    const polygon = c.fromSelector(polygonUsdc)!;
    await h.queue.save(polygon, 15);
    expect(h.held.get(selectorKey(usdc.selector))?.thresholdPct).toBe(5);
    expect(h.held.get(selectorKey(polygonUsdc))?.thresholdPct).toBe(15);
    h.queue.remove(polygon);
    await tick();
    expect([...h.held.keys()]).toEqual([selectorKey(usdc.selector)]);
  });

  it('retries a failed exact DELETE without removing another alert on the same market', async () => {
    const h = harness();
    h.register();
    h.queue.add(usdc);
    h.held.set(selectorKey(usdc.selector), alert(usdc.selector));
    h.held.set(selectorKey(polygonUsdc), alert(polygonUsdc));
    await h.queue.sync();
    h.api.remove
      .mockRejectedValueOnce(new Error('offline'))
      .mockRejectedValueOnce(new Error('offline'));
    h.queue.remove(catalog.fromSelector(polygonUsdc)!);
    await tick();
    h.advance();
    await h.queue.sync();
    expect(h.context.alerts[usdc.id]?.alert).toEqual(alert(usdc.selector));
    expect(Object.keys(h.context.pendingRemovals)).toEqual([
      selectorKey(polygonUsdc),
    ]);
    h.advance();
    await h.queue.sync();
    expect([...h.held.keys()]).toEqual([selectorKey(usdc.selector)]);
    expect(h.context.alerts[usdc.id]?.alert).toEqual(alert(usdc.selector));
  });

  it('keeps a removal scoped to its contract after a restart when another same-ticker contract arrives late', async () => {
    const h = harness();
    h.register();
    const early = lateTokenCatalog(false);
    h.setCatalog(early);
    const token = early.fromSelector({chain: 'eth', tokenAddress: '0xlate'})!;
    h.held.set(
      'token:eth:0xlate',
      alert({chain: 'eth', tokenAddress: '0xlate'}),
    );
    h.held.set(
      'token:matic:0xlate',
      alert({chain: 'matic', tokenAddress: '0xlate'}),
    );
    await h.queue.sync();
    h.api.remove.mockRejectedValue(new Error('offline'));
    h.queue.remove(token);
    await tick();
    h.advance();
    await h.queue.sync();
    expect(h.context.intents[token.id]).toBeUndefined();
    // Rehydrate while the original removal is still pending.
    const restored = harness();
    restored.state = JSON.parse(JSON.stringify(h.state));
    restored.setCatalog(lateTokenCatalog(true));
    restored.queue.catalogChanged();
    expect(restored.state.items.some(item => item.id === token.id)).toBe(false);
    expect(restored.context.alerts[token.id]).toBeUndefined();
    expect(Object.keys(restored.context.pendingRemovals)).toEqual([
      'token:eth:0xlate',
    ]);
    expect(restored.context.alerts['token:matic:0xlate'].alert).toEqual(
      alert({chain: 'matic', tokenAddress: '0xlate'}),
    );
  });

  it('saving a new contract retains the old contract’s pending removal through sync and restart', async () => {
    const h = harness();
    h.register();
    h.held.set(selectorKey(polygonUsdc), alert(polygonUsdc));
    await h.queue.sync();
    await h.queue.save(usdc, 15);
    expect(selectorKey(h.api.save.mock.calls[0][0])).toBe(
      selectorKey(polygonUsdc),
    );
    h.api.remove.mockRejectedValue(new Error('offline'));
    h.queue.remove(usdc);
    await tick();
    h.queue.add(usdc);
    await h.queue.save(usdc, 20);
    for (let i = 0; i < 2; i++) {
      h.advance();
      await h.queue.sync();
    }
    const check = (target: ReturnType<typeof harness>) => {
      expect(target.context.alerts[usdc.id]?.alert).toEqual(
        alert(usdc.selector, 20),
      );
      expect(Object.keys(target.context.pendingRemovals)).toEqual([
        selectorKey(polygonUsdc),
      ]);
      expect(target.held.get(selectorKey(usdc.selector))?.thresholdPct).toBe(
        20,
      );
    };
    check(h);
    const restored = harness();
    restored.state = JSON.parse(JSON.stringify(h.state));
    restored.register();
    h.held.forEach((value, key) => restored.held.set(key, value));
    restored.api.remove.mockRejectedValueOnce(new Error('offline'));
    await restored.queue.sync();
    check(restored);
    restored.advance();
    await restored.queue.sync();
    expect([...restored.held.keys()]).toEqual([selectorKey(usdc.selector)]);
    expect(restored.context.pendingRemovals).toEqual({});
    expect(restored.context.alerts[usdc.id]?.alert.thresholdPct).toBe(20);
  });

  it('retries an old unmarked removal only for its exact contract', async () => {
    const h = harness();
    h.register();
    h.queue.add(usdc);
    h.held.set(selectorKey(usdc.selector), alert(usdc.selector));
    await h.queue.sync();
    h.context.pendingRemovals[selectorKey(polygonUsdc)] = {
      itemId: usdc.id,
      selector: polygonUsdc,
      order: 1,
    };
    const restored = harness();
    restored.state = JSON.parse(JSON.stringify(h.state));
    restored.register();
    restored.held.set(selectorKey(usdc.selector), alert(usdc.selector));
    restored.held.set(selectorKey(polygonUsdc), alert(polygonUsdc));
    restored.api.remove.mockRejectedValueOnce(new Error('offline'));
    await restored.queue.sync();
    expect(restored.api.remove).toHaveBeenCalledWith(polygonUsdc);
    expect(restored.context.alerts[usdc.id]?.alert).toEqual(
      alert(usdc.selector),
    );
    expect(Object.keys(restored.context.pendingRemovals)).toEqual([
      selectorKey(polygonUsdc),
    ]);
  });
});

describe('repair 2.2: catalog updates are not backend snapshots', () => {
  it('keeps a lost Save unknown until a real list settles the new threshold', async () => {
    const h = harness();
    h.register();
    h.held.set('native:btc', alert());
    h.held.set(
      'token:eth:0xlate',
      alert({chain: 'eth', tokenAddress: '0xlate'}),
    );
    await h.queue.sync();
    h.api.save.mockImplementationOnce(async (selector, threshold, code) => {
      h.held.set(selectorKey(selector), alert(selector, threshold, code));
      throw new Error('response lost');
    });
    await expect(h.queue.save(btc, 20)).rejects.toThrow();
    h.context.alerts[btc.id].unknown = true;
    h.setCatalog(lateTokenCatalog(false));
    h.queue.catalogChanged();
    expect(h.context.unknownSelectors['native:btc']).toBe(true);
    expect(h.context.alerts[btc.id].unknown).toBe(true);
    h.env = {...h.env, currency: 'EUR'};
    await h.queue.preferencesChanged();
    expect(
      h.api.save.mock.calls.filter(
        ([selector]) => selectorKey(selector) === 'native:btc',
      ),
    ).toHaveLength(1);
    expect(h.held.get('native:btc')).toMatchObject({
      thresholdPct: 20,
      code: 'USD',
    });
    h.advance();
    await h.queue.sync();
    expect(h.held.get('native:btc')).toMatchObject({
      thresholdPct: 20,
      code: 'EUR',
    });
    expect(
      h.api.save.mock.calls
        .filter(([selector]) => selectorKey(selector) === 'native:btc')
        .at(-1)
        ?.slice(1),
    ).toEqual([20, 'EUR']);
  });

  it('preserves unknown registration and request intents until backend recovery lists first', async () => {
    const h = harness();
    h.register();
    h.held.set(
      'token:eth:0xlate',
      alert({chain: 'eth', tokenAddress: '0xlate'}),
    );
    await h.queue.sync();
    h.env = {...h.env, pushEnabled: true};
    h.api.register.mockRejectedValueOnce(new Error('response lost'));
    await h.queue.preferencesChanged();
    const acknowledged = h.context.registration;
    h.context.intents[btc.id] = {order: 0, kind: 'off'};
    h.setCatalog(lateTokenCatalog(false));
    h.queue.catalogChanged();
    expect(h.context.registrationUnknown).toBe(true);
    expect(h.context.registration).toBe(acknowledged);
    expect(h.context.intents[btc.id]).toEqual({order: 0, kind: 'off'});
    h.calls.length = 0;
    await h.queue.preferencesChanged();
    expect(h.calls.slice(0, 2)).toEqual(['list', 'register']);
  });
});

it('a Save waiting outside the queue keeps its original order and yields to a newer removal', async () => {
  const h = harness();
  h.register();
  h.env = {...h.env, pushEnabled: undefined};
  const saving = h.queue.save(btc, 20);
  await tick();
  const saveOrder = h.context.intents[btc.id].order;
  h.queue.remove(btc);
  await h.queue.sync();
  expect(h.state.order).toBeGreaterThan(saveOrder);
  expect(h.api.list).toHaveBeenCalledTimes(1);
  h.env = {...h.env, pushEnabled: true};
  h.queue.permissionChanged();
  await saving;
  expect(h.api.save).not.toHaveBeenCalled();
  expect(h.state.items.some(item => item.id === btc.id)).toBe(false);
});

it('keeps a restored Polygon USDC selector for editing and removal', async () => {
  const h = harness();
  h.register();
  h.held.set(selectorKey(polygonUsdc), alert(polygonUsdc));
  await h.queue.sync();
  await h.queue.save(usdc, 20);
  h.queue.remove(usdc);
  await tick();
  expect(selectorKey(h.api.save.mock.calls.at(-1)![0])).toBe(
    selectorKey(polygonUsdc),
  );
  expect(selectorKey(h.api.remove.mock.calls.at(-1)![0])).toBe(
    selectorKey(polygonUsdc),
  );
});
it('keeps an existing Ethereum WETH alert instead of switching to its new default', async () => {
  const h = harness();
  h.register();
  const ethereum = {
    chain: 'eth',
    tokenAddress: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2',
  };
  const loaded = buildCoinCatalog(SupportedCurrencyOptions, {
    tokenDataByAddress: {},
    tokenOptionsByAddress: {
      [ethereum.tokenAddress + '_e']: {
        name: 'Wrapped Ether',
        symbol: 'WETH',
        address: ethereum.tokenAddress,
        decimals: 18,
        logoURI: 'weth.png',
      },
    },
  });
  h.setCatalog(loaded);
  h.held.set(selectorKey(ethereum), alert(ethereum));
  await h.queue.sync();
  const weth = loaded.fromSelector(ethereum)!;
  await h.queue.save(weth, 15);
  await h.queue.turnOff(weth);
  expect(selectorKey(h.api.save.mock.calls.at(-1)![0])).toBe(
    selectorKey(ethereum),
  );
  expect(selectorKey(h.api.remove.mock.calls.at(-1)![0])).toBe(
    selectorKey(ethereum),
  );
});

const tickerEth = {chain: 'eth', tokenAddress: '0xtickereth'};
const tickerPolygon = {chain: 'matic', tokenAddress: '0xtickerpolygon'};
const tickerCatalog = (
  change: 'separate' | 'logo' | 'name' | 'merge' | 'rename' = 'separate',
) =>
  buildCoinCatalog(
    SupportedCurrencyOptions,
    {
      tokenDataByAddress: {},
      tokenOptionsByAddress: {
        '0xtickereth_e': {
          name: 'First Token',
          symbol: change === 'rename' ? 'NEW' : 'TICK',
          address: tickerEth.tokenAddress,
          decimals: 18,
          logoURI: 'first.png',
        },
        '0xtickerpolygon_m': {
          name:
            change === 'name'
              ? 'Renamed Token'
              : change === 'merge'
              ? 'First Token'
              : 'Second Token',
          symbol: 'TICK',
          address: tickerPolygon.tokenAddress,
          decimals: 18,
          logoURI:
            change === 'merge'
              ? 'first.png'
              : change === 'logo'
              ? 'new.png'
              : 'second.png',
        },
      },
    },
    change === 'merge'
      ? {
          [selectorKey(tickerEth)]: {
            marketId: 'same-market',
            marketCapUsd: 1,
            isStableCoin: false,
          },
          [selectorKey(tickerPolygon)]: {
            marketId: 'same-market',
            marketCapUsd: 1,
            isStableCoin: false,
          },
        }
      : undefined,
  );

describe('permanent contract rows', () => {
  it('keeps the last good symbol when a token list supplies a blank one', () => {
    const h = harness();
    const original = tickerCatalog();
    const coin = original.fromSelector(tickerEth)!;
    h.setCatalog(original);
    h.queue.add(coin);
    h.setCatalog(
      buildCoinCatalog(SupportedCurrencyOptions, {
        tokenDataByAddress: {},
        tokenOptionsByAddress: {
          '0xtickereth_e': {
            name: 'First Token',
            symbol: '  ',
            address: tickerEth.tokenAddress,
            decimals: 18,
          },
        },
      }),
    );
    h.queue.catalogChanged();
    expect(h.state.items.at(-1)).toEqual(coin);
  });

  it('allows a different token with the same ticker and stores no search key or assets', () => {
    const h = harness(),
      c = tickerCatalog();
    h.setCatalog(c);
    expect(
      h.queue.add(c.match({currencyAbbreviation: 'tick', ...tickerEth})!),
    ).toBe(true);
    expect(
      h.queue.add(c.match({currencyAbbreviation: 'tick', ...tickerPolygon})!),
    ).toBe(true);
    expect(h.state.items.at(-2)?.id).toBe(selectorKey(tickerEth));
    const row = h.state.items.at(-1)!;
    expect(row.id).toBe(selectorKey(tickerPolygon));
    expect(row).not.toHaveProperty('assets');
    expect(row).not.toHaveProperty('displayKey');
  });
  it.each(['logo', 'name', 'merge', 'split', 'rename'] as const)(
    '%s refresh changes display metadata only, never rows or operation state',
    async change => {
      const h = harness(),
        c = tickerCatalog(change === 'split' ? 'merge' : 'separate');
      h.setCatalog(c);
      h.register();
      h.held.set(selectorKey(tickerPolygon), alert(tickerPolygon));
      await h.queue.sync();
      const row = h.state.items.at(-1)!;
      h.context.alerts[row.id].unknown = true;
      h.context.unknownSelectors[selectorKey(tickerPolygon)] = true;
      h.context.intents[row.id] = {kind: 'save', order: 12};
      h.context.registrationUnknown = true;
      h.context.pendingRemovals[selectorKey(tickerEth)] = {
        itemId: row.id,
        selector: tickerEth,
        order: 9,
        scope: 'selector',
      };
      const contexts = JSON.parse(JSON.stringify(h.state.contexts));
      const rows = h.state.items.map(
        ({name: _name, image: _image, ...rest}) => rest,
      );
      const order = h.state.order;
      h.setCatalog(tickerCatalog(change === 'split' ? 'separate' : change));
      h.queue.catalogChanged();
      expect(
        h.state.items.map(({name: _name, image: _image, ...rest}) => rest),
      ).toEqual(rows);
      expect(h.state.contexts).toEqual(contexts);
      expect(h.state.order).toBe(order);
    },
  );
  it.each(['save', 'off'] as const)(
    'keeps an in-flight %s on its original row and selector through search merge/split',
    async operation => {
      const h = harness(),
        c = tickerCatalog();
      h.setCatalog(c);
      h.register();
      h.held.set(selectorKey(tickerPolygon), alert(tickerPolygon));
      await h.queue.sync();
      const row = h.state.items.at(-1)!;
      const saveGate = deferred<PriceAlert>(),
        offGate = deferred<{disabled: true}>();
      if (operation === 'save')
        h.api.save.mockReturnValueOnce(saveGate.promise);
      else h.api.remove.mockReturnValueOnce(offGate.promise);
      const work =
        operation === 'save' ? h.queue.save(row, 20) : h.queue.turnOff(row);
      await tick();
      const intent = {...h.context.intents[row.id]};
      h.setCatalog(tickerCatalog('merge'));
      h.queue.catalogChanged();
      h.setCatalog(tickerCatalog('rename'));
      h.queue.catalogChanged();
      expect(h.context.intents).toEqual({[row.id]: intent});
      saveGate.resolve(alert(tickerPolygon, 20));
      offGate.resolve({disabled: true});
      await work;
      expect(h.state.items.at(-1)?.id).toBe(selectorKey(tickerPolygon));
      expect(h.state.items.at(-1)?.selector).toEqual(tickerPolygon);
      expect(h.context.pendingRemovals).toEqual({});
      expect(h.context.alerts[row.id]?.alert).toEqual(
        operation === 'save' ? alert(tickerPolygon, 20) : undefined,
      );
    },
  );
  it('skips a returned exact selector with a pending removal', async () => {
    const h = harness();
    h.setCatalog(tickerCatalog());
    h.register();
    await h.queue.sync();
    h.context.pendingRemovals[selectorKey(tickerPolygon)] = {
      itemId: selectorKey(tickerPolygon),
      selector: tickerPolygon,
      order: 1,
      scope: 'selector',
    };
    h.api.remove.mockRejectedValue(new Error('offline'));
    h.held.set(selectorKey(tickerPolygon), alert(tickerPolygon));
    h.advance();
    await h.queue.sync();
    expect(h.context.alerts[selectorKey(tickerPolygon)]).toBeUndefined();
    expect(
      h.state.items.some(row => row.id === selectorKey(tickerPolygon)),
    ).toBe(false);
  });
  it('retains each alert when the provider starts grouping two previously independent contracts', async () => {
    const h = harness();
    h.setCatalog(tickerCatalog());
    h.register();
    for (const selector of [tickerEth, tickerPolygon])
      h.held.set(selectorKey(selector), alert(selector));
    await h.queue.sync();
    h.setCatalog(tickerCatalog('merge'));
    h.queue.catalogChanged();
    h.advance();
    await h.queue.sync();
    for (const selector of [tickerEth, tickerPolygon]) {
      expect(h.context.alerts[selectorKey(selector)].alert).toEqual(
        alert(selector),
      );
      expect(
        h.state.items.find(row => row.id === selectorKey(selector))?.selector,
      ).toEqual(selector);
    }
    expect(h.api.remove).not.toHaveBeenCalled();
    expect(h.context.pendingRemovals).toEqual({});
  });

  it('an exact chosen selector wins over the ticker currently in the lists', async () => {
    const h = harness(),
      c = tickerCatalog();
    h.setCatalog(c);
    h.queue.add(c.fromSelector(tickerEth)!);
    h.register();
    h.setCatalog(tickerCatalog('rename'));
    h.held.set(selectorKey(tickerEth), alert(tickerEth));
    await h.queue.sync();
    expect(Object.keys(h.context.alerts)).toEqual([selectorKey(tickerEth)]);
    expect(h.state.items).toHaveLength(9);
  });
  it('an alert on a new contract does not replace an existing same-ticker row', async () => {
    const h = harness(),
      c = tickerCatalog();
    h.setCatalog(c);
    h.queue.add(c.fromSelector(tickerEth)!);
    h.register();
    h.held.set(selectorKey(tickerPolygon), alert(tickerPolygon));
    await h.queue.sync();
    expect(h.state.items).toHaveLength(10);
    expect(h.state.items.at(-2)?.selector).toEqual(tickerEth);
    expect(h.state.items.at(-1)).toMatchObject({
      id: selectorKey(tickerPolygon),
      symbol: 'TICK',
      name: 'Second Token',
      image: {uri: 'second.png'},
      selector: tickerPolygon,
    });
  });
  it('an unknown ticker adds one row for the exact returned token', async () => {
    const h = harness();
    h.setCatalog(tickerCatalog());
    h.register();
    h.held.set(selectorKey(tickerPolygon), alert(tickerPolygon));
    await h.queue.sync();
    expect(h.state.items.at(-1)).toMatchObject({
      id: selectorKey(tickerPolygon),
      name: 'Second Token',
      selector: tickerPolygon,
    });
    expect(h.context.alerts[selectorKey(tickerPolygon)]?.alert).toEqual(
      alert(tickerPolygon),
    );
  });
  it('an unknown selector waits for token details without treating them as a fresh backend answer', async () => {
    const h = harness();
    h.register();
    h.held.set(selectorKey(tickerPolygon), alert(tickerPolygon));
    await h.queue.sync();
    expect(h.context.unresolved).toEqual([alert(tickerPolygon)]);
    h.context.registrationUnknown = true;
    h.context.unknownSelectors[selectorKey(tickerPolygon)] = true;
    h.setCatalog(tickerCatalog());
    h.queue.catalogChanged();
    expect(h.context.alerts[selectorKey(tickerPolygon)]?.alert).toEqual(
      alert(tickerPolygon),
    );
    expect(h.context.unresolved).toEqual([]);
    expect(h.context.registrationUnknown).toBe(true);
    expect(h.context.unknownSelectors[selectorKey(tickerPolygon)]).toBe(true);
  });
  it('saves and edits two same-ticker alerts independently, then removes only the requested one', async () => {
    const h = harness(),
      c = tickerCatalog();
    h.setCatalog(c);
    const a = c.fromSelector(tickerEth)!,
      b = c.fromSelector(tickerPolygon)!;
    await h.queue.save(a, 5);
    await h.queue.save(b, 10);
    await h.queue.save(b, 20);
    await h.queue.sync();
    expect(h.context.alerts[a.id].alert.thresholdPct).toBe(5);
    expect(h.context.alerts[b.id].alert.thresholdPct).toBe(20);
    expect(h.context.pendingRemovals).toEqual({});
    h.queue.remove(b);
    await tick();
    expect([...h.held.keys()]).toEqual([a.id]);
    expect(h.context.alerts[a.id].alert.thresholdPct).toBe(5);
    expect(h.api.remove).toHaveBeenCalledTimes(1);
    await h.queue.turnOff(a);
    expect(h.held.size).toBe(0);
  });

  it('keeps identity A’s recorded Ethereum alert through B’s chosen Polygon selector, ticker rename, and an in-flight list followed by Turn Off', async () => {
    const h = harness();
    h.setCatalog(tickerCatalog());
    h.register();
    h.held.set(selectorKey(tickerEth), alert(tickerEth));
    await h.queue.sync();
    const identityA = h.env;
    const registrationA = h.context.registration!;
    h.env = {...h.env, context: 'identity-B', externalUserId: 'braze-B'};
    h.register();
    h.held.clear();
    h.held.set(selectorKey(tickerPolygon), alert(tickerPolygon));
    await h.queue.sync();
    const row = h.state.items.find(item => item.id === selectorKey(tickerEth))!;
    expect(h.state.items.at(-1)?.selector).toEqual(tickerPolygon);
    h.setCatalog(tickerCatalog('rename'));
    h.queue.catalogChanged();
    h.env = identityA;
    h.held.clear();
    h.held.set(selectorKey(tickerEth), alert(tickerEth));
    h.advance();
    const gate = deferred<{
      registration: PriceAlertRegistration;
      alerts: PriceAlert[];
    }>();
    h.api.list.mockReturnValueOnce(gate.promise);
    const syncing = h.queue.sync();
    await tick();
    const off = h.queue.turnOff(row);
    gate.resolve({registration: registrationA, alerts: [alert(tickerEth)]});
    await syncing;
    await off;
    expect(h.held.size).toBe(0);
    expect(h.context.alerts).toEqual({});
    expect(
      h.state.items.filter(item => item.id === selectorKey(tickerEth)),
    ).toHaveLength(1);
    expect(
      h.state.items.find(item => item.id === selectorKey(tickerEth))?.selector,
    ).toEqual(tickerEth);
    expect(
      h.state.contexts['identity-B'].alerts[selectorKey(tickerPolygon)]?.alert,
    ).toEqual(alert(tickerPolygon));
  });
});

it('keeps a queued Save on its exact contract when market metadata changes while waiting for permission', async () => {
  const h = harness(),
    c = tickerCatalog();
  h.setCatalog(c);
  h.register();
  const row = c.fromSelector(tickerEth)!;
  h.queue.add(row);
  h.env = {...h.env, pushEnabled: undefined};
  const saving = h.queue.save(row, 20);
  await tick();
  h.setCatalog(tickerCatalog('merge'));
  h.queue.catalogChanged();
  h.env = {...h.env, pushEnabled: true};
  h.queue.permissionChanged();
  await saving;
  expect(h.api.save.mock.calls.at(-1)![0]).toEqual(tickerEth);
  expect(h.state.items.at(-1)).toMatchObject({
    id: selectorKey(tickerEth),
    symbol: 'TICK',
    selector: tickerEth,
    name: 'First Token',
  });
});

it('does not remove a recorded selector when a waiting response contains that exact selector again', async () => {
  const h = harness();
  h.setCatalog(tickerCatalog());
  h.register();
  h.held.set(selectorKey(tickerPolygon), alert(tickerPolygon));
  await h.queue.sync();
  h.context.unresolved = [{...alert(tickerPolygon)}];
  h.context.unresolvedOrder = h.state.order;
  h.context.registrationUnknown = true;
  h.context.unknownSelectors[selectorKey(tickerPolygon)] = true;
  h.queue.catalogChanged();
  expect(h.context.pendingRemovals).toEqual({});
  expect(h.context.alerts[selectorKey(tickerPolygon)]?.alert).toEqual(
    alert(tickerPolygon),
  );
  expect(h.context.registrationUnknown).toBe(true);
  expect(h.context.unknownSelectors[selectorKey(tickerPolygon)]).toBe(true);
});

it('updates a renamed ticker without changing the row identity or allowing a duplicate', async () => {
  const h = harness();
  h.setCatalog(tickerCatalog());
  h.register();
  h.held.set(selectorKey(tickerEth), alert(tickerEth));
  await h.queue.sync();
  const before = JSON.parse(JSON.stringify(h.state));
  const renamed = tickerCatalog('rename');
  h.setCatalog(renamed);
  h.queue.catalogChanged();
  expect(h.state.items.at(-1)).toMatchObject({
    id: selectorKey(tickerEth),
    symbol: 'NEW',
    selector: tickerEth,
  });
  expect(h.state.contexts).toEqual(before.contexts);
  expect(h.state.order).toBe(before.order);
  expect(
    h.queue.add(renamed.match({currencyAbbreviation: 'new', ...tickerEth})!),
  ).toBe(false);
  expect(h.state.items).toHaveLength(before.items.length);
});

describe('market membership and contract identity', () => {
  it('keeps an existing non-representative contract for edits, removal and restoring after restart', async () => {
    const h = harness(),
      merged = tickerCatalog('merge');
    h.setCatalog(merged);
    const a = merged.fromSelector(tickerEth)!,
      b = merged.fromSelector(tickerPolygon)!;
    expect(h.queue.add(b)).toBe(true);
    expect(h.queue.add(a)).toBe(false);
    await h.queue.save(a, 5);
    expect(h.api.save).toHaveBeenLastCalledWith(tickerPolygon, 5, 'USD');
    const restored = harness();
    restored.setCatalog(merged);
    restored.state = JSON.parse(JSON.stringify(h.state));
    restored.register();
    restored.held.set(b.id, alert(tickerPolygon, 5));
    await restored.queue.sync();
    await restored.queue.save(a, 15);
    expect(restored.api.save).toHaveBeenLastCalledWith(
      tickerPolygon,
      15,
      'USD',
    );
    expect(restored.state.items.filter(item => item.symbol === 'TICK')).toEqual(
      [b],
    );
    restored.queue.remove(a);
    await tick();
    expect(restored.held.size).toBe(0);
    expect(restored.api.remove.mock.calls[0][0]).toMatchObject(tickerPolygon);
  });

  it('coalesces late matches in place, keeps the alerted contract and allows a later market split', async () => {
    const h = harness(),
      separate = tickerCatalog();
    h.setCatalog(separate);
    const a = separate.fromSelector(tickerEth)!,
      b = separate.fromSelector(tickerPolygon)!;
    h.queue.add(a);
    await h.queue.save(b, 10);
    h.queue.reorder(a.id, 1);
    h.setCatalog(tickerCatalog('merge'));
    h.queue.catalogChanged();
    expect(h.state.items).toHaveLength(10);
    const displayed = groupsFor(h.state, tickerCatalog('merge'));
    expect(displayed).toHaveLength(9);
    expect(displayed[1].coin.id).toBe(b.id);
    expect(h.context.alerts[b.id]?.alert).toEqual(alert(tickerPolygon));
    expect(h.queue.add(a)).toBe(false);
    h.setCatalog(separate);
    h.queue.catalogChanged();
    expect(h.queue.add(a)).toBe(false);
    expect(groupsFor(h.state, separate)).toHaveLength(10);
    expect(h.api.remove).not.toHaveBeenCalled();
    expect(h.api.save).toHaveBeenCalledTimes(1);
  });
});

it('coalesces two equivalent rows once only one saved alert needs to remain visible', async () => {
  const h = harness(),
    merged = tickerCatalog('merge');
  h.register();
  h.setCatalog(merged);
  h.held.set(selectorKey(tickerEth), alert(tickerEth));
  h.held.set(selectorKey(tickerPolygon), alert(tickerPolygon));
  await h.queue.sync();
  expect(h.state.items).toHaveLength(10);
  await h.queue.turnOff(merged.fromSelector(tickerEth)!);
  expect(h.state.items).toHaveLength(10);
  expect(groupsFor(h.state, merged)).toHaveLength(9);
  expect(groupsFor(h.state, merged).at(-1)?.coin.selector).toEqual(
    tickerPolygon,
  );
  expect([...h.held.keys()]).toEqual([selectorKey(tickerPolygon)]);
});

it('cannot create two rules for a single market from overlapping saves', async () => {
  const h = harness(),
    merged = tickerCatalog('merge');
  h.setCatalog(merged);
  const first = h.queue.save(merged.fromSelector(tickerPolygon)!, 5);
  const next = h.queue.save(merged.fromSelector(tickerEth)!, 15);
  await Promise.all([first, next]);
  expect(h.state.items).toHaveLength(9);
  expect([...h.held.keys()]).toEqual([selectorKey(tickerPolygon)]);
  expect(h.held.get(selectorKey(tickerPolygon))?.thresholdPct).toEqual(15);
  expect(h.api.remove).not.toHaveBeenCalled();
});

it('does not redirect a pending Polygon save to an ETH contract when no row exists and the grouping is unconfirmed', async () => {
  const h = harness();
  const c = {...tickerCatalog('merge'), isMetadataConfirmed: () => false};
  h.setCatalog(c);
  h.register();
  expect(
    h.state.items.find(item => item.id === selectorKey(tickerEth)),
  ).toBeUndefined();
  expect(
    h.state.items.find(item => item.id === selectorKey(tickerPolygon)),
  ).toBeUndefined();
  h.env = {...h.env, pushEnabled: undefined};
  const first = h.queue.save(c.fromSelector(tickerEth)!, 5);
  const second = h.queue.save(c.fromSelector(tickerPolygon)!, 15);
  h.env = {...h.env, pushEnabled: true};
  h.queue.permissionChanged();
  await Promise.all([first, second]);
  expect(
    h.api.save.mock.calls.map(([selector, pct]) => [
      selectorKey(selector),
      pct,
    ]),
  ).toEqual([
    [selectorKey(tickerEth), 5],
    [selectorKey(tickerPolygon), 15],
  ]);
});

const openUnconfirmedSheet = async () => {
  const h = harness();
  let confirmed = false;
  const current = {...catalog, isMetadataConfirmed: () => confirmed};
  h.setCatalog(current);
  h.register();
  h.held.set(usdc.id, alert(usdc.selector, 20));
  await h.queue.sync();

  const asset = {
    ...polygonUsdc,
    currencyAbbreviation: 'usdc',
    network: 'livenet',
  };
  const coin =
    findWatchlistRow(current, h.state.items, asset) || current.match(asset)!;
  expect(coin.selector).toEqual(polygonUsdc);
  expect(h.context.alerts[coin.id]).toBeUndefined();
  h.state = {
    ...h.state,
    alertSheet: {
      coin,
      context: 'PriceChart',
      afterAdd: false,
      isEdit: false,
      open: true,
      nonce: 1,
    },
  };

  return {
    h,
    coin,
    confirm: () => {
      confirmed = true;
    },
  };
};

it('opens the existing alert for review when confirmation changes the target, and requires another Save', async () => {
  const {h, coin, confirm} = await openUnconfirmedSheet();
  confirm();
  h.queue.catalogChanged();
  const sheet = h.state.alertSheet!;
  expect(sheet).toMatchObject({
    coin: {id: usdc.id},
    context: 'PriceChart',
    open: true,
    isEdit: true,
  });
  expect(sheet.nonce).not.toBe(1);
  h.queue.catalogChanged();
  expect(h.state.alertSheet).toBe(sheet);

  // An event from the old rendered form can arrive before React replaces it.
  await h.queue.save(coin, 10);
  expect(h.api.save).not.toHaveBeenCalled();
  expect(h.held.get(usdc.id)?.thresholdPct).toBe(20);
  await h.queue.save(sheet.coin, 15);
  expect(h.api.save).toHaveBeenCalledTimes(1);
  expect(h.held.get(usdc.id)?.thresholdPct).toBe(15);
});

it('does not reopen the form on its own first successful save to an equivalent watched contract', async () => {
  const {h, coin, confirm} = await openUnconfirmedSheet();
  h.held.clear();
  h.advance();
  await h.queue.sync();
  const draft = h.state.alertSheet;
  confirm();
  h.queue.catalogChanged();
  expect(h.state.alertSheet).toBe(draft);
  await h.queue.save(coin, 15);
  expect(h.api.save).toHaveBeenCalledTimes(1);
  expect(h.held.get(usdc.id)?.thresholdPct).toBe(15);
  h.queue.catalogChanged();
  expect(h.state.alertSheet).toMatchObject({
    isEdit: false,
    nonce: draft!.nonce,
    saved: true,
  });
});

it('rechecks the target on Save even before the catalog listener runs', async () => {
  const {h, coin, confirm} = await openUnconfirmedSheet();
  confirm();
  await h.queue.save(coin, 10);
  expect(h.api.save).not.toHaveBeenCalled();
  expect(h.held.get(usdc.id)?.thresholdPct).toBe(20);
  expect(h.state.alertSheet).toMatchObject({
    coin: {id: usdc.id},
    isEdit: true,
    open: true,
  });
});

it.each([true, false])(
  'rechecks a save waiting on permission when confirmation arrives (listener: %s)',
  async notify => {
    const {h, coin, confirm} = await openUnconfirmedSheet();
    h.env = {...h.env, pushEnabled: undefined};
    const saving = h.queue.save(coin, 10);
    confirm();
    if (notify) h.queue.catalogChanged();
    h.env = {...h.env, pushEnabled: false};
    h.queue.permissionChanged();
    await saving;
    expect(h.api.save).not.toHaveBeenCalled();
    expect(h.held.get(usdc.id)?.thresholdPct).toBe(20);
    expect(h.state.alertSheet).toMatchObject({
      coin: {id: usdc.id},
      isEdit: true,
      open: true,
    });
  },
);

it('leaves an unrelated draft and a dismissed sheet alone when metadata changes', async () => {
  const {h, confirm} = await openUnconfirmedSheet();
  const original = h.state.alertSheet!;
  const unrelated = {...original, coin: btc};
  h.state = {...h.state, alertSheet: unrelated};
  confirm();
  h.queue.catalogChanged();
  expect(h.state.alertSheet).toBe(unrelated);
  const closed = {...original, open: false};
  h.state = {...h.state, alertSheet: closed};
  h.queue.catalogChanged();
  expect(h.state.alertSheet).toBe(closed);
});
