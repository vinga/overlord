// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { mobileUpdateInterval, readMobileNetwork, useMobileNetwork, readNetworkMode, saveNetworkMode } from '../useMobileNetwork';

afterEach(() => { localStorage.clear(); vi.unstubAllGlobals(); });
it('uses the reported network type and never treats a fast connection as proof of Wi-Fi', () => {
  vi.stubGlobal('navigator', { connection: { type: 'wifi', effectiveType: '4g' } });
  expect(readMobileNetwork().type).toBe('wifi');
  vi.stubGlobal('navigator', { connection: { type: 'cellular', effectiveType: '4g' } });
  expect(readMobileNetwork().type).toBe('mobile');
  vi.stubGlobal('navigator', { connection: { effectiveType: '4g' } });
  expect(readMobileNetwork().type).toBe('unknown');
  vi.stubGlobal('navigator', {});
  expect(readMobileNetwork()).toEqual({ type: 'unknown', saveData: false });
});
it('conserves data on cellular, unknown networks and data saver without overriding a manual interval', () => {
  const wifi = { type: 'wifi', saveData: false } as const;
  expect(mobileUpdateInterval(2, true, 'auto', wifi)).toBe(2000);
  for (const type of ['mobile', 'unknown'] as const) {
    expect(mobileUpdateInterval(2, true, 'auto', { type, saveData: false })).toBe(10000);
    expect(mobileUpdateInterval(2, false, 'auto', { type, saveData: false })).toBe(2000);
  }
  expect(mobileUpdateInterval(2, true, 'auto', { ...wifi, saveData: true })).toBe(10000);
  expect(mobileUpdateInterval(2, true, 'mobile', wifi)).toBe(10000);
  expect(mobileUpdateInterval(2, true, 'wifi', { type: 'unknown', saveData: false })).toBe(2000);
  expect(mobileUpdateInterval(60, true, 'mobile', wifi)).toBe(60000);
});
it('reacts to switching between Wi-Fi and cellular while the page stays open', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  class Connection extends EventTarget { type = 'wifi'; saveData = false; }
  const connection = new Connection();
  vi.stubGlobal('navigator', { connection });
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host);
  function Probe() { return <span>{mobileUpdateInterval(2, true, 'auto', useMobileNetwork())}</span>; }
  try {
    act(() => root.render(<Probe />));
    expect(host.textContent).toBe('2000');
    act(() => { connection.type = 'cellular'; connection.dispatchEvent(new Event('change')); });
    expect(host.textContent).toBe('10000');
    act(() => { connection.type = 'wifi'; connection.dispatchEvent(new Event('change')); });
    expect(host.textContent).toBe('2000');
  } finally { act(() => root.unmount()); host.remove(); }
});
it('keeps the network override on this device', () => {
  expect(readNetworkMode()).toBe('auto');
  saveNetworkMode('wifi'); expect(readNetworkMode()).toBe('wifi');
  localStorage.setItem('overlord:mobileNetworkMode', 'invalid');
  expect(readNetworkMode()).toBe('auto');
});
