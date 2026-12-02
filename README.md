# PayOps GitOps

Kubernetes desired state for **PayOps**, **Ecommerce**, and cluster add-ons.
Argo CD watches the `main` branch and reconciles these manifests to the target cluster.

> This repo is the CD source of truth. It does **not** build images, and nothing should be applied to a cluster by hand except the one-time root Application.

## Contents

- [Quick facts](#quick-facts)
- [Repository layout](#repository-layout)
- [How deployment works](#how-deployment-works)
- [Bootstrapping a cluster](#bootstrapping-a-cluster)
- [Kustomize and Helm](#kustomize-and-helm)
- [Prerequisites and secrets](#prerequisites-and-secrets)
- [Releasing a change](#releasing-a-change)
- [Rollback](#rollback)
- [Monitoring access](#monitoring-access)
- [Safety rules](#safety-rules)
- [Troubleshooting](#troubleshooting)

## Quick facts

| Item | Value |
|---|---|
| Prod cluster | EKS `payops-prod-eks`, region `eu-north-1` |
| Dev cluster | Local Kind |
| Image registry (prod) | ECR, account `341147942717`, `eu-north-1` |
| App tooling | Kustomize (base + overlays) |
| Platform tooling | Helm charts deployed by Argo CD |
| Secrets | External Secrets Operator + AWS Secrets Manager |
| Sync policy | Automated, with prune and self-heal (prod and Kind) |

## Repository layout

```text
apps/
├── bootstrap/                  # Root Argo CD Applications (apply once per cluster)
│   ├── root-app.yaml           #   EKS
│   └── root-app-kind.yaml      #   Kind
├── clusters/
│   ├── eks-prod/               # Child Applications for EKS
│   └── kind-dev/               # Child Applications for Kind
├── ecommerce/
│   ├── base/                   # Shared resources
│   └── overlays/
│       ├── dev/                # Kind configuration
│       └── prod/               # EKS config, images, ExternalSecrets
├── payops/
│   ├── base/
│   └── overlays/
│       ├── dev/
│       └── prod/
└── platform/
    └── monitoring/values.yaml  # kube-prometheus-stack Helm values
```

## How deployment works

```text
App repo ──► CI: test + build image ──► push to registry
                                            │
        reviewed Git change updates newTag  ▼
        in this repo's overlay ──► merge to main
                                            │
              Argo CD detects change ◄──────┘
                      │
                      ▼
        sync matching Application ──► Kubernetes rolls out workloads
```

- CI lives in the application repos. Its only link to this repo is a `newTag` change.
- Production overlays reference ECR repositories. CI pushes and GitOps tag updates must use **matching repository names and tags**.

## Bootstrapping a cluster

| Cluster | Root Application | Root path | Manages |
|---|---|---|---|
| EKS | `apps/bootstrap/root-app.yaml` | `apps/clusters/eks-prod` | ingress-nginx, monitoring, PayOps, Ecommerce |
| Kind | `apps/bootstrap/root-app-kind.yaml` | `apps/clusters/kind-dev` | ingress-nginx, PayOps dev, Ecommerce dev |

1. Make sure the cluster exists and Argo CD is installed and healthy.
2. Check your context, then apply **only** the matching root:

```bash
kubectl config current-context

# EKS (authenticate to AWS first)
kubectl apply -f apps/bootstrap/root-app.yaml

# Kind
kubectl apply -f apps/bootstrap/root-app-kind.yaml
```

> Never apply the EKS root to Kind, or the Kind root to EKS.

The root Application creates and reconciles the child Applications. You apply it once, not per change.

## Kustomize and Helm

**Kustomize** (PayOps, Ecommerce):
- `base/` holds shared resources.
- `overlays/dev` configures local Kind.
- `overlays/prod` sets EKS namespaces, image references, ExternalSecrets, and replica patches.

**Helm** (platform charts only): the EKS `ingress-nginx` and `monitoring` Applications install pinned charts through Argo CD. Monitoring is configured by `platform/monitoring/values.yaml`. Helm does not replace Kustomize for the application workloads.

## Prerequisites and secrets

Production overlays declare ExternalSecrets that read from AWS Secrets Manager:

| Workload | Secret Manager secret |
|---|---|
| PayOps | `payops/prod/control-secrets` |
| Ecommerce | `ecommerce/prod/app-secrets` |

Never commit secret values to this repo.

Before syncing production applications, the cluster must already have:

- [ ] External Secrets Operator and its CRDs
- [ ] An AWS IAM role (IRSA) allowing read access to the secrets above
- [ ] ECR image-pull access for the nodes
- [ ] EBS CSI driver with the `gp3` StorageClass
- [ ] The secrets created in AWS Secrets Manager
- [ ] Images with the referenced tags pushed to ECR

These are provisioned **outside** this repo. The EKS root Application does **not** install External Secrets Operator or the EBS CSI driver.

## Releasing a change

1. Edit the base manifest or environment overlay.
2. For an image release, set `newTag` in the production overlay to a tag **already pushed** to ECR.
3. Render locally:

   ```bash
   kubectl kustomize apps/payops/overlays/prod
   kubectl kustomize apps/ecommerce/overlays/prod
   kubectl kustomize apps/clusters/eks-prod
   ```

   Rendering the EKS root validates the child Application YAML. Argo CD renders the Helm charts itself.
4. Review the diff, then commit and merge to `main`.
5. Watch the matching Application in Argo CD until it is **Synced** and **Healthy**.

## Rollback

Revert the commit that changed the tag or manifest:

```bash
git revert <commit-sha>
git push origin main
```

Argo CD syncs the previous state. Do not fix production with `kubectl edit`, because self-heal will revert manual changes.

## Monitoring access

Monitoring services are internal (`ClusterIP`) and have no public Ingress. Use port-forwarding:

```bash
kubectl get services -n monitoring
kubectl port-forward -n monitoring service/<grafana-service-name> 3000:80
```

The chart-generated Grafana admin credential is stored in a Kubernetes Secret in the `monitoring` namespace. Retrieve it through your authorized workflow and never put it in this repo.

## Safety rules

- **Pruning is on.** Removing a resource from Git can delete it from the cluster, so review deletions carefully, especially stateful resources.
- PVC retention settings are not a substitute for database or file backups.
- Use pinned image tags (version or commit SHA), never `latest`.
- All cluster changes go through Git and Argo CD.

## Troubleshooting

| Symptom | Likely cause |
|---|---|
| `ImagePullBackOff` | Tag not pushed to ECR, repo name mismatch, or node role lacks ECR read access |
| ExternalSecret not `SecretSynced` | Operator missing, IAM role or trust policy wrong, or secret name or key mismatch |
| PVC stuck `Pending` | EBS CSI driver or `gp3` StorageClass missing (it stays Pending until a pod uses it) |
| App `OutOfSync` that keeps coming back | Something outside Git is changing the resource, so check for manual edits or another controller |
| Sync fails on CRDs | The CRD does not exist yet, so install the operator first |
| Kustomize patch not applied | `kind` or `metadata.name` does not match the base resource |