# EKS workload bootstrap

`prepare-eks.yml` prepares a fresh EKS cluster for this repository's GitOps
workloads. Run it from an operator workstation after Terraform has created the
cluster and node group. It is intentionally not called by the Jenkins image
pipeline.

The playbook installs External Secrets Operator and Argo CD with Helm, applies
the public-repository App-of-Apps root, then checks ExternalSecret readiness,
generated Secret key names, workload rollouts, database StatefulSets, and the
PayOps migration/seed Jobs.

## Terraform and AWS prerequisites

Terraform must create the EKS cluster, worker nodes, EKS OIDC provider, and an
IAM role that allows the External Secrets Operator ServiceAccount to read the
required AWS Secrets Manager secrets. The role trust policy subject must be:

```text
system:serviceaccount:external-secrets:external-secrets
```

Provide that role ARN to Ansible as `eso_irsa_role_arn`. Worker nodes also need
permission to pull the ECR images referenced by the prod overlays. Ansible does
not create AWS infrastructure or AWS Secrets Manager values.

Before running the playbook, create these JSON Secrets Manager secrets with the
listed properties. Supply real values through AWS Secrets Manager; never put
them in this repository or pass them as Ansible variables.

| Secret ID | Required properties |
|---|---|
| `ecommerce/prod/app-secrets` | `COMMERCE_DB_PASSWORD`, `IDENTITY_DB_PASSWORD`, `IDENTITY_SERVICE_TOKEN`, `COMMERCE_SERVICE_TOKEN`, `SESSION_SECRET`, `MAINTENANCE_TOKEN`, `GATEWAY_API_KEY`, `GATEWAY_WEBHOOK_SECRET`, `PAYOPS_API_KEY`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` |
| `payops/prod/control-secrets` | `DB_PASSWORD` |

The current SecretStore manifests use `eu-north-1`; the playbook rejects a
different region until those manifests are updated. The GitOps repository is
public, so this bootstrap does not configure private-repository credentials.

## Operator prerequisites

Install `ansible-core`, `kubectl`, Helm, AWS CLI, and configure AWS CLI plus
`kubeconfig` access for the target EKS cluster. Select and review exact Helm
chart versions before running; the playbook requires versions rather than
silently following a floating chart release.

```bash
ansible-playbook apps/ops/ansible/prepare-eks.yml \
  -e eks_context='<exact kubectl context name>' \
  -e aws_region='eu-north-1' \
  -e eso_irsa_role_arn='arn:aws:iam::<account-id>:role/<external-secrets-role>' \
  -e argocd_chart_version='<reviewed argo-cd chart version>' \
  -e external_secrets_chart_version='<reviewed external-secrets chart version>'
```

The playbook refuses to proceed unless the active Kubernetes context exactly
matches `eks_context`. Re-running it is intended to be safe: Helm uses
`upgrade --install`, and Kubernetes applies the root Application idempotently.

## Operational boundaries

- Terraform owns the EKS cluster, node groups, IAM/OIDC trust, ECR, and AWS
  networking/load balancer prerequisites.
- Ansible installs Argo CD and External Secrets Operator and bootstraps the
  root Application.
- Argo CD owns application manifests and ongoing reconciliation.
- AWS Secrets Manager owns secret values; External Secrets Operator generates
  namespace-scoped Kubernetes Secrets.
- Jenkins builds/tests images and opens a GitOps image-update PR. It must not
  bootstrap or mutate a production cluster.

The playbook verifies secret **key names**, not values, and does not print
secret data. It does not configure Argo CD external access, TLS/DNS, monitoring,
or create/populate the AWS secrets. Those remain separate infrastructure and
operations decisions.

## Values to align between dev and production

Both workloads use the same ingress-nginx listener on port 80. For local Kind,
port-forward it to port 8080 and use separate hostnames to avoid collisions
between Ecommerce `/checkout/success` and PayOps `/checkout/<session>`:

| App | Local URL | Configured in |
|---|---|---|
| Ecommerce | `http://shop.localhost:8080` | Ecommerce dev Ingress and dev URL patch |
| PayOps | `http://payops.localhost:8080` | PayOps dev Ingress; Ecommerce `GATEWAY_PUBLIC_URL` |

Both hostnames route through the same ingress-nginx listener. If your OS does
not resolve `*.localhost` to loopback, add `127.0.0.1 shop.localhost
payops.localhost` to your hosts file.

For production, choose the public hostnames before promoting. Use separate
hosts for Ecommerce and PayOps to avoid their overlapping `/checkout` paths,
then point both DNS records to the same ingress-nginx load balancer. Configure
DNS/TLS for both hosts. The current EKS manifests have no host or TLS
certificate configured. The `verify-prod-ready.sh` check expects:

