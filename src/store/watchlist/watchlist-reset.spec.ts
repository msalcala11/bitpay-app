import {combineReducers, createStore} from 'redux';
import {persistReducer, persistStore} from 'redux-persist';
import {
  initialWatchlistState,
  resetLegacyWatchlistState,
  watchlistPersistTransform,
  watchlistReducer,
  updateWatchlist,
} from './watchlist.reducer';
import {emptyAlertContext, type WatchlistState} from './watchlist.models';
import {PriceAlertQueue} from './price-alerts.queue';
import {buildCoinCatalog, selectorKey} from './coins';
import {SupportedCurrencyOptions} from '../../constants/SupportedCurrencyOptions';

const btc = initialWatchlistState.items[0];
const old = () => ({
  ...initialWatchlistState,
  items: [{...btc}],
  contexts: {identity: emptyAlertContext()},
  order: 24,
  priceAlertsEnabled: false,
  permissionPromptShown: true,
});

const without = (value: object, key: string) => {
  const copy: Record<string, unknown> = {...value};
  delete copy[key];
  return copy;
};
const validSavedState = {
  ...initialWatchlistState,
  contexts: {identity: emptyAlertContext()},
};
const withContext = (context: unknown) => ({
  ...validSavedState,
  contexts: {identity: context},
});
const malformedStates: Array<[string, unknown]> = [
  ['items missing', without(validSavedState, 'items')],
  ['items is an object', {...validSavedState, items: {}}],
  ['items is null', {...validSavedState, items: null}],
  ['row has no id', {...validSavedState, items: [{}]}],
  ['row is null', {...validSavedState, items: [null]}],
  ['row id is a number', {...validSavedState, items: [{id: 3}]}],
  ['sparse items', {...validSavedState, items: new Array(1)}],
  ['contexts missing', without(validSavedState, 'contexts')],
  ['contexts is an array', {...validSavedState, contexts: []}],
  ['contexts is a primitive', {...validSavedState, contexts: 'bad'}],
  ['context is null', withContext(null)],
  ['context is an array', withContext([])],
  ...['alerts', 'intents', 'pendingRemovals'].flatMap(
    (field): Array<[string, unknown]> => [
      [
        `context missing ${field}`,
        withContext(without(emptyAlertContext(), field)),
      ],
      [
        `context ${field} is an array`,
        withContext({...emptyAlertContext(), [field]: []}),
      ],
      [
        `context ${field} is a primitive`,
        withContext({...emptyAlertContext(), [field]: 4}),
      ],
    ],
  ),
  [
    'pending removal is null',
    withContext({...emptyAlertContext(), pendingRemovals: {btc: null}}),
  ],
  [
    'pending removal itemId is a number',
    withContext({...emptyAlertContext(), pendingRemovals: {btc: {itemId: 3}}}),
  ],
  ['whole input is null', null],
  ['whole input is undefined', undefined],
  ['whole input is a string', 'bad'],
  ['whole input is a number', 2],
  ['whole input is a boolean', false],
  ['whole input is an array', []],
];

it.each(malformedStates)(
  'returns fresh defaults without throwing when %s',
  (_, input) => {
    let restored: WatchlistState | undefined;
    expect(() => {
      restored = resetLegacyWatchlistState(input);
    }).not.toThrow();
    expect(restored).toEqual(initialWatchlistState);
    expect(restored).not.toBe(initialWatchlistState);
    expect(restored!.items).not.toBe(initialWatchlistState.items);
    expect(restored!.contexts).not.toBe(initialWatchlistState.contexts);
  },
);

