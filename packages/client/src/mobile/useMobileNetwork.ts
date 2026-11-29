import { useEffect, useState } from 'react';

export type NetworkMode = 'auto' | 'wifi' | 'mobile';
export interface MobileNetwork { type: 'wifi' | 'mobile' | 'unknown'; saveData: boolean }
interface ConnectionInfo extends EventTarget { type?: string; saveData?: boolean }
const MODE_KEY = 'overlord:mobileNetworkMode';

export function readNetworkMode(): NetworkMode {
  try {
    const mode = localStorage.getItem(MODE_KEY);
    return mode === 'wifi' || mode === 'mobile' ? mode : 'auto';
  } catch { return 'auto'; }
}
export function saveNetworkMode(mode: NetworkMode): void {
  try { localStorage.setItem(MODE_KEY, mode); } catch { /* private mode */ }
}
function connection(): ConnectionInfo | undefined {
  return (navigator as Navigator & { connection?: ConnectionInfo }).connection;
}
export function readMobileNetwork(): MobileNetwork {
  const info = connection();
  // effectiveType (e.g. '4g') describes speed, not Wi-Fi versus cellular.
  const type = info?.type === 'wifi' || info?.type === 'ethernet' ? 'wifi'
    : info?.type === 'cellular' ? 'mobile' : 'unknown';
  return { type, saveData: info?.saveData === true };
}
export function mobileUpdateInterval(seconds: number, auto: boolean, mode: NetworkMode, network: MobileNetwork): number {
  const conserve = mode === 'mobile' || (mode === 'auto' && (network.type !== 'wifi' || network.saveData));
  return (auto && conserve ? Math.max(10, seconds) : seconds) * 1000;
}
export function useMobileNetwork(): MobileNetwork {
  const [network, setNetwork] = useState(readMobileNetwork);
  useEffect(() => {
    const info = connection();
    const update = () => {
      const next = readMobileNetwork();
      setNetwork(prev => prev.type === next.type && prev.saveData === next.saveData ? prev : next);
    };
    info?.addEventListener('change', update);
    window.addEventListener('online', update);
    window.addEventListener('focus', update);
    document.addEventListener('visibilitychange', update);
    return () => {
      info?.removeEventListener('change', update);
      window.removeEventListener('online', update);
      window.removeEventListener('focus', update);
      document.removeEventListener('visibilitychange', update);
    };
  }, []);
  return network;
}
