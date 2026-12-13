import {
  type RouteConfig,
  type RouteConfigEntry,
  index,
  layout,
  route,
} from "@react-router/dev/routes";

// Every page is one top-level word that matches its sidebar label.
const appRoutes = (): RouteConfigEntry =>
  layout("routes/app/layout.tsx", [
    // No redirects for old settings paths: nothing the product emits links to them.
    layout("routes/app/settings/layout.tsx", [
      route("settings", "routes/app/settings/index.tsx"),
      route("settings/profile", "routes/app/settings/profile.tsx"),
      // The personal MCP token. Account scope: it belongs to one person.
      route("settings/agents", "routes/app/settings/agents.tsx"),
      // How a new chat on the Chats page starts, and what tells you about a run.
      route("settings/chats", "routes/app/settings/chats.tsx"),
      // General and How Harbor learns are hidden on the local edition
      // (RELEASE_SCOPE_PLAN): their pages stay, their addresses open Coding
      // agents.
      route("settings/workspace/general", "routes/app/km/moved.tsx", {
        id: "moved-settings-general",
      }),
      // Spaces moved to the sidebar's own page (`/spaces`); this address opens it.
      route("settings/workspace/spaces", "routes/app/km/moved.tsx", {
        id: "moved-settings-spaces",
      }),
      route("settings/workspace/brain", "routes/app/km/moved.tsx", {
        id: "moved-settings-brain",
      }),
    ]),
    // The knowledge manager (KNOWLEDGE_UX_REDESIGN_PLAN, R1): Knowledge, To
    // fix, Blocked commands, Changes and Handoffs. Every old address opens
    // its new page with the query kept (`moved.tsx`); no page is deleted.
    layout("routes/app/km/layout.tsx", [
      // What needs a decision, then what each agent reads where.
      route("fix", "routes/app/km/setup.tsx"),
      route("overview", "routes/app/km/moved.tsx", { id: "moved-overview" }),
      route("first-open", "routes/app/km/first-open.tsx"),
      // `/needs` opens To fix, query kept.
      route("needs", "routes/app/km/needs.tsx"),
      // Everything agents know: one list, a tab per kind (`?type=`), and a
      // List | Graph switch (`?view=graph`).
      route("knowledge", "routes/app/km/knowledge.tsx", { id: "knowledge" }),
      // Who gets what: every rules file and skill against every agent.
      route("coverage", "routes/app/km/coverage.tsx"),
      route("instructions", "routes/app/km/moved.tsx", {
        id: "moved-instructions",
      }),
      route("memory", "routes/app/km/moved.tsx", { id: "moved-memory" }),
      route("graph", "routes/app/km/moved.tsx", { id: "moved-graph" }),
      route("map", "routes/app/km/map.tsx"),
      // Skills are Knowledge's Skills tab; the old page's address opens it.
      route("skills", "routes/app/km/moved.tsx", { id: "moved-skills-page" }),
      route("knowledge/skills", "routes/app/km/moved.tsx", {
        id: "moved-skills",
      }),
      // What each agent loads before every message; a tab of Knowledge.
      route("tools", "routes/app/km/cost.tsx"),
      route("cost", "routes/app/km/moved.tsx", { id: "moved-cost" }),
      route("machines", "routes/app/km/moved.tsx", { id: "moved-machines" }),
      route("changes", "routes/app/km/history.tsx"),
      route("history", "routes/app/km/moved.tsx", { id: "moved-history" }),
      route("handoffs", "routes/app/handoffs.tsx"),
      // Every agent chat on this computer, with what Harbor did in it
      // (HARBOR_CODE_PLAN.md). Read through the desktop app.
      route("threads", "routes/app/km/threads.tsx"),
      // Spaces and the repos bound to each: made, renamed, deleted, and repos
      // bound, moved and taken out (`harbor spaces`, `harbor bind`).
      route("spaces", "routes/app/km/spaces.tsx"),
      // One project, one agent: reachable by address; the sidebar's project
      // picker and Knowledge's agent cards are the way in.
      route("projects/:repoId?", "routes/app/km/projects.tsx"),
      route("agents/:agentId?", "routes/app/km/agents.tsx"),
    ]),
    layout("routes/app/context/layout.tsx", [
      // What Harbor did for you: sessions helped, rules that came back, the
      // journeys and the most used knowledge (the proof page, back 12-08).
      route("home", "routes/app/context/home.tsx"),
      // The old Get started checklist: there is none now, so an old link
      // opens Needs you.
      route("start", "routes/start-redirect.tsx", { id: "start-redirect" }),
      // One how-to. The list is a kind on Knowledge, so only the page is a route.
      route("knowledge/how-tos/:howToId", "routes/app/context/how-to.tsx"),
      // Harbor's own rules, memories, documents and how-tos: the library
      // that was `/knowledge` before the knowledge manager took that address.
      route("library", "routes/app/context/library.tsx"),
      // Harbor's own brain, drawn: beside its rules, since `/graph` is the
      // graph of everything agents know.
      route("library/graph", "routes/app/context/graph.tsx"),
      route("review", "routes/app/context/recommendations.tsx"),
      // Which commands an agent may be refused, or must ask about first.
      route("blocked", "routes/app/context/guardrails.tsx"),
      route("guardrails", "routes/app/km/moved.tsx", {
        id: "moved-guardrails",
      }),
    ]),
  ]);

export default [
  index("routes/local-index.tsx"),
  appRoutes(),
] satisfies RouteConfig;
