Runpod pods in the status line: running pods with $/h and spend so far, Stop and Terminate (confirmed, it deletes the disk), and a phone push when a pod has run an hour with no input to any Ultimate.

Uses Runpod's REST API (`https://api.runpod.io/v2`) with the `RUNPOD_API_KEY` secret (Pods read and write is enough). The chip shows in every project and appears once the account has a pod.

**Alert.** Every minute each Ultimate process records its newest input in `~/.ultimate/runpod-watch.json`. The instances whose project folder is in `ALERT_PROJECTS` (a constant in `server.ts`: `lora-pilot`, `supersolve`, `superengineer`) push through the `push` extension, for each RUNNING pod when the newest input in any project is over an hour old, then again every hour. A push reaches only the browsers subscribed in the instance that sends it, so each of them sends to its own: turn notifications on (the bell) in the installed app of one of those projects; turning them on in two gets two pushes. The push opens the app: tap the chip to Stop.

Tests: `node --test test/*.test.ts` in this folder, with Ultimate's `node_modules` resolvable (for example linked into the clone).
