#!/usr/bin/env node
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

const expectedContext = process.argv[2];
const localPort = Number(process.argv[3] ?? "18080");
const targetUrl =
  "http://commerce.ecommerce.svc.cluster.local:3000/api/webhooks/payops";
const namespace = "ecommerce";
const payopsNamespace = "payops-control";
const secretName = "payops-secrets";
const requiredEvents = [
  "payment.succeeded",
  "payment.failed",
  "payment.canceled",
  "refund.succeeded",
];

function run(command, args, options = {}) {
  try {
    return execFileSync(command, args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      ...options,
    }).trim();
  } catch {
    throw new Error(`${command} failed; verify the local Kind cluster is ready.`);
  }
}

function readKubernetesSecret() {
  const raw = run("kubectl", [
    "get",
    "secret",
    secretName,
    "--namespace",
    namespace,
    "--output",
    "json",
  ]);
  return JSON.parse(raw);
}

function secretValue(secret, key) {
  const encoded = secret.data?.[key];
  return encoded ? Buffer.from(encoded, "base64").toString("utf8") : "";
}

function writeWebhookSecret(signingSecret) {
  const secret = readKubernetesSecret();
  secret.data ??= {};
  secret.data.GATEWAY_WEBHOOK_SECRET =
    Buffer.from(signingSecret, "utf8").toString("base64");
  run(
    "kubectl",
    ["apply", "--filename", "-"],
    { input: JSON.stringify(secret) },
  );
}

function currentContext() {
  return run("kubectl", ["config", "current-context"]);
}

async function waitForPayOps(baseUrl, portForward) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (portForward.exitCode !== null) {
      throw new Error("PayOps port-forward exited before the API became reachable.");
    }
    try {
      const response = await fetch(`${baseUrl}/api/payments/health`, {
        signal: AbortSignal.timeout(2_000),
      });
      if (response.ok) return;
    } catch {
      await delay(500);
    }
  }
  throw new Error("PayOps did not become reachable through kubectl port-forward.");
}

async function apiRequest(baseUrl, apiKey, requestPath, options = {}) {
  const response = await fetch(`${baseUrl}${requestPath}`, {
    method: options.method ?? "GET",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "X-PayOps-Mode": "test",
      ...(options.body ? { "Content-Type": "application/json" } : {}),
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
    signal: AbortSignal.timeout(10_000),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const code = body?.error?.code ? ` (${body.error.code})` : "";
    throw new Error(`PayOps API returned HTTP ${response.status}${code}.`);
  }
  return body;
}

async function ensureEndpoint(baseUrl, apiKey) {
  const listed = await apiRequest(
    baseUrl,
    apiKey,
    "/api/webhooks/endpoints",
  );
  const matches = (listed.items ?? []).filter(
    (endpoint) => endpoint.target_url === targetUrl,
  );
  if (matches.length > 1) {
    throw new Error(
      "Multiple PayOps endpoints use the Ecommerce callback; remove duplicates before retrying.",
    );
  }

  if (matches.length === 1) {
    const endpoint = matches[0];
    if (
      !endpoint.active ||
      !requiredEvents.every((event) => endpoint.events?.includes(event))
    ) {
      throw new Error(
        "The existing Ecommerce callback is inactive or lacks required events; it was not changed.",
      );
    }
    const currentSecret = secretValue(readKubernetesSecret(), "GATEWAY_WEBHOOK_SECRET");
    if (!currentSecret) {
      throw new Error(
        "The callback exists but its signing secret is missing from the Ecommerce Secret; no duplicate was created.",
      );
    }
    return endpoint;
  }

  const created = await apiRequest(
    baseUrl,
    apiKey,
    "/api/webhooks/endpoints",
    {
      method: "POST",
      body: { target_url: targetUrl, events: requiredEvents },
    },
  );
  const endpoint = created.endpoint;
  if (
    !endpoint?.id ||
    typeof endpoint.signing_secret !== "string" ||
    endpoint.signing_secret.length < 24
  ) {
    throw new Error(
      "PayOps did not return a usable signing secret for the new callback.",
    );
  }

  try {
    writeWebhookSecret(endpoint.signing_secret);
  } catch {
    throw new Error(
      "The webhook was registered, but its local Secret could not be updated. Remove that target endpoint in PayOps and rerun the local bootstrap.",
    );
  }
  return endpoint;
}

async function verifyDelivery(baseUrl, apiKey, endpointId) {
  const probe = randomUUID();
  await apiRequest(baseUrl, apiKey, "/api/webhooks/test", {
    method: "POST",
    body: {
      event_type: "payment.failed",
      payload: { bootstrap_probe: probe },
    },
  });

  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const result = await apiRequest(
      baseUrl,
      apiKey,
      "/api/webhooks/deliveries?limit=100",
    );
    const delivery = (result.items ?? []).find(
      (item) =>
        item.endpoint_id === endpointId &&
        item.event_type === "payment.failed" &&
        item.payload?.bootstrap_probe === probe,
    );
    if (delivery) {
      if (delivery.status !== "success" || delivery.status_code !== 200) {
        throw new Error(
          `Signed callback probe failed (delivery status ${delivery.status}, HTTP ${delivery.status_code ?? "unknown"}).`,
        );
      }
      return;
    }
    await delay(1_000);
  }
  throw new Error("Signed callback probe was not delivered before the timeout.");
}

async function main() {
  if (!expectedContext || !expectedContext.startsWith("kind-")) {
    throw new Error("Pass the exact Kind context, for example kind-payops-dev.");
  }
  if (!Number.isInteger(localPort) || localPort < 1024 || localPort > 65535) {
    throw new Error("Port-forward port must be an unused port from 1024 to 65535.");
  }
  if (currentContext() !== expectedContext) {
    throw new Error(`Kubernetes context mismatch; expected ${expectedContext}.`);
  }

  const secret = readKubernetesSecret();
  const apiKey = secretValue(secret, "GATEWAY_API_KEY");
  const payopsApiKey = secretValue(secret, "PAYOPS_API_KEY");
  if (!apiKey.startsWith("sk_test_") || apiKey !== payopsApiKey) {
    throw new Error(
      "Ecommerce GATEWAY_API_KEY and PAYOPS_API_KEY must match the seeded PayOps test API key.",
    );
  }

  const portForward = spawn(
    "kubectl",
    [
      "port-forward",
      "--address",
      "127.0.0.1",
      "--namespace",
      payopsNamespace,
      "service/backend",
      `${localPort}:3000`,
    ],
    { stdio: "ignore" },
  );
  const baseUrl = `http://127.0.0.1:${localPort}`;

  try {
    await waitForPayOps(baseUrl, portForward);
    const endpoint = await ensureEndpoint(baseUrl, apiKey);

    run("kubectl", [
      "rollout",
      "restart",
      "deployment/commerce",
      "--namespace",
      namespace,
    ]);
    run("kubectl", [
      "rollout",
      "status",
      "deployment/commerce",
      "--namespace",
      namespace,
      "--timeout=180s",
    ]);

    await verifyDelivery(baseUrl, apiKey, endpoint.id);
    console.log("PayOps -> Ecommerce webhook is registered and signed delivery returned HTTP 200.");
  } finally {
    portForward.kill("SIGTERM");
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : "Local webhook bootstrap failed.");
  process.exitCode = 1;
});
