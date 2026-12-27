import { listAllScopeDocUrls } from "../dist/core/scope-kb.js";

async function checkUrl(url) {
  try {
    let res = await fetch(url, { method: "HEAD", redirect: "follow" });
    if (res.status === 405 || res.status === 403) {
      res = await fetch(url, { method: "GET", redirect: "follow" });
    }
    return { url, status: res.status, finalUrl: res.url, ok: res.status === 200 };
  } catch (err) {
    return { url, status: 0, finalUrl: url, ok: false, error: err.message };
  }
}

const urls = listAllScopeDocUrls();
let failed = 0;

for (const url of urls) {
  const result = await checkUrl(url);
  if (result.ok) {
    console.log(`[PASS] ${result.status} ${url}`);
  } else {
    failed += 1;
    console.error(`[FAIL] ${result.status} ${url}${result.error ? ` (${result.error})` : ""}`);
  }
}

if (failed > 0) {
  console.error(`\n${failed}/${urls.length} Roblox docs URL(s) failed verification.`);
  process.exit(1);
}
console.log(`\nAll ${urls.length} Roblox docs URL(s) returned HTTP 200.`);
