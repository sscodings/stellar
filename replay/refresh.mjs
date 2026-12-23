import {
  getRpc,
  loadDeployment,
  loadKeypair,
  refreshReferenceFeeds,
} from "./lib.mjs";

const dep = loadDeployment();
const server = getRpc(dep);
const aliceKp = loadKeypair("alice");
await refreshReferenceFeeds(server, dep, aliceKp);
console.log("Reference feeds refreshed.");
