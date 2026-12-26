// The bridge's silent stream (see hold.js). It lives here because a service
// worker can't play audio. The document closes itself when the hold ends.
import { holdSilentStream } from './hold.js';

globalThis.__ghaxHoldEnded = () => window.close();
holdSilentStream(Number(new URLSearchParams(location.search).get('ms')));

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (typeof message?.ghaxHoldMs !== 'number') return;
  sendResponse(holdSilentStream(message.ghaxHoldMs));
});
