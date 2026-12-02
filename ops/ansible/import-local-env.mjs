#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const envPath = path.resolve(
  process.env.ECOMMERCE_ENV_FILE ??
    path.join(scriptDir, "../../../ecom-kube/Payops-ecommerce/.env"),
);
const outputPath = path.resolve(
  process.env.LOCAL_DEV_SECRETS_FILE ??
    path.join(scriptDir, "vars/local-dev-secrets.yml"),
);
const expectedSeedKey = "sk_test_demo_000000000000000000000000";

function parseEnv(contents) {
  const values = new Map();
  for (const rawLine of contents.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (!match) continue;

    let value = match[2].trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    } else {
      value = value.replace(/\s+#.*$/, "").trim();
    }
    values.set(match[1], value);
  }
  return values;
}

function requireValue(values, name) {
  const value = values.get(name);
  if (!value || value.includes("GENERATE_LOCALLY") || value.includes("REPLACE_ME")) {
    throw new Error(`Ecommerce .env is missing a usable ${name}.`);
  }
  return value;
}

function main() {
  if (existsSync(outputPath)) {
    throw new Error(
      `Refusing to overwrite ${outputPath}; back it up or remove it deliberately first.`,
    );
  }
  if (!existsSync(envPath)) {
    throw new Error(
      `Ecommerce .env not found at ${envPath}. Set ECOMMERCE_ENV_FILE to its location.`,
    );
  }

  const values = parseEnv(readFileSync(envPath, "utf8"));
  const payopsApiKey = requireValue(values, "PAYOPS_API_KEY");
  if (payopsApiKey !== expectedSeedKey) {
    throw new Error(
      "PAYOPS_API_KEY does not match the deterministic Test Mode key in PayOps migrations/seed.sql.",
    );
  }

  const ecommerce = {
    COMMERCE_DB_PASSWORD: requireValue(values, "COMMERCE_DB_PASSWORD"),
    IDENTITY_DB_PASSWORD: requireValue(values, "IDENTITY_DB_PASSWORD"),
    IDENTITY_SERVICE_TOKEN: requireValue(values, "IDENTITY_SERVICE_TOKEN"),
    COMMERCE_SERVICE_TOKEN: requireValue(values, "COMMERCE_SERVICE_TOKEN"),
    SESSION_SECRET: requireValue(values, "SESSION_SECRET"),
    MAINTENANCE_TOKEN: requireValue(values, "MAINTENANCE_TOKEN"),
    GATEWAY_API_KEY: payopsApiKey,
    GATEWAY_WEBHOOK_SECRET: `pending_kind_bootstrap_${randomBytes(32).toString("hex")}`,
    PAYOPS_API_KEY: payopsApiKey,
    STRIPE_SECRET_KEY: values.get("STRIPE_SECRET_KEY") || "sk_test_REPLACE_ME",
    STRIPE_WEBHOOK_SECRET:
      values.get("STRIPE_WEBHOOK_SECRET") || "whsec_test_REPLACE_ME",
  };
  const localSecrets = {
    local_dev_secrets: {
      payops: {
        DB_PASSWORD: `local_${randomBytes(32).toString("hex")}`,
      },
      ecommerce,
    },
  };

  writeFileSync(outputPath, `${JSON.stringify(localSecrets, null, 2)}\n`, {
    mode: 0o600,
    flag: "wx",
  });
  chmodSync(outputPath, 0o600);
  console.log(`Created local dev credentials at ${outputPath}; no values printed.`);
  console.log(
    "The Kind webhook bootstrap replaces GATEWAY_WEBHOOK_SECRET with the actual PayOps endpoint signing secret.",
  );
  console.log("Encrypt this file with ansible-vault before using it.");
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : "Local env import failed.");
  process.exitCode = 1;
}
