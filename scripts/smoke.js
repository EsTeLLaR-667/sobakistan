const { startServer } = require("../server");

async function run() {
  const app = await startServer({ host: "127.0.0.1", port: 0 });
  const addr = app.server.address();
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    const createRes = await fetch(`${base}/api/share`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "smoke test" })
    });

    if (createRes.status !== 201) {
      throw new Error(`Create request failed with status ${createRes.status}`);
    }

    const created = await createRes.json();
    if (!created.url || !created.url.includes("/x/")) {
      throw new Error("Create response does not contain link");
    }

    const token = created.url.split("/x/")[1];
    const readOneRes = await fetch(`${base}/api/share/${token}`);
    const readOne = await readOneRes.json();

    if (readOneRes.status !== 200 || readOne.text !== "smoke test") {
      throw new Error("First read does not return expected text");
    }

    const readTwoRes = await fetch(`${base}/api/share/${token}`);
    const readTwo = await readTwoRes.json();
    if (readTwoRes.status !== 200 || readTwo.text !== "smoke test") {
      throw new Error(`Second read should still return content, got ${readTwoRes.status}`);
    }

    await fetch(`${base}/api/share/invalid123`);
    const metricsRes = await fetch(`${base}/api/metrics`);
    const metrics = await metricsRes.json();
    const totals = metrics.events && metrics.events.totals ? metrics.events.totals : {};

    if ((totals.create_link || 0) < 1 || (totals.open_link || 0) < 1 || (totals.expired || 0) < 1) {
      throw new Error("Metrics counters were not updated as expected");
    }

    console.log("Smoke test passed");
  } finally {
    await app.close();
  }
}

run().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
