import { readFileSync } from "node:fs";
import { request } from "node:https";
import type { Goal } from "@cf/shared";

export type SessionState = "active" | "succeeded" | "failed" | "missing";

/** Starts and watches the pod that runs one session. */
/** Starts and watches the pod that runs one session. A goal can have several sessions (follow-ups); `goal.sessions` numbers them. */
/** What one repository's sessions need beyond the defaults. */
export interface SessionNeeds {
  memory?: string;
  cpu?: string;
  /** Start a Docker engine in the pod (for containers the product starts, such as Aspire's). */
  docker?: boolean;
  /** How long the session may last, when that is not the usual timeout (an interactive session waits for a person). */
  minutes?: number;
}

export interface Launcher {
  launch(goal: Goal, sessionToken: string, needs?: SessionNeeds): Promise<void>;
  state(goal: Goal): Promise<SessionState>;
  /** Ends the session now: the pod is killed and its work is not pushed. */
  stop(goal: Goal): Promise<void>;
}

export interface SessionPodSettings {
  namespace: string;
  image: string;
  /** Empty runs the pod under the cluster's default runtime (only for a cluster without Sysbox). */
  runtimeClass: string;
  egressIp: string;
  brokerIp: string;
  brokerHost: string;
  timeoutMinutes: number;
  memory: string;
  cpu: string;
  /** `scripted` runs the e2e test's stand-in agent instead of Copilot. Unset in a real deployment. */
  agent?: string;
}

/** One Job per session; follow-ups on a goal get the next number. */
export function jobName(goal: Pick<Goal, "id" | "sessions">): string {
  return `cf-session-${goal.id}-${goal.sessions ?? 1}`;
}

/** The Job for one session. Kept apart from the HTTP calls so it can be tested. */
export function sessionJob(goal: Goal, sessionToken: string, settings: SessionPodSettings, needs: SessionNeeds = {}): Record<string, unknown> {
  const memory = needs.memory ?? settings.memory;
  const cpu = needs.cpu ?? settings.cpu;
  const labels = { "app.kubernetes.io/name": "cf-session", "copilot-factory/goal": goal.id };
  return {
    apiVersion: "batch/v1",
    kind: "Job",
    metadata: { name: jobName(goal), namespace: settings.namespace, labels },
    spec: {
      backoffLimit: 0,
      // The runner stops the session at the timeout; this is the backstop.
      activeDeadlineSeconds: (needs.minutes ?? settings.timeoutMinutes) * 60 + 300,
      ttlSecondsAfterFinished: 3600,
      template: {
        metadata: { labels },
        spec: {
          ...(settings.runtimeClass ? { runtimeClassName: settings.runtimeClass } : {}),
          hostUsers: false,
          restartPolicy: "Never",
          automountServiceAccountToken: false,
          enableServiceLinks: false,
          // The egress gateway is the pod's only name server, so every name
          // it looks up resolves to the gateway or not at all.
          dnsPolicy: "None",
          dnsConfig: { nameservers: [settings.egressIp] },
          hostAliases: [{ ip: settings.brokerIp, hostnames: [settings.brokerHost] }],
          volumes: [
            { name: "factory-trust", configMap: { name: "cf-session-trust", optional: true } },
            { name: "extra-ca", configMap: { name: "cf-extra-ca", optional: true } },
            { name: "nuget-signing-ca", configMap: { name: "cf-nuget-signing-ca", optional: true } },
          ],
          containers: [
            {
              name: "runner",
              image: settings.image,
              imagePullPolicy: "IfNotPresent",
              env: [
                { name: "BROKER_URL", value: `http://${settings.brokerHost}:8080` },
                { name: "SESSION_TOKEN", value: sessionToken },
                ...(settings.agent ? [{ name: "FACTORY_AGENT", value: settings.agent }] : []),
                // Only for the e2e test's stand-in agent: the node's address, so it can check that the node itself is out of reach.
                ...(settings.agent === "scripted" ? [{ name: "FACTORY_NODE_IP", valueFrom: { fieldRef: { fieldPath: "status.hostIP" } } }] : []),
                ...(needs.docker ? [{ name: "FACTORY_DOCKER", value: "1" }] : []),
                { name: "FACTORY_TRUST_FILE", value: "/etc/factory-trust/ca.crt" },
              ],
              // The factory's certificate authority (public part only), which the
              // broker's feed proxy uses for the Azure Artifacts host names.
              volumeMounts: [
                { name: "factory-trust", mountPath: "/etc/factory-trust", readOnly: true },
                // Extra authorities, such as a company's TLS-inspecting proxy (certificates/).
                { name: "extra-ca", mountPath: "/etc/factory-extra-ca", readOnly: true },
                // Authorities trusted for NuGet package signatures only (certificates/nuget-signing/).
                { name: "nuget-signing-ca", mountPath: "/etc/factory-nuget-signing-ca", readOnly: true },
              ],
              resources: {
                requests: { memory, cpu: "250m" },
                limits: { memory, cpu },
              },
              // To start a Docker engine the entrypoint begins as root, then runs
              // the runner as the unprivileged node user. Under Sysbox (and
              // hostUsers: false) root in the pod is an unprivileged user on the host.
              ...(needs.docker ? { securityContext: { runAsUser: 0, runAsGroup: 0 } } : {}),
            },
          ],
        },
      },
    },
  };
}

