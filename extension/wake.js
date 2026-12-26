// Gives a starved bridge its first push. On a busy Mac the service worker can
// wait minutes for processor time, too long to connect or to start its own
// silent stream (hold.js). A visible page of the same extension shares its
// process and runs at normal priority, so opening this one gets it going.
// `ghax attach` prints the command when a browser does not connect.
import { CONNECT_HOLD_MS, holdSilentStream } from './hold.js';

const GIVE_UP_MS = 60_000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function connected() {
  const status = await chrome.runtime.sendMessage({ action: 'status' }).catch(() => null);
  return (status?.connections ?? []).some((c) => c.connected && c.role);
}

/** Close this tab, but never the browser's last one: with no window the bridge sleeps. */
async function finish() {
  const [me, all] = await Promise.all([chrome.tabs.getCurrent(), chrome.tabs.query({})]);
  if (!me?.id) return;
  if (all.length > 1) await chrome.tabs.remove(me.id);
  else await chrome.tabs.update(me.id, { url: 'about:blank' });
}

const { ghaxSilentHold } = await chrome.storage.local.get('ghaxSilentHold');
const { os } = await chrome.runtime.getPlatformInfo();
if (os === 'mac' && ghaxSilentHold !== false) holdSilentStream(CONNECT_HOLD_MS);
await chrome.runtime.sendMessage({ action: 'reconnect' }).catch(() => undefined);
const deadline = Date.now() + GIVE_UP_MS;
while (Date.now() < deadline && !(await connected())) await sleep(500);
if (await connected()) await finish();
else document.getElementById('note').textContent = "No ghax session is waiting for this browser. Start one with 'ghax attach --extension', then reload this page.";
