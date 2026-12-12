import type { PublishedRow } from "foreman/published-schema";
import type { DashboardReading } from "foreman/ui-contract";

/** One observer per subscription. An empty startup frame has no landing history. */
export const landingAlerts = (announce = browserAlert) => {
  let previous: Set<string> | undefined;
  return (reading: DashboardReading) => {
    if (reading.observedAt === null) return reading;
    const current = new Set<string>();
    const { alerts } = reading;
    for (const row of reading.rows) {
      if (row.view !== "landed" || current.has(row.key)) continue;
      current.add(row.key);
      if (previous && !previous.has(row.key) && (alerts.notifications || alerts.sounds)) {
        announce(row, alerts);
      }
    }
    previous = current;
    return reading;
  };
};

function browserAlert(row: PublishedRow, alerts: DashboardReading["alerts"]) {
  if (alerts.notifications && globalThis.Notification?.permission === "granted") {
    try {
      new Notification(`Landed ${row.key}`, {
        body: row.label,
        tag: `foreman-landed-${row.key}`,
        silent: !alerts.sounds,
      });
      return;
    } catch {
      // Some browsers expose permission but do not support page notifications.
    }
  }
  if (alerts.sounds) {
    try {
      chime();
    } catch {
      // Browser audio limits must not interrupt the reading stream.
    }
  }
}

/** Sound without a notification. Discard a blocked tone instead of playing it on a later click. */
function chime() {
  if (!globalThis.AudioContext) return;
  const audio = new AudioContext();
  const tone = audio.createOscillator();
  const gain = audio.createGain();
  gain.gain.value = 0.1;
  gain.gain.exponentialRampToValueAtTime(0.001, audio.currentTime + 0.25);
  tone.connect(gain).connect(audio.destination);
  tone.start();
  tone.stop(audio.currentTime + 0.25);
  setTimeout(() => void audio.close(), 300);
}