const SERVICE_ACCOUNT = "/var/run/secrets/kubernetes.io/serviceaccount";

/** Talks to the API server with the pod's own service account. */
export class KubernetesLauncher implements Launcher {
  private settings: SessionPodSettings;
  private ca: Buffer;

  constructor(settings: SessionPodSettings) {
    this.settings = settings;
    this.ca = readFileSync(`${SERVICE_ACCOUNT}/ca.crt`);
  }

  async launch(goal: Goal, sessionToken: string, needs?: SessionNeeds): Promise<void> {
    const job = sessionJob(goal, sessionToken, this.settings, needs);
    const response = await this.call("POST", `/apis/batch/v1/namespaces/${this.settings.namespace}/jobs`, job);
    if (response.status !== 201) throw new Error(`Kubernetes refused the session job (${response.status}): ${message(response.body)}`);
  }

  async state(goal: Goal): Promise<SessionState> {
    const response = await this.call("GET", `/apis/batch/v1/namespaces/${this.settings.namespace}/jobs/${jobName(goal)}`);
    if (response.status === 404) return "missing";
    if (response.status !== 200) throw new Error(`Kubernetes did not return the session job (${response.status}): ${message(response.body)}`);
    const status = (response.body as { status?: { succeeded?: number; failed?: number } }).status ?? {};
    if ((status.succeeded ?? 0) > 0) return "succeeded";
    if ((status.failed ?? 0) > 0) return "failed";
    return "active";
  }

  async stop(goal: Goal): Promise<void> {
    // Background propagation removes the Job's pod along with it.
    const response = await this.call("DELETE", `/apis/batch/v1/namespaces/${this.settings.namespace}/jobs/${jobName(goal)}?propagationPolicy=Background`);
    if (response.status !== 200 && response.status !== 202 && response.status !== 404) {
      throw new Error(`Kubernetes did not delete the session job (${response.status}): ${message(response.body)}`);
    }
  }

  private call(method: string, path: string, body?: unknown): Promise<{ status: number; body: unknown }> {
    // Read on every call: the kubelet rotates the token file.
    const token = readFileSync(`${SERVICE_ACCOUNT}/token`, "utf8");
    const payload = body === undefined ? undefined : JSON.stringify(body);
    return new Promise((resolve, reject) => {
      const req = request(
        {
          host: process.env.KUBERNETES_SERVICE_HOST ?? "kubernetes.default.svc",
          port: Number(process.env.KUBERNETES_SERVICE_PORT ?? 443),
          method,
          path,
          ca: this.ca,
          timeout: 15_000,
          headers: {
            authorization: `Bearer ${token}`,
            accept: "application/json",
            ...(payload ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } : {}),
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            let parsed: unknown = text;
            try {
              parsed = JSON.parse(text);
            } catch {
              // Leave non-JSON bodies as text.
            }
            resolve({ status: res.statusCode ?? 0, body: parsed });
          });
        },
      );
      req.on("timeout", () => req.destroy(new Error("Kubernetes API call timed out")));
      req.on("error", reject);
      req.end(payload);
    });
  }
}

function message(body: unknown): string {
  if (typeof body === "object" && body !== null && "message" in body) return String((body as { message: unknown }).message);
  return String(body).slice(0, 300);
}
