# share-app

A temporary file-sharing site for a k3s cluster, served at **https://share.howellsas.com** through Traefik.

- **Backend:** Node.js 22 using only the standard library. No npm dependencies, no build step.
- **Frontend:** plain HTML/CSS and vanilla JavaScript.

Users create a **file set** and get back a 43-character random ID (256 bits from `crypto.randomBytes`). Anyone holding the ID can upload, download and delete files in that set, and the ID is the only access control. Each set is deleted automatically after a time the user chooses, at most **6 hours**.

**Folders.** Pick a folder ("Choose folder") or drag one or more folders and files onto the upload box, and the set keeps the folder structure. The file list groups files by folder, and any folder, or the whole set, downloads as one `.zip`. The folder path is metadata only: files are still stored on disk under random IDs. Empty folders and OS junk files (`.DS_Store`, `Thumbs.db`, `desktop.ini`, `._*`) are skipped.

**Quick PINs.** Instead of sending the link, press **New PIN** in a file set to get a 4-digit PIN. Someone types it into "Have a PIN?" on the home page and lands in the set. Each PIN works **once** and lapses after 10 minutes (or when the set expires, if sooner). After one is used, make another for the next person; a set can hold up to 5 unused PINs at a time, and its PIN list shows which ones have been used. Because only 10,000 PINs exist, wrong guesses are limited to 5 per client IP and 20 overall per 10 minutes (then `429` until the window passes), so guessing a live PIN is roughly a 1-in-500 shot at best. PINs are kept in memory only: a restart drops unused PINs, but the set and its link are unaffected.

| Limit | Default | Enforced |
|---|---|---|
| Time until deletion | 1 min to 6 h (6 h is also a hard cap in code) | Server-side. A background sweeper deletes expired sets every 15 s, whether or not anyone visits the site. |
| Bytes per file set | 5 GiB | Server-side, across all uploads, including concurrent ones. The full size of each upload is reserved before any byte is accepted. |
| Files per file set | 1000 | Server-side. The browser checks a whole folder against it first and uploads nothing if it doesn't fit. |
| Folder paths | 32 levels, 1024 characters, 255 per folder name | Server-side (`400 INVALID_PATH`), plus a browser pre-check |
| File sets at once | 10 | Server-side. Creating an 11th returns `409` plus `Retry-After`. |

Uploads and downloads are streamed straight to and from disk, so memory stays flat: measured peak RSS was about 96 MB while moving 12 GB. Downloads support `Range` requests, so they can be resumed.

---

## Project layout

```
.
├── Dockerfile
├── package.json
├── src/
│   ├── index.js        # entrypoint: config, startup, graceful shutdown
│   ├── config.js       # env-var configuration with validation
│   ├── server.js       # HTTP routing, streaming upload/download, validation, security headers
│   ├── store.js        # file-set state, quotas/reservations, persistence, expiry sweeper
│   ├── pins.js         # single-use 4-digit PINs and their wrong-guess limits
│   ├── paths.js        # folder-path validation and ordering
│   ├── zip.js          # stored (uncompressed) ZIP/ZIP64 writer for folder downloads
│   ├── logger.js       # JSON-lines logging (set IDs are never logged, only a hash)
│   ├── errors.js
│   └── format.js
├── public/             # index.html, app.js, style.css (the web UI)
├── test/               # integration.test.js (real server process), zip.test.js (ZIP64 header math)
├── .github/workflows/image.yml    # CI: test, build, push image to ghcr.io
├── k8s/                # kustomization.yaml, pvc.yaml, deployment.yaml, service.yaml, ingress.yaml
└── traefik/helmchartconfig.yaml   # one-time cluster setting for long uploads (kube-system)
```

## Run and test locally

```bash
npm test                                   # 24 end-to-end tests against a real server process + 4 ZIP unit tests
DATA_DIR=./data PORT=8080 npm start        # then open http://localhost:8080
```

---

## Deploy: source to live site

| What | Where |
|---|---|
| Source | https://github.com/chevvyy/share-app (private) |
| Image | `ghcr.io/chevvyy/share-app`, built by GitHub Actions (`.github/workflows/image.yml`) |
| Namespace | `share` (change `namespace:` in `k8s/kustomization.yaml` to use another) |

### 1. Push to git

```bash
git clone https://github.com/chevvyy/share-app.git && cd share-app   # or work in an existing clone
# ...make changes...
git commit -am "Describe the change"
git push                                    # builds and pushes :main and :sha-<short>
```

### 2. Build and push the image (GitHub Actions does it)

Every push runs the tests and then builds a multi-arch image (amd64 and arm64). To release a version that the manifests can pin, push a git tag:

```bash
git tag v1.0.1 && git push origin v1.0.1    # builds ghcr.io/chevvyy/share-app:1.0.1
sed -i 's/newTag: ".*"/newTag: "1.0.1"/' k8s/kustomization.yaml
git commit -am "Deploy 1.0.1" && git push
```

Watch the build at https://github.com/chevvyy/share-app/actions.

**Letting the cluster pull the image.** The `share` namespace already has the `ghcr` pull secret, so nothing is needed there. For other namespaces, choose one:

- **Make the package public** (simplest; it contains only this app's code, no secrets). Go to https://github.com/users/chevvyy/packages/container/share-app/settings → *Change visibility* → *Public*.
- **Keep it private** and give the cluster a pull secret. Create a *classic* token with only `read:packages` at https://github.com/settings/tokens, then run:

  ```bash
  kubectl -n share create secret docker-registry ghcr-pull \
    --docker-server=ghcr.io --docker-username=chevvyy --docker-password=PASTE_CLASSIC_TOKEN
  kubectl -n share patch serviceaccount default -p '{"imagePullSecrets":[{"name":"ghcr-pull"}]}'
  ```

<details>
<summary>Building by hand instead (any machine with Docker)</summary>

```bash
docker build -t ghcr.io/chevvyy/share-app:1.0.0 .
echo "$CLASSIC_TOKEN_WITH_write:packages" | docker login ghcr.io -u chevvyy --password-stdin
docker push ghcr.io/chevvyy/share-app:1.0.0
```
</details>

### 3. One-time: let Traefik accept long-running uploads (cluster admin)

Traefik v3, which k3s bundles, aborts any request whose body takes longer than **60 s** to read. This was verified on this cluster: a slow single-request upload was cut off at 60.05 s with `504 Gateway Timeout`.

The browser UI already uploads in 32 MiB chunks, so it works regardless. This step removes the limit for slow connections and for single-request (`curl`) uploads of large files.

```bash
kubectl get helmchartconfig traefik -n kube-system   # if it exists, MERGE traefik/helmchartconfig.yaml into it instead
kubectl apply -f traefik/helmchartconfig.yaml
kubectl -n kube-system rollout status deploy/traefik --timeout=180s
kubectl -n kube-system get deploy traefik -o jsonpath='{.spec.template.spec.containers[0].args}' | tr ',' '\n' | grep respondingTimeouts
```

Traefik doesn't limit request body size by default (bodies are streamed unless a Buffering middleware is attached), so no body-size setting is needed.

### 4. Deploy from git with kubectl

Run these from a machine whose kubeconfig can create PVCs in the namespace:

```bash
git clone https://github.com/chevvyy/share-app.git && cd share-app   # or: git pull
kubectl apply -k k8s/
kubectl -n share rollout status deploy/share --timeout=180s
```

You can also apply straight from the remote repo. This needs `git` on the machine running kubectl, plus access to the private repo:

```bash
kubectl apply -k "https://github.com/chevvyy/share-app//k8s?ref=main"
```

### 5. DNS and Cloudflare

`share.howellsas.com` currently resolves to **Cloudflare** addresses, so requests go through Cloudflare's proxy: either an orange-cloud record or a Cloudflare Tunnel. Point it at Traefik:

- **Cloudflare Tunnel** (needed here, because Traefik's LoadBalancer IPs are private 192.168.0.x addresses): add an ingress rule `hostname: share.howellsas.com` → `service: http://traefik.kube-system.svc.cluster.local:80`.
- **Proxied DNS record:** point it at a public IP that forwards ports 80/443 to Traefik.

> **Cloudflare caps a single request body at 100 MB on Free and Pro plans, 200 MB on Business, and 500 MB on Enterprise.**
> The web UI handles this by sending files in 32 MiB chunks (`CHUNK_BYTES`), so 5 GiB uploads go through Cloudflare fine.
> Scripts that use the single-request endpoint (`POST …/files`) are limited to that cap through Cloudflare. Use the chunked API instead (see the API section), or the in-cluster/LAN URL.

Kubernetes requires lowercase Ingress hosts, so the rule uses `share.howellsas.com`. DNS is case-insensitive, so `share.Howellsas.com` works the same.

**HTTPS:** the `websecure` entrypoint serves TLS using Traefik's default certificate. With Cloudflare in front, set Cloudflare SSL mode to *Full*. For a real origin certificate, uncomment the cert-manager annotation and the `tls:` block in `k8s/ingress.yaml` and set `YOUR_CLUSTER_ISSUER`.

---

## Verify it works

```bash
# Resources are up and the PVC is Bound
kubectl -n share get deploy,pods,svc,ingress,pvc -l app.kubernetes.io/part-of=share
kubectl -n share logs deploy/share --tail=20

# Health through Traefik on the LAN (bypasses DNS/Cloudflare). Use any Traefik LoadBalancer IP:
LB=$(kubectl -n kube-system get svc traefik -o jsonpath='{.status.loadBalancer.ingress[0].ip}')
curl -s --max-time 10 -H 'Host: share.howellsas.com' http://$LB/healthz        # {"status":"ok"}

# End-to-end through the public hostname
BASE=https://share.howellsas.com
curl -s --max-time 10 $BASE/healthz
ID=$(curl -s --max-time 10 -X POST -H 'Content-Type: application/json' -d '{"ttlSeconds":600}' \
     $BASE/api/sets | grep -o '"id":"[^"]*"' | head -1 | cut -d'"' -f4)
echo "set id: $ID (length ${#ID}, expect 43)"
echo "hello from share-app" > hello.txt
FID=$(curl -s --max-time 30 -X POST -T hello.txt "$BASE/api/sets/$ID/files?name=hello.txt" \
     | grep -o '"id":"[^"]*"' | head -1 | cut -d'"' -f4)
curl -s --max-time 30 "$BASE/api/sets/$ID/files/$FID"                           # prints the file
curl -s --max-time 30 -X POST -T hello.txt "$BASE/api/sets/$ID/files?name=hello.txt&path=Docs/2026" >/dev/null
curl -s --max-time 30 -o docs.zip "$BASE/api/sets/$ID/archive?path=Docs" && unzip -l docs.zip   # 2026/hello.txt
curl -s --max-time 10 -o /dev/null -w '%{http_code}\n' -X POST -H 'Content-Type: application/json' \
     -d '{"ttlSeconds":21601}' $BASE/api/sets                                     # 400: over 6 h
curl -s --max-time 10 -X DELETE -o /dev/null -w '%{http_code}\n' "$BASE/api/sets/$ID"   # 204
```

Then open **https://share.howellsas.com** in a browser. Create a set, upload a file larger than 100 MB (this exercises chunking), check the countdown and storage bar, download the file, and delete the set. For folders: pick a folder with nested subfolders, drag two folders at once, then download a folder `.zip` and open it.

---

## Storage sizing (adjust to your NAS)

`k8s/pvc.yaml` requests **55Gi** on the `nfs-bulk` storage class (the NAS). That's the worst case of 10 sets × 5 GiB = 50 GiB, plus about 10% headroom for metadata and in-flight temp files.

- NFS provisioners usually **don't enforce** the requested size, so make sure the share has the space.
- The app checks the volume's real free space before every upload and answers `507 Insufficient Storage` instead of failing mid-write. `DISK_RESERVE_BYTES` (default 256 MiB) is always kept free.
- If space is tight, lower the PVC request **and** `MAX_SETS` / `MAX_SET_BYTES` in `k8s/deployment.yaml`.

## Configuration (env vars, set in `k8s/deployment.yaml`)

| Variable | Default | Meaning |
|---|---|---|
| `MAX_SETS` | `10` | File sets that may exist at once |
| `MAX_SET_BYTES` | `5368709120` (5 GiB) | Byte cap per file set |
| `MAX_TTL_SECONDS` | `21600` | Longest allowed lifetime. Values above 6 h are rejected at startup. |
| `MIN_TTL_SECONDS` | `60` | Shortest allowed lifetime |
| `MAX_FILES_PER_SET` | `1000` | File count cap per set |
| `CHUNK_BYTES` | `33554432` (32 MiB) | Chunk size the browser uses. Keep below any proxy body limit. |
| `UPLOAD_SESSION_IDLE_SECONDS` | `900` | Abandoned chunked uploads are discarded and their quota released after this |
| `SWEEP_INTERVAL_SECONDS` | `15` | How often expired sets are deleted |
| `IDLE_TIMEOUT_SECONDS` | `120` | Close a connection when no bytes move for this long |
| `DISK_RESERVE_BYTES` | `268435456` | Free space always kept on the volume |
| `PIN_TTL_SECONDS` | `600` | How long an unused PIN stays valid (capped by the set's own expiry) |
| `MAX_PINS_PER_SET` | `5` | Unused PINs one set may hold at once (used ones don't count) |
| `PIN_FAIL_WINDOW_SECONDS` | `600` | Window for the wrong-PIN limits below |
| `PIN_MAX_FAILURES_PER_IP` | `5` | Wrong PINs per client IP per window, then `429` |
| `PIN_MAX_FAILURES_GLOBAL` | `20` | Wrong PINs from everyone per window, then all PIN redemption pauses (links still work) |
| `SHUTDOWN_GRACE_SECONDS` | `20` | Drain time on SIGTERM (keep below `terminationGracePeriodSeconds`) |
| `TRUST_PROXY` | `true` | Use `X-Forwarded-For` for client IPs in logs |
| `LOG_LEVEL` | `info` | `debug` \| `info` \| `warn` \| `error` |
| `DATA_DIR`, `PORT`, `HOST` | `/data`, `8080`, `0.0.0.0` | |

## HTTP API

All errors are JSON: `{"error":{"code":"…","message":"…","requestId":"…"}}`.

| Method & path | Body | Result |
|---|---|---|
| `GET /api/config` | | Limits (including `maxPathDepth`, `maxPathChars`) and current set count |
| `POST /api/sets` | `{"ttlSeconds": 3600}` | `201` with the set, including `id` and `expiresAt` · `400 INVALID_TTL` · `409 SET_LIMIT_REACHED` |
| `GET /api/sets/{id}` | | Set info, file list, `remainingSeconds`, usage · `404` |
| `DELETE /api/sets/{id}` | | `204`. Deletes the set and its files now. |
| `POST /api/sets/{id}/files?name=N[&path=P]` | raw file bytes (`Content-Length` required) | `201`. Single-request upload. `path` is the folder, e.g. `Vacation/2026/raw` (optional; missing = top level). · `400 INVALID_PATH` · `411` · `413 SET_QUOTA_EXCEEDED` · `507` |
| `POST /api/sets/{id}/uploads` | `{"name":"a.iso","size":123,"path":"P"}` (`path` optional) | `201 {uploadId}`. Starts a chunked upload and reserves `size`. · `400 INVALID_PATH` |
| `PUT /api/sets/{id}/uploads/{uploadId}?offset=N` | raw chunk bytes | `200 {received}`, or `201 {file}` on the last chunk · `409 OFFSET_MISMATCH {expectedOffset}` to resume |
| `DELETE /api/sets/{id}/uploads/{uploadId}` | | `204`. Cancels the upload and releases its quota. |
| `GET /api/sets/{id}/files/{fileId}` | | The file as an attachment (`Range` supported) |
| `DELETE /api/sets/{id}/files/{fileId}` | | `204`. Frees the file's quota. |
| `GET`/`HEAD /api/sets/{id}/archive[?path=P]` | | Folder `P` (with its subfolders), or the whole set, as one `.zip`. Stored entries (no compression), ZIP64 when needed, exact `Content-Length`, no `Range`. Same-named files get ` (2)`, ` (3)`. Uploads still in progress are left out. · `404 NOTHING_TO_ARCHIVE` · `400 INVALID_PATH` |
| `POST /api/sets/{id}/pins` | | `201 {pin, expiresAt, remainingSeconds, used}`. A new single-use PIN for the set. · `409 PIN_LIMIT_REACHED` |
| `GET /api/sets/{id}/pins` | | `{pins: [...]}`: unused and used PINs that have not lapsed yet (also in `GET /api/sets/{id}` as `pins`) |
| `DELETE /api/sets/{id}/pins/{pin}` | | `204`. Cancels an unused PIN. |
| `POST /api/pins/redeem` | `{"pin":"1234"}` | `200 {id}` and the PIN is used up · `404 PIN_NOT_FOUND` (wrong, used or lapsed; same answer for all) · `429 TOO_MANY_ATTEMPTS` + `Retry-After` |
| `GET /healthz`, `GET /readyz` | | Liveness and readiness (readiness checks the data volume is writable) |

## Operational notes

- **Single replica, `Recreate` strategy.** All state lives in one process on one volume. Each deploy or restart causes a few seconds of downtime, and in-flight uploads must be restarted. Committed files and sets survive restarts because they're persisted in `meta.json` per set. Sets that expired while the app was down are deleted at startup.
- **Client IP** for logs and the PIN limits comes from `CF-Connecting-IP` (set by Cloudflare), then the first `X-Forwarded-For` hop, then the socket, unless `TRUST_PROXY=false`.
- **Logs** are JSON lines on stdout/stderr. Set IDs are bearer secrets, so they are **never logged**. Logs show `set:<sha256 prefix>` instead, which still correlates log lines. If you enable Traefik access logs, note that they record request paths, which contain set IDs.
- **Security:** downloads are always `application/octet-stream` + `Content-Disposition: attachment` + `nosniff`, so uploaded HTML can't run on the site. The UI is protected by a strict CSP and `Referrer-Policy: no-referrer`. Files are stored under random IDs, so client file names never touch the filesystem. The container runs as non-root UID 1000 with a read-only root filesystem, all capabilities dropped and the RuntimeDefault seccomp profile, which meets Pod Security "restricted".
- **Abuse:** by design, anyone can create sets, so one person could hold all 10 slots for 6 hours. If that matters, rate-limit `POST /api/sets` at the edge, for example with a Cloudflare WAF rate-limiting rule or Cloudflare Access.

## Uninstall

```bash
kubectl delete -k k8s/     # also deletes the PVC and all uploaded data
```
