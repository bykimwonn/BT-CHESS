import { useEffect, useRef, useState } from 'react';
import { Icon } from './Icon';

/**
 * Connection and battery awareness.
 *
 * Latency is measured for real (an /api/health round trip every 15s) because it
 * is the only signal that works in every browser; the Network Information API
 * and Battery Status API are progressive enhancements that simply stay hidden
 * where they are unsupported. Reminders are shown once, can be dismissed, and
 * disappear on their own when the condition clears — they never block a move.
 */

type Quality = 'strong' | 'fair' | 'weak' | 'offline';

interface ConnectionLike {
  effectiveType?: string;
  saveData?: boolean;
  addEventListener?: (type: string, listener: () => void) => void;
  removeEventListener?: (type: string, listener: () => void) => void;
}

interface BatteryLike {
  level: number;
  charging: boolean;
  addEventListener?: (type: string, listener: () => void) => void;
  removeEventListener?: (type: string, listener: () => void) => void;
}

const qualityOf = (latency: number | null, online: boolean): Quality => {
  if (!online) return 'offline';
  if (latency === null) return 'fair';
  if (latency < 120) return 'strong';
  if (latency <= 350) return 'fair';
  return 'weak';
};

const LABEL: Record<Quality, string> = { strong: 'Strong', fair: 'Fair', weak: 'Weak', offline: 'Offline' };

export function DeviceStatusBar({ showReminders = true }: { showReminders?: boolean }) {
  const [online, setOnline] = useState(() => (typeof navigator === 'undefined' ? true : navigator.onLine));
  const [latency, setLatency] = useState<number | null>(null);
  const [connection, setConnection] = useState<{ effectiveType?: string; saveData?: boolean }>({});
  const [battery, setBattery] = useState<{ level: number; charging: boolean } | null>(null);
  const [dismissed, setDismissed] = useState<Record<string, boolean>>({});
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  // Real round-trip latency, measured against the health endpoint we already own.
  useEffect(() => {
    let stopped = false;
    const ping = async () => {
      const started = performance.now();
      try {
        const response = await fetch('/api/health', { cache: 'no-store', credentials: 'same-origin' });
        if (!response.ok) throw new Error('health failed');
        if (stopped || !mounted.current) return;
        setLatency(Math.round(performance.now() - started));
        // A completed round trip *is* connectivity. `navigator.onLine` latches
        // false on some Android/carrier combinations and never recovers on its
        // own, which left this pill reading "Offline" while every request was
        // answering 200. The measurement wins; the flag is only a hint.
        setOnline(true);
      } catch {
        if (stopped || !mounted.current) return;
        setLatency(null);
        // Only claim offline when the browser agrees: a 5xx from the API is a
        // server problem, not a disconnected player.
        if (typeof navigator !== 'undefined' && navigator.onLine === false) setOnline(false);
      }
    };
    void ping();
    const timer = window.setInterval(() => { if (document.visibilityState === 'visible') void ping(); }, 15_000);
    const onOnline = () => setOnline(true);
    const onOffline = () => setOnline(false);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      stopped = true;
      window.clearInterval(timer);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, []);

  // Chromium-only network information.
  useEffect(() => {
    const nav = navigator as Navigator & { connection?: ConnectionLike };
    const conn = nav.connection;
    if (!conn) return;
    const read = () => setConnection({ effectiveType: conn.effectiveType, saveData: conn.saveData });
    read();
    conn.addEventListener?.('change', read);
    return () => conn.removeEventListener?.('change', read);
  }, []);

  // Battery is supported on Chromium and Android; Safari/Firefox leave it null
  // and the icon is simply not rendered.
  useEffect(() => {
    const nav = navigator as Navigator & { getBattery?: () => Promise<BatteryLike> };
    if (typeof nav.getBattery !== 'function') return;
    let batteryRef: BatteryLike | null = null;
    let cancelled = false;
    const read = () => {
      if (!batteryRef || cancelled || !mounted.current) return;
      setBattery({ level: batteryRef.level, charging: batteryRef.charging });
    };
    void nav.getBattery().then((manager) => {
      if (cancelled) return;
      batteryRef = manager;
      read();
      manager.addEventListener?.('levelchange', read);
      manager.addEventListener?.('chargingchange', read);
    }).catch(() => undefined);
    return () => {
      cancelled = true;
      batteryRef?.removeEventListener?.('levelchange', read);
      batteryRef?.removeEventListener?.('chargingchange', read);
    };
  }, []);

  const quality = qualityOf(latency, online);
  const lowBattery = battery !== null && battery.level <= 0.15 && !battery.charging;
  const weakNetwork = quality === 'weak' || quality === 'offline';

  // Recovery clears the nudge automatically; nothing to dismiss by hand.
  useEffect(() => {
    if (!lowBattery || !weakNetwork) {
      setDismissed((current) => (current.network || current.battery ? {} : current));
    }
  }, [lowBattery, weakNetwork]);

  const label = `${LABEL[quality]}${latency !== null ? ` · ${latency}ms` : ''}${battery ? ` · battery ${Math.round(battery.level * 100)}%${battery.charging ? ' charging' : ''}` : ''}`;

  return (
    <div className="device-status" aria-label="Connection and device status" title={label}>
      <span className={`device-pill quality-${quality}`} role="status">
        <span className="signal-bars" aria-hidden="true">
          {[1, 2, 3, 4].map((bar) => (
            <span key={bar} className={`signal-bar${(quality === 'strong' ? 4 : quality === 'fair' ? 3 : quality === 'weak' ? 1 : 0) >= bar ? ' on' : ''}`} />
          ))}
        </span>
        {/* Offline wins over a stale measurement: showing "38ms" while the
            device has no network would be a lie. */}
        <span className="device-text">{online && latency !== null ? `${latency}ms` : LABEL[quality]}</span>
        {connection.effectiveType && <span className="device-tag">{connection.effectiveType}</span>}
        {connection.saveData && <span className="device-tag">save-data</span>}
      </span>
      {battery && (
        <span className={`device-pill ${battery.charging ? 'charging' : lowBattery ? 'low' : ''}`} title={`Battery ${Math.round(battery.level * 100)}%`}>
          <Icon name={battery.charging ? 'battery' : 'battery'} size={15} />
          <span className="device-text">{Math.round(battery.level * 100)}%</span>
          {battery.charging && <span className="device-tag">charging</span>}
        </span>
      )}
      {showReminders && weakNetwork && latency !== null && !dismissed.network && (
        <div className="device-nudge" role="status">
          <strong>Weak connection ({latency}ms).</strong> Consider Wi-Fi or a longer time control.
          <button className="btn btn-sm" onClick={() => setDismissed((current) => ({ ...current, network: true }))}>Dismiss</button>
        </div>
      )}
      {showReminders && lowBattery && battery && !dismissed.battery && (
        <div className="device-nudge" role="status">
          <strong>Battery at {Math.round(battery.level * 100)}%.</strong> Plug in before a rated game to avoid disconnecting.
          <button className="btn btn-sm" onClick={() => setDismissed((current) => ({ ...current, battery: true }))}>Dismiss</button>
        </div>
      )}
    </div>
  );
}
