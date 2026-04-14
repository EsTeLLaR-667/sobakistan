const { startServer } = require("../server");

function nowMs() {
  return Number(process.hrtime.bigint()) / 1_000_000;
}

async function timed(label, fn) {
  const start = nowMs();
  const result = await fn();
  const duration = nowMs() - start;
  return { label, duration, result };
}

async function run() {
  const clients = Number(process.env.CLIENTS || 40);
  const rounds = Number(process.env.ROUNDS || 6);

  const app = await startServer({
    host: "127.0.0.1",
    port: 0,
    createLimit: Number(process.env.CREATE_LIMIT || 100_000),
    readLimit: Number(process.env.READ_LIMIT || 100_000)
  });
  const addr = app.server.address();
  const base = `http://127.0.0.1:${addr.port}`;

  const durations = [];
  let failures = 0;
  let totalRequests = 0;

  try {
    for (let round = 0; round < rounds; round += 1) {
      const jobs = Array.from({ length: clients }, (_, i) => {
        const payload = `load round ${round} client ${i}`;
        return timed("create+read", async () => {
          totalRequests += 1;
          const createdRes = await fetch(`${base}/api/share`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ text: payload })
          });

          if (!createdRes.ok) {
            failures += 1;
            return;
          }

          const created = await createdRes.json();
          const token = created.url.split("/x/")[1];

          totalRequests += 1;
          const readRes = await fetch(`${base}/api/share/${token}`);
          if (!readRes.ok) {
            failures += 1;
          }
        }).then((r) => durations.push(r.duration));
      });

      await Promise.all(jobs);
    }

    durations.sort((a, b) => a - b);
    const p50 = durations[Math.floor(durations.length * 0.5)] || 0;
    const p95 = durations[Math.floor(durations.length * 0.95)] || 0;
    const avg = durations.length ? durations.reduce((sum, d) => sum + d, 0) / durations.length : 0;

    console.log(`Load test complete`);
    console.log(`Clients: ${clients}, rounds: ${rounds}`);
    console.log(`Requests: ${totalRequests}, failures: ${failures}`);
    console.log(`Latency create+read ms: avg=${avg.toFixed(1)} p50=${p50.toFixed(1)} p95=${p95.toFixed(1)}`);

    if (failures > 0) {
      process.exitCode = 1;
    }
  } finally {
    await app.close();
  }
}

run().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