| Value | Set to |
|---|---|
| `ECOMMERCE_PUBLIC_ORIGIN` | The browser-facing Ecommerce origin, e.g. `https://shop.example.com` |
| `PAYOPS_PUBLIC_ORIGIN` | The public PayOps checkout origin; use the same origin for a shared host |
| Ecommerce `APP_URL` and `NEXT_PUBLIC_APP_URL` | `ECOMMERCE_PUBLIC_ORIGIN` |
| Ecommerce `GATEWAY_PUBLIC_URL` | `PAYOPS_PUBLIC_ORIGIN` |
| Ecommerce `CHECKOUT_ALLOWED_ORIGINS` | Include `ECOMMERCE_PUBLIC_ORIGIN` |
| PayOps `CHECKOUT_ALLOWED_ORIGINS` | Include the Ecommerce origin used for return/cancel URLs |
| Ecommerce `GATEWAY_URL` / `PAYOPS_URL` | Keep internal Kubernetes DNS; do not set these to the public host |
| `COOKIE_SECURE` | `true` for HTTPS production; `false` only for local HTTP |
| Jenkins `NEXT_PUBLIC_APP_URL` | Set to the production Ecommerce origin before building/pushing prod images |

`NEXT_PUBLIC_APP_URL` is compiled into the Ecommerce web and commerce images.
Their Dockerfiles and Compose builds accept it as a build argument; changing
only the Kubernetes runtime environment is not enough. Keep dev and production
API credentials separate. Within each environment, the Ecommerce
`GATEWAY_API_KEY` and `PAYOPS_API_KEY` must match the active PayOps API key,
and `GATEWAY_WEBHOOK_SECRET` must match the signing secret for the PayOps
webhook endpoint. Production values belong in the AWS Secrets Manager entries
listed above; do not copy the local test values into production.

Because this project has no owned public domain yet, cert-manager cannot issue
a browser-trusted public certificate. For a temporary EKS demo, keep the
Ingress rules hostless and use `http://<ingress-NLB-DNS-name>` for both public
origins and `NEXT_PUBLIC_APP_URL`; set `COOKIE_SECURE=false` and use only
test credentials. The NLB DNS name is available only after ingress-nginx is
installed, so update the public URL values and rebuild the Ecommerce images
after that first install. The existing `verify-prod-ready.sh` intentionally
requires HTTPS and will reject this HTTP-only demo. For trusted HTTPS, first
provide a DNS name you control, point it at the ingress endpoint, and configure
a cert-manager issuer for that domain.

## Local Kind dev test

Use `prepare-kind-dev.yml` to test the bootstrap flow locally without AWS,
External Secrets Operator, ECR, or an EKS cluster. It builds the eight app
images from the sibling Ecommerce and PayOps source checkouts, loads them into
Kind, creates local-only Kubernetes Secrets, installs Argo CD, and bootstraps
the `kind-dev` Applications, including ingress-nginx. Ecom and PayOps share
the same ingress listener on port 8080 and are routed by URL path. The playbook
refuses to run unless the current context exactly matches the expected
`kind-<cluster-name>` context.
Install `ansible-core`, `kubectl`, Helm, Kind, Docker, and `ansible-vault` first.
The default image source paths assume the Ecommerce and PayOps source checkouts
are siblings of this GitOps repository; override `ecommerce_source_path` or
`payops_source_path` if yours are elsewhere.

Create a single-node local Kind cluster first; its single node also avoids the
shared PayOps invoice PVC being scheduled across multiple nodes:

```bash
kind create cluster --name payops-dev
```

The local Application manifests point to this public GitOps repository's
`main` branch. Commit and push the Kind root/app sync settings and dev overlays
before bootstrapping, or change the Application `targetRevision` values to a
branch that is already pushed.

Import local-only values from the Ecommerce checkout `.env`, then encrypt
them. The importer validates that `PAYOPS_API_KEY` matches the deterministic
test key in PayOps `migrations/seed.sql`, and sets `GATEWAY_API_KEY` to the
same value. It imports the app DB passwords, service tokens, session and
maintenance tokens, and Stripe test placeholders. Values are never printed.

Do not use the `.env` `GATEWAY_WEBHOOK_SECRET`: it belongs to the standalone
Compose gateway, not the PayOps backend running in Kind. The Kind playbook
creates/reuses the actual PayOps webhook endpoint, stores its generated
signing secret in the local `payops-secrets`, restarts Ecommerce commerce, and
sends a signed test event. Existing webhook secrets are preserved across
playbook reruns. If an endpoint exists but its secret is absent, it stops rather
than creating a duplicate.

```bash
node apps/ops/ansible/import-local-env.mjs
ansible-vault encrypt apps/ops/ansible/vars/local-dev-secrets.yml
```

Run the local playbook with a reviewed Argo CD chart version:

```bash
ansible-playbook apps/ops/ansible/prepare-kind-dev.yml \
  --ask-vault-pass \
  -e kind_cluster_name='payops-dev' \
  -e argocd_chart_version='<reviewed argo-cd chart version>'
```

It waits for the Kind dev Applications to sync, database StatefulSets and
PayOps schema Jobs to finish, and all application Deployments to roll out.
It then idempotently registers the callback URL
`http://commerce.ecommerce.svc.cluster.local:3000/api/webhooks/payops` and
verifies a signed delivery from PayOps to Ecommerce.
Forward the single ingress listener in a separate terminal:

```bash
kubectl --context kind-payops-dev -n ingress-nginx \
  port-forward service/ingress-nginx-controller 8080:80
```

Then use `http://shop.localhost:8080/` for Ecommerce and
`http://payops.localhost:8080/payops` for PayOps. PayOps hosted checkout URLs
use the PayOps host; success/cancel returns go to the Ecommerce host.

This verifies bootstrap, workload readiness, and signed webhook delivery. It
does not run the full browser checkout and invoice-download flow.