it.each([
  {id: btc.id, selector: btc.selector},
  {...btc, image: undefined},
  {...btc, image: null, name: 'Old'},
  {...btc, image: {uri: 42}},
  {...btc, image: {builtin: ''}},
  {...btc, name: 42},
  {...btc, name: ' ', symbol: 'Old'},
])(
  'rehydrates a complete catalog row from damaged display data %p',
  damaged => {
    const saved = old();
    saved.contexts.identity.alerts[btc.id] = {
      alert: {
        coin: 'btc',
        assetKey: 'native:btc',
        thresholdPct: 10,
        code: 'USD',
      },
    };
    saved.contexts.identity.intents[btc.id] = {kind: 'save', order: 23};
    const eth = initialWatchlistState.items[1];
    const restored = resetLegacyWatchlistState({
      ...saved,
      items: [eth, damaged],
    });
    expect(restored.items).toEqual([eth, btc]);
    expect(restored.contexts).toEqual(saved.contexts);
    expect(restored.order).toBe(saved.order);
    expect(resetLegacyWatchlistState(restored)).toBe(restored);
  },
);

it('keeps a listed token with a usable symbol until its catalog metadata loads', () => {
  const selector = {chain: 'sol', tokenAddress: 'MintAbC'};
  const id = selectorKey(selector);
  const restored = resetLegacyWatchlistState({
    ...old(),
    items: [{id, selector, symbol: 'TOK', image: 42}],
  });
  expect(restored.items).toEqual([
    {id, selector, symbol: 'TOK', name: 'TOK', image: {uri: ''}},
  ]);
});

it.each([undefined, 7, '', '  '])(
  'repairs or skips only rows with invalid symbol %p, preserving pending work',
  symbol => {
    const saved = old();
    const context = saved.contexts.identity;
    context.pendingRemovals['native:ltc'] = {
      itemId: 'coin:ltc',
      selector: {coin: 'ltc'},
      order: 23,
    };
    context.intents['coin:ltc'] = {kind: 'remove', order: 23};
    const token = {chain: 'eth', tokenAddress: '0xunlisted'};
    const eth = initialWatchlistState.items[1];
    const restored = resetLegacyWatchlistState({
      ...saved,
      items: [
        eth,
        {...btc, symbol, id: selectorKey(token), selector: token},
        {...btc, symbol},
      ],
    });
    expect(restored.items).toEqual([eth, btc]);
    expect(restored.contexts).toEqual(saved.contexts);
    expect(restored.order).toBe(saved.order);
    expect(restored.priceAlertsEnabled).toBe(false);
  },
);

it.each([
  ['a non-array', {}],
  ['null', null],
  ['a missing selector', [null]],
  ['a partial selector', [{chain: 'eth'}]],
  ['a numeric coin', [{coin: 4}]],
])(
  'discards malformed unresolved data (%s) without losing local edits',
  (_, unresolved) => {
    const saved = old();
    const restored = resetLegacyWatchlistState({
      ...saved,
      contexts: {identity: {...emptyAlertContext(), unresolved}},
    });
    expect(restored.contexts.identity.unresolved).toEqual([]);
    expect(restored.items).toEqual(saved.items);
    expect(restored.order).toBe(saved.order);
  },
);

it.each([
  [false, true, false, true],
  [true, false, true, false],
  [false, 'yes', false, false],
  ['false', true, true, true],
  [null, undefined, true, false],
])(
  'preserves only boolean settings on reset: %j / %j',
  (enabled, prompted, expectedEnabled, expectedPrompted) => {
    const state = {
      ...old(),
      items: [{...btc, id: 'listed:old'}],
      priceAlertsEnabled: enabled,
      permissionPromptShown: prompted,
    };
    const restored = resetLegacyWatchlistState(state);
    expect(restored).toEqual({
      ...initialWatchlistState,
      priceAlertsEnabled: expectedEnabled,
      permissionPromptShown: expectedPrompted,
    });
  },
);

