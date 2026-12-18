import {
  updateRegistration,
  updateAlertCurrency,
} from './price-alerts.preferences';
const current = {
  externalUserId: 'A',
  priceAlertsEnabled: true,
  pushEnabled: true,
};
const previous = {...current, registered: true as const, brazeDeviceId: 'old'};
it('derives registration changes from the current permission and device', async () => {
  const api = {register: jest.fn().mockResolvedValue(previous)};
  await updateRegistration(
    api,
    previous,
    async () => null,
    () => ({...current, pushEnabled: false}),
  );
  expect(api.register).toHaveBeenCalledWith({
    pushEnabled: false,
    brazeDeviceId: null,
  });
  await updateRegistration(
    api,
    previous,
    async () => 'old',
    () => current,
  );
  expect(api.register).toHaveBeenCalledTimes(1);
});
it('abandons a stale identity after the native device lookup', async () => {
  const api = {register: jest.fn()};
  let active = true;
  await updateRegistration(
    api,
    previous,
    async () => {
      active = false;
      return 'new';
    },
    () => (active ? current : undefined),
  );
  expect(api.register).not.toHaveBeenCalled();
});
it('uses the confirmed threshold and case-sensitive selector on currency changes', async () => {
  const api = {save: jest.fn()};
  const alert = {
    chain: 'sol',
    tokenAddress: 'MintAbC',
    assetKey: 'token:sol:MintAbC',
    thresholdPct: 0.1 as const,
    code: 'USD',
  };
  await updateAlertCurrency(api, alert, 'EUR');
  expect(api.save).toHaveBeenCalledWith(alert, 0.1, 'EUR');
});
