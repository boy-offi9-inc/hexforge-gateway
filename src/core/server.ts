import Fastify from "fastify";
import websocketPlugin from "@fastify/websocket";
import { healthRoutes } from "../api/v1/health.routes.js";
import { rootRoutes } from "../api/v1/root.routes.js";
import { workspaceRoutes } from "../api/v1/workspace.routes.js";
import { jobRoutes } from "../api/v1/job.routes.js";
import { workflowRoutes } from "../api/v1/workflow.routes.js";
import { knowledgeRoutes } from "../api/v1/knowledge.routes.js";
import { pluginIntrospectionRoutes } from "../api/v1/plugin.routes.js";
import { capabilityRoutes } from "../api/v1/capability.routes.js";
import { artifactRoutes } from "../api/v1/artifact.routes.js";
import { findingRoutes } from "../api/v1/finding.routes.js";
import { reportRoutes } from "../api/v1/report.routes.js";
import { graphRoutes } from "../api/v1/graph.routes.js";
import { trafficRoutes } from "../api/v1/traffic.routes.js";
import { captureSessionRoutes } from "../api/v1/capture-session.routes.js";
import { register as registerKnowledgeIndexer } from "../modules/knowledge/knowledge-indexer.js";
import { register as registerArtifactRecorder } from "../artifacts/recorder.js";
import { register as registerGraphIndexer } from "../graph/java-indexer.js";
import { register as registerSmaliIndexer } from "../graph/smali-indexer.js";
import { register as registerSecretIndexer } from "../graph/secret-indexer.js";
import { register as registerManifestIndexer } from "../graph/manifest-indexer.js";
import { register as registerNativeIndexer } from "../graph/native-indexer.js";
import { register as registerUrlStringIndexer } from "../graph/url-string-indexer.js";
import { register as registerTrafficIndexer } from "../graph/traffic-indexer.js";
import { register as registerRuntimeIndexer } from "../graph/runtime-indexer.js";
import { loadPlugins } from "../plugins/loader.js";
import { registerWebsocketGateway } from "./websocket.js";
import { registerAuth } from "./auth.js";
import rateLimit from "@fastify/rate-limit";
import { config } from "./config.js";
import { createConsoleUi, createPrettyLogStream, detectConsoleCaps } from "./console-ui.js";

export async function buildServer() {
  // On an interactive terminal, give pino a destination that renders its
  // JSON lines as readable one-liners (see core/console-ui.ts) - every
  // existing log call, plugins' included, goes through it unchanged. Under
  // systemd/Docker/a pipe, or LOG_FORMAT=json, `stream` is left out and
  // Fastify logs structured JSON to stdout exactly as before.
  const consoleCaps = detectConsoleCaps();
  const loggerOptions = {
    level: config.NODE_ENV === "development" ? "info" : "warn",
    ...(consoleCaps.pretty
      ? { stream: createPrettyLogStream(createConsoleUi(consoleCaps)).stream }
      : {}),
  };
  const app = Fastify({ logger: loggerOptions });

  // Global request rate limit: the API dispatches real work (decompiles,
  // device I/O), so an unbounded client can exhaust the machine. 300/min
  // per IP is far above any interactive or scripted use of the hf CLI, and
  // health/liveness checks are exempted so supervisors and containers are
  // never throttled.
  await app.register(rateLimit, {
    global: true,
    max: 300,
    timeWindow: "1 minute",
  });

  await app.register(websocketPlugin);
  await registerAuth(app);

  await app.register(healthRoutes);
  await app.register(rootRoutes);
  await app.register(workspaceRoutes);
  await app.register(jobRoutes);
  await app.register(workflowRoutes);
  await app.register(knowledgeRoutes);
  await app.register(pluginIntrospectionRoutes);
  await app.register(capabilityRoutes);
  await app.register(artifactRoutes);
  await app.register(findingRoutes);
  await app.register(reportRoutes);
  await app.register(graphRoutes);

  // Records traffic-capture artifacts from uploaded JSONL/HAR content -
  // the producer half of the traffic pipeline (the indexer is the consumer).
  await app.register(trafficRoutes);
  await app.register(captureSessionRoutes);
  await registerWebsocketGateway(app);

  // Background listener, not a route - turns finished workflow runs into
  // Knowledge Engine entries via the Event Bus (see knowledge-indexer.ts).
  registerKnowledgeIndexer();

  // Records the directories/files finished tasks produced, using the agents'
  // capability descriptors (see artifacts/recorder.ts).
  registerArtifactRecorder();

  // Turns decompiled java-sources artifacts into package/class entities and
  // contains edges in the knowledge graph (see graph/java-indexer.ts).
  registerGraphIndexer();

  // The same for decoded apktool projects: smali classes and packages, merged with
  // the Java entities where jadx saw the same class (see graph/smali-indexer.ts).
  registerSmaliIndexer();

  // Turns the ghidra agent's native-analysis reports into native-function
  // entities and links JNI symbols to their Java methods with maps-to edges
  // (see graph/native-indexer.ts).
  registerNativeIndexer();

  // Extracts URL and string entities from decompiles and apktool projects
  // and maps them to the classes they appear in (see
  // graph/url-string-indexer.ts) - the last graph population slice.
  registerUrlStringIndexer();

  // Turns secret-scan artifacts into redacted secret-candidate entities in
  // the knowledge graph (see graph/secret-indexer.ts).
  registerSecretIndexer();

  // Turns traffic-capture artifacts (JSONL events or HAR) into
  // traffic-event entities, mapped to the url entities they hit
  // (see graph/traffic-indexer.ts).
  registerTrafficIndexer();

  // Turns runtime-events artifacts (JSONL hook observations from a Frida
  // style run) into runtime-event entities, mapped to the method entities
  // they hook and the url entities they reached
  // (see graph/runtime-indexer.ts).
  registerRuntimeIndexer();

  // Turns an apktool project's decoded manifest and resources into
  // component, permission and intent-filter entities in the knowledge
  // graph (see graph/manifest-indexer.ts).
  registerManifestIndexer();

  // Loaded last so plugin-registered routes/agents/listeners land on a
  // fully-formed Gateway (all core routes and indexers already active).
  await loadPlugins(app);

  return app;
}
