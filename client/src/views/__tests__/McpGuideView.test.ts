import { afterEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { createMemoryHistory, createRouter } from "vue-router";
import McpGuideView from "../McpGuideView.vue";
import McpConnect from "../../components/McpConnect.vue";
import { loadMcpStatus, mcpAvailability } from "../../services/mcpStatus";
import {
  MCP_CAPABILITY_ROWS,
  MCP_STAGES,
  isStageMet,
  stageForEndpoint,
  type McpCapabilityRow,
  type McpEndpoint,
  type McpStage,
} from "../../seo/mcpCapabilities.mjs";
import {
  CURSOR_INSTALL_LINK,
  MCP_GLAMA_URL,
  MCP_GUIDE_CAPABILITIES,
  MCP_CONNECT_LEAD,
  MCP_GUIDE_SCOPE,
  MCP_HOSTS,
  MCP_ME_URL,
  MCP_PERSONAL_HOSTS,
  MCP_TOOLS,
  MCP_URL,
  MCP_VERIFIED_RULE,
  mcpHostReport,
} from "../../seo/mcpGuide.mjs";
import { noscriptBlock } from "../../seo/noscriptContent.mjs";

// The stage records the page reads can be swapped for one test: the shipped
// ones are used unless a test hands in its own.
const override = vi.hoisted(() => ({ stages: null as unknown }));
vi.mock("../../seo/mcpCapabilities.mjs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../seo/mcpCapabilities.mjs")>();
  return {
    ...actual,
    get MCP_STAGES() {
      return (override.stages as typeof actual.MCP_STAGES | null) ?? actual.MCP_STAGES;
    },
  };
});

const router = createRouter({ history: createMemoryHistory(), routes: [{ path: "/", component: {} }] });
const statusFetch = (body: unknown, ok = true) =>
  vi.fn(async () => ({ ok, json: async () => body })) as unknown as typeof fetch;

