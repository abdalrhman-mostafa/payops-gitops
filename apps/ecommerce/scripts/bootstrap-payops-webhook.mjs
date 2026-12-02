#!/usr/bin/env node
import { execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { randomUUID } from "node:crypto";

const requiredEvents = [
  "payment.succeeded",
  "payment.failed",
  "payment.canceled",
  "refund.succeeded",
];
const targetUrl =
  process.env.WEBHOOK_TARGET_URL ??
  "http://commerce.ecommerce.svc.cluster.local:3000/api/webhooks/payops";
const region = process.env.AWS_REGION ?? "eu-north-1";
const secretId = process.env.AWS_SECRET_ID;
const expectedContext = process.env.EXPECTED_KUBE_CONTEXT;
const expectedMode = process.env.PAYOPS_MODE;
const namespace = process.env.ECOMMERCE_NAMESPACE ?? "ecommerce";
const payopsNamespace = process.env.PAYOPS_NAMESPACE ?? "payops-control";
const localPort = Number(process.env.PAYOPS_LOCAL_PORT ?? "18080");
const timeoutMs = Number(process.env.BOOTSTRAP_TIMEOUT_MS ?? "120000");
const adoptCurrentSecret = process.argv.includes("--adopt-current-k8s-secret");

function run(command, args, options = {}) {
  try {
    return execFileSync(command, args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      ...options,
    }).trim();
  } catch {
    throw new Error(`${command} failed; check its credentials, permissions, and target.`);
  }
}

function sleep(ms) {
  return delay(ms);
}

function parseSecretDocument(raw) {
  let document;
  try {
    document = JSON.parse(raw);
  } catch {
    throw new Error("AWS SecretString must be a JSON object.");
  }
  if (!document || typeof document !== "object" || Array.isArray(document)) {
    throw new Error("AWS SecretString must be a JSON object.");
  }
  return document;
}

function getKubernetesSecretValue(key) {
  const raw = run("kubectl", [
    "get",
    "secret",
    "payops-secrets",
    "--namespace",
    namespace,
    "--output",
    "json",
  ]);
  const data = JSON.parse(raw).data ?? {};
  return data[key] ? Buffer.from(data[key], "base64").toString("utf8") : "";
}

function writeSecretDocument(document, recoveryDirectory) {
  const recoveryFile = path.join(recoveryDirectory, "secret-string.json");
  writeFileSync(recoveryFile, JSON.stringify(document), { mode: 0o600 });
  try {
    run("aws", [
      "secretsmanager",
      "put-secret-value",
      "--secret-id",
      secretId,
      "--secret-string",
      `file://${recoveryFile}`,
      "--region",
      region,
    ]);
  } catch {
    throw new Error(
      `AWS could not save the secret. A protected recovery file remains at ${recoveryFile}; do not share it.`,
    );
  }
  rmSync(recoveryFile);
}

function currentContext() {
  return run("kubectl", ["config", "current-context"]);
}

async function waitForPayOps(baseUrl, portForward) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (portForward.exitCode !== null) {
      throw new Error("kubectl port-forward exited before PayOps became reachable.");
    }
    try {
      const response = await fetch(`${baseUrl}/api/payments/health`, {
        signal: AbortSignal.timeout(2_000),
      });
      if (response.ok) return;
    } catch {
      // The port-forward may need a moment to establish its local listener.
    }
    await sleep(500);
  }
  throw new Error("PayOps did not become reachable through kubectl port-forward.");
}

