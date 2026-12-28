import assert from 'node:assert/strict';
import test from 'node:test';
import { describeUserAgent } from '../../web/src/lib/deviceLabel.js';

/**
 * Active-session rows used to print 60 characters of raw user agent. They now
 * show "platform · browser", which is what a person uses to recognise a device.
 */

const UA = {
  androidChrome: 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
  windowsChrome: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  linuxChrome: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  iphoneSafari: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
  ipadSafari: 'Mozilla/5.0 (iPad; CPU OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
  macSafari: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15',
  windowsEdge: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0',
  windowsFirefox: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0',
  androidSamsung: 'Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/26.0 Chrome/122.0.0.0 Mobile Safari/537.36',
  chromeOs: 'Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
};

test('the four labels the audit asked for', () => {
  assert.equal(describeUserAgent(UA.androidChrome).label, 'Android · Chrome');
  assert.equal(describeUserAgent(UA.windowsChrome).label, 'Windows · Chrome');
  assert.equal(describeUserAgent(UA.linuxChrome).label, 'Linux · Chromium');
  assert.equal(describeUserAgent(UA.iphoneSafari).label, 'iPhone · Safari');
});

test('browser families are not confused with the engines they embed', () => {
  assert.equal(describeUserAgent(UA.windowsEdge).label, 'Windows · Edge');
  assert.equal(describeUserAgent(UA.windowsFirefox).label, 'Windows · Firefox');
  assert.equal(describeUserAgent(UA.androidSamsung).label, 'Android · Samsung Internet');
  assert.equal(describeUserAgent(UA.macSafari).label, 'macOS · Safari');
});

test('tablets and desktop platforms are named, not guessed from "Mobile"', () => {
  assert.equal(describeUserAgent(UA.ipadSafari).label, 'iPad · Safari');
  assert.equal(describeUserAgent(UA.chromeOs).label, 'ChromeOS · Chrome');
  assert.equal(describeUserAgent(UA.ipadSafari).mobile, true);
  assert.equal(describeUserAgent(UA.windowsChrome).mobile, false);
});

test('an empty or unrecognised user agent degrades to a readable label', () => {
  assert.equal(describeUserAgent('').label, 'Unknown device');
  assert.equal(describeUserAgent(null).label, 'Unknown device');
  assert.equal(describeUserAgent(undefined).label, 'Unknown device');
  assert.equal(describeUserAgent('curl/8.5.0').label, 'Unknown device');
  assert.equal(describeUserAgent(UA.androidChrome).platform, 'Android');
  assert.equal(describeUserAgent(UA.androidChrome).browser, 'Chrome');
});
