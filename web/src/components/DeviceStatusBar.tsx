import { useEffect, useState } from 'react';

interface ConnectionInfo extends EventTarget { effectiveType?: string; saveData?: boolean }
interface BatteryInfo extends EventTarget { level: number; charging: boolean }
export function DeviceStatusBar() {
  const [rtt, setRtt] = useState<number | null>(null);
  const [offline, setOffline] = useState(!navigator.onLine);
  const [network, setNetwork] = useState('');
  const [battery, setBattery] = useState<BatteryInfo | null>(null);
  useEffect(() => {
    let active = true;
    const connection = (navigator as Navigator & { connection?: ConnectionInfo }).connection;
    const updateNetwork = () => setNetwork(connection?.effectiveType ?? '');
    const updateOnline = () => setOffline(!navigator.onLine);
    const ping = async () => {
      const started = performance.now();
      try { const response = await fetch('/api/health', { cache: 'no-store', credentials: 'same-origin' }); if (!response.ok) throw new Error('health'); if(active) { setRtt(Math.round(performance.now()-started)); setOffline(false); } }
      catch { if(active) setOffline(true); }
    };
    updateNetwork(); updateOnline(); void ping();
    const timer = window.setInterval(()=>void ping(), 15_000);
    window.addEventListener('online', updateOnline); window.addEventListener('offline', updateOnline);
    connection?.addEventListener('change', updateNetwork);
    const batteryApi = navigator as Navigator & { getBattery?: () => Promise<BatteryInfo> };
    void batteryApi.getBattery?.().then(value=>{ if(active) setBattery(value); }).catch(()=>undefined);
    return ()=>{ active=false; window.clearInterval(timer); window.removeEventListener('online',updateOnline); window.removeEventListener('offline',updateOnline); connection?.removeEventListener('change',updateNetwork); };
  },[]);
  const tone = offline || rtt === null || rtt > 350 ? 'danger' : rtt < 120 ? 'success' : 'warning';
  return <span className={`pill device-status ${tone}`} title={`Network ${offline?'offline':rtt===null?'checking':`${rtt} ms`}${network?` · ${network}`:''}${battery?` · battery ${Math.round(battery.level*100)}%${battery.charging?' charging':''}`:''}`} aria-label={`Network ${offline?'offline':rtt===null?'checking':`${rtt} milliseconds`}${battery?`, battery ${Math.round(battery.level*100)} percent${battery.charging?' charging':''}`:''}`}>
    <span aria-hidden="true">●</span> {offline?'Offline':rtt===null?'Checking':`${rtt} ms`}{battery && <> · {battery.charging?'⚡ ':''}{Math.round(battery.level*100)}%</>}
  </span>;
}