async function apiRequest(baseUrl, apiKey, mode, requestPath, options = {}) {
  const response = await fetch(`${baseUrl}${requestPath}`, {
    method: options.method ?? "GET",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "X-PayOps-Mode": mode,
      ...(options.body
        ? { "Content-Type": "application/json" }
        : {}),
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

async function verifyWebhookDelivery(baseUrl, apiKey, mode, endpointId) {
  const probe = randomUUID();
  await apiRequest(baseUrl, apiKey, mode, "/api/webhooks/test", {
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
      mode,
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
          `Webhook probe failed (delivery status ${delivery.status}, HTTP ${delivery.status_code ?? "unknown"}).`,
        );
      }
      return;
    }
    await sleep(1_000);
  }
  throw new Error("Webhook probe was not delivered before the timeout.");
}

async function waitForSecretSync(expectedSecret) {
  run("kubectl", [
    "annotate",
    "externalsecret/ecommerce-secrets",
    "--namespace",
    namespace,
    `force-sync=${Date.now()}`,
    "--overwrite",
  ]);
  run("kubectl", [
    "wait",
    "externalsecret/ecommerce-secrets",
    "--namespace",
    namespace,
    "--for=condition=Ready",
    `--timeout=${process.env.KUBECTL_TIMEOUT ?? "180s"}`,
  ]);

  const deadline = Date.now() + Number(process.env.SECRET_SYNC_TIMEOUT_MS ?? "180000");
  while (Date.now() < deadline) {
    if (getKubernetesSecretValue("GATEWAY_WEBHOOK_SECRET") === expectedSecret) {
      return;
    }
    await sleep(1_000);
  }
  throw new Error(
    "ExternalSecret is Ready, but the generated Kubernetes webhook secret does not match AWS Secrets Manager.",
  );
}

async function main() {
  if (process.argv.includes("--help")) {
    console.log(
      "Set EXPECTED_KUBE_CONTEXT, AWS_SECRET_ID, and PAYOPS_MODE (test or live), then run this script. Use --adopt-current-k8s-secret only to recover a currently working endpoint secret into AWS Secrets Manager.",
    );
    return;
  }
  if (!secretId || !expectedContext || !expectedMode) {
    throw new Error(
      "Set AWS_SECRET_ID, EXPECTED_KUBE_CONTEXT, and PAYOPS_MODE before running.",
    );
  }
  if (!["test", "live"].includes(expectedMode)) {
    throw new Error("PAYOPS_MODE must be test or live.");
  }
  if (!Number.isInteger(localPort) || localPort < 1024 || localPort > 65535) {
    throw new Error("PAYOPS_LOCAL_PORT must be an unused port from 1024 to 65535.");
  }
  const actualContext = currentContext();
  if (actualContext !== expectedContext) {
    throw new Error(
      `Kubernetes context mismatch: expected '${expectedContext}', current context is '${actualContext}'.`,
    );
  }

  const secretRaw = run("aws", [
    "secretsmanager",
    "get-secret-value",
    "--secret-id",
    secretId,
    "--query",
    "SecretString",
    "--output",
    "text",
    "--region",
    region,
  ]);
  const secretDocument = parseSecretDocument(secretRaw);
  const apiKey = secretDocument.GATEWAY_API_KEY;
  if (typeof apiKey !== "string" || !apiKey.startsWith("sk_")) {
    throw new Error("AWS secret is missing a valid GATEWAY_API_KEY.");
  }
  for (const key of ["PAYOPS_API_KEY", "COMMERCE_SERVICE_TOKEN"]) {
    if (typeof secretDocument[key] !== "string" || !secretDocument[key]) {
      throw new Error(`AWS secret is missing ${key}.`);
    }
  }
  const mode = apiKey.startsWith("sk_live_") ? "live" : "test";
  if (mode !== expectedMode) {
    throw new Error(`The API key mode does not match PAYOPS_MODE=${expectedMode}.`);
  }

  const tempDirectory = mkdtempSync(
    path.join(os.tmpdir(), "payops-webhook-bootstrap-"),
  );
  chmodSync(tempDirectory, 0o700);
  let keepRecoveryDirectory = false;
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
    const listed = await apiRequest(
      baseUrl,
      apiKey,
      mode,
      "/api/webhooks/endpoints",
    );
    const matches = (listed.items ?? []).filter(
      (endpoint) => endpoint.target_url === targetUrl,
    );
    if (matches.length > 1) {
      throw new Error(
        "Multiple endpoints already use this target URL; resolve duplicates before bootstrapping.",
      );
    }

    let endpoint;
    if (matches.length === 1) {
      endpoint = matches[0];
      if (
        !endpoint.active ||
        !requiredEvents.every((event) => endpoint.events?.includes(event))
      ) {
        throw new Error(
          "An endpoint already uses this target but is inactive or has incomplete events; no duplicate was created.",
        );
      }
      if (adoptCurrentSecret) {
        const currentSecret = getKubernetesSecretValue("GATEWAY_WEBHOOK_SECRET");
        if (!currentSecret) {
          throw new Error(
            "The Ecommerce Secret has no GATEWAY_WEBHOOK_SECRET to adopt.",
          );
        }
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
          `--timeout=${process.env.KUBECTL_TIMEOUT ?? "180s"}`,
        ]);
        await verifyWebhookDelivery(baseUrl, apiKey, mode, endpoint.id);
        secretDocument.GATEWAY_WEBHOOK_SECRET = currentSecret;
        try {
          writeSecretDocument(secretDocument, tempDirectory);
        } catch (error) {
          keepRecoveryDirectory = true;
          throw error;
        }
        console.log("Adopted the verified current webhook secret into AWS Secrets Manager.");
      } else if (
        typeof secretDocument.GATEWAY_WEBHOOK_SECRET !== "string" ||
        secretDocument.GATEWAY_WEBHOOK_SECRET.length < 24
      ) {
        throw new Error(
          "The endpoint exists but AWS has no usable GATEWAY_WEBHOOK_SECRET; use --adopt-current-k8s-secret only if the current cluster secret is working.",
        );
      }
      console.log("Existing matching webhook endpoint found; no duplicate created.");
    } else {
      const created = await apiRequest(
        baseUrl,
        apiKey,
        mode,
        "/api/webhooks/endpoints",
        {
          method: "POST",
          body: { target_url: targetUrl, events: requiredEvents },
        },
      );
      endpoint = created.endpoint;
      if (
        !endpoint?.id ||
        typeof endpoint.signing_secret !== "string" ||
        endpoint.signing_secret.length < 24
      ) {
        throw new Error(
          "PayOps created an endpoint but did not return its signing secret; contact the PayOps administrator before retrying.",
        );
      }
      secretDocument.GATEWAY_WEBHOOK_SECRET = endpoint.signing_secret;
      try {
        writeSecretDocument(secretDocument, tempDirectory);
      } catch (error) {
        keepRecoveryDirectory = true;
        throw error;
      }
      console.log("Created the missing webhook endpoint and stored its signing secret in AWS Secrets Manager.");
    }

    await waitForSecretSync(secretDocument.GATEWAY_WEBHOOK_SECRET);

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
      `--timeout=${process.env.KUBECTL_TIMEOUT ?? "180s"}`,
    ]);
    await verifyWebhookDelivery(baseUrl, apiKey, mode, endpoint.id);
    console.log("Webhook signature and in-cluster delivery verified (HTTP 200).");
  } finally {
    portForward.kill("SIGTERM");
    if (!keepRecoveryDirectory) {
      rmSync(tempDirectory, { recursive: true, force: true });
    } else {
      console.error(
        `A protected recovery file remains under ${tempDirectory}; use it to complete the AWS secret update, then securely remove that directory.`,
      );
    }
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : "Webhook bootstrap failed.");
  process.exitCode = 1;
});
