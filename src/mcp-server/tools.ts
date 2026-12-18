/**
 * The curated set of MCP tools this server exposes. Not a 1:1 mirror of
 * every agent/operation the Gateway supports - picked for what's most
 * useful to an AI client driving reverse-engineering work directly,
 * matching the granularity other MCP servers in this space use (one tool
 * per meaningful capability, with a real JSON Schema) rather than one
 * generic "dispatch a task" tool.
 *
 * Every workspace-scoped tool takes an optional `workspace` argument (a
 * name, not an id) defaulting to `"default"` if omitted - resolved
 * through the Gateway's get-or-create-by-name endpoint, so a caller never
 * needs to know or track a workspace id.
 */

/**
 * MCP tool annotations (spec 2025-03-26) - hints a client can use to decide
 * whether to ask before running a tool. They describe the *analysis target*
 * (files on disk, the connected device), not the Gateway's own bookkeeping:
 * every workspace-scoped call also creates the workspace if it's missing and
 * records a job in its history, which the `workspace` parameter says out
 * loud. So "readOnlyHint: true" here means "doesn't modify the files/device
 * you're analyzing", not "writes nothing anywhere". destructiveHint and
 * idempotentHint are only meaningful when readOnlyHint is false.
 */
export interface ToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
  };
  annotations?: ToolAnnotations;
}

export interface AgentToolSpec extends ToolDefinition {
  agent: string;
  operation: string;
}

const workspaceProp = {
  type: "string",
  description:
    'Workspace name (not id). Created if it doesn\'t exist, and this call is recorded as a job in its history. Defaults to "default".',
};

const deviceSerialProp = {
  type: "string",
  description:
    'Device serial from adb_devices, e.g. "emulator-5554" or "R58M123ABC". Only needed when more than one device is connected; omit otherwise.',
};

