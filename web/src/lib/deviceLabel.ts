/**
 * Active-session labels. A raw `Mozilla/5.0 (Linux; Android 10; K) AppleWebKit…`
 * string is unreadable and identical across two different phones, so sessions are
 * described the way a person recognises their own devices: platform · browser.
 *
 * Parsing is presentation only. Nothing here is used for a security decision —
 * the server stays the authority on which session is which.
 */

export interface DeviceLabel {
  platform: string;
  browser: string;
  /** "Android · Chrome", "iPhone · Safari", … */
  label: string;
  /** True when the user agent looks like a phone or tablet of any kind. */
  mobile: boolean;
}

const UNKNOWN = 'Unknown device';

export function describeUserAgent(userAgent: string | null | undefined): DeviceLabel {
  const ua = (userAgent ?? '').trim();
  if (!ua) return { platform: UNKNOWN, browser: 'Unknown browser', label: UNKNOWN, mobile: false };

  const isIPad = /iPad/i.test(ua) || (/Macintosh/i.test(ua) && /Mobile\//i.test(ua));
  const platform = isIPad ? 'iPad'
    : /iPhone|iPod/i.test(ua) ? 'iPhone'
      : /Android/i.test(ua) ? 'Android'
        : /Windows/i.test(ua) ? 'Windows'
          : /CrOS/i.test(ua) ? 'ChromeOS'
            : /Macintosh|Mac OS X/i.test(ua) ? 'macOS'
              : /Linux|X11/i.test(ua) ? 'Linux'
                : UNKNOWN;

  // Order matters: Edge and Opera both claim Chrome, and Chrome claims Safari.
  const browser = /Edg(e|A|iOS)?\//i.test(ua) ? 'Edge'
    : /OPR\/|Opera/i.test(ua) ? 'Opera'
      : /SamsungBrowser\//i.test(ua) ? 'Samsung Internet'
        : /Firefox\/|FxiOS\//i.test(ua) ? 'Firefox'
          : /CriOS\//i.test(ua) ? 'Chrome'
            : /Chrome\//i.test(ua) ? (platform === 'Linux' ? 'Chromium' : 'Chrome')
              : /Safari\//i.test(ua) ? 'Safari'
                : 'Browser';

  const label = platform === UNKNOWN && browser === 'Browser' ? UNKNOWN : `${platform} · ${browser}`;
  return {
    platform,
    browser,
    label,
    mobile: /Android|iPhone|iPod|iPad|Mobile|IEMobile|Opera Mini/i.test(ua),
  };
}
