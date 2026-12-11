// The setup the tests run against, in place of src/personal.js (see
// register.mjs). Reserved example.test hosts only.
export const T3_ORIGIN = "https://app.t3.codes";
export const FEED_BASE = "https://feeds.example.test/t3plus/";
export const TASKS_BASE = "https://tasks.example.test/";
export const ASSISTANT_GROUP = Object.freeze({
  botThreadId: "bot1",
  projectId: "p-ops",
  skipTitlePrefixes: Object.freeze(["Worker:"]),
});
