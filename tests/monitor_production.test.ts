import assert from "node:assert/strict";

const SCRIPT = new URL("../scripts/monitor-production.sh", import.meta.url).pathname;

async function stub(dir: string, name: string, body: string) {
  await Deno.writeTextFile(`${dir}/${name}`, `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
}

/** Runs the monitor against stubbed host tools, so it touches nothing real. */
async function runMonitor(lastFinished: string) {
  const root = await Deno.makeTempDir();
  try {
    const bin = `${root}/bin`;
    await Deno.mkdir(bin);
    await Deno.writeTextFile(`${root}/ops.sqlite3`, "");
    // Real curl writes the file named by -D, which the script reads afterwards.
    await stub(
      bin,
      "curl",
      `while [ $# -gt 0 ]; do [ "$1" = -D ] && : > "$2"; shift; done
printf '200 0.100'`,
    );
    await stub(
      bin,
      "docker",
      `case "$1" in
  inspect) printf '/woozi-quickwit-1 0 running\\n/woozi-openbesluitvorming-1 0 running\\n' ;;
  ps) echo woozi-worker-1 ;;
esac`,
    );
    await stub(bin, "df", `printf 'Filesystem\\n/dev/sda1 100 50 50 50%% /\\n'`);
    await stub(
      bin,
      "sqlite3",
      `case "$*" in
  *"COALESCE(MAX(finished_at)"*) echo '${lastFinished}' ;;
  *julianday*) echo 40 ;;
  *) echo 0 ;;
esac`,
    );
    const output = await new Deno.Command("bash", {
      args: [SCRIPT],
      clearEnv: true,
      env: {
        PATH: `${bin}:/usr/local/bin:/usr/bin:/bin`,
        WOOZI_MONITOR_STATE_DIR: `${root}/state`,
        WOOZI_MONITOR_OPS_DB: `${root}/ops.sqlite3`,
        WOOZI_MONITOR_BACKUP_STALE_HOURS: "0",
        WOOZI_MONITOR_WORKER_FD_MAX: "0",
      },
      stdout: "piped",
      stderr: "piped",
    }).output();
    const decoder = new TextDecoder();
    return {
      code: output.code,
      stdout: decoder.decode(output.stdout),
      stderr: decoder.decode(output.stderr),
    };
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

// From September to December 2026 the script died in check_containers on every
// run, before it could send an alert, and nothing noticed.
Deno.test("production monitor runs every check to the end", async () => {
  const result = await runMonitor("");
  assert.equal(result.stderr, "");
  assert.match(result.stdout, /"event":"monitor_run","ok":true/);
  assert.equal(result.code, 0);
});

Deno.test("production monitor reports a stalled import", async () => {
  const result = await runMonitor("2026-12-01T00:00:00Z");
  assert.equal(result.stderr, "");
  assert.match(result.stdout, /critical import_stalled: No completed import in 40h/);
  assert.equal(result.code, 2);
});
