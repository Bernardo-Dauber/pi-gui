import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { openExternalUrl, parseExternalWebUrl } from "../dist/index.js";

await test("parseExternalWebUrl accepts only absolute http and https URLs", () => {
  assert.equal(parseExternalWebUrl("https://example.com/a?b=1#c"), "https://example.com/a?b=1#c");
  assert.equal(
    parseExternalWebUrl("http://localhost:8080/sign-in"),
    "http://localhost:8080/sign-in",
  );
  for (const bad of [
    "file:///etc/passwd",
    "javascript:alert(1)",
    "data:text/html,hi",
    "ftp://example.com/file",
    "chrome://settings",
    "pi-extension://123e4567-e89b-12d3-a456-426614174000/",
    "not a url",
    "",
  ]) {
    assert.equal(parseExternalWebUrl(bad), undefined, bad);
  }
});

await test("openExternalUrl validates before spawning and supports a dry run", async () => {
  await assert.rejects(
    openExternalUrl("file:///etc/passwd", {
      env: { PI_CORE_OPEN_EXTERNAL_BIN: "/definitely/missing/open" },
    }),
    /unsupported URL/,
  );
  await assert.rejects(
    openExternalUrl("javascript:alert(1)", {
      env: { PI_CORE_OPEN_EXTERNAL_BIN: "/definitely/missing/open" },
    }),
    /unsupported URL/,
  );
  assert.equal(
    await openExternalUrl("https://example.com/ok", {
      env: {
        PI_CORE_OPEN_EXTERNAL_DRY_RUN: "1",
        PI_CORE_OPEN_EXTERNAL_BIN: "/definitely/missing/open",
      },
    }),
    undefined,
  );
});

await test("openExternalUrl passes the URL as one argument without a shell", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "pi-open-external-"));
  try {
    const script = path.join(directory, "capture-open.sh");
    const output = path.join(directory, "open.txt");
    await writeFile(script, '#!/bin/sh\nprintf "%s\\n%s\\n" "$#" "$1" > "$PI_TEST_OPEN_OUTPUT"\n');
    await chmod(script, 0o755);
    const url = "https://example.com/search?q=a%26b%3Btouch%20/tmp/nope";
    await openExternalUrl(url, {
      env: {
        PI_CORE_OPEN_EXTERNAL_BIN: script,
        PI_TEST_OPEN_OUTPUT: output,
      },
    });
    const deadline = Date.now() + 3000;
    let captured = "";
    while (Date.now() < deadline) {
      try {
        captured = await readFile(output, "utf8");
        break;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }
    assert.ok(captured, "capture helper did not run");
    const [count, received] = captured.trimEnd().split("\n");
    assert.equal(count, "1");
    assert.equal(received, url);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
