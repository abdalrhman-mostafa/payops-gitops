#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
overlay_dir="${script_dir}/../overlays/prod"
namespace="${ECOMMERCE_NAMESPACE:-ecommerce}"
timeout="${KUBECTL_TIMEOUT:-180s}"
expected_context="${EXPECTED_KUBE_CONTEXT:-}"
ecommerce_origin="${ECOMMERCE_PUBLIC_ORIGIN:-}"
ecommerce_origin="${ecommerce_origin%/}"
payops_origin="${PAYOPS_PUBLIC_ORIGIN:-}"
payops_origin="${payops_origin%/}"

if [[ -z "$expected_context" ]]; then
  printf 'Set EXPECTED_KUBE_CONTEXT before running the production check.\n' >&2
  exit 1
fi
actual_context="$(kubectl config current-context)"
if [[ "$actual_context" != "$expected_context" ]]; then
  printf 'Kubernetes context mismatch: expected %s, current context is %s.\n' \
    "$expected_context" "$actual_context" >&2
  exit 1
fi

if [[ -z "$ecommerce_origin" || -z "$payops_origin" ]]; then
  printf 'Set ECOMMERCE_PUBLIC_ORIGIN and PAYOPS_PUBLIC_ORIGIN before promotion.\n' >&2
  exit 1
fi

for origin in "$ecommerce_origin" "$payops_origin"; do
  if [[ ! "$origin" =~ ^https://[^/]+$ || "$origin" == *localhost* || "$origin" == *REPLACE* ]]; then
    printf 'Production public origins must be real HTTPS origins without a path.\n' >&2
    exit 1
  fi
done

kubectl kustomize "$overlay_dir" >/dev/null
printf 'Kustomize render: OK\n'

checkout_origins="$(kubectl get configmap payops-config \
  --namespace "$namespace" \
  --output 'jsonpath={.data.CHECKOUT_ALLOWED_ORIGINS}')"
gateway_public_origin="$(kubectl get configmap payops-config \
  --namespace "$namespace" \
  --output 'jsonpath={.data.GATEWAY_PUBLIC_URL}')"
if [[ ",${checkout_origins// /}," != *",${ecommerce_origin},"* ]]; then
  printf 'CHECKOUT_ALLOWED_ORIGINS does not include ECOMMERCE_PUBLIC_ORIGIN.\n' >&2
  exit 1
fi
if [[ "$gateway_public_origin" != "$payops_origin" ]]; then
  printf 'GATEWAY_PUBLIC_URL does not match PAYOPS_PUBLIC_ORIGIN.\n' >&2
  exit 1
fi

deployment_env() {
  kubectl get deployment "$1" \
    --namespace "$namespace" \
    --output json |
    node -e '
      let raw = "";
      process.stdin.setEncoding("utf8");
      process.stdin.on("data", chunk => raw += chunk);
      process.stdin.on("end", () => {
        const [deploymentName, envName] = process.argv.slice(2);
        const deployment = JSON.parse(raw);
        const container = deployment.spec.template.spec.containers.find(
          item => item.name === deploymentName,
        );
        const variable = container?.env?.find(item => item.name === envName);
        if (typeof variable?.value !== "string") process.exit(2);
        process.stdout.write(variable.value);
      });
    ' "$1" "$2"
}

for deployment in web commerce; do
  for variable in APP_URL NEXT_PUBLIC_APP_URL; do
    value="$(deployment_env "$deployment" "$variable")"
    if [[ "$value" != "$ecommerce_origin" ]]; then
      printf '%s.%s does not match ECOMMERCE_PUBLIC_ORIGIN.\n' "$deployment" "$variable" >&2
      exit 1
    fi
  done
done
printf 'Production public URL configuration: OK\n'

kubectl wait \
  --namespace "$namespace" \
  --for=condition=Ready \
  externalsecret/ecommerce-secrets \
  --timeout="$timeout"

required_keys=(
  COMMERCE_DB_PASSWORD
  IDENTITY_DB_PASSWORD
  IDENTITY_SERVICE_TOKEN
  COMMERCE_SERVICE_TOKEN
  SESSION_SECRET
  MAINTENANCE_TOKEN
  GATEWAY_API_KEY
  GATEWAY_WEBHOOK_SECRET
  PAYOPS_API_KEY
)

for key in "${required_keys[@]}"; do
  value="$(kubectl get secret payops-secrets \
    --namespace "$namespace" \
    --output "jsonpath={.data.${key}}")"
  if [[ -z "$value" ]]; then
    printf 'Required Secret key is missing or empty: %s\n' "$key" >&2
    exit 1
  fi
done
printf 'Required Ecommerce Secret keys: present\n'

for deployment in identity commerce web worker; do
  kubectl rollout status "deployment/${deployment}" \
    --namespace "$namespace" \
    --timeout="$timeout"
done
