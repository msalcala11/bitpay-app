import React from 'react';
import {act, fireEvent, render} from '@testing-library/react-native';
import PushNotifications from './PushNotifications';
import {AppEffects} from '../../../../../store/app';
import {Analytics} from '../../../../../store/analytics/analytics.effects';
import {showNotificationsDisabled} from '../notificationPermission';

const mockState = {
  APP: {notificationsAccepted: false},
  WATCHLIST: {
    priceAlertsEnabled: true,
    request: undefined as {status: string} | undefined,
  },
};
const mockDispatch = jest.fn(action => action);
jest.mock('../../../../../utils/hooks', () => ({
  useAppSelector: (selector: any) => selector(mockState),
  useAppDispatch: () => mockDispatch,
}));
jest.mock('../../../../../store/app/app.selectors', () => ({
  selectNotificationsAccepted: (s: any) => s.APP.notificationsAccepted,
}));
jest.mock('../../../../../store/watchlist/watchlist.selectors', () => ({
  selectAlertsAvailable: () => true,
  selectAlertContext: () => ({registration: {registered: true}}),
}));
jest.mock('../../../../../store/watchlist/watchlist.effects', () => ({}));
jest.mock('../../../../../store/app', () => ({
  AppEffects: {
    checkNotificationsPermissions: jest.fn(),
    requestNotificationsPermissions: jest.fn(),
    setNotifications: jest.fn(),
  },
}));
jest.mock('../../../../../store/app/app.actions', () => ({}));
jest.mock('../../../../../store/analytics/analytics.effects', () => ({
  Analytics: {track: jest.fn()},
}));
jest.mock('../notificationPermission', () => ({
  showNotificationsDisabled: jest.fn(),
}));
jest.mock('../../../../watchlist/watchlistUi.effects', () => ({
  changePriceAlertsFromUi: jest.fn(() => ({type: 'TOGGLE'})),
}));
jest.mock('react-i18next', () => ({
  useTranslation: () => ({t: (s: string) => s}),
}));
jest.mock('../../../../../components/styled/Containers', () => ({
  Hr: () => null,
  SettingTitle: require('react-native').Text,
}));
jest.mock(
  '../../../../../components/toggle-switch/ToggleSwitch',
  () => () => null,
);
jest.mock('../../SettingsRoot', () => ({
  SettingsContainer: require('react-native').View,
}));
jest.mock('@components/base/TouchableOpacity', () => ({
  TouchableOpacity: require('react-native').TouchableOpacity,
}));

beforeEach(() => {
  jest.clearAllMocks();
  mockState.APP.notificationsAccepted = false;
  mockState.WATCHLIST.request = undefined;
  jest
    .mocked(AppEffects.checkNotificationsPermissions)
    .mockResolvedValue(false);
});
async function press() {
  const screen = render(<PushNotifications />);
  await act(async () => {
    await fireEvent.press(screen.getByText('Push Notifications'));
  });
}
it('tracks the allowed prompt from Settings once', async () => {
  (AppEffects.requestNotificationsPermissions as jest.Mock).mockReturnValue(
    Promise.resolve(true),
  );
  await press();
  expect(Analytics.track).toHaveBeenCalledWith(
    'Push Permission Prompt Result',
    {result: 'allowed', context: 'PushNotifications'},
  );
  expect(Analytics.track).toHaveBeenCalledTimes(1);
  expect(AppEffects.setNotifications).toHaveBeenCalledWith(true);
});
it.each(['denied', 'dismissed', 'allowed'] as const)(
  'tracks %s from a Settings recovery prompt once',
  async result => {
    (AppEffects.requestNotificationsPermissions as jest.Mock).mockReturnValue(
      Promise.resolve(false),
    );
    jest
      .mocked(showNotificationsDisabled)
      .mockImplementationOnce(answer => answer?.(result));
    await press();
    expect(Analytics.track).toHaveBeenCalledTimes(1);
    expect(Analytics.track).toHaveBeenCalledWith(
      'Push Permission Prompt Result',
      {result, context: 'PushNotifications'},
    );
  },
);
it.each([true, false])(
  'skips tracking when toggling from %s without a permission prompt',
  async enabled => {
    mockState.APP.notificationsAccepted = enabled;
    jest
      .mocked(AppEffects.checkNotificationsPermissions)
      .mockResolvedValue(true);
    await press();
    expect(Analytics.track).not.toHaveBeenCalled();
    expect(AppEffects.setNotifications).toHaveBeenCalledWith(!enabled);
  },
);

it.each(['loading', 'saving'])(
  'allows existing users to opt out during %s',
  async status => {
    mockState.APP.notificationsAccepted = true;
    mockState.WATCHLIST.request = {status};
    const screen = render(<PushNotifications />);
    await act(async () => {
      fireEvent.press(screen.getByText('Price Alerts'));
    });
    const {
      changePriceAlertsFromUi,
    } = require('../../../../watchlist/watchlistUi.effects');
    expect(changePriceAlertsFromUi).toHaveBeenCalledWith(false);
  },
);
