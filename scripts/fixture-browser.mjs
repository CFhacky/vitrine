// Portable fixture suites only. Process crash and touch emulation tests
// separately depend on Chromium's debugging protocol.
import { chromium, firefox, webkit } from "playwright";

export function launchFixtureBrowser() {
  const channel = process.env.VITRINE_BROWSER || "chrome";
  if (channel === "firefox") return firefox.launch({ headless: true });
  if (channel === "webkit") {
    // Ephemeral WebKit contexts reject the IndexedDB Blob writes used by
    // the cabinet. Give each fixture its own temporary, disposable profile.
    const profiles = [];
    async function newContext(options = {}) {
      const context = await webkit.launchPersistentContext("", { headless: true, ...options });
      profiles.push(context);
      return context;
    }
    return {
      newContext,
      async newPage(options) {
        return (await newContext(options)).newPage();
      },
      async close() {
        await Promise.all(profiles.map((profile) => profile.close()));
      },
    };
  }
  return chromium.launch({ channel, headless: true });
}
