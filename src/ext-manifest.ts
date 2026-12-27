import type { CdpPool, CdpTargetInfo } from './cdp-client';
import { within } from './time-limit';

/** Long enough for a sleeping worker on a busy machine, short enough to wait for. */
export const MANIFEST_TIMEOUT_MS = 3_000;

export interface ManifestRead {
  name: string;
  version: string;
  /** Why name and version are missing; absent when the extension answered. */
  note?: string;
}

const READ_MANIFEST_JS =
  '(() => { try { const m = chrome.runtime.getManifest(); return JSON.stringify({n: m.name, v: m.version}); } catch (e) { return "{}"; } })()';

/**
 * An extension's name and version, asked from its service worker (or its
 * background page or any open page of its own). Some built-in extensions have
 * a worker that never answers CDP: Edge Beta 160 ships one. That one gets a
 * note, and the rest of the list is unaffected.
 */
export async function readManifest(
  pool: Pick<CdpPool, 'get'>, targets: CdpTargetInfo[], ms = MANIFEST_TIMEOUT_MS,
): Promise<ManifestRead> {
  const probe = targets.find((t) => t.type === 'service_worker' && t.webSocketDebuggerUrl)
    ?? targets.find((t) => (t.type === 'background_page' || t.type === 'page') && t.webSocketDebuggerUrl);
  if (!probe) return { name: '', version: '', note: 'no target to read the manifest from' };
  try {
    const read = async () => {
      const target = await pool.get(probe);
      const res = await target.send<{ result?: { value?: string } }>('Runtime.evaluate', {
        expression: READ_MANIFEST_JS, returnByValue: true,
      });
      return JSON.parse(res.result?.value || '{}') as { n?: string; v?: string };
    };
    const m = await within(read(), ms, `its ${probe.type.replace('_', ' ')}`);
    return { name: m.n ?? '', version: m.v ?? '' };
  } catch (err) {
    return { name: '', version: '', note: (err as Error).message };
  }
}
