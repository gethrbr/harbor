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
      route(
        "settings/workspace/general",
        "routes/app/settings/workspace/general.tsx",
      ),
      // Create, rename and delete Spaces.
      route(
        "settings/workspace/spaces",
        "routes/app/settings/workspace/spaces.tsx",
      ),
      route(
        "settings/workspace/brain",
        "routes/app/settings/workspace/brain.tsx",
      ),
    ]),
    layout("routes/app/context/layout.tsx", [
      // The landing page (`APP_HOME_PATH`). `/context` redirects here.
      route("home", "routes/app/context/home.tsx"),
      // First run: onboarding lands here. A landing, not a gate; it can be
      // skipped.
      route("start", "routes/app/context/start.tsx"),
      route("knowledge", "routes/app/context/knowledge.tsx"),
      // One how-to. The list is a kind on Knowledge, so only the page is a route.
      route("knowledge/how-tos/:howToId", "routes/app/context/how-to.tsx"),
      route("graph", "routes/app/context/graph.tsx"),
      route("review", "routes/app/context/recommendations.tsx"),
      // Which commands an agent may be refused.
      route("guardrails", "routes/app/context/guardrails.tsx"),
      // The handoffs you wrote and the ones handed to you.
      route("handoffs", "routes/app/handoffs.tsx"),
    ]),
  ]);

export default [
  index("routes/local-index.tsx"),
  appRoutes(),
] satisfies RouteConfig;
