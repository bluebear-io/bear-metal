# Bear Metal

<img src="src/ui/public/logo-large.png" alt="Bear Metal" align="right" width="300" />

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![CI](https://github.com/bluebear-io/bear-metal/actions/workflows/build-and-deploy.yml/badge.svg)](https://github.com/bluebear-io/bear-metal/actions/workflows/build-and-deploy.yml)
[![OpenSSF Scorecard](https://api.securityscorecards.dev/projects/github.com/bluebear-io/bear-metal/badge)](https://securityscorecards.dev/viewer/?uri=github.com/bluebear-io/bear-metal)
[![GitHub release](https://img.shields.io/github/v/release/bluebear-io/bear-metal)](https://github.com/bluebear-io/bear-metal/releases/latest)
[![GitHub issues](https://img.shields.io/github/issues/bluebear-io/bear-metal)](https://github.com/bluebear-io/bear-metal/issues)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](CONTRIBUTING.md)
[![GitHub last commit](https://img.shields.io/github/last-commit/bluebear-io/bear-metal)](https://github.com/bluebear-io/bear-metal/commits/main)

Autonomous coding agent. Picks up tasks from Linear, implements them, and opens pull requests ready to merge. Runs continuously in the background.

### Table of contents

- [How to deploy](#how-to-deploy)
- [Configuration module](#configuration-module)
- [Task customization](#task-customization)
- [Environment variables](#environment-variables)
- [Custom runtime image](#custom-runtime-image)
- [Quick guides](#quick-guides)
  - [GitHub App](#github-app)
  - [Linear](#linear)
  - [Anthropic](#anthropic)
  - [OpenAI](#openai)
  - [Google](#google)
  - [Amazon Bedrock](#amazon-bedrock)
  - [Slack](#slack)
- [Contributing & local dev](#contributing--local-dev)

<div style="clear:both;">

## How to deploy

1. [Create GitHub Apps](#github-app).
2. [Create Linear OAuth apps](#linear).
3. Optionally [create Slack apps](#slack).
4. Write a trusted [configuration module](#configuration-module) that supplies the required deterministic integrations, any optional agent integrations, enabled LLM providers, and task customization.
5. Make that module available to the process and set `BEAR_METAL_CONFIG_FILE` to its path.
6. Optionally configure persistent PostgreSQL in the module.
7. Deploy the [public image](https://ghcr.io/bluebear-io/bear-metal) (`ghcr.io/bluebear-io/bear-metal:latest`) or run from source with `npm start`. Use a derived image or package-based configuration when the module needs third-party dependencies.

---

## Configuration module

`BEAR_METAL_CONFIG_FILE` must point to an absolute or working-directory-relative `.js`, `.mjs`, `.ts`, or `.mts` ESM module. There is no default or discovery path. Bear Metal imports the module once at startup and validates its default export. Import and structural errors stop startup; task-hook, selected-provider, secret, and workspace errors fail the current attempt through the normal reclaim lifecycle.

The module is trusted deployment code. Bear Metal does not transpile it, install its dependencies, or sandbox it. Native TypeScript must use erasable syntax supported by Node.js 24.12+. A standalone file can use Node built-ins and global `fetch`; configurations that need packages should be deployed as an ordinary package or in a derived image so their imports resolve normally.

[**Canonical configuration, task, and customization types →**](src/customization/types.ts)

The default export supplies required Linear and GitHub settings, the key-based LLM provider registry, and `customizeTask`. Slack, database, `maxIterations`, `ciDeferralMaxMs`, `traceRetentionDays` and `pullRequestFilter` are optional.

`traceRetentionDays` is a positive integer and defaults to 14. Detailed prompts, assistant output, provider-visible thinking, and tool calls expire after that period; task and run metadata remain. The manager applies retention on startup and hourly. The Tasks dashboard includes coding tickets, research tasks, and coordinator executions.

Secret getters are lazy and may read environment variables, files, workload APIs, or secret managers. Bear Metal owns the vendor clients and consumes each value only where the corresponding integration is used. `agentIntegrations` and each vendor inside it are optional and independent of the top-level deterministic integrations. Omitting an agent vendor means its tools are not shown to the coding agent. Omitting top-level `slack` disables notifications, while omitting database uses `sqlite:./data/bear-metal.sqlite`. `maxIterations` defaults to 50. `ciDeferralMaxMs` controls how long the manager waits for PR validation before sending a delayed-validation notification and defaults to 60 minutes.

`pullRequestFilter` excludes failed checks and PR conversation comments from Bear Metal's view of a pull request. `ignoreCheck(check)` receives `{ name, source, conclusion }`, where `source` is a check run's app slug or a commit status's creator login; `ignoreComment(comment)` receives `{ author, body }`. Each returns a boolean or a Promise of one, and `true` excludes the item: it never triggers an iteration and the agent's prompt leaves it out. Without a filter, any failed check run or commit status triggers a CI iteration. `pullRequestFilter` replaces `shouldRetryCi`, and a config that still sets `shouldRetryCi` fails to load. The prompt lists excluded check names in `ignoredChecks` and tells the agent not to account for them. Review threads are not filtered. Each iteration's trace starts with a `pull_request_inputs` event listing the checks and comments the run acts on and the ones the filter excluded.

Example standalone JavaScript configuration:

```js
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);
const requiredEnv = (name) => {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name}`);
  return value;
};

export default {
  ciDeferralMaxMs: 60 * 60 * 1000,
  linear: {
    clientId: requiredEnv("LINEAR_CLIENT_ID"),
    oauthScopes: "read,write,app:assignable,app:mentionable",
    getClientSecret: () => requiredEnv("LINEAR_CLIENT_SECRET"),
  },
  github: {
    appId: 12345,
    installationId: 67890,
    getPrivateKey: () => requiredEnv("GITHUB_APP_PRIVATE_KEY"),
  },
  agentIntegrations: {
    github: {
      appId: Number(requiredEnv("AGENT_GITHUB_APP_ID")),
      installationId: Number(requiredEnv("AGENT_GITHUB_INSTALLATION_ID")),
      getPrivateKey: () => requiredEnv("AGENT_GITHUB_APP_PRIVATE_KEY"),
    },
    linear: {
      clientId: requiredEnv("AGENT_LINEAR_CLIENT_ID"),
      oauthScopes: "read",
      getClientSecret: () => requiredEnv("AGENT_LINEAR_CLIENT_SECRET"),
    },
    slack: {
      getBotToken: () => requiredEnv("AGENT_SLACK_BOT_TOKEN"),
    },
    // HTTPS is the safe default. Opt in only when anonymous public HTTP is required.
    web: { allowHttp: false },
  },
  llmProviders: {
    anthropic: { getApiKey: () => requiredEnv("ANTHROPIC_API_KEY") },
  },
  async customizeTask(task) {
    return {
      llm: { provider: "anthropic", model: "claude-opus-4-6" },
      async buildWorkspace({ workspacePath, signal }) {
        await exec("git", ["clone", "https://github.com/example/repository", workspacePath], { signal });
      },
      additionalSystemPrompt: !("type" in task) && task.priority === "urgent"
        ? "Prioritize the smallest safe change."
        : undefined,
      limits: { maxDurationMs: 7_200_000, maxTokens: 20_000_000 },
    };
  },
};
```

The same module may be `.mts`; use the canonical source above as the typing reference and, in a user-managed package, apply `satisfies BearMetalConfig`. A package-based configuration may also import a secret-manager SDK. Bear Metal never logs or persists configuration objects, hook results, or resolved secrets.

## Task customization

`customizeTask` receives the tracker-neutral [`Task` contract](src/customization/types.ts). Branch on `"type" in task` before accessing Linear ticket fields. It contains no Linear/Octokit objects, raw provider payloads, credentials, or service clients.

The hook must return an LLM provider/model and an async `buildWorkspace({ workspacePath, signal })`. It may also return `additionalSystemPrompt`, independent duration/token limits, and optional `ticketLabels` / `pullRequestLabels` (label names the harness adds to the linked Linear ticket and to PRs it creates or updates; failures are logged only). Coding tasks may include `trigger: "slack" | "linear"` when known. See the canonical source for the exact nested DTO and return shapes. `maxTokens` counts fresh tokens (uncached input, cache writes and output); cache reads don't count.

`llmProviders` is required and may be empty. It contains only key-based providers: Anthropic, OpenAI, and Google entries require lazy `getApiKey` functions. Only the key-based provider selected by `customizeTask` is resolved, unless `customizeTask` returns its own `llm.getApiKey` for the task; selecting one without an entry fails that task with the exact configuration entry to add. Bedrock is not registered here because it uses the ambient AWS SDK credential chain.

For coding and research runs, Bear Metal creates `workspacePath`, calls `buildWorkspace` with a ten-minute abort signal, requires a non-empty result, and removes its owned task workspace after success or failure. Coding workspaces use `BEAR_METAL_WORKSPACE_DIR/<ticket ID>/<attempt UUID>/agent`; research workspaces use `BEAR_METAL_WORKSPACE_DIR/research/<task ID>/agent`. A coding worker that loses its task lease aborts its workspace builder and Pi session, discards its result, and cannot complete a task owned by its replacement. Each coding attempt owns a separate checkout, so late cleanup cannot delete another attempt's files. Builder code must honor the abort signal and stop its subprocesses. Coordinator runs share a checkout under `BEAR_METAL_WORKSPACE_DIR/coordinator`, built through their configured `buildWorkspace` hook and refreshed every 24 hours. An active run keeps its generation until it ends. Coordinator Pi receives the checkout's root `AGENTS.md` and read-only file tools; the checkout must contain a non-empty `AGENTS.md`. Builder code is responsible for cloning and authentication. The core Bear Metal system prompt is immutable; a truthy `additionalSystemPrompt` is appended. Limit fields independently default to 7,200,000 ms and 20,000,000 tokens.

Slack research agents receive `bash` alongside `read`, `grep`, `find`, and `ls`, using the same workspace command guard as coding agents. Coordinators retain read-only file tools. Research shell commands inherit the worker environment, including deployment-provided AWS credentials; actual AWS access depends on the task role and network permissions.

`customizeTask` may return `tools`, a list of agent tool names (`AGENT_TOOL_CHOICES` in the canonical source) that narrows what the agent receives; omitted, each task type keeps the defaults above. The list never widens a task type's set: Slack research never gains `edit`, `write` or `commit_changes`. The tools that end or hand back a task (`respond_to_ticket_reporter`, `give_up` and the PR comment tools) are always kept; `push_for_review` is kept only when listed. Coding tasks get `commit_changes` only when it is listed: it switches to the named task branch (creating it), stages every change and commits, so a task without `bash` can still commit. An unknown name, or `edit`, `write` or `commit_changes` without `push_for_review` (the workspace is deleted at the end of the task), fails the task, as does `edit` or `write` without `bash` or `commit_changes` (no way to commit). The prompt tells the agent which tools it has.

Agent shell commands use a dedicated cache-only `HOME` under `~/.bear-metal/cache-home`; it survives task workspace cleanup and is separate from the service user's normal home and temporary Git credentials. The workspace command guard is not an operating-system sandbox, so deployments must still isolate the worker process from host secrets.

## Task API

With `taskApi.getSigningSecret` configured, Bear Metal runs tasks through `/task-api`. Every request, GETs included, is signed in the `X-Bear-Metal-Request-Timestamp` and `X-Bear-Metal-Signature` headers. The signature is `v0=` followed by the hex HMAC-SHA256 of `v0:<timestamp>:<METHOD> <path>:<raw body>`, where `<path>` is the full request path with its query string (for example `GET /task-api/tasks/<id>`) and the body is empty for GET. A signature is valid for one route only and for five minutes around its timestamp. Bear Metal does not rate-limit `/task-api`; the deployment must expose it only to its callers' network (for example, a listener reachable only from the callers' security group), and each caller bounds its own load.

- `POST /task-api/tasks` creates a task from an [`ApiTaskRequest`](src/task-api/request.ts) and returns `202` with its id and status. Bear Metal checks only the shape of the request's `profile`; `customizeTask` decides what it means. A repeated `idempotencyKey` with the same body returns the same task; with another body it is `409`. Keys are unique across the deployment, not per caller, so each caller should prefix its keys with its own name.
- `GET /task-api/tasks/:id` returns the task's status and result ([`ApiTaskRecord`](src/task-api/request.ts)).
- `POST /task-api/tasks/:id/cancel` stops the task. A task that already ended keeps its outcome.

**Coding tasks** send a `ticketId` (a Linear identifier or id). Bear Metal assigns the ticket to the Linear user whose email is `owner`, delegates it to itself and returns the task as `running`; the Linear scheduler then runs it like any delegated ticket, in the workspace `customizeTask` builds, through `commit_changes`, `push_for_review` and its CI and review iterations. Every run of that ticket uses the request's `profile` until its slot is released. Only the first run gets `instruction` and `inputs` in its prompt and stops at `deadline` or `maxTokens`. The task ends with that first run: `succeeded` when it leaves a pull request for review, `budget` or `timeout` at its limits, and `failed` when it hands the ticket back or opens no pull request. A ticket already delegated to Bear Metal, or still tracked by it, is `409`; `repository` and `outputSchema` are refused. Cancel hands the ticket back to its assignee and stops its run; so does a first run that fails, including one abandoned after repeated crashes. Either way, later runs of the ticket no longer use the task's profile. Coding tasks need the scheduler, so `RUN_MODE=slack_only` refuses them.

**Tasks without a ticket** send a `repository`. They run once in their own `API_TASK_CONCURRENCY` slots, with the profile's tools except `edit`, `write`, `commit_changes` and `push_for_review`, and without Git credentials once the repository is cloned. They end by calling `submit_result` with a message and, when the request has an `outputSchema`, a structured result that must match it. They stop themselves at `deadline` (`timeout`) or at `maxTokens` fresh tokens (`budget`). One running when Bear Metal restarts fails; resubmit it with a new key.

Large structured results can be submitted with `submit_result({ message, resultFile: ".audit/result.json" })`. The JSON file must contain an object, stay inside the task's workspace after resolving symlinks, and be no larger than 20 MiB. It uses the same output-schema validation as inline `result`; supplying both is rejected. The file is read before workspace cleanup and returned intact through the task result, so the model need not reproduce every collected record.

## Environment variables

Bear Metal itself reads only these deployment and process settings:

| Variable | Required | Default | Purpose |
|---|---:|---|---|
| `BEAR_METAL_CONFIG_FILE` | yes | — | Trusted configuration module path |
| `WORKER_CONCURRENCY` | no | `5` | Maximum parallel tasks |
| `API_TASK_CONCURRENCY` | no | `2` | Worker slots reserved for task API tasks |
| `POLL_INTERVAL_MS` | no | `60000` | Linear polling cadence |
| `TASK_HEARTBEAT_INTERVAL_MS` | no | `30000` | Worker heartbeat cadence |
| `TASK_STALE_AFTER_MS` | no | `300000` | Reclaim threshold for a task without a heartbeat |
| `TASK_MAX_RECLAIMS` | no | `3` | Maximum recoveries before abandoning a task row |
| `BEAR_METAL_WORKSPACE_DIR` | no | `~/.bear-metal/workspace` | Parent directory for task workspaces |
| `BACKEND_PORT` | no | `3100` | API and dashboard server port |
| `API_ONLY` | no | `false` | Serve the dashboard API/UI without schedulers, workers, or Slack Events API |
| `BEAR_METAL_RUN_MODE` | no | `normal` | `slack_only` keeps Slack coordination and research active without starting the Linear scheduler or coding worker; coordinator tools can still change Linear tickets |
| `LOG_LEVEL` | no | `info` | Pino log level |
| `LOG_PRETTY` | no | `false` | Human-readable local logs |
| `TEST_TICKET_ID` | no | — | Restrict local polling to one ticket |

`AWS_REGION`, `AWS_BEARER_TOKEN_BEDROCK`, and standard AWS credential-chain variables are inputs to the AWS SDK/embedded agent. `AWS_BEDROCK_FORCE_CACHE` controls embedded Bedrock prompt caching. Bear Metal does not reinterpret them. `APP_VERSION` is a UI build input; `BACKEND_URL` is the Vite development proxy target.

When the [Bluebear](https://www.bluebear.io) handler runs beside Bear Metal, it reads its own settings: `BLUEBEAR_DEVELOPER_API_KEY` holds the agent identity secret created in BlueBear, and the optional `BLUEBEAR_OWNER_EMAIL` names the owner for sessions that carry none. Bear Metal reports each session's human owner to BlueBear itself: the Linear ticket assignee for coding tasks and the message sender for Slack tasks (this needs `users:read.email`). Coding tasks require an assignee: Bear Metal comments on a delegated ticket without one and hands it back instead of starting it, and a run whose assignee's email cannot be read fails. A Slack session whose sender is a bot or unknown runs without an owner, and one whose human sender's email cannot be read (for example, without `users:read.email`) fails.

Integration credentials, database URL, max iterations, provider/model selection, prompt additions, limits, and workspace behavior have no Bear Metal environment-variable fallback. Your configuration module may independently choose to read environment variables.

See [`.env.example`](.env.example) for the process-level variables.

---

## Custom runtime image

Bear Metal ships a minimal base image (`ghcr.io/bluebear-io/bear-metal:latest`) that contains only the manager, the UI bundle, `git`, and CA certificates. If your `customizeTask.buildWorkspace` needs project toolchains — Go, Python, Rust, `uv`, `pnpm`, cloud CLIs, private registry certificates, etc. — bake them into a derived image at build time.

Runtime package installation inside the running container is not supported:

- The removed worker environment builder is not coming back. `customizeTask.buildWorkspace` runs per task under a ten-minute abort signal, is scoped to `workspacePath`, and is meant to prepare the workspace, not to install system packages on the host.
- Bear Metal deployments are expected to run with a read-only container filesystem (`docker run --read-only`, Kubernetes `readOnlyRootFilesystem: true`). `apt-get install`, `pip install --user`, `npm install -g`, and similar commands write to `/var`, `/etc`, `/usr`, or `$HOME` and will fail. Only Bear Metal's own writable paths (`BEAR_METAL_WORKSPACE_DIR`, the SQLite/Postgres data directory, and `~/.bear-metal/cache-home`) need to be writable, and they should be mounted as `tmpfs` or dedicated volumes.
- Installing at task time also multiplies latency, network egress, and supply-chain risk by every worker run.

Build once, run many times.

### Example Dockerfile

```dockerfile
# Pin to a released tag in production; :latest is used here for readability.
FROM ghcr.io/bluebear-io/bear-metal:latest

# Extra toolchains needed by your customizeTask.buildWorkspace and by the
# coding agent while it works inside the task workspace.
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        golang-go \
        python3 \
        python3-venv \
        python3-pip \
        pipx \
        ripgrep \
    && rm -rf /var/lib/apt/lists/*

# Install uv into a system-wide location so it works under a read-only
# rootfs at runtime. Use PIPX_HOME / PIPX_BIN_DIR rather than
# `pipx install --global`, which the pipx shipped by Debian bookworm
# (the base image OS) does not yet support.
RUN PIPX_HOME=/opt/pipx PIPX_BIN_DIR=/usr/local/bin pipx install uv

# Copy your trusted configuration module into the image so its path is stable
# and it ships with the same immutable artifact as the toolchains it depends on.
COPY bear-metal.config.mts /config/bear-metal.config.mts
ENV BEAR_METAL_CONFIG_FILE=/config/bear-metal.config.mts

# WORKDIR, ENTRYPOINT, and CMD are inherited from the base image; do not
# override them unless you know you need to.
```

### Build and run

```bash
docker build -t my-org/bear-metal:1.0.0 .

docker run --rm \
  --read-only \
  --tmpfs /tmp \
  --tmpfs /root/.bear-metal/cache-home \
  -v bear-metal-data:/app/data \
  -v bear-metal-workspace:/workspace \
  -e BEAR_METAL_WORKSPACE_DIR=/workspace \
  -e LINEAR_CLIENT_ID=... \
  -e LINEAR_CLIENT_SECRET=... \
  -e GITHUB_APP_PRIVATE_KEY="$(cat github-app.pem)" \
  -e ANTHROPIC_API_KEY=... \
  -p 3100:3100 \
  my-org/bear-metal:1.0.0
```

The process reads `BEAR_METAL_CONFIG_FILE` on startup and imports the module once; the toolchains you added are visible to `customizeTask.buildWorkspace` and to every shell the coding agent runs inside the workspace. See [Configuration module](#configuration-module) for how to wire the toolchain into `buildWorkspace` and secrets into lazy getters.

If your configuration module itself needs third-party npm packages, either publish it as an ordinary package your derived image installs with `npm ci`, or `COPY` a `package.json` + `node_modules` alongside the module. Bear Metal does not install its dependencies.

---

## Quick guides

### GitHub App

Create GitHub Apps from **GitHub → Settings → Developer settings → GitHub Apps → New GitHub App**. See [Registering a GitHub App](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/registering-a-github-app).

The first app is required. The Bear Metal harness uses it for trusted repository operations needed to submit code changes, including pushing branches, opening pull requests, and responding to reviews. Its credentials are never exposed to the coding agent. Configure it with the top-level `github` fields and grant access only to repositories Bear Metal should modify.

1. Create the app, select **Only on this account**, and leave webhooks disabled because Bear Metal polls.
2. Under **Repository permissions**, grant **Metadata: Read**, **Contents: Read and write**, **Pull requests: Read and write**, and **Checks: Read**.
3. On the app settings page, copy **App ID** into `github.appId`.
4. Under **Private keys**, select **Generate a private key** and make `github.getPrivateKey` return the downloaded PEM through your secret source. If storing it as one line, preserve newlines:

   ```bash
   awk '{printf "%s\\n", $0}' your-key.pem
   ```

5. Open **Install App**, install it on the organization, and choose all or selected repositories.
6. Copy the numeric installation ID from the installation URL, such as `github.com/settings/installations/123456789`, into `github.installationId`.

The second app is optional. When configured as `agentIntegrations.github`, it gives the coding agent runtime GitHub tools while letting you fine-tune exactly which repositories and GitHub surfaces it can access. Omit it and the agent receives none of `github_read`, `github_dispatch` and `github_rerun`; it can still work with the source already cloned into its workspace.

1. Create and install a separate GitHub App using the same ID, key, and installation steps above.
2. Grant **Metadata: Read** plus read permissions for every surface the agent should inspect, such as **Contents**, **Pull requests**, **Issues**, **Checks**, **Commit statuses**, and **Actions**.
3. Grant **Actions: Read and write** only if the agent may dispatch or re-run workflows. GitHub groups both with broader Actions-write permission; Bear Metal exposes only configured workflow dispatches and re-runs.
4. Configure its App ID, installation ID, and private-key getter under `agentIntegrations.github`.
5. To expose `github_dispatch`, configure `dispatch.targets`: one entry per allowed workflow, with its `repository`, `workflow` (file name or id), the `refs` it may run on (`*` allows any ref), and optional `inputs`, a map from input name to a regular expression its whole value must match (for example `{ stage: "dev|pr-[0-9]+" }` keeps a test workflow off production). Without that policy, `github_dispatch` is not exposed.
6. To expose `github_rerun`, which re-runs a workflow run, its failed jobs, or one job, configure `rerun` with `repositories`, the trigger `events` of runs that may be re-run (for example `["pull_request"]`, so release and deploy runs stay out of reach), and `maxRunAttempts`, the highest attempt a re-run may create (`2` allows one re-run per run, so a repeating failure comes back to a human).

Repository selection and app permissions jointly bound the agent GitHub tools. Bear Metal mints and refreshes the Agent GitHub App's installation token because GitHub installation tokens expire after one hour. `github_read` can only issue GET requests, `github_dispatch` can only invoke configured workflow-dispatch targets on their refs and with matching inputs, and `github_rerun` can only re-run runs of configured repositories and events below the attempt limit.

### Linear

Create Linear apps under **Linear → Settings → API → OAuth applications**. See [Linear OAuth 2.0 authentication](https://linear.app/developers/oauth-2-0-authentication).

The first app is required. The Bear Metal harness uses it to find delegated work, read ticket context, update ticket state, post comments, and hand completed work back. Its credentials are never exposed to the coding agent. Configure it with the top-level `linear` fields.

1. Create a private OAuth application for the Bear Metal workspace.
2. Enable **Client credentials tokens**, **Assignable**, and preferably **Mentionable**.
3. Copy its client ID into `linear.clientId` and return its client secret from `linear.getClientSecret`.
4. Configure `linear.oauthScopes` as `read,write,app:assignable,app:mentionable`.
5. Generate the first client-credentials token by starting Bear Metal, then use the app details page to grant its app actor access to the teams it should manage.

The second app is optional. When configured as `agentIntegrations.linear`, it exposes `linear_read` and lets you independently control which Linear data the coding agent can inspect. Omit it and the agent receives no Linear runtime tool; deterministic ticket orchestration continues normally.

1. Create a separate private OAuth application and enable **Client credentials tokens**.
2. Copy its client ID and secret into `agentIntegrations.linear`.
3. Configure the stable scope `read`.
4. Start Bear Metal once to generate the app actor, then grant that actor access only to teams the coding agent may read.

Both profiles use independent token providers and caches. Bear Metal exchanges each profile's credentials for an app-actor token valid for roughly 30 days and re-mints it automatically, so operators do not rotate generated app tokens manually. Keep each profile's scope set stable because changing it revokes existing app tokens.

The agent must be a full Linear workspace member, not a guest.

> **Delegation model:** Bear Metal picks up tickets delegated to the bot user, not merely assigned. In Linear, open a ticket, choose **Delegate**, and select the bot account. The original assignee stays on the ticket; Bear Metal works on their behalf and hands it back when done.

The agent can call `respond_to_ticket_reporter` during initial work when it needs human input. In PR iterations the same hand-back is `give_up`, for when the agent failed and cannot continue. In iterations the agent can also correct its pull request's title and description with `update_pull_request`. Both hand-back tools post to Linear and remove Bear Metal delegation. The scheduler sends the needs-input notification when Slack is configured and stops scheduling the ticket until it is re-delegated, even if PR checks remain failed.

Coding agents can also call `attach_ticket_evidence` to upload a screenshot or video from the workspace (`.png`, `.jpg`, `.jpeg`, `.webm` or `.mp4`, up to 50 MiB) and attach it to the task's ticket. It uses the first app, so that app needs the `write` scope. Uploaded files stay private to the Linear workspace: the returned asset URL opens only for signed-in Linear members. A `tools` list returned by `customizeTask` must name `attach_ticket_evidence` to keep it.

### Anthropic

Create a key in the [Anthropic Console](https://console.anthropic.com), register `llmProviders.anthropic.getApiKey`, and select `{ provider: "anthropic", model: "..." }` from `customizeTask`.

For Claude Opus 5.5, select `{ provider: "anthropic", model: "claude-opus-5-5" }`.

### OpenAI

Register `llmProviders.openai.getApiKey` and select `{ provider: "openai", model: "..." }` from `customizeTask`.

### Google

Register `llmProviders.google.getApiKey` and select `{ provider: "google", model: "..." }` from `customizeTask`.

### Amazon Bedrock

Select `{ provider: "amazon-bedrock", model: "..." }` from `customizeTask`. Do not add Bedrock to `llmProviders`; authentication is ambient through the AWS credential chain, for example an ECS task role, IRSA, profile, IAM keys, or `AWS_BEARER_TOKEN_BEDROCK`.

For example, route tasks carrying a `research` label to Bedrock:

```js
async customizeTask(task) {
  const research = task.labels.some((label) => label.toLowerCase() === "research");
  return {
    llm: research
      ? { provider: "amazon-bedrock", model: "your-bedrock-model-or-inference-profile" }
      : { provider: "anthropic", model: "your-anthropic-model" },
    async buildWorkspace({ workspacePath, signal }) {
      // Clone or prepare the task workspace here.
    },
  };
}
```

To call a Bedrock model through a specific ARN, for example a tagged application inference profile that bills to its own cost allocation tags, keep `model` as the catalog model id and add `modelArn` (for example `{ provider: "amazon-bedrock", model: "us.anthropic.claude-sonnet-5-5", modelArn: "arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/abc123" }`). The ARN must resolve to the same model as `model`: Bear Metal calls the ARN but takes the model's capabilities, including prompt caching and thinking, from the `model` catalog entry, so a mismatch applies the wrong ones.

`AWS_REGION` selects the region. `AWS_BEDROCK_FORCE_CACHE=1` forces prompt-cache points for application inference-profile ARNs. The runtime identity needs the appropriate Bedrock invocation permissions for the selected model or inference profile; configure those permissions through your deployment IaC.

The selected provider and model appear in the `selected task LLM` log entry and completed-run usage. Run the routing regression tests locally with:

```bash
npm test -- --run src/worker/dispatch.test.ts
```

For a deployed smoke test, delegate one task for each branch of your `customizeTask` routing. Confirm the provider/model log and dashboard run record match. For Bedrock, you can also verify the invocation in CloudTrail for the task's time window and runtime-role session.

### Slack

The harness reports coordinator and research failures in the followed Slack thread without requiring an agent-written response. Failure notices are persisted and deduplicated independently from task acknowledgments; they do not complete an unfinished request. Explicitly rejected Slack deliveries can retry on later polls. Uncertain delivery stays visible in logs and the delivery ledger and is not resent automatically. An uncertain failure notice does not block delivery of other research answers. Raw exception details stay in the logs. A failed research task can be superseded by a new request; retry recovery reconciles acknowledgment bookkeeping only when the delivery ledger proves Slack accepted the message.

Thread coordination is process-local and requires exactly one manager process. Runs for the same workspace, channel, and root thread timestamp are serialized; distinct threads may run concurrently. Durable inbox and task state recover recorded events after a restart, but do not recover Slack events that never reached the manager. SQLite uses a finite busy timeout so lock contention fails visibly. Scaling to multiple managers requires a distributed per-thread lock or a different queue owner.

Each coordinator invocation has its own durable run record because a thread decision may create no task. Coordinator traces store bounded, redacted prompts, assistant output, provider-visible thinking, and completed tool calls; provider-hidden reasoning and opaque thinking signatures are never recorded. Container-local transcripts are temporary and are not a substitute for durable restart diagnostics. Read-only coordinator file tools are an application boundary, not an OS sandbox; use a separate user or read-only mount when the checkout needs stronger isolation.

Slack integration is entirely optional. Choose the features you need; the two apps below are optional and independent. A permission or event subscription is required only for the feature that uses it. Create apps at [Slack App Management](https://api.slack.com/apps) using **Create New App → From scratch**.

| Mode | Configuration | Slack setup |
| --- | --- | --- |
| No Slack | Omit `slack` and `agentIntegrations.slack` | No apps, tokens, scopes or event subscriptions |
| Ticket and coding-status notifications only | Set `slack.getBotToken` and `slack.notificationChannel`; omit `slack.getSigningSecret` | Main app with `chat:write`; email lookup scopes for requester DMs, and `chat:write.public` only for public channels the bot has not joined. No Events API or incoming-message setup |
| Interactive Slack bot | Add `slack.getSigningSecret` to the main app configuration | Notification setup plus the scopes and events for mentions, followed threads, DMs and research below |
| Slack reads during coding | Set `agentIntegrations.slack.getBotToken` for a separate read-only app | Only the read scopes needed by the coding agent; no Events API, write scopes or signing secret |

The main app is used by the trusted harness for notifications and interactive requests. The coordinator and Slack research workers also use its token for Slack read tools. The separate coding-agent app does not provide those permissions to the main app. Incoming events must belong to the workspace reported by the main app's bot token. The Slack Events endpoint runs in the manager process when `API_ONLY` is false.

#### Bot token scopes

The table lists the complete scope set for the main app with all supported Slack read/write features. Add them under **OAuth & Permissions → Bot Token Scopes**. For a smaller setup, select scopes according to the enabled features and conversation types. All entries are bot-token scopes, including `users:read` and `users:read.email`.

| Scope | When needed |
| --- | --- |
| `app_mentions:read` | Receive mentions that start following a channel thread |
| `chat:write` | Send ticket/coding notifications or interactive replies, including DMs |
| `chat:write.public` | Send notifications to public channels the bot has not joined; omit when it joins every destination |
| `channels:history` | Read public-channel messages and threads; receive `message.channels` |
| `channels:read` | Discover public channels and read their basic information through Slack read tools |
| `groups:history` | Read private-channel messages and threads; receive `message.groups` |
| `groups:read` | Discover private channels and read their basic information through Slack read tools |
| `im:history` | Read one-to-one DMs and their threads; receive `message.im` |
| `im:read` | Discover one-to-one DM conversations and read their basic information |
| `mpim:history` | Read group-DM messages and threads; receive `message.mpim` |
| `mpim:read` | Discover group-DM conversations and read their basic information |
| `files:read` | Search and download Slack files for coordinator/research context |
| `files:write` | Upload full research results as Markdown attachments when a summary is provided for an answer longer than 500 characters; [Slack upload APIs require this scope](https://docs.slack.dev/reference/methods/files.getUploadURLExternal/) |
| `reactions:read` | Receive `reaction_added` for the optional reaction trigger |
| `reactions:write` | Add the 👍 acknowledgment after unsubscribe; [required by `reactions.add`](https://docs.slack.dev/reference/methods/reactions.add/) |
| `users:read` | Read user profiles/lists and resolve a Slack requester's identity for ticket creation |
| `users:read.email` | Read requester email for Slack-to-Linear ticket assignment, look up a ticket requester's Slack user for DM notifications, and resolve the Slack message sender's email so BlueBear reports them as the session owner |

Read scopes do not bypass conversation membership or workspace policy. Invite the bot to the public/private conversations it should read; `chat:write.public` grants posting access only. Interactive features that use uploads, reactions or requester identity require their respective scopes even when simple replies work without them.

#### Main app installation

1. Add the selected bot token scopes, select **Install to Workspace**, and approve installation. Make `slack.getBotToken` return the **Bot User OAuth Token** (`xoxb-…`) from your secret source.
2. Right-click the notification channel, choose **View channel details**, and copy its channel ID (for example `C0123456789`) into `slack.notificationChannel`. Invite the bot unless this is a public notification destination covered by `chat:write.public`.
3. For notifications only, stop here. For interactive requests, make `slack.getSigningSecret` return the app's Signing Secret, enable **Event Subscriptions**, and set the Request URL to `https://<manager-host>/slack/events`. The manager must be reachable by Slack and running with `API_ONLY=false`. Subscribe to the bot events below for the conversations you want it to receive, and enable **Delayed Events** under Event Subscriptions.
   To limit who can direct Bear Metal, set `slack.authorizeUser(user, workspaceId)` to return `true` or `false`. `user` carries `id`, `teamId` (the user's home workspace, different from `workspaceId` for users in shared channels), `isBot`, `deleted` and `guest`. Bear Metal silently ignores mentions, DMs, thread replies and edits from rejected users; this needs the `users:read` scope.
4. For one-to-one DM requests, under **App Home → Show Tabs**, enable **Messages Tab** and check **Allow users to send Slash commands and messages from the messages tab**. Without this setting, Slack disables the DM composer even if scopes/events are correct. In an [app manifest](https://docs.slack.dev/reference/app-manifest/), set `features.app_home.messages_tab_enabled: true` and `features.app_home.messages_tab_read_only_enabled: false`. See the [Messages tab guide](https://docs.slack.dev/surfaces/app-home/#using-the-messages-tab).
5. After any scope change, select **Reinstall to Workspace** and approve the new permissions. Ensure your secret source returns the installed token, and restart Bear Metal if the configured token changed. Adding a scope in the app settings alone does not grant it to the installed token. A `missing_scope` rejection means the token lacks the permission; a permanently failed unsubscribe reaction is not replayed automatically, so test with a new unsubscribe request after correcting access.

#### Interactive bot events

Notifications and the coding-agent read-only app require none of these subscriptions. For the full interactive setup, subscribe to all five under **Event Subscriptions → Subscribe to bot events**; for a narrower setup, select the conversation types you use. Slack may add a required scope when you subscribe; approve it by reinstalling.

| Bot event | Required scope | When needed |
| --- | --- | --- |
| `app_mention` | `app_mentions:read` | Start following threads when the bot is mentioned |
| `message.channels` | `channels:history` | Receive subsequent public-channel messages, edits and deletions in followed threads |
| `message.groups` | `groups:history` | Receive subsequent private-channel messages, edits and deletions in followed threads |
| `message.im` | `im:history` | Receive one-to-one DM requests, threaded replies, edits and deletions |
| `reaction_added` | `reactions:read` | Optional: turn a message into a delegated ticket when someone adds `slack.reactionTrigger.emoji` |
| `message.mpim` | `mpim:history` | Receive group-DM message events; [Slack's event reference](https://docs.slack.dev/reference/events/message.mpim/) describes this separate conversation type |

Group DMs are not treated as one-to-one DMs: `message.mpim` alone does not activate an unfollowed conversation. Only `app_mention` events and one-to-one `message.im` events activate following; ordinary messages are processed only in already-followed threads.

Every human DM, including a threaded reply, behaves like an explicit channel mention and receives a response or action. A top-level DM starts its own thread; a threaded DM follows its existing thread. In channels, an `@Bear Metal` mention starts following the thread. Ordinary messages in followed channel threads can be silently ignored when they need no Bear Metal action, including conversation addressed to others. Explicit mentions and DMs cannot be ignored. The coordinator can answer simple questions and casual messages directly, without a task or added reply wrapper, and asks for clarification when needed.

With `slack.reactionTrigger: { emoji, linearTeamId, linearProjectId? }`, reacting to a message with that emoji (name without colons) quietly creates a Linear ticket in the `linearTeamId` team with the message, its thread and a link back. Bear Metal assigns the ticket to the person who reacted, delegates it to itself and posts nothing to Slack. Reacting again to the same message reuses its ticket. Failures are only logged; remove and re-add the reaction to retry. The bot must be a member of the channel. `slack.authorizeUser` applies to the reacting user, not to the flagged message's author: an authorized member can flag anyone's message, including one from a guest or a shared-channel user. The ticket quotes the thread as-is, and the coding agent treats it as the request, so flagging a message carries the same trust as mentioning Bear Metal with that content. The reacting user's Slack email must match exactly one Linear user.

Before supplying team, project, or cycle IDs, the coordinator must call `list_ticket_destinations` and use only IDs returned there. The lookup includes teams, projects and paginated cycles with their owning teams and dates. IDs must never be inferred from memory or unrelated entities. Unrecovered task-tool failures are reported through `direct_answer`; successful creation, work, or delegation must be confirmed by tool results.

Slack ticket requests require an explicit work decision. Ask Bear Metal to implement or fix something to create a Linear ticket and delegate it to Bear Metal. Ask for a ticket for yourself, for later, or without starting work to create the ticket assigned to you without delegation. An unqualified “open a ticket” prompts clarification about whether Bear Metal should start working or only create the ticket. Replies distinguish creation-only from delegation. The decision is stored with the task and retained across retries and replacements unless explicitly changed. Coding replacements are created and attached before the original task or ticket is canceled. Failed creation leaves the original unchanged; retries resume the replacement operation and reuse an already-attached replacement ticket. Replacement tasks retain the original task ID, so retrying with either ID cancels only the original. Every ticket created from Slack ends with a link to its thread and tells the coding agent to read the thread, including posted research results, before asking questions; the agent can only read it when the read-only agent Slack app is configured and a member of that conversation.

Coordinator retries restore decisions from saved tasks and replies for the exact source message or edit revision. Task acknowledgments are persisted when the action succeeds. Replacing a task announces both the replacement and cancellation of the previous task through the persisted reply delivery path. The agent still evaluates the batch for unfinished requests; reading a task from another message does not handle a new request. Failed coding actions and unconfirmed delegation are not restored as successes. Completed research can continue through result review and delivery after its source message is processed.

Every coordinator reply group, including clarifications and task acknowledgments, has persisted content and delivery state. A later reply failure or manager restart does not repost successfully delivered groups. Confirmed Slack rejection permits a retry. Network failures, server errors, unreadable responses, and missing reply timestamps leave delivery unresolved and block automatic reposting. Unresolved deliveries require reconciliation before retrying. Slack also documents that [`internal_error` and `fatal_error` may follow partial success](https://docs.slack.dev/reference/methods/chat.postMessage/#errors), so those responses are treated as uncertain.

Ask Bear Metal to stop bothering or following a thread to unsubscribe. The harness adds a 👍 reaction to the source message only after successful unsubscription, with no text acknowledgment. Reaction delivery is persisted with unsubscription. Transient failures remain pending for retry even while the thread is unfollowed, including after a restart. Permanent rejections are stored as failed with their error and logged visibly. Reaction failures never block resumed conversations. Stops sent as message edits react to the original Slack message. This requires [`reactions:write`](https://docs.slack.dev/reference/methods/reactions.add/). Following is stored durably; no further task messages or late research results from that subscription are posted. Work already started continues. A later channel mention or DM resumes following from the first such message after the stop request, skipping intervening ordinary messages and old task results. Automatic unsubscribe after ignored messages is deferred.

When Slack rejects a reply with `is_archived`, coordination stops durably for all followed threads in that workspace's channel. The rejection is logged; tasks and research are retained, no reply is marked delivered, and no unsubscribe reaction is generated. If saving the suspension fails, the database error is logged and a later poll retries the pending reply. After unarchiving, a new mention resumes its thread from the new message. Other reply failures retain their existing retry or uncertain-delivery handling.

Workers retain every PR associated with a ticket across iterations, including PRs in repositories that were not pushed again. Slack notifications list every PR in each opened, updated, or validation-delayed group.

The Tasks dashboard links research and coordinator labels to their task pages. Those pages show the processed message or research request and the output immediately below the execution summary, before the event log.

PR opened, PR updated, validation-delayed, needs-input, and max-iteration notifications are one attempt each. `SlackIntegration` throws when Slack returns a non-success response or the request fails, and it does not log the bot token or message body. The scheduler records `user_notified` and marks a pull request notified only after that send succeeds. A failure on one pull-request notification kind does not skip the other kinds.

The second app is used only by the coding agent for Slack reads. Omit `agentIntegrations.slack` and the agent receives no Slack tool.

1. Create a separate Slack app.
2. Under **OAuth & Permissions → Bot Token Scopes**, choose the read scopes from the table above for the conversation types and tools the coding agent needs: `channels:read`, `channels:history`, `groups:read`, `groups:history`, `im:read`, `im:history`, `mpim:read`, `mpim:history`, `users:read`, `users:read.email`, and `files:read`. Do not add `app_mentions:read`, `chat:write`, `chat:write.public`, `files:write` or `reactions:write` to this read-only app.
3. Select **Install to Workspace** or **Reinstall to Workspace**, approve it, and return the resulting `xoxb-…` token from `agentIntegrations.slack.getBotToken`.
4. Invite the bot to every public or private conversation it should read. Scopes do not bypass conversation membership or workspace policy.

Slack's global message search is not available to ordinary bot tokens. It requires a separate user-token and privacy decision; channel discovery and history work with the bot configuration above.

Configure `agentIntegrations.web` to expose `web_get`; omit it to hide the tool. It is anonymous and sends no provider credentials, cookies, client certificates, or ambient proxy authentication. Provider and web responses are untrusted input to the coding agent.

---

## Contributing & local dev

```bash
git clone https://github.com/bluebear-io/bear-metal
cd bear-metal
npm ci
cp .env.example .env
```

Create a local configuration module and set `BEAR_METAL_CONFIG_FILE` in `.env`. Run the full stack (manager and UI dev server):

```bash
npm run dev:all   # manager on :3100, UI on :5273
```

Run only the manager with `npm run dev`. Build and test with:

```bash
npm run build
npm test
```

Validate the manager and UI independently with:

```bash
npm run typecheck

cd src/ui
npm ci
npm run typecheck
npm run build
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for commit conventions and pull request guidelines.