it.each(['row', 'alert', 'intent', 'removal'] as const)(
  'resets saved state when an old-form ID is present in a %s, preserving only the two settings',
  place => {
    const state: WatchlistState = old();
    if (place === 'row') state.items[0].id = 'listed:old';
    if (place === 'alert')
      state.contexts.identity.alerts['listed:old'] = {
        alert: {
          coin: 'btc',
          assetKey: 'native:btc',
          thresholdPct: 10,
          code: 'USD',
        },
      };
    if (place === 'intent')
      state.contexts.identity.intents['listed:old'] = {
        kind: 'remove',
        order: 2,
      };
    if (place === 'removal')
      state.contexts.identity.pendingRemovals['native:btc'] = {
        itemId: 'listed:old',
        selector: {coin: 'btc'},
        order: 3,
        scope: 'coin',
      };
    const snapshot = JSON.parse(JSON.stringify(state));
    const restored = resetLegacyWatchlistState(state);
    expect(restored).toEqual({
      ...initialWatchlistState,
      priceAlertsEnabled: false,
      permissionPromptShown: true,
    });
    expect(state).toEqual(snapshot);
    expect(restored.items.every(row => row.id.startsWith('coin:'))).toBe(true);
  },
);

it('leaves current ticker state untouched, including ignored legacy assets fields', () => {
  const state = old();
  Object.assign(state.items[0], {
    assets: [{chain: 'btc', currencyAbbreviation: 'btc'}],
  });
  state.contexts.identity.intents['coin:btc'] = {kind: 'save', order: 1};
  expect(resetLegacyWatchlistState(state)).toBe(state);
});

it('rehydrates before requests, then restores backend-held alerts and registration under the same signing identity after the accepted loss of an unsent removal', async () => {
  const selector = {chain: 'eth', tokenAddress: '0xrestored'};
  const alert = {
    ...selector,
    assetKey: selectorKey(selector),
    thresholdPct: 10 as const,
    code: 'USD',
  };
  const saved: WatchlistState = {
    ...old(),
    priceAlertsEnabled: true,
    items: [{...btc, id: 'listed:old'}],
  };
  saved.contexts.identity.pendingRemovals[selectorKey(selector)] = {
    itemId: 'listed:old',
    selector,
    order: 17,
    scope: 'coin',
  };
  const identity = {
    pub: 'same-signing-public-key',
    priv: 'test-only-signing-key',
  };
  const storage = {
    getItem: jest.fn(async () =>
      JSON.stringify({
        WATCHLIST: JSON.stringify(saved),
        APP: JSON.stringify({identity}),
      }),
    ),
    setItem: jest.fn(async () => undefined),
    removeItem: jest.fn(async () => undefined),
  };
  const reducer = persistReducer(
    {key: 'root', storage, transforms: [watchlistPersistTransform], timeout: 0},
    combineReducers({
      WATCHLIST: watchlistReducer,
      APP: (state = {identity}) => state,
    }),
  );
  const store = createStore(reducer);
  let persistor: ReturnType<typeof persistStore>;
  await new Promise<void>(resolve => {
    persistor = persistStore(store, undefined, resolve);
  });
  expect(store.getState().WATCHLIST).toEqual({
    ...initialWatchlistState,
    permissionPromptShown: true,
  });
  expect(store.getState().APP.identity).toEqual(identity);
  const registration = {
    registered: true as const,
    externalUserId: 'same-braze',
    brazeDeviceId: 'da85e543-cfc3-4abe-a118-06c389bcca37',
    pushEnabled: true,
    priceAlertsEnabled: true,
  };
  const api = {
    list: jest.fn(async () => ({registration, alerts: [alert]})),
    register: jest.fn(),
    save: jest.fn(),
    remove: jest.fn(),
  };
  const catalog = buildCoinCatalog(SupportedCurrencyOptions, {
    tokenDataByAddress: {},
    tokenOptionsByAddress: {
      '0xrestored_e': {
        name: 'Restored Token',
        symbol: 'REST',
        address: '0xrestored',
        decimals: 18,
      },
    },
  });
  const queue = new PriceAlertQueue({
    getBrazeDeviceId: async () => registration.brazeDeviceId,
    read: () => store.getState().WATCHLIST,
    write: state => {
      store.dispatch(updateWatchlist(state));
    },
    catalog: () => catalog,
    environment: () => ({
      context: store.getState().APP.identity.pub,
      externalUserId: 'same-braze',
      pushEnabled: true,
      currency: 'USD',
    }),
    api: () => api,
  });
  await queue.sync();
  const current = store.getState().WATCHLIST;
  expect(api.list).toHaveBeenCalledTimes(1);
  expect(api.remove).not.toHaveBeenCalled();
  expect(api.register).not.toHaveBeenCalled();
  expect(current.items.at(-1)).toMatchObject({
    id: selectorKey(selector),
    selector,
    name: 'Restored Token',
  });
  expect(
    current.contexts[identity.pub].alerts[selectorKey(selector)].alert,
  ).toEqual(alert);
  expect(current.contexts[identity.pub].registration).toEqual(registration);
  expect(store.getState().APP.identity).toEqual(identity);
  persistor!.pause();
  await persistor!.flush();
});