// Every agent-backed tool below returns the agent job's result as compact
// JSON text; a failed job comes back as an error result carrying the agent's
// message (e.g. "jadx not found on PATH"). A call waits for its job to
// finish for up to 2 minutes - past that it errors, but the job keeps
// running in the Gateway.
export const AGENT_TOOLS: AgentToolSpec[] = [
  {
    name: "decompile_apk",
    description:
      "Decompile an APK (also .dex, .jar, .aar, .zip) to readable Java-like source with jadx, for reading and searching. The output is reference code that cannot be rebuilt into an APK - use decode_apk if you need to edit and rebuild. Writes into the workspace's jadx directory (a re-run writes into the same one) and returns { outputDir, fileCount, files, stdoutTail, stderrTail? }; files holds at most 200 relative paths, so use list_files or search_code to explore the rest. Waits up to 2 minutes for jadx; on a very large APK the call can time out with an error while the decompile keeps running in the Gateway. Requires jadx on PATH.",
    agent: "jadx",
    operation: "decompile",
    annotations: {
      title: "Decompile APK (jadx)",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        workspace: workspaceProp,
        apkPath: {
          type: "string",
          description:
            'Absolute path to the file to decompile, e.g. "/sdcard/Download/app.apk". Must exist; extension must be .apk, .dex, .jar, .aar or .zip. A path from get_inbox_apks works.',
        },
      },
      required: ["apkPath"],
    },
  },
  {
    name: "decode_apk",
    description:
      "Decode an APK's resources to editable XML and disassemble its code to smali with apktool, so the result can be edited and rebuilt with build_apk (unlike decompile_apk's read-only Java). Always writes to the workspace's single apktool/decode directory and replaces whatever was there, including any edits you made to a previous decode - copy it elsewhere first if you need to keep it. Returns { outputDir, fileCount, files, stdoutTail, stderrTail? }; files holds at most 200 relative paths. Requires apktool on PATH.",
    agent: "apktool",
    operation: "decode",
    annotations: {
      title: "Decode APK (apktool)",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        workspace: workspaceProp,
        apkPath: {
          type: "string",
          description:
            "Absolute path to the file to decode. Must exist; extension must be .apk, .jar or .zip.",
        },
        noSrc: {
          type: "boolean",
          description:
            "Skip disassembling code to smali - decode resources only, which is faster. Default false.",
          default: false,
        },
        noRes: {
          type: "boolean",
          description: "Skip decoding resources - disassemble smali only. Default false.",
          default: false,
        },
      },
      required: ["apkPath"],
    },
  },
  {
    name: "build_apk",
    description:
      "Rebuild an APK from an apktool-decoded (and possibly edited) project directory. The result is unsigned, so it won't install until you sign it with sign_apk. Writes to the workspace's apktool/build directory (overwriting a previous build of the same name) and returns { outputPath, signed: false, stdoutTail, stderrTail? }. Fails if inputDir has no apktool.yml, i.e. isn't a decode_apk output. Requires apktool on PATH.",
    agent: "apktool",
    operation: "build",
    annotations: {
      title: "Build APK (apktool)",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        workspace: workspaceProp,
        inputDir: {
          type: "string",
          description:
            "Absolute path to the decoded project directory - the outputDir returned by decode_apk, possibly edited. Must contain apktool.yml.",
        },
        outputName: {
          type: "string",
          description: 'Output file name only, not a path (no "/" or ".."). Default "rebuilt.apk".',
          default: "rebuilt.apk",
        },
      },
      required: ["inputDir"],
    },
  },
  {
    name: "patch_apk_project",
    description:
      "Edit a text file inside an apktool-decoded project - a smali file, AndroidManifest.xml or a resource XML - by replacing exact text. It fails unless the text is found, and unless it matches exactly once (set all to replace every match); binary files, files over 5 MB and paths that leave the project are refused. Each patch is saved as a record of what changed, with before/after hashes, so the modification is tracked. Returns { projectDir, patchedFile, replacements, sha256Before, sha256After, outputPath }. It edits the project in place: rebuild with build_apk and sign with sign_apk afterwards. Only use it on apps you own or are authorized to modify.",
    agent: "apktool",
    operation: "patch",
    annotations: {
      title: "Patch a decoded APK project",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        workspace: workspaceProp,
        projectDir: {
          type: "string",
          description:
            "Absolute path to the decoded project directory - the outputDir returned by decode_apk. Must contain apktool.yml.",
        },
        file: {
          type: "string",
          description:
            'Path of the file to edit, relative to the project, e.g. "smali/com/acme/Login.smali" or "AndroidManifest.xml".',
        },
        find: {
          type: "string",
          description: "The exact text to replace. Plain text, not a pattern; must not be empty.",
        },
        replace: {
          type: "string",
          description: "The text to put in its place. May be empty to delete the matched text.",
        },
        all: {
          type: "boolean",
          description:
            "Replace every match. By default the text must match exactly once, so an ambiguous edit fails instead of changing the wrong place.",
          default: false,
        },
      },
      required: ["projectDir", "file", "find", "replace"],
    },
  },
  {
    name: "sign_apk",
    description:
      "Align and sign an APK so it can be installed - typically the rebuilt APK from build_apk. It signs with a debug key generated on first use and kept in the Gateway's data directory, so the signature differs from the original app's: to install over the original you must uninstall it first, and the result is not suitable for distribution. It uses the Android SDK's apksigner and zipalign when present (and verifies the signature afterwards), or Termux's lightweight apksigner. Writes to the workspace's apksigner/signed/ folder and returns { outputPath, apkPath, signed, flavor, aligned?, schemes?, warnings? }; pass apkPath to adb_install. Only use it on apps you own or are authorized to modify.",
    agent: "apksigner",
    operation: "sign",
    annotations: {
      title: "Sign an APK",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        workspace: workspaceProp,
        apkPath: {
          type: "string",
          description:
            "Absolute path to the .apk to sign, e.g. the outputPath returned by build_apk.",
        },
        outputName: {
          type: "string",
          description:
            'Output file name only, not a path (no "/" or ".."). Defaults to the input name with "-signed" added.',
        },
        flavor: {
          type: "string",
          enum: ["sdk", "lite"],
          description:
            "Which apksigner this is: sdk for the Android SDK's, lite for Termux's lightweight one. Normally omit it - it is detected.",
        },
      },
      required: ["apkPath"],
    },
  },
  {
    name: "identify_packer",
    description:
      "Fingerprint the compiler, packer, obfuscator, and anti-debug/anti-VM techniques an APK uses, via APKiD's YARA rules - a good first look before deciding how to approach an APK. Only reads the file. Returns APKiD's own JSON report (for each scanned file, its matches grouped by category - compiler, obfuscator, packer, anti_vm and so on); if APKiD's output isn't valid JSON it returns { raw } instead. Requires apkid on PATH (pip install apkid).",
    agent: "apkid",
    operation: "identify",
    annotations: {
      title: "Identify packer/obfuscator (APKiD)",
      readOnlyHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        workspace: workspaceProp,
        apkPath: {
          type: "string",
          description: "Absolute path to the .apk (or .dex) file to scan. Must exist.",
        },
        timeoutSeconds: {
          type: "number",
          description: "Per-file YARA scan timeout in seconds. Default 30.",
          default: 30,
          minimum: 1,
        },
      },
      required: ["apkPath"],
    },
  },
  {
    name: "triage_target",
    description:
      "Fingerprint-first triage of an APK or an already decoded/decompiled project - one call that composes the first look: APKiD fingerprints (when given an .apk and apkid is installed), the manifest (package, sdk levels, permissions, exported components, application class - needs an apktool decode output), the native library inventory per ABI, and Kotlin metadata name recovery for obfuscated classes (needs a jadx output's sources/ directory). This is an assessment, not a verdict: marker absence doesn't prove a target is clean. Returns { target, kind, manifest?, fingerprints?, nativeLibs?, kotlinNames?, obfuscationHints?, warnings? }. The full report is saved in the workspace and its path returned as outputPath, so it can be cited as evidence.",
    agent: "triage",
    operation: "assess",
    annotations: {
      title: "Triage an APK or project",
      readOnlyHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        workspace: workspaceProp,
        target: {
          type: "string",
          description:
            "Absolute path to an .apk file, or to a decoded/decompiled project directory (apktool decode output or jadx output). Must exist.",
        },
        timeoutSeconds: {
          type: "number",
          description:
            "Forwarded to apkid's per-file YARA scan timeout when the target is an .apk. Default 30.",
          default: 30,
          minimum: 1,
        },
      },
      required: ["target"],
    },
  },
  {
    name: "scan_secrets",
    description:
      "Recursively scan a directory (typically decompile_apk or decode_apk output) for likely hardcoded secrets using a multi-detector registry: AWS/Google/Azure keys, private key headers, GitHub/GitLab/Slack/Stripe/Twilio/SendGrid/Mailgun/NPM/PyPI tokens, JWTs, webhook URLs, and high-entropy key shapes. Each hit is scored into a redacted secret candidate with a detector, confidence (low/medium/high), the signals behind it (entropy, context keywords, placeholders), and a SHA-256 fingerprint - the secret value itself is never included, the context line is returned with the match replaced by [REDACTED:<length>]. Not exhaustive, and not a replacement for a maintained secret scanner. Only reads files; skips files over 2 MB. Returns { dirPath, filesScanned, detectors, candidateCount, byConfidence, candidates: [{ detector, file, line, context, preview, length, fingerprint, confidence, signals }], truncated }. Candidates are also indexed into the knowledge graph as secret-candidate entities. For your own patterns use search_code. The full redacted result is also saved as a JSON file in the workspace and its path returned as outputPath, so it can be cited as evidence.",
    agent: "filesystem",
    operation: "scan-secrets",
    annotations: {
      title: "Scan for hardcoded secrets",
      readOnlyHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        workspace: workspaceProp,
        dirPath: {
          type: "string",
          description:
            "Absolute path of the directory to scan, e.g. the outputDir from decompile_apk. Must exist.",
        },
        extensions: {
          type: "array",
          items: { type: "string" },
          description:
            'Only scan files with these extensions - lowercase, with the leading dot, e.g. [".java", ".xml"]. Omit to scan every file except known binary types (.apk, .dex, .zip, .jar, .so, images, fonts).',
        },
        maxResults: {
          type: "number",
          description: "Stop after this many matches. Default and maximum 200.",
          default: 200,
          minimum: 1,
          maximum: 200,
        },
      },
      required: ["dirPath"],
    },
  },
  {
    name: "search_code",
    description:
      'Search a directory tree for a regular expression, line by line - e.g. a permission string or URL in decompiled output. Only reads files; skips files over 2 MB, and has a 10-second limit so a pathological regex errors instead of hanging. Returns { dirPath, filesScanned, matchCount, matches: [{ file, line, text, name }], truncated } where file is relative to dirPath, line is 1-based, text is the trimmed matching line (max 300 chars), and name is always "match". To look specifically for hardcoded credentials use scan_secrets instead.',
    agent: "filesystem",
    operation: "search",
    annotations: {
      title: "Search files for a regex",
      readOnlyHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        workspace: workspaceProp,
        dirPath: {
          type: "string",
          description: "Absolute path of the directory to search. Must exist.",
        },
        pattern: {
          type: "string",
          description:
            'A JavaScript regular expression tested against each line, e.g. "android\\\\.permission\\\\.[A-Z_]+". An invalid regex is rejected with an error.',
        },
        caseSensitive: {
          type: "boolean",
          description: "Default false (case-insensitive).",
          default: false,
        },
        extensions: {
          type: "array",
          items: { type: "string" },
          description:
            'Only search files with these extensions - lowercase, with the leading dot, e.g. [".java", ".xml"]. Omit to search every file except known binary types (.apk, .dex, .zip, .jar, .so, images, fonts).',
        },
        maxResults: {
          type: "number",
          description: "Stop after this many matches. Default and maximum 200.",
          default: 200,
          minimum: 1,
          maximum: 200,
        },
      },
      required: ["dirPath", "pattern"],
    },
  },
  {
    name: "read_file",
    description:
      "Read one file's contents by absolute path - e.g. a decompiled source file or an AndroidManifest.xml from decode_apk's output. Only reads. Content over 512 KB is cut off at 512 KB, signalled by truncated: true. Returns { filePath, size, truncated, encoding, content } where size is the full file size in bytes. Errors if the path doesn't exist or is a directory (use list_files to see what's in a directory first).",
    agent: "filesystem",
    operation: "read",
    annotations: {
      title: "Read a file",
      readOnlyHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        workspace: workspaceProp,
        filePath: {
          type: "string",
          description: "Absolute path to the file to read.",
        },
        encoding: {
          type: "string",
          enum: ["utf8", "base64"],
          description: "How content is returned. Default utf8; use base64 for binary files.",
          default: "utf8",
        },
      },
      required: ["filePath"],
    },
  },
  {
    name: "list_files",
    description:
      "List a directory's immediate children, or every file beneath it with recursive - e.g. to see what decompile_apk or decode_apk produced before reading individual files. Only reads. Returns { dirPath, count, entries: [{ path, isDirectory, size }], truncated } where path is relative to dirPath and size is in bytes (0 for directories); truncated is true if the limit cut the listing short. Errors if dirPath doesn't exist. To find files by content rather than name use search_code.",
    agent: "filesystem",
    operation: "list",
    annotations: {
      title: "List a directory",
      readOnlyHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        workspace: workspaceProp,
        dirPath: {
          type: "string",
          description: "Absolute path of the directory to list. Must exist.",
        },
        recursive: {
          type: "boolean",
          description:
            "List every entry under dirPath, not just its immediate children. Default false.",
          default: false,
        },
        limit: {
          type: "number",
          description: "Maximum entries to return. Default and maximum 500.",
          default: 500,
          minimum: 1,
          maximum: 500,
        },
      },
      required: ["dirPath"],
    },
  },
  {
    name: "adb_devices",
    description:
      'List Android devices and emulators visible to adb. Only reads, and the workspace parameter has no effect on the result - the listing is the same for any workspace. Call this first to confirm a device is connected and to get serials for the deviceSerial parameter of the other adb_* and frida_* tools. Returns { devices: [{ serial, state, extra }] } where state is e.g. "device", "unauthorized" or "offline" and extra is adb\'s remaining -l detail (model, transport). An empty list means nothing is connected. Requires adb on PATH.',
    agent: "adb",
    operation: "devices",
    annotations: {
      title: "List adb devices",
      readOnlyHint: true,
      openWorldHint: true,
    },
    inputSchema: { type: "object", properties: { workspace: workspaceProp } },
  },
  {
    name: "adb_shell",
    description:
      "Run one shell command on a connected Android device via `adb shell`. As powerful as adb shell itself and can change or delete anything the device's shell user can - only use against a device you control. Not interactive (a command that waits for input will hang). Returns { command, stdout, stderr? } with stdout cut to its last 4000 characters and stderr to its last 2000. For installing an APK use adb_install; for reading logs use adb_logcat. Requires adb on PATH and an authorized device.",
    agent: "adb",
    operation: "shell",
    annotations: {
      title: "Run adb shell command",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        workspace: workspaceProp,
        command: {
          type: "string",
          description:
            'The command line to run on the device, as one string, e.g. "pm list packages -3" or "getprop ro.build.version.release".',
        },
        deviceSerial: deviceSerialProp,
      },
      required: ["command"],
    },
  },
  {
    name: "adb_install",
    description:
      'Install an APK from this machine onto a connected device via `adb install`. The APK must already be signed (build_apk output is unsigned and will be rejected). Without reinstall, installing a package that\'s already present fails; with reinstall it replaces the installed version and keeps its app data. Returns { apkPath, stdoutTail, stderrTail? } - adb prints "Success" on success and an error like INSTALL_FAILED_* otherwise. To remove an app or run other device commands use adb_shell. Requires adb on PATH and an authorized device.',
    agent: "adb",
    operation: "install",
    annotations: {
      title: "Install APK on device",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        workspace: workspaceProp,
        apkPath: {
          type: "string",
          description: "Absolute path, on this machine, of the signed .apk to install. Must exist.",
        },
        reinstall: {
          type: "boolean",
          description:
            "Pass -r so an existing install is replaced (app data is kept). Default false.",
          default: false,
        },
        deviceSerial: deviceSerialProp,
      },
      required: ["apkPath"],
    },
  },
  {
    name: "adb_logcat",
    description:
      "Dump the device's current logcat buffer and return its most recent lines - a snapshot, not a live stream, and it doesn't clear the buffer. Only reads. Returns { lineCount, truncatedFrom, lines } where lines is an array of raw log lines, lineCount is how many are returned, and truncatedFrom is the total lines in the dump before trimming. Use filter to cut noise (e.g. one app's tag) before raising lines. Requires adb on PATH and an authorized device.",
    agent: "adb",
    operation: "logcat",
    annotations: {
      title: "Read logcat snapshot",
      readOnlyHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        workspace: workspaceProp,
        filter: {
          type: "string",
          description:
            'Space-separated logcat filterspecs, e.g. "MyTag:D *:S" shows only MyTag at debug level and above and silences everything else. Omit for the whole buffer.',
        },
        lines: {
          type: "number",
          description: "How many of the most recent lines to return. Default 200.",
          default: 200,
          minimum: 1,
        },
        deviceSerial: deviceSerialProp,
      },
    },
  },
  {
    name: "frida_list_processes",
    description:
      "List running processes on a device via Frida, or with includeApps the installed apps too. Only reads. Use it to find the package name or PID to pass to frida_trace. Returns { processes: [...] } where each entry is { pid, name } or, with includeApps, { pid, name, identifier } - identifier is the package name, and an installed app that isn't running has no real PID. Requires frida-tools on PATH and a frida-server on the device whose version matches.",
    agent: "frida",
    operation: "list-processes",
    annotations: {
      title: "List Frida processes/apps",
      readOnlyHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        workspace: workspaceProp,
        includeApps: {
          type: "boolean",
          description:
            "Also list installed apps with their package identifiers, not just running processes (frida-ps -a). Default false.",
          default: false,
        },
        deviceSerial: deviceSerialProp,
      },
    },
  },
  {
    name: "frida_trace",
    description:
      "Spawn or attach to a process on a device, inject a Frida script, and capture whatever it prints within a fixed time window - not an interactive Frida session: it runs the script, waits timeoutSeconds, then kills the session. Hitting the timeout is the normal way a trace ends (timedOut: true), not a failure. The script runs inside the target app and can modify its behavior and state, and spawn mode launches the app. Returns { target, mode, scriptPath, timedOut, stdout, stderr } where stdout is whatever the script printed (e.g. console.log output) and scriptPath is where the script was saved in the workspace. The full result is also saved as a JSON file in the workspace and its path returned as outputPath, so it can be cited as evidence. Find targets with frida_list_processes. Requires frida-tools and a matching frida-server on the device.",
    agent: "frida",
    operation: "trace",
    annotations: {
      title: "Trace a process with Frida",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        workspace: workspaceProp,
        target: {
          type: "string",
          description:
            'In spawn mode, the package name to launch, e.g. "com.example.app". In attach mode, a PID (digits only) or a running process name.',
        },
        mode: {
          type: "string",
          enum: ["spawn", "attach"],
          description:
            "spawn starts the app fresh with the script loaded from the start; attach hooks an already-running process. Default spawn.",
          default: "spawn",
        },
        script: {
          type: "string",
          description:
            "Raw Frida JavaScript source to inject, e.g. an Interceptor.attach(...) hook that console.logs arguments.",
        },
        timeoutSeconds: {
          type: "number",
          description:
            "How long to let the script run before stopping it. Default 15, capped at 60.",
          default: 15,
          minimum: 1,
          maximum: 60,
        },
        deviceSerial: deviceSerialProp,
      },
      required: ["target", "script"],
    },
  },
  {
    name: "summarize_text",
    description:
      "Summarize text - e.g. long tool output - using the Gateway's configured AI provider, returning { summary } (up to about 512 tokens). The text and instructions are sent to that provider, which may be a remote API (Anthropic, OpenAI, Gemini, etc.) or a local model (Ollama), so don't pass anything you wouldn't send there. Errors if no provider is configured on the Gateway. Doesn't save anything to the knowledge base; to ask questions about a workspace's accumulated findings use chat_with_workspace instead.",
    agent: "ai",
    operation: "summarize",
    annotations: {
      title: "Summarize text with AI",
      readOnlyHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        workspace: workspaceProp,
        content: {
          type: "string",
          description: "The text to summarize. Must not be empty.",
        },
        instructions: {
          type: "string",
          description:
            'Optional extra guidance for the summary, e.g. "focus on network endpoints" or "one paragraph".',
        },
      },
      required: ["content"],
    },
  },
];