afterEach(() => {
  override.stages = null;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const DAY_MS = 86_400_000;
/** A fixed clock for the cases whose answer does not turn on the day. */
const CLOCK = Date.UTC(2026, 11, 6, 12);
const utc = (day: string) => Date.parse(`${day}T00:00:00.000Z`);

/** The guide with the given time as its clock, or with the browser's own. */
function mountGuide(time?: number) {
  vi.stubGlobal("fetch", statusFetch({ catalog: true }));
  return mount(McpGuideView, {
    props: time === undefined ? {} : { clock: () => time },
    global: { plugins: [router] },
  });
}

const GUIDE_ENTRIES = [
  ...MCP_HOSTS.map((host) => ({ endpoint: "/mcp" as McpEndpoint, host, attr: "data-host" })),
  ...MCP_PERSONAL_HOSTS.map((host) => ({
    endpoint: "/mcp/me" as McpEndpoint,
    host,
    attr: "data-personal-host",
  })),
];

const words = (text: string) => text.replace(/\s+/g, " ").trim();

/** What the mounted view says about each host: its name, its label and its lines. */
function viewEntries(w: ReturnType<typeof mountGuide>) {
  return GUIDE_ENTRIES.map(({ endpoint, host, attr }) => {
    const article = w.get(`article[${attr}=${host.id}]`);
    return {
      endpoint,
      host: host.id,
      name: words(article.get("h3").element.firstChild?.textContent ?? ""),
      label: words(article.get(".mcp-chip").text()),
      lines: article.findAll(".mcp-observed li").map((li) => words(li.text())),
    };
  }).sort((a, b) => `${a.endpoint} ${a.host}`.localeCompare(`${b.endpoint} ${b.host}`));
}

/** The same, read from the server's no-JavaScript block for the same time. */
function noscriptEntries(time: number) {
  const html = noscriptBlock({ kind: "page", path: "/mcp-guide" }, [], time).replace(/<\/?noscript>/g, "");
  const page = new DOMParser().parseFromString(html, "text/html");
  return [...page.querySelectorAll("section[data-endpoint]")]
    .map((section) => ({
      endpoint: section.getAttribute("data-endpoint") ?? "",
      host: section.getAttribute("data-host") ?? "",
      name: words(section.querySelector("h3, h4")?.firstChild?.textContent ?? "").replace(/:$/, ""),
      label: words(section.querySelector("h3 span, h4 span")?.textContent ?? ""),
      lines: [...section.querySelectorAll("li")].map((li) => words(li.textContent ?? "")),
    }))
    .sort((a, b) => `${a.endpoint} ${a.host}`.localeCompare(`${b.endpoint} ${b.host}`));
}

/**
 * A run of an endpoint's primary capability that alone labels a host the guide
 * lists. Chosen from the record, so that running a host again changes no test.
 */
function primaryRow(
  endpoint: McpEndpoint,
  accept: (row: Readonly<McpCapabilityRow>) => boolean = () => true,
): Readonly<McpCapabilityRow> {
  const hosts = GUIDE_ENTRIES.filter((e) => e.endpoint === endpoint).map((e) => e.host.id);
  const primary = MCP_CAPABILITY_ROWS.filter(
    (r) => r.endpoint === endpoint && r.capability === MCP_GUIDE_CAPABILITIES[endpoint][0],
  );
  const row = primary.find(
    (r) =>
      r.observedAt !== null &&
      hosts.includes(r.client) &&
      primary.filter((other) => other.client === r.client).length === 1 &&
      accept(r),
  );
  expect(row, `no such primary row on ${endpoint}`).toBeDefined();
  return row as Readonly<McpCapabilityRow>;
}

const passed = (row: Readonly<McpCapabilityRow>) => row.result === "pass";

const chipOf = (w: ReturnType<typeof mountGuide>, row: Readonly<McpCapabilityRow>) => {
  const attr = row.endpoint === "/mcp" ? "data-host" : "data-personal-host";
  return w.get(`article[${attr}=${row.client}] .mcp-chip`);
};

describe("loadMcpStatus", () => {
  it("maps the server flag to live / off", async () => {
    expect(await loadMcpStatus(statusFetch({ catalog: true, personal: false }))).toBe("live");
    expect(await loadMcpStatus(statusFetch({ catalog: false, personal: false }))).toBe("off");
  });
  it("treats a failed or malformed read as unknown, never as off", async () => {
    expect(await loadMcpStatus(statusFetch({}, false))).toBe("unknown");
    expect(await loadMcpStatus(statusFetch({ catalog: "yes" }))).toBe("unknown");
    expect(
      await loadMcpStatus((async () => Promise.reject(new Error("net"))) as unknown as typeof fetch),
    ).toBe("unknown");
  });
  it("sends no credentials", async () => {
    const f = statusFetch({ catalog: true });
    await loadMcpStatus(f);
    expect((f as unknown as ReturnType<typeof vi.fn>).mock.calls[0][1]).toMatchObject({
      credentials: "omit",
    });
  });
});

describe("McpConnect", () => {
  it("shows the exact URL and states availability from the server", async () => {
    vi.stubGlobal("fetch", statusFetch({ catalog: false, personal: false }));
    const w = mount(McpConnect, { global: { plugins: [router] } });
    await flushPromises();
    expect(w.get("[data-testid=mcp-url]").text()).toBe(MCP_URL);
    expect(w.get("[data-testid=mcp-me-url]").text()).toBe(MCP_ME_URL);
    expect(w.get("[data-testid=mcp-state-public]").text()).toMatch(/Not enabled yet/);
    expect(w.get("[data-testid=mcp-state-personal]").text()).toMatch(/Not enabled yet/);
    expect(mcpAvailability.value).toBe("off");
  });
  it("lists exactly the documented tools", async () => {
    vi.stubGlobal("fetch", statusFetch({ catalog: true }));
    const w = mount(McpConnect, { global: { plugins: [router] } });
    await flushPromises();
    for (const t of MCP_TOOLS) expect(w.text()).toContain(t.name);
    expect(w.text()).toMatch(/Live/);
  });
  it("describes practice in chat and keeps mock exams on the site", async () => {
    vi.stubGlobal("fetch", statusFetch({ catalog: true, personal: true }));
    const w = mount(McpConnect, { global: { plugins: [router] } });
    await flushPromises();
    expect(w.get(".mcp-lead").text()).toBe(MCP_CONNECT_LEAD);
    expect(w.text()).not.toMatch(/Read-only; practice and mock exams stay on this site/);
    expect(w.text()).toMatch(/practise in chat/);
    expect(w.text()).toMatch(/Mock exams stay on this site/);
  });
});

describe("McpGuideView", () => {
  it.each(["public", "personal"])("opens the linked %s setup first and restores it on Back", async (mode) => {
    const history = createMemoryHistory();
    const guideRouter = createRouter({ history, routes: [{ path: "/mcp-guide", component: McpGuideView }] });
    await guideRouter.push("/mcp-guide?source=apps&mode=" + mode + "#setup");
    vi.stubGlobal("fetch", statusFetch({ catalog: true, personal: true }));
    const w = mount(McpGuideView, { global: { plugins: [guideRouter] } });
    await flushPromises();
    const first = w.get(".mcp-card");
    expect(first.attributes("data-card")).toBe(mode);
    expect(first.get("code").text()).toBe(mode === "public" ? MCP_URL : MCP_ME_URL);
    expect(first.get(".mcp-card-action").attributes("aria-pressed")).toBe("true");
    const steps = w.get(".mcp-steps").text();
    const other = mode === "public" ? "personal" : "public";
    const before = guideRouter.currentRoute.value.fullPath;
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    await w.get('[data-card="' + other + '"] .mx-endpoint button').trigger("click");
    await flushPromises();
    expect(writeText).toHaveBeenCalledWith(other === "public" ? MCP_URL : MCP_ME_URL);
    expect(guideRouter.currentRoute.value.fullPath).toBe(before);
    expect(w.get(".mcp-steps").text()).toBe(steps);
    await w.get('[data-card="' + other + '"] .mcp-card-action').trigger("click");
    await flushPromises();
    expect(guideRouter.currentRoute.value.fullPath).toBe("/mcp-guide?source=apps&mode=" + other + "#setup");
    expect(w.get(".mcp-steps").text()).not.toBe(steps);
    guideRouter.back();
    await flushPromises();
    expect(w.get(".mcp-steps").text()).toBe(steps);
    w.unmount();
  });

  it("ignores invalid and repeated modes and falls back to an available catalog", async () => {
    const r = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: "/", component: McpGuideView }],
    });
    await r.push("/?mode=public&mode=personal");
    vi.stubGlobal("fetch", statusFetch({ catalog: true, personal: false }));
    const w = mount(McpGuideView, { global: { plugins: [r] } });
    await flushPromises();
    expect(w.get("[data-testid=mcp-mode]").text()).toContain("Public");
    await r.push("/?mode=other");
    expect(w.get("[data-testid=mcp-mode]").text()).toContain("Public");
    w.unmount();
  });

  it("says practice can run in chat and mock exams stay on the website", async () => {
    vi.stubGlobal("fetch", statusFetch({ catalog: true, personal: true }));
    const w = mount(McpGuideView, { global: { plugins: [router] } });
    await flushPromises();
    expect(w.text()).toContain(MCP_GUIDE_SCOPE);
    expect(w.text()).not.toMatch(/Practice and mock exams stay on the website/);
    w.unmount();
  });
  it("explains the personal endpoint and reads its availability separately", async () => {
    vi.stubGlobal("fetch", statusFetch({ catalog: true, personal: false }));
    const w = mount(McpGuideView, { props: { clock: () => CLOCK }, global: { plugins: [router] } });
    await flushPromises();
    expect(w.get("[data-testid=mcp-me-url]").text()).toBe(MCP_ME_URL);
    expect(w.get(".mcp-personal-state").attributes("data-state")).toBe("off");
    for (const h of MCP_PERSONAL_HOSTS) {
      expect(w.get(`[data-personal-host=${h.id}] .mcp-chip`).text()).toBe(
        mcpHostReport(h.id, "/mcp/me", CLOCK).label,
      );
    }
  });
  it("never reads a missing personal flag as off", async () => {
    vi.stubGlobal("fetch", statusFetch({ catalog: true }));
    const w = mount(McpGuideView, { global: { plugins: [router] } });
    await flushPromises();
    expect(w.get(".mcp-personal-state").attributes("data-state")).toBe("unknown");
  });
  it("covers ChatGPT, Claude and Cursor and labels each from the record", async () => {
    const w = mountGuide(CLOCK);
    await flushPromises();
    for (const h of MCP_HOSTS) {
      const card = w.get(`[data-host=${h.id}]`);
      expect(card.text()).toContain(h.name);
      expect(card.get(".mcp-chip").text()).toBe(mcpHostReport(h.id, "/mcp", CLOCK).label);
    }
    expect(w.text()).not.toMatch(/\bapi key\b.*required|sign in to use/i);
    expect(w.get("[data-host=cursor] pre").text()).toContain(MCP_URL);
    // Cursor's one-click link, and only Cursor's: the other hosts have no such link.
    expect(w.get("[data-host=cursor] .mcp-install a").attributes("href")).toBe(CURSOR_INSTALL_LINK);
    expect(w.findAll(".mcp-install")).toHaveLength(1);
  });
  it("links the public server's page in the Glama directory", async () => {
    vi.stubGlobal("fetch", statusFetch({ catalog: true }));
    const w = mount(McpGuideView, { global: { plugins: [router] } });
    await flushPromises();
    const glama = w.findAll("a").find((a) => a.text() === "Glama directory");
    expect(glama?.attributes("href")).toBe(MCP_GLAMA_URL);
  });
  it("links Privacy to the site's own /privacy page, with a link the router does not take over", async () => {
    vi.stubGlobal("fetch", statusFetch({ catalog: true }));
    const w = mount(McpGuideView, { global: { plugins: [router] } });
    await flushPromises();
    const privacy = w.findAll("a").find((a) => a.text() === "Privacy");
    expect(privacy?.attributes("href")).toBe("/privacy");

    // /privacy is a lazy route. A RouterLink would cancel the click and import
    // the view's chunk, which a tab opened before a deploy can no longer get.
    // The click must be left to the browser. The listener sits above the link,
    // so it sees what the link's own handlers did, and then stops jsdom from
    // trying to navigate.
    const push = vi.spyOn(router, "push");
    let takenOver: boolean | undefined;
    w.element.addEventListener("click", (event: Event) => {
      takenOver = event.defaultPrevented;
      event.preventDefault();
    });
    await privacy?.trigger("click");
    expect(takenOver).toBe(false);
    expect(push).not.toHaveBeenCalled();
    push.mockRestore();
  });
});

