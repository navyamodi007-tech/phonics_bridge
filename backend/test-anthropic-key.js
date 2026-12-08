#!/usr/bin/env node
/**
 * Checks that an Anthropic API key works for this project.
 *
 *   node test-anthropic-key.js                 # uses ANTHROPIC_API_KEY (.env included)
 *   node test-anthropic-key.js sk-ant-api03-…  # tests the key given on the command line
 *   ANTHROPIC_API_KEY=sk-ant-… node test-anthropic-key.js
 *
 * It sends one tiny request to the same model the server uses, so a pass means
 * the key is valid AND has access to claude-sonnet-5-5. Cost is a fraction of a
 * cent. Exits 0 on success, 1 on failure.
 */
import Anthropic from "@anthropic-ai/sdk";
import path from "path";
import { fileURLToPath } from "url";
import dotenv from "dotenv";

const here = path.dirname(fileURLToPath(import.meta.url));
// Same .env lookup order as src/index.ts, so this tests the key the server
// would actually pick up.
dotenv.config({ path: path.resolve(here, ".env"), quiet: true });
dotenv.config({ path: path.resolve(here, "../.env"), quiet: true });

const MODEL = "claude-sonnet-5-5";

// A key on the command line wins, so you can check a new key without editing .env.
const apiKey = process.argv[2] || process.env.ANTHROPIC_API_KEY;

// Never print the key itself — just enough to tell two keys apart in a log.
const fingerprint = (key) =>
  key.length <= 14 ? `${key.slice(0, 4)}…` : `${key.slice(0, 10)}…${key.slice(-4)}`;

if (!apiKey) {
  console.error("✗ No API key found.");
  console.error("  Set ANTHROPIC_API_KEY in backend/.env, or pass the key as an argument:");
  console.error("    node test-anthropic-key.js sk-ant-api03-...");
  process.exit(1);
}

if (!apiKey.startsWith("sk-ant-")) {
  console.warn(
    `! ${fingerprint(apiKey)} does not look like an Anthropic key (they start with "sk-ant-"). Trying it anyway.`,
  );
}

const source = process.argv[2] ? "command-line argument" : "ANTHROPIC_API_KEY";
console.log(`→ Testing key ${fingerprint(apiKey)} (from ${source}) against ${MODEL}…`);

// maxRetries: 0 so a bad key fails immediately instead of being retried.
const client = new Anthropic({ apiKey, maxRetries: 0, timeout: 30_000 });
const startedAt = Date.now();

try {
  const response = await client.messages.create({
    model: MODEL,
    // Thinking is adaptive on this model and its tokens count against
    // max_tokens, so leave enough room that the reply is not truncated.
    max_tokens: 1024,
    output_config: { effort: "low" },
    messages: [{ role: "user", content: "Reply with exactly: OK" }],
  });

  const elapsedMs = Date.now() - startedAt;

  if (response.stop_reason === "refusal") {
    // The key works — a safety classifier declined this particular prompt.
    console.log(`✓ Key is valid (the request itself was declined: ${response.stop_details?.category}).`);
    process.exit(0);
  }

  // Read blocks by type: a response can open with a thinking block.
  const text = response.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("")
    .trim();

  console.log(`✓ Key works.`);
  console.log(`  model:   ${response.model}`);
  console.log(`  reply:   ${JSON.stringify(text)}`);
  console.log(`  tokens:  ${response.usage.input_tokens} in / ${response.usage.output_tokens} out`);
  console.log(`  latency: ${elapsedMs} ms`);
  process.exit(0);
} catch (error) {
  // Most specific error class first, so the message says what to actually fix.
  if (error instanceof Anthropic.AuthenticationError) {
    console.error(`✗ Key rejected (401): the key is wrong, revoked, or has a typo.`);
  } else if (error instanceof Anthropic.PermissionDeniedError) {
    console.error(`✗ Key is valid but not allowed to use ${MODEL} (403).`);
  } else if (error instanceof Anthropic.NotFoundError) {
    console.error(`✗ Model ${MODEL} not found for this key (404) — check model access in the Console.`);
  } else if (error instanceof Anthropic.RateLimitError) {
    console.error(`✗ Rate limited (429). The key is valid, but it has no headroom right now.`);
  } else if (error instanceof Anthropic.BadRequestError) {
    console.error(`✗ Request rejected (400): ${error.message}`);
  } else if (error instanceof Anthropic.APIConnectionError) {
    console.error(`✗ Could not reach api.anthropic.com — check the network, proxy, or ANTHROPIC_BASE_URL.`);
  } else if (error instanceof Anthropic.APIError) {
    console.error(`✗ API error ${error.status}: ${error.message}`);
  } else {
    console.error(`✗ Unexpected failure: ${error?.message ?? error}`);
  }
  process.exit(1);
}