/** Tools with bespoke logic (workspace management, knowledge, chat) instead of a straight agent-job mapping. */
const findingStatusEnum = ["unverified", "confirmed", "contradicted"];
const findingConfidenceEnum = ["low", "medium", "high"];

// What each piece of a finding's evidence looks like - shared by create_finding
// and update_finding, since both validate it the same way.
const evidenceProp = {
  type: "array",
  description:
    "Evidence for the claim. Each item cites an artifact from list_artifacts and can add the graph entity it is about, where in the artifact, and a note. Every cited artifact and entity must exist in this workspace, and an entity must have been observed in the artifact it is cited with.",
  items: {
    type: "object",
    properties: {
      artifactId: {
        type: "string",
        description: "Id of an artifact in this workspace, from list_artifacts.",
      },
      entityId: {
        type: "string",
        description:
          "Optional id of a graph entity (from list_graph_entities) that this evidence is about, e.g. a class. It must have been observed in the cited artifact.",
      },
      location: {
        type: "string",
        description: 'Optional place inside the artifact, e.g. "com/acme/Api.java:12".',
      },
      note: { type: "string", description: "Optional short note on what this evidence shows." },
    },
    required: ["artifactId"],
  },
};

export const META_TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    name: "list_workspaces",
    description:
      "List every workspace on the Gateway. Only reads, takes no arguments. Returns an array of { id, name, targetLabel, status, createdAt, updatedAt } where status is one of created, analyzing, ready, error and the timestamps are ISO 8601. Use it to see what already exists before choosing a workspace name; use get_or_create_workspace to make a new one.",
    annotations: {
      title: "List workspaces",
      readOnlyHint: true,
      openWorldHint: false,
    },
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "get_or_create_workspace",
    description:
      'Get a workspace by name, creating it first if it doesn\'t exist - idempotent, so safe to call every time you start work on something (calling it again never makes a duplicate or changes an existing workspace). Returns the workspace as { id, name, targetLabel, status, createdAt, updatedAt }; a new one starts with status "created". Most other tools create their workspace implicitly, so you only need this to set a targetLabel or to get the id.',
    annotations: {
      title: "Get or create a workspace",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description:
            'Workspace name, e.g. "clite-dialer". Names are matched exactly, so reuse the same spelling to get the same workspace. Must not be empty.',
        },
        targetLabel: {
          type: "string",
          description:
            'A human-readable label for what\'s being analyzed, e.g. a package name like "com.example.app". Only used when the workspace is created; defaults to the name.',
        },
      },
      required: ["name"],
    },
  },
  {
    name: "list_knowledge",
    description:
      'List a workspace\'s knowledge base entries, newest first: reports (auto-generated when a workflow finishes), notes (including APKs claimed from the inbox), summaries, and chat history. Only reads, apart from creating the workspace if it doesn\'t exist. Returns an array of { id, workspaceId, type, title, content, source, createdAt, updatedAt, relatedEntryIds }. Without the type filter all four types are returned, chat turns included, which can be long - filter to "report" or "note" for findings. To ask a question about the findings rather than read them, use chat_with_workspace.',
    annotations: {
      title: "List knowledge entries",
      readOnlyHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        workspace: workspaceProp,
        type: {
          type: "string",
          enum: ["report", "note", "summary", "chat"],
          description: "Only return entries of this type. Omit to return every type.",
        },
      },
    },
  },
  {
    name: "get_inbox_apks",
    description:
      'List the .apk files that were dropped into the server\'s inbox folder (APK_INBOX_DIR) and automatically claimed into this workspace, newest first - use it to get a real apkPath for decompile_apk, decode_apk, identify_packer or adb_install without the user typing or pasting a path. Only reads. Returns an array of { fileName, path, sizeBytes, detectedAt }, where path is absolute. An empty array means nothing has been dropped for this workspace, or the inbox isn\'t enabled on the server. A dropped file lands in the workspace named after its filename ("MyApp-v2.apk" becomes workspace "myapp-v2"), so pass that name as workspace.',
    annotations: {
      title: "List dropped APKs",
      readOnlyHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: { workspace: workspaceProp },
    },
  },
  {
    name: "chat_with_workspace",
    description:
      "Send a message in a workspace's ongoing chat and get the assistant's reply as plain text. It's a real multi-turn conversation: earlier turns (up to 20, trimmed to roughly 12,000 characters) are sent along, and your message and the reply are both saved to the workspace's knowledge base as chat entries. The assistant sees only that chat history - not the workspace's reports, notes, job results, or files - so put the facts a question depends on in the message itself. The message and history go to the Gateway's configured AI provider (a remote API or a local model); errors if none is configured. For a one-off summary of some text use summarize_text; to read stored entries use list_knowledge.",
    annotations: {
      title: "Chat with a workspace",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        workspace: workspaceProp,
        message: {
          type: "string",
          description: "Your message or question. Must not be empty.",
        },
      },
      required: ["message"],
    },
  },
  {
    name: "list_capabilities",
    description:
      "List what this Gateway can do: each capability (for example java.decompile, android.rebuild or instrument.trace) with the agents that provide it and the operations they offer for it, plus every agent's descriptor (backend tools, permissions, payload keys, declared outputs). Only reads, and needs no workspace. Use it to discover what is available, for example when a plugin might provide something the other tools don't.",
    annotations: {
      title: "List capabilities",
      readOnlyHint: true,
      openWorldHint: false,
    },
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "list_artifacts",
    description:
      "List the artifacts recorded in a workspace: directories and files that finished tasks produced (decompiled sources, a decoded APK project, a rebuilt APK, secret-scan and Frida trace results), newest first. Returns an array of { id, kind, path, pathType, source: { taskId, agent, operation, capability }, tools?, createdAt, updatedAt }; tools lists the backend tool versions behind it. Artifact ids are what create_finding evidence cites. Only reads, apart from creating the workspace if it doesn't exist.",
    annotations: {
      title: "List artifacts",
      readOnlyHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        workspace: workspaceProp,
        kind: {
          type: "string",
          description:
            "Only return artifacts of this kind, e.g. java-sources, apktool-project, apk, secret-scan or frida-trace. Omit to return every kind.",
        },
      },
    },
  },
  {
    name: "list_graph_entities",
    description:
      "List the typed entities in a workspace's knowledge graph, sorted by name: packages and classes indexed automatically from a jadx decompile, plus anything added through the Gateway API. Returns an array of { id, type, name, attributes, artifactIds, createdAt, updatedAt }; class entities keep their source file in attributes.file. Use get_graph_entity for one entity's relationships, and an entity id as entityId in a finding's evidence. Only reads, apart from creating the workspace if it doesn't exist.",
    annotations: {
      title: "List graph entities",
      readOnlyHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        workspace: workspaceProp,
        type: {
          type: "string",
          enum: [
            "package",
            "class",
            "method",
            "field",
            "native-function",
            "resource",
            "url",
            "string",
            "secret-candidate",
            "runtime-event",
            "traffic-event",
          ],
          description: "Only return entities of this type. Omit to return every type.",
        },
        q: {
          type: "string",
          description: 'Case-insensitive substring of the entity name, e.g. "login" or "com.acme".',
        },
      },
    },
  },
  {
    name: "start_capture_session",
    description:
      "Start a recording-proxy capture session for a workspace (the traffic-capture producer): the gateway binds an HTTP recording proxy on 127.0.0.1 (ephemeral port unless one is given) and every request driven through that proxy is recorded as a JSONL traffic event. Plain HTTP requests are recorded in full ({ method, url, status, contentType, durationMs }); TLS is never intercepted - CONNECT tunnels are recorded as host:port events and piped blind. Point a client's proxy setting (or curl -x) at host:port, generate traffic, then stop_capture_session. Returns { id, workspaceId, port, host, startedAt }. Capture ceilings mirror the import route (5000 events / 5 MB; further requests get 503 and truncated=true). Binds 127.0.0.1 only unless auth is on. Not destructive to the analysis target.",
    annotations: {
      title: "Start a capture session",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        workspace: workspaceProp,
        port: {
          type: "number",
          minimum: 1024,
          maximum: 65535,
          description: "Proxy port. Omit for an ephemeral port.",
        },
        host: {
          type: "string",
          description: "Bind host. Defaults to 127.0.0.1 (CAPTURE_PROXY_HOST).",
        },
        source: {
          type: "string",
          description: "Optional note stored with the eventual capture artifact, e.g. 'phone traffic'.",
        },
      },
    },
  },
  {
    name: "stop_capture_session",
    description:
      "Stop a capture session and flush its recording: the JSONL lands in the workspace as a traffic-capture artifact (agent traffic, operation capture.record) and the event-driven knowledge indexer turns it into traffic-event entities on its own. Returns { artifactId, path, events, truncated }; an empty session stops cleanly with events: 0 and records no artifact. Cite the artifactId from findings.",
    annotations: {
      title: "Stop a capture session",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        workspace: workspaceProp,
        sessionId: {
          type: "string",
          description: "The session id from start_capture_session.",
        },
        source: {
          type: "string",
          description: "Optional note stored with the capture artifact.",
        },
      },
      required: ["workspace", "sessionId"],
    },
  },
  {
    name: "record_traffic_capture",
    description:
      "Record a traffic capture into a workspace as a traffic-capture artifact: JSONL events ({ method, url, status?, contentType?, durationMs? } per line) or a HAR document, exported from mitmproxy/mitmweb ('File > export' or `mitmdump --set hardump=file.har`), a device-side collector, or pasted by hand. The file must contain at least one parsable event; the stored capture is the evidence file, and the knowledge graph indexes it asynchronously into traffic-event entities mapped to the url entities the requests hit. Returns { artifactId, path, events, truncated } - cite the artifactId from findings. Note: the capture's redacted shape (method, host, path, query-key NAMES) lands in the graph; query values, headers and bodies are never stored. This writes a workspace file and record (not destructive to the analysis target).",
    annotations: {
      title: "Record a traffic capture",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        workspace: workspaceProp,
        content: {
          type: "string",
          description:
            "The capture file's full text: JSONL (one event object per line) or a HAR document. Max 5 MB.",
        },
        source: {
          type: "string",
          description:
            "Optional human-readable origin of the capture, e.g. 'mitmproxy on the lab PC' or 'device collector, app com.acme'. Stored on the artifact's source.",
        },
      },
      required: ["workspace", "content"],
    },
  },
  {
    name: "get_graph_entity",
    description:
      "Get one knowledge-graph entity together with every edge touching it (a package containing a class, calls, invokes, accesses and so on), by entity id from list_graph_entities. Returns { entity, edges: [{ id, from, to, relation, createdAt }] }, where from and to are entity ids. Only reads. Errors if the entity doesn't exist.",
    annotations: {
      title: "Get a graph entity",
      readOnlyHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        entityId: {
          type: "string",
          description: "Entity id, from list_graph_entities.",
        },
      },
      required: ["entityId"],
    },
  },
  {
    name: "query_graph",
    description:
      "Ask the knowledge graph a question, not just list it: walk outward (or inward) from one entity following edges - who calls this class (relation=calls, direction=in), what fields does this method access (relation=accesses), which runtime hooks observed this method (relation=maps-to, direction=in), what does this package contain (relation=contains) - up to 3 hops deep. Returns { root, edges: [{ relation, from, to }], entities: [...], truncated }, where from/to are FULL entities ({ id, type, name, attributes }) so no second lookup is needed. entity comes from list_graph_entities; relations available: contains, calls, invokes, maps-to, accesses, observed-by, supports, inherits. Only reads.",
    annotations: {
      title: "Query the knowledge graph",
      readOnlyHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        workspace: workspaceProp,
        entityId: {
          type: "string",
          description: "Entity id to walk from, from list_graph_entities.",
        },
        relation: {
          type: "string",
          enum: [
            "contains",
            "calls",
            "invokes",
            "maps-to",
            "accesses",
            "observed-by",
            "supports",
            "inherits",
          ],
          description: "Only follow edges of this relation. Omit to follow every edge.",
        },
        direction: {
          type: "string",
          enum: ["out", "in", "both"],
          description:
            "out = edges leaving the entity (default), in = edges arriving (e.g. who calls it), both = either way.",
        },
        depth: {
          type: "number",
          minimum: 1,
          maximum: 3,
          description: "How many hops to walk (default 1). Start with 1 - deeper walks grow fast.",
        },
        maxEdges: {
          type: "number",
          minimum: 1,
          maximum: 2000,
          description: "Cap on collected edges (default 500); truncated=true means it cut early.",
        },
      },
      required: ["workspace", "entityId"],
    },
  },
  {
    name: "diff_graph",
    description:
      'Diff the knowledge graphs of two workspaces - the shape behind APK version diffing: decompile version A of an app into one workspace, version B into another, and this reports which entities appeared, disappeared, which methods changed signature, and how many carried over unchanged. Entities match by type and name; methods match on a normalized signature (param types reduced to their last segment), so a jadx spelling change like check(String) vs check(java.lang.String) surfaces as modified, not remove+add - while a different param count stays an overload change (remove+add). Returns { added: [...], removed: [...], modified?: [{ from, to }], summary: { added, removed, modified, unchanged, byType } }; lists are full entities sorted by type then name and capped (default 200, truncated=true means cut). The workspace arguments are names or ids and must differ. Only reads.',
    annotations: {
      title: "Diff two knowledge graphs",
      readOnlyHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        from: {
          type: "string",
          description: 'The baseline workspace (name or id) - the "before" version.',
        },
        to: {
          type: "string",
          description: 'The compared workspace (name or id) - the "after" version.',
        },
        maxEntities: {
          type: "number",
          minimum: 1,
          maximum: 1000,
          description: "Cap on the added/removed arrays (default 200); truncated=true means cut.",
        },
      },
      required: ["from", "to"],
    },
  },
  {
    name: "list_findings",
    description:
      "List a workspace's findings - claims about the target with their status, confidence and evidence - newest first. Returns an array of { id, claim, status, confidence?, reasoning?, evidence: [{ artifactId, entityId?, location?, note? }], source, createdAt, updatedAt }. Check it before create_finding so you don't record the same claim twice. Only reads, apart from creating the workspace if it doesn't exist.",
    annotations: {
      title: "List findings",
      readOnlyHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        workspace: workspaceProp,
        status: {
          type: "string",
          enum: findingStatusEnum,
          description: "Only return findings with this status. Omit to return every status.",
        },
        entityId: {
          type: "string",
          description: "Only return findings whose evidence cites this graph entity id.",
        },
      },
    },
  },
  {
    name: "create_finding",
    description:
      'Record a claim about the target together with the evidence behind it. The Gateway checks the evidence: an artifact or entity that doesn\'t exist in this workspace is rejected with an explanation, and a finding can\'t be confirmed without at least one piece of evidence - so cite artifacts from list_artifacts, and say where (for example "com/acme/Api.java:12"). It is saved as unverified unless you set a status, and with source "ai". Returns the created finding; change it later with update_finding. Creates the workspace if it doesn\'t exist.',
    annotations: {
      title: "Record a finding",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        workspace: workspaceProp,
        claim: {
          type: "string",
          description:
            'The claim, one clear statement, e.g. "The login request sends the password over cleartext HTTP". Must not be empty.',
        },
        status: {
          type: "string",
          enum: findingStatusEnum,
          description:
            'Defaults to "unverified". "confirmed" needs at least one piece of evidence.',
        },
        confidence: {
          type: "string",
          enum: findingConfidenceEnum,
          description: "How sure you are. Optional.",
        },
        reasoning: {
          type: "string",
          description: "Why the evidence supports the claim. Optional.",
        },
        evidence: evidenceProp,
      },
      required: ["claim"],
    },
  },
  {
    name: "update_finding",
    description:
      "Change a finding: its status (confirm it once the evidence supports it, or mark it contradicted), confidence, reasoning or evidence. Evidence given here replaces the finding's existing evidence rather than adding to it, and is checked the same way as in create_finding; a finding can't be confirmed without evidence. Provide at least one field besides findingId. Returns the updated finding. Errors if the finding doesn't exist or the change is rejected, in which case it is left as it was.",
    annotations: {
      title: "Update a finding",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        findingId: {
          type: "string",
          description: "Id of the finding, from list_findings or create_finding.",
        },
        status: {
          type: "string",
          enum: findingStatusEnum,
          description: "New status. confirmed needs at least one piece of evidence.",
        },
        confidence: {
          type: "string",
          enum: findingConfidenceEnum,
          description: "New confidence.",
        },
        reasoning: { type: "string", description: "New reasoning." },
        evidence: evidenceProp,
      },
      required: ["findingId"],
    },
  },
  {
    name: "verify_finding",
    description:
      'Check a finding\'s evidence against the files it cites. For each evidence item with a location such as "com/acme/Api.java:12" it confirms the file exists in the artifact and the line (or range) is within it; items without a location, or in a single-file artifact, are reported as unverified. A cited entityId is checked too: it must still exist in the workspace and be recorded as observed in the cited artifact. Returns { findingId, checkedAt, summary: verified | partial | unverified | failed, items: [{ index, artifactId, entityId?, location?, status, reason }] }. "verified" means the cited place exists - it does not prove the claim is true, so still read the code. It never changes the finding\'s status; use update_finding for that. Only reads. Errors if the finding doesn\'t exist.',
    annotations: {
      title: "Verify a finding's evidence",
      readOnlyHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        findingId: {
          type: "string",
          description: "Id of the finding, from list_findings or create_finding.",
        },
      },
      required: ["findingId"],
    },
  },
  {
    name: "get_report",
    description:
      "Produce a report of a workspace's findings: each claim with its status, confidence and reasoning, and each piece of evidence with what produced the artifact (agent, operation, tool versions), the graph entity it is about, and - unless verify is false - a fresh check that the cited file and line exist. Formats: markdown (default, for reading), json (for tools) or sarif (SARIF 2.1.0, for code-scanning viewers). No file paths from the machine are included. A verified check means the cited place exists, not that the claim is true. Only reads and changes nothing, apart from creating the workspace if it doesn't exist.",
    annotations: {
      title: "Get a findings report",
      readOnlyHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        workspace: workspaceProp,
        format: {
          type: "string",
          enum: ["markdown", "json", "sarif"],
          description: "Output format. Defaults to markdown.",
        },
        status: {
          type: "string",
          enum: findingStatusEnum,
          description: "Only include findings with this status. Omit to include every status.",
        },
        verify: {
          type: "boolean",
          description:
            "Re-check each finding's evidence against the files it cites. Defaults to true; set false for a faster report that skips the file checks.",
        },
      },
    },
  },
];

export const ALL_TOOL_DEFINITIONS: ToolDefinition[] = [...META_TOOL_DEFINITIONS, ...AGENT_TOOLS];