// The server suite (tests/mcp-guide.test.mjs) audits the words against the
// record. This half holds the view to the same words as the server's page
// without JavaScript, to the clock it is given, and to the stage records.
describe("McpGuideView: what it says about a host", () => {
  const days = [...new Set(MCP_CAPABILITY_ROWS.flatMap((r) => (r.observedAt ? [r.observedAt] : [])))];

  it("shows the same labels and lines as the page without JavaScript, at every age", () => {
    expect(days.length).toBeGreaterThan(0);
    const clocks = [
      CLOCK,
      Date.UTC(2001, 0, 1),
      Date.UTC(2040, 0, 1),
      ...days.flatMap((day) => [utc(day) + 91 * DAY_MS - 1, utc(day) + 91 * DAY_MS]),
    ];
    for (const time of clocks) {
      const w = mountGuide(time);
      const shown = viewEntries(w);
      expect(shown.every((e) => e.lines.length > 0)).toBe(true);
      expect(shown, new Date(time).toISOString()).toEqual(noscriptEntries(time));
      w.unmount();
    }
  });

  it("states the verified rule above the hosts of both endpoints", () => {
    const w = mountGuide(CLOCK);
    for (const selector of ["#mcp-personal", "[aria-labelledby=mcp-hosts-title]"]) {
      const section = w.get(selector).element;
      const rule = [...section.querySelectorAll("p")].find((p) =>
        words(p.textContent ?? "").includes(MCP_VERIFIED_RULE),
      );
      const firstHost = section.querySelector("article.mcp-host");
      expect(rule, selector).toBeDefined();
      expect(firstHost, selector).not.toBeNull();
      expect(rule!.compareDocumentPosition(firstHost!), selector).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    }
  });

  it("turns a run not rechecked on day 91 of the clock it is given", () => {
    const row = primaryRow("/mcp");
    const day91 = utc(row.observedAt ?? "") + 91 * DAY_MS;
    const stale = `Observed on ${row.observedAt}, not rechecked`;
    expect(chipOf(mountGuide(day91 - 1), row).text()).not.toBe(stale);
    const after = chipOf(mountGuide(day91), row);
    expect(after.text()).toBe(stale);
    expect(after.attributes("data-status")).toBe("not_rechecked");
  });

  it("reads the browser's clock when it is mounted, not when it is loaded", () => {
    const row = primaryRow("/mcp");
    const day91 = utc(row.observedAt ?? "") + 91 * DAY_MS;
    const stale = `Observed on ${row.observedAt}, not rechecked`;
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(day91 - 1);
    expect(chipOf(mountGuide(), row).text()).not.toBe(stale);
    vi.setSystemTime(day91);
    expect(chipOf(mountGuide(), row).text()).toBe(stale);
  });

  it("calls nothing verified on an endpoint whose stage is not met", () => {
    // The shipped stages, then the same ones with one criterion more that nobody observed, so that
    // the rule is still exercised once both stages are recorded as met.
    const unobserved: McpStage[] = (MCP_STAGES as readonly McpStage[]).map((stage) => ({
      ...stage,
      criteria: [
        ...stage.criteria,
        {
          id: "fixture",
          criterion: "fixture criterion",
          result: "unknown",
          observedAt: null,
          release: null,
          evidenceRef: null,
        },
      ],
    }));
    let checked = 0;
    for (const stages of [null, unobserved]) {
      override.stages = stages;
      for (const { endpoint, host, attr } of GUIDE_ENTRIES) {
        if (stages === null && isStageMet(stageForEndpoint(endpoint))) continue;
        const time = utc(primaryRow(endpoint).observedAt ?? "");
        const article = mountGuide(time).get(`article[${attr}=${host.id}]`);
        expect(article.text()).not.toMatch(/\bVerified\b/);
        expect(article.findAll("[data-status=verified], [data-state=verified]")).toHaveLength(0);
        checked += 1;
      }
    }
    expect(checked).toBeGreaterThanOrEqual(GUIDE_ENTRIES.length);
  });

  it("calls a fresh pass verified only while every criterion of its stage is met", () => {
    const shipped: readonly McpStage[] = MCP_STAGES;
    const met: McpStage[] = shipped.map((stage) => ({
      ...stage,
      criteria: stage.criteria.map((c) => ({
        ...c,
        result: "met",
        observedAt: "2026-12-05",
        release: "0.1.127",
        evidenceRef: "docs/fixture.md#fixture",
      })),
    }));
    const anonymousUnknown = met.map((stage) =>
      stage.endpoint !== "/mcp"
        ? stage
        : {
            ...stage,
            criteria: stage.criteria.map((c, i) => (i === 0 ? { ...c, result: "unknown" as const } : c)),
          },
    );
    const publicRow = primaryRow("/mcp", passed);
    const personalRow = primaryRow("/mcp/me", passed);
    const chipAt = (row: Readonly<McpCapabilityRow>) => chipOf(mountGuide(utc(row.observedAt ?? "")), row);

    override.stages = met;
    for (const row of [publicRow, personalRow]) {
      expect(chipAt(row).text()).toBe("Verified");
      expect(chipAt(row).attributes("data-status")).toBe("verified");
    }
    override.stages = anonymousUnknown;
    expect(chipAt(publicRow).text()).toBe("Unverified");
    expect(chipAt(personalRow).text()).toBe("Verified");
    override.stages = [];
    expect(chipAt(publicRow).text()).toBe("Unverified");
    expect(chipAt(personalRow).text()).toBe("Unverified");
  });

  it("never calls a capability unsupported or working", () => {
    for (const time of [CLOCK, Date.UTC(2040, 0, 1)]) {
      const w = mountGuide(time);
      for (const article of w.findAll("article.mcp-host")) {
        expect(article.get(".mcp-chip").text()).not.toMatch(/\b(unsupported|working|works)\b/i);
        expect(article.get(".mcp-observed").text()).not.toMatch(/\b(unsupported|working|works)\b/i);
      }
    }
  });
});