it('upgrades ticker IDs without losing order, distinct contracts, alerts or offline work', () => {
  const a = {chain: 'eth', tokenAddress: '0xAbC'};
  const b = {chain: 'sol', tokenAddress: 'MintAbC'};
  const pending = {chain: 'matic', tokenAddress: '0xAaA'};
  const item = {
    id: 'coin:uni',
    name: 'Original',
    symbol: 'UNI',
    image: {uri: ''},
    selector: a,
  };
  const context = (selector: typeof a) => ({
    ...emptyAlertContext(),
    alerts: {
      [item.id]: {
        alert: {
          ...selector,
          assetKey: selectorKey(selector),
          thresholdPct: 10 as const,
          code: 'USD',
        },
      },
    },
    intents: {[item.id]: {kind: 'save' as const, order: 6}},
  });
  const state: WatchlistState = {
    ...old(),
    items: [item, btc],
    defaultOrderSet: true,
    contexts: {
      first: {
        ...context(a),
        pendingRemovals: {
          [selectorKey(pending)]: {
            selector: pending,
            itemId: 'coin:old',
            order: 3,
            scope: 'coin',
          },
        },
      },
      second: context(b),
    },
  };
  const restored = resetLegacyWatchlistState(state);
  expect(restored.items.map(i => i.id)).toEqual([selectorKey(a), btc.id]);
  expect(restored.items[0].selector).toEqual(a);
  expect(restored.order).toBe(24);
  expect(restored.defaultOrderSet).toBe(true);
  for (const [key, selector] of [
    ['first', a],
    ['second', b],
  ] as const) {
    const current = restored.contexts[key];
    expect(Object.keys(current.alerts)).toEqual([selectorKey(selector)]);
    expect(current.alerts[selectorKey(selector)].alert).toEqual(
      state.contexts[key].alerts[item.id].alert,
    );
    expect(current.intents[selectorKey(selector)]).toEqual({
      kind: 'save',
      order: 6,
    });
  }
  expect(
    restored.contexts.first.pendingRemovals[selectorKey(pending)],
  ).toMatchObject({itemId: selectorKey(pending), selector: pending});
  expect(state.items[0].id).toBe('coin:uni');
  expect(resetLegacyWatchlistState(restored)).toBe(restored);
});

it('does not replay a legacy ticker-based duplicate cleanup against an unrelated contract', () => {
  const state = old();
  const selector = {chain: 'eth', tokenAddress: '0xabc'};
  const key = selectorKey(selector);
  state.contexts.identity.pendingRemovals[key] = {
    selector,
    itemId: 'coin:uni',
    order: 4,
    scope: 'selector',
  };
  expect(
    resetLegacyWatchlistState(state).contexts.identity.pendingRemovals,
  ).toEqual({});
  expect(state.contexts.identity.pendingRemovals[key]).toBeDefined();
});
