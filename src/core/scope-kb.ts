import type { ScopeKnowledge } from "./types.js";

const DOCS = {
  tagReference: "https://create.roblox.com/docs/performance-optimization/microprofiler/tag-reference",
  microprofiler: "https://create.roblox.com/docs/performance-optimization/microprofiler",
  improve: "https://create.roblox.com/docs/performance-optimization/improve",
  identify: "https://create.roblox.com/docs/performance-optimization/identify",
} as const;

interface KnowledgeEntry {
  match: (name: string) => boolean;
  category: string;
  summary: string;
  checkFirst: string;
  docsUrl: string;
}

const ENTRIES: KnowledgeEntry[] = [
  {
    match: (n) => /^queuePresent$/i.test(n) || /^waitOnGpu$/i.test(n),
    category: "GPU / Present",
    summary: "CPU is waiting for the GPU to finish rendering the previous frame before presenting.",
    checkFirst: "Strong GPU-bound signal: test shadows, particles, transparent overdraw, lights, or graphics level.",
    docsUrl: DOCS.tagReference,
  },
  {
    match: (n) => /ShadowMapSystem/i.test(n),
    category: "Lighting / Shadows",
    summary: "Updates shadow maps for sunlight and shadow-casting lights.",
    checkFirst: "Disable CastShadow on small/moving/distant parts and turn off Shadows on minor lights.",
    docsUrl: DOCS.improve,
  },
  {
    match: (n) => /lightingUpdateChunk|LightGridCPU|computeLighting/i.test(n),
    category: "Lighting / Shadows",
    summary: "Recomputes voxel light-grid chunks on the CPU when lights or geometry change.",
    checkFirst: "Reduce active Light counts, lower Range/Angle, or avoid moving many light sources every frame.",
    docsUrl: DOCS.tagReference,
  },
  {
    match: (n) => /queryOcclusion/i.test(n),
    category: "Rendering",
    summary: "Tests whether objects or lens/sun effects are occluded behind scene geometry.",
    checkFirst: "High counts come from complex geometry or many SunRays/occlusion queries in view.",
    docsUrl: DOCS.tagReference,
  },
  {
    match: (n) => /^(Prepare|Perform|RenderView|UpdateView)$/i.test(n) || /RenderJob/i.test(n),
    category: "Rendering",
    summary: "Main render preparation, scene traversal, particle update, and draw-call submission.",
    checkFirst: "Check draw calls, duplicate meshes, particles/beams, and post-processing effects.",
    docsUrl: DOCS.tagReference,
  },
  {
    match: (n) => /updateInvalidatedFastClusters/i.test(n),
    category: "Avatars / Rigging",
    summary: "Rebuilds geometry clusters for avatars, skinned meshes, or modified models.",
    checkFirst: "Over ~4 ms is high: avoid modifying welded parts/sizes on rigs or animating via C0/C1.",
    docsUrl: DOCS.improve,
  },
  {
    match: (n) => /Replicator_ProcessPackets|ProcessPackets/i.test(n),
    category: "Networking",
    summary: "Processes incoming network replication packets (remote events, property updates, spawns).",
    checkFirst: "Look for join/spawn bursts, server-side Tweens, or high-frequency RemoteEvent spam.",
    docsUrl: DOCS.tagReference,
  },
  {
    match: (n) => /Allocate Bandwidth and Run Senders/i.test(n),
    category: "Networking",
    summary: "Packages and sends outgoing replication packets to the server or clients.",
    checkFirst: "Send less data, less often, and only when values change; batch/throttle input remotes.",
    docsUrl: DOCS.tagReference,
  },
  {
    match: (n) => /physicsStepped|worldStep|Step Contacts/i.test(n),
    category: "Physics",
    summary: "Runs physics simulation steps, contact resolution, and constraints.",
    checkFirst: "Anchor static parts, switch decor CollisionFidelity to Box, and turn off CanTouch/CanQuery.",
    docsUrl: DOCS.tagReference,
  },
  {
    match: (n) => /stepHumanoid/i.test(n),
    category: "Physics / NPCs",
    summary: "Updates Humanoid state machines, floor detection, and character movement.",
    checkFirst: "Use AnimationController for static NPCs and disable unused Humanoid states with SetStateEnabled.",
    docsUrl: DOCS.improve,
  },
  {
    match: (n) => /stepAnimation/i.test(n),
    category: "Animation",
    summary: "Evaluates active animation tracks and updates rig transforms.",
    checkFirst: "Animate NPCs client-side near the camera and stop unused playing tracks.",
    docsUrl: DOCS.tagReference,
  },
  {
    match: (n) => /WaitingHybridScriptsJob/i.test(n),
    category: "Luau Scripts",
    summary: "Resumes yielded Luau threads (task.wait, events, coroutines).",
    checkFirst: "Spikes happen when many timed loops wake on the same frame — stagger timers.",
    docsUrl: DOCS.tagReference,
  },
  {
    match: (n) => /^RunService\./i.test(n) || /^Script_/i.test(n) || /^Heartbeat$/i.test(n),
    category: "Luau Scripts",
    summary: "Executes game Luau script callbacks bound to RunService or per-frame events.",
    checkFirst: "Replace polling loops with events, avoid per-frame allocations, and profile with debug.profilebegin.",
    docsUrl: DOCS.microprofiler,
  },
  {
    match: (n) => /AssetCacheRead|TextureManager|MeshContent/i.test(n),
    category: "Streaming / Assets",
    summary: "Reads textures, meshes, or assets from cache and processes pending asset loads.",
    checkFirst: "Reduce unique texture/mesh counts, resize UI images to displayed size, and avoid giant preloads.",
    docsUrl: DOCS.improve,
  },
  {
    match: (n) => /FMOD::/i.test(n),
    category: "Audio",
    summary: "Mixes active audio streams and spatial sound effects in the FMOD engine.",
    checkFirst: "Limit simultaneous looping/spatial sounds and unload unused audio assets.",
    docsUrl: DOCS.tagReference,
  },
  {
    match: (n) => /\b(GC|LuaSweep|GarbageCollect|mark|sweep)\b/i.test(n),
    category: "Memory / GC",
    summary: "Luau garbage collection reclaiming temporary tables, closures, and unreferenced objects.",
    checkFirst: "Avoid allocating new tables/closures inside hot loops; reuse buffers with table.clear.",
    docsUrl: DOCS.identify,
  },
  {
    match: (n) => /deferredThreads|^task\(\)$|^Sched$|^Thread \(FG\)$/i.test(n),
    category: "Task Scheduler",
    summary: "Engine thread scheduling and deferred task execution overhead.",
    checkFirst: "Usually reflects child work inside tasks — check the other top scopes alongside it.",
    docsUrl: DOCS.tagReference,
  },
];

export function lookupScope(name: string): ScopeKnowledge {
  for (const entry of ENTRIES) {
    if (entry.match(name)) {
      return {
        matched: true,
        name,
        category: entry.category,
        summary: entry.summary,
        checkFirst: entry.checkFirst,
        docsUrl: entry.docsUrl,
      };
    }
  }

  return {
    matched: false,
    name,
    category: "Custom / Engine",
    summary: "Undocumented engine scope or custom debug.profilebegin label.",
    checkFirst: "Check the MicroProfiler Tag Reference or search your codebase for this label.",
    docsUrl: DOCS.tagReference,
  };
}
