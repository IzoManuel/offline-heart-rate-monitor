import test from 'node:test';
import assert from 'node:assert/strict';
import { parseHeartRate, startHeartRateNotifications, stopHeartRateNotifications } from '../src/utils/bluetooth.js';

test('converts Bluetooth RR units of 1/1024 second into milliseconds', () => {
  const packet = new Uint8Array([0x10, 60, 0x00, 0x04]);
  const parsed = parseHeartRate(new DataView(packet.buffer));

  assert.equal(parsed.heartRate, 60);
  assert.deepEqual(parsed.rrIntervals, [1000]);
});

test('removes the notification listener when monitoring stops', async () => {
  let added;
  let removed;
  const characteristic = {
    async startNotifications() {},
    async stopNotifications() {},
    addEventListener(_name, handler) { added = handler; },
    removeEventListener(_name, handler) { removed = handler; }
  };
  const server = {
    connected: true,
    async getPrimaryService() { return { getCharacteristic: async () => characteristic }; }
  };
  await startHeartRateNotifications(server, () => {});
  await stopHeartRateNotifications(characteristic);
  assert.equal(removed, added);
});

test('cleans up a characteristic safely after its GATT server disconnects', async () => {
  let removed = 0;
  let stopped = 0;
  const characteristic = {
    async startNotifications() {},
    addEventListener() {},
    removeEventListener() { removed += 1; },
    async stopNotifications() { stopped += 1; throw new Error('GATT Server is disconnected. Cannot perform GATT operations.'); }
  };
  const server = {
    connected: true,
    async getPrimaryService() { return { getCharacteristic: async () => characteristic }; }
  };

  await startHeartRateNotifications(server, () => {});
  await stopHeartRateNotifications(characteristic);
  assert.equal(removed, 1);
  assert.equal(stopped, 1);
});

test('does not start notifications on a disconnected GATT server', async () => {
  await assert.rejects(
    () => startHeartRateNotifications({ connected: false }, () => {}),
    /disconnected.*Reconnect/i
  );
});
