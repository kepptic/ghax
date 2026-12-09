/**
 * ghax bridge popup: the decisions about WHEN to redraw, kept apart from the
 * DOM so test/popup-view-unit.ts can run them in node. Loaded as a classic
 * script before popup.js (globals), no build step.
 *
 * The popup polls status every second. Rebuilding the list on every poll wiped
 * any text the user was selecting (the tab id, for one), so the list is only
 * rebuilt when what it shows has changed, and never while a selection sits in it.
 */

/** Connections worth a row: reached a daemon, or have something to say. */
function liveConnections(status) {
  const all = Array.isArray(status?.connections) ? status.connections : [];
  return all.filter((c) => c.connected || c.dormantReason || c.controlledTabId != null);
}

/** Everything the list renders, as one comparable string. */
function popupViewKey(status) {
  const rows = liveConnections(status).map((c) => [
    c.port, !!c.connected, c.role ?? null, c.dormantReason ?? null,
    c.controlledTabId ?? null, !!c.attached,
  ]);
  return JSON.stringify([rows, status?.transport ?? null, status?.basePort ?? null, status?.portRange ?? null]);
}

/**
 * Redraw only when the view changed and the user isn't selecting text in it.
 * A held-back change is picked up by the next poll once the selection clears.
 */
function shouldRender(prevKey, nextKey, selectionInList) {
  if (prevKey === nextKey) return false;
  return !selectionInList;
}

if (typeof module !== 'undefined') module.exports = { liveConnections, popupViewKey, shouldRender };
