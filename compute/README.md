The machines jobs run on (this server, ssh hosts such as a GPU workstation, RunPod pods) with live CPU, RAM, GPU and disk graphs, and the jobs on them with how long they ran and what they cost.

A **Compute** panel (open it from the status-line chip, `2 jobs · $0.34/h`, or ⌘K → "Show compute") shows:

- **Spend:** what runs costs an hour now (RunPod's own figure, which includes network-volume storage, plus Modal sandboxes), today's spend, the RunPod balance, and the RunPod ledger's booked total against the spend guard's lifetime cap.
- **Machines:** one card each, with sparklines for GPU, VRAM, CPU and RAM over 15 minutes, an hour or a day; GPU name, temperature and power; who holds the GPU lock (each shared or exclusive GPU job with its declared VRAM); free space per disk, amber under 10 % or 50 GiB.
- **Jobs:** running ones first, then those that ended in the last day: systemd user units on each host (`mike-pc job start` units are `pc-job-*`), RunPod pods (named from `scripts/runpod.py`'s ledger when it made them; `frontier-gpu-*` marked protected) and SuperEngineer's Modal sandboxes. Own hardware costs $0.

**Read-only.** Nothing here starts, stops or deletes anything; stopping a pod stays in the `runpod` chip, which asks first.

**Beside `runpod`.** Both extensions declare `RUNPOD_API_KEY` (one secret, one value) and both ask RunPod: `runpod` its REST pod list every minute for the chip and idle alert, `compute` its GraphQL `myself` once a minute while watched (5 min otherwise), which alone carries the balance, the account's spend per hour and each pod's CPU/GPU load. Two cheap reads a minute are far from any limit; merging them would make one extension depend on the other's state.

## How it samples

Every project's process runs the server facet, but only one collects: the one holding the lease in `$XDG_RUNTIME_DIR/ultimate-compute.json` (it rewrites the file every 5 s; another process takes over after 30 s of silence). The others, and every page, only read that file.

- **While a Compute panel is open and its tab visible**, each machine has one long-lived sampler: `bash -s` running `sampler.sh`, locally or through one ssh connection, printing a line every 5 s (`/proc`, `df`, `nvidia-smi`; units and the GPU lock every 30 s). The panel's 5 s read touches `ultimate-compute.want`; 20 s after the last touch the samplers end.
- **Otherwise** each machine gets one short sample every 5 minutes, so the chip and the day chart stay current.
- **RunPod's GraphQL API** (`api.runpod.io`; `rest.runpod.io` does not resolve from every network) every minute while watched, every 5 otherwise, with the `RUNPOD_API_KEY` secret (⌘K → Secrets). Pod CPU/GPU load comes from the same answer.
- **A host that does not answer** (asleep, offline) is retried after 30 s, doubling to 5 minutes; its card says why and when it was last seen.

Cost, measured on the dev server with two instances: about 50 ms of CPU per 30 s in the collector, one ssh connection per remote host while watched (a few hundred bytes per sample), nothing while nobody watches beyond the 5-minute sample. The hour of 5 s samples lives in the state file on tmpfs; a day of minute averages goes to `~/.ultimate/compute-history.json` every 5 minutes (under 1 MB).

## Settings

`compute` in `~/.ultimate/settings.json` (user-wide; every project reads the same):

```json
{
  "compute": {
    "hosts": [
      {
        "id": "dev",
        "name": "dev server",
        "jobs": "*.service",
        "transientOnly": true,
        "disks": ["/", "/mnt/data"]
      },
      {
        "id": "mike-pc",
        "name": "mike-pc",
        "ssh": "mike-pc",
        "command": "wsl -d Ubuntu-26.04 -e bash -s",
        "jobs": "pc-job-*",
        "jobPrefix": "pc-job-",
        "lock": "/home/mike/paperclip/.gpu.lock",
        "disks": ["/", "/mnt/d"]
      }
    ],
    "runpodLedgers": ["~/.supersolve/runpod-ledger"],
    "spendGuard": "/path/to/supersolve/infra/runpod/spend-guard.json",
    "sandboxes": ["/path/to/superengineer/state/sandboxes"]
  }
}
```

- `hosts`: a host without `ssh` is this machine. `ssh` names a `Host` from `~/.ssh/config` (key login, `BatchMode`); `command` is what the remote runs (the default `bash -s`; a Windows host with WSL names its distro). `jobs` is a systemd user-unit glob; `transientOnly` keeps units made by `systemd-run`, not installed services. `lock` is a flock file whose holders are written beside it as `.holder`, one line each (`job NAME since TIME (shared 6.0G)`), since mike-pc lets shared GPU jobs run together. Values that reach a command line must be plain paths and names.
- `runpodLedgers`: folders of `ss.runpod-ledger/1` records (`scripts/runpod.py`).
- `spendGuard`: the owner's floor and cap (`ss.runpod-spend-guard/1`).
- `sandboxes`: SuperEngineer's sandbox record folders (`state/sandboxes`); each record has its provider, spec and rate.

Without the setting it shows this machine only. Turn it off with `{ "extensions": { "disable": ["compute"] } }`.

Personal extension: lives in `~/.ultimate/extensions/compute/`, shows in every project. The server facet reads the one secret it declares from `~/.ultimate/secrets.json` as `subscriptions` does (`secret.ts`); the key is used for one request and never returned, logged or stored. Command lines shown as job details have values after `key`, `token`, `secret` and `password` words removed.
