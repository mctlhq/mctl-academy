<script setup lang="ts">
import { computed, inject, type Ref } from "vue";
import { RouterLink } from "vue-router";
import { MButton } from "@mctlhq/ui";
import CourseGrid from "../components/CourseGrid.vue";
import McpConnect from "../components/McpConnect.vue";
import McpAppFrame from "../components/McpAppFrame.vue";
import { mcpShowcaseAvailability } from "../services/mcpStatus";
import { calculateProgressStats } from "../services/progressStore";
import { allQuestions, questionsForCourse } from "../services/contentBundle";
import { courseCatalog, domainTitlesFor, findCourse } from "../services/courseCatalog";
import { useCourseStore } from "../services/courseStore";

// The home page is the front door to every course, not the dashboard of
// whichever course happens to be selected: a first-time visitor sees what the
// academy offers before being pushed into one bank. Per-course progress lives
// on /dashboard; here it shrinks to one "continue" strip, shown only once the
// learner has answered something in the selected course.
//
// LEGAL.md: no certification name, vendor name, logo or colour on this page.
// The catalog fields used below are the vendor-neutral ones, and the
// certification wording stays generic ("the related certification exam").
const { currentCourseId } = useCourseStore();
const syncVersion = inject<Ref<number>>("syncVersion");

const stats = computed(() => {
  void syncVersion?.value;
  return calculateProgressStats(
    questionsForCourse(currentCourseId.value),
    undefined,
    domainTitlesFor(currentCourseId.value),
  );
});
const currentCourse = computed(() => findCourse(currentCourseId.value));
const showContinue = computed(
  () => Boolean(currentCourse.value?.available) && stats.value.totalAttempted > 0,
);

// The hero's primary action names the course it opens, so the header
// switcher and this page never disagree about where "Practice" leads.
const ctaCourse = computed(() =>
  currentCourse.value?.available ? currentCourse.value : courseCatalog.find((c) => c.available),
);
const ctaPath = computed(() =>
  ctaCourse.value ? `/practice?course=${encodeURIComponent(ctaCourse.value.id)}` : "/practice",
);

// The live app is shown only when the server says it frames one (GET /api/mcp-status);
// McpConnect above reads that status on mount.
const showcaseLive = computed(() => mcpShowcaseAvailability.value === "live");

const availableCourses = computed(() => courseCatalog.filter((c) => c.available));
const upcomingCourses = computed(() => courseCatalog.filter((c) => !c.available));
const totalQuestions = computed(() =>
  availableCourses.value.reduce((sum, c) => sum + c.publishedQuestionCount, 0),
);

// Distinct documentation pages behind the published bank. Derived from the
// generated bundle, which only carries questions whose sources passed the
// build-time evidence gate, so the figure moves with the content.
const citedPages = computed(() => {
  const urls = new Set<string>();
  for (const q of allQuestions) for (const s of q.sources ?? []) urls.add(s.url);
  return urls.size;
});

const steps = [
  {
    title: "Practice one question at a time",
    body: "Your first answer counts. Every option comes with an explanation and a link to the documentation page it is drawn from.",
  },
  {
    title: "Review what you missed",
    body: "Wrong answers collect in a review queue, and progress is tracked per exam domain so you can see where to spend time.",
  },
  {
    title: "Take a timed mock exam",
    body: "When a course feels comfortable, sit a timed run that follows the course's domain weights.",
  },
];

const about = [
  {
    title: "What it is",
    body: "A free, open-source place to practise for agentic AI and cloud AI certification topics. Questions are scenario-based, written from public documentation, reviewed independently and tied to a source page.",
  },
  {
    title: "The problem it solves",
    body: "Most practice material rewards memorising answers. Here every option explains why it is right or wrong and links to the documentation behind it, so you can check the claim yourself instead of trusting it.",
  },
  {
    title: "Who it is for",
    body: "Engineers and teams building with AI services who want structured, honest practice by exam domain, without paying or creating an account to begin.",
  },
  {
    title: "What it does not offer",
    body: "No official certification, no proctoring and no promise of an exam result. It is independent of every vendor and is not a substitute for the vendor's own material.",
  },
];

const benefits = [
  "Every question cites the documentation page that supports its answer.",
  "Practice untimed, then sit a timed mock that follows the course's domain weights.",
  "Wrong answers collect in a review queue; progress is tracked per domain.",
  "Free to start with no sign-up; an optional account saves progress across devices.",
];
</script>

<template>
  <section class="home-screen page-shell">
    <div class="home-hero-grid">
      <header class="home-hero">
        <p class="section-marker">Free · open source · no sign-up needed to start</p>
        <p class="home-tagline" aria-hidden="true">Learn anywhere.<br />Progress everywhere.</p>
        <h1>Practice questions for AI cloud certifications, each one checked against its source.</h1>
        <p class="home-lead">
          Practise here on the site, or connect your AI assistant over MCP. Every question is written from
          public product documentation, reviewed independently, and cites the page that supports its answer.
        </p>

        <div class="home-cta">
          <MButton v-if="ctaCourse" :as="RouterLink" :to="ctaPath">
            <span class="cta-label"
              >{{ showContinue ? "Continue" : "Start practicing" }}: {{ ctaCourse.title }}&nbsp;<span
                aria-hidden="true"
                >→</span
              ></span
            >
          </MButton>
          <MButton as="a" href="#home-courses-title" variant="ghost">Browse all courses</MButton>
        </div>
        <p v-if="ctaCourse" class="home-cta-note">
          Practice, Mock exam and Mistakes in the header use the course selected there. Pick another course
          below or in the switcher at any time.
        </p>

        <dl class="home-facts" aria-label="Academy at a glance">
          <div>
            <dt>Courses available</dt>
            <dd>{{ availableCourses.length }}</dd>
          </div>
          <div>
            <dt>Published questions</dt>
            <dd>{{ totalQuestions }}</dd>
          </div>
          <div>
            <dt>Documentation pages cited</dt>
            <dd>{{ citedPages }}</dd>
          </div>
        </dl>
      </header>

      <aside class="home-hero-mcp" aria-label="Connect your AI assistant">
        <McpConnect />
      </aside>
    </div>

    <RouterLink v-if="showContinue && currentCourse" to="/practice" class="home-continue">
      <span class="home-continue-label">Continue where you left off</span>
      <span class="home-continue-course">{{ currentCourse.title }}</span>
      <span class="home-continue-detail">
        {{ stats.totalCorrect }} of {{ stats.totalBankQuestions }} solved · {{ stats.totalMistakes }} to
        review
      </span>
      <strong>Continue&nbsp;<span aria-hidden="true">→</span></strong>
    </RouterLink>

    <section v-if="showcaseLive" class="home-app" aria-labelledby="home-app-title" data-testid="home-app">
      <div class="home-app-copy">
        <p class="section-marker">MCP App</p>
        <h2 id="home-app-title" class="section-heading">Try the Academy app</h2>
        <p>
          This is the card ChatGPT and Claude show when you ask about the courses. Here it runs with no
          assistant, account or API key: choose a course to see its domains.
        </p>
        <p>
          In your assistant, ask: <q>List the MCTL Academy courses.</q> The same app answers there, read-only.
        </p>
        <MButton :as="RouterLink" to="/mcp-guide" variant="ghost" size="sm"
          >Connect your assistant&nbsp;<span aria-hidden="true">→</span></MButton
        >
      </div>
      <McpAppFrame class="home-app-frame" />
    </section>

    <section class="home-courses" aria-labelledby="home-courses-title">
      <div class="home-section-head">
        <h2 id="home-courses-title" class="section-heading">Choose a course</h2>
        <MButton v-if="showContinue" :as="RouterLink" to="/dashboard" variant="ghost" size="sm"
          >My progress</MButton
        >
      </div>
      <CourseGrid :courses="availableCourses" :current-course-id="currentCourseId" />
    </section>

    <section v-if="upcomingCourses.length" class="home-courses" aria-labelledby="home-upcoming-title">
      <h2 id="home-upcoming-title" class="section-heading">Coming soon</h2>
      <CourseGrid :courses="upcomingCourses" />
    </section>

    <aside class="home-cert-note" aria-label="About certification">
      <p>
        <strong>Preparing for a certification exam?</strong>
        Each course follows the published domains of a related certification, so working through it may help
        you prepare. It does not reproduce the exam, does not predict a result, and is not a substitute for
        the vendor's own preparation material.
      </p>
    </aside>

    <div class="home-more">
      <details class="home-steps">
        <summary><h2 id="home-steps-title" class="section-heading">How it works</h2></summary>
        <ol class="step-list">
          <li v-for="(step, i) in steps" :key="step.title">
            <span class="step-index" aria-hidden="true">{{ String(i + 1).padStart(2, "0") }}</span>
            <h3>{{ step.title }}</h3>
            <p>{{ step.body }}</p>
          </li>
        </ol>
      </details>

      <details class="home-about">
        <summary><h2 id="home-about-title" class="section-heading">About MCTL Academy</h2></summary>
        <div class="about-grid">
          <article v-for="a in about" :key="a.title">
            <h3>{{ a.title }}</h3>
            <p>{{ a.body }}</p>
          </article>
        </div>
        <h3 class="about-sub">Why practise here</h3>
        <ul class="about-benefits">
          <li v-for="b in benefits" :key="b">{{ b }}</li>
        </ul>
      </details>
    </div>
  </section>
</template>

<style scoped>
.home-hero-grid {
  display: grid;
  grid-template-columns: minmax(0, 1.25fr) minmax(0, 0.9fr);
  align-items: start;
  gap: 2.5rem;
}

.home-tagline {
  margin: 0 0 0.75rem;
  font-family: var(--mx-display);
  font-size: clamp(2.1rem, 5vw, 3.4rem);
  font-weight: 300;
  line-height: 1.05;
  letter-spacing: -0.06em;
}

.home-app {
  scroll-margin-top: 6rem;
  display: grid;
  grid-template-columns: minmax(0, 0.8fr) minmax(0, 1.2fr);
  align-items: start;
  gap: 2rem;
  margin-top: 3.5rem;
  padding-top: 2rem;
  border-top: 1px solid var(--surface-line);
}

.home-app-copy {
  display: grid;
  gap: 0.75rem;
  justify-items: start;
}

.home-app-copy p {
  margin: 0;
  color: var(--surface-fg-muted);
  line-height: 1.55;
}

.home-app-copy .section-marker {
  margin: 0;
  color: var(--accent-text);
}

.home-app-copy h2 {
  margin: 0;
}

/* Two disclosures stacked full width: opening one never moves the other
   into another row. The marker is our own, inside the summary, so it is
   always visible and turns when the section opens. */
.home-more {
  margin-top: 3rem;
  border-bottom: 1px solid var(--surface-line);
}

.home-more details {
  border-top: 1px solid var(--surface-line);
}

.home-more summary {
  display: flex;
  align-items: center;
  gap: 0.6rem;
  padding: 0.95rem 0;
  cursor: pointer;
  list-style: none;
}

.home-more summary::-webkit-details-marker {
  display: none;
}

.home-more summary::before {
  content: "";
  flex: none;
  width: 0.45rem;
  height: 0.45rem;
  border-right: 2px solid var(--accent-text);
  border-bottom: 2px solid var(--accent-text);
  transform: rotate(-45deg);
  transition: transform 0.15s ease;
}

.home-more details[open] > summary::before {
  transform: rotate(45deg);
}

.home-more summary:hover h2 {
  color: var(--surface-fg);
}

.home-more summary h2 {
  margin: 0;
  font-size: 1rem;
}

.home-more details[open] {
  padding-bottom: 1.5rem;
}

.home-more .about-grid,
.home-more .step-list {
  margin-top: 0.25rem;
}

@media (max-width: 900px) {
  .home-hero-grid,
  .home-app {
    grid-template-columns: minmax(0, 1fr);
    gap: 1.75rem;
  }
}

.about-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 1.25rem 2rem;
}

.about-grid h3,
.about-sub {
  margin: 0 0 0.35rem;
  font-size: 1rem;
  font-weight: 600;
}

.about-grid p,
.about-benefits {
  margin: 0;
  color: var(--surface-fg-muted);
  font-size: 0.9rem;
  line-height: 1.5;
}

.about-sub {
  margin-top: 1.5rem;
}

.about-benefits {
  padding-left: 1.1rem;
}

@media (max-width: 800px) {
  .about-grid {
    grid-template-columns: 1fr;
  }
}

.section-marker,
.home-facts dt,
.home-continue-label,
.step-index {
  font-family: var(--font-mono);
  font-size: var(--text-caption-size);
  font-weight: 600;
  letter-spacing: 0.06em;
  text-transform: uppercase;
}

.section-marker {
  margin: 0 0 0.75rem;
  color: var(--surface-fg-subtle);
}

.home-hero {
  min-width: 0;
}

.home-hero h1 {
  margin: 0 0 0.75rem;
  font-size: clamp(1.1rem, 1.8vw, 1.3rem);
  font-weight: 500;
  line-height: 1.35;
  letter-spacing: -0.02em;
  text-wrap: balance;
}

.home-lead {
  max-width: 62ch;
  margin: 0;
  color: var(--surface-fg-muted);
  font-size: 1rem;
  line-height: 1.55;
}

.home-cta {
  display: flex;
  flex-wrap: wrap;
  gap: 0.75rem;
  margin-top: 1.5rem;
}

/* One inline run of text with the arrow, balanced across lines: as separate
   flex items the arrow sat alone at the far edge of a wrapped monospace
   label. */
.cta-label {
  text-wrap: balance;
}

.home-cta-note {
  max-width: 62ch;
  margin: 0.6rem 0 0;
  color: var(--surface-fg-subtle);
  font-size: var(--text-caption-size);
}

#home-courses-title {
  scroll-margin-top: 6rem;
}

.home-facts {
  display: flex;
  flex-wrap: wrap;
  gap: 1rem 2.5rem;
  margin: 1.75rem 0 0;
}

.home-facts div {
  display: grid;
  gap: 0.2rem;
}

.home-facts dt {
  color: var(--surface-fg-subtle);
}

.home-facts dd {
  margin: 0;
  font-family: var(--font-mono);
  font-size: 1.5rem;
  font-weight: 600;
}

.home-cert-note {
  max-width: 62ch;
  margin-top: 1.75rem;
  padding: 1rem 1.15rem;
  border-left: 3px solid var(--accent);
  border-radius: 0 var(--mctl-radius-lg) var(--mctl-radius-lg) 0;
  background: color-mix(in srgb, var(--accent) 7%, transparent);
}

.home-cert-note p {
  margin: 0;
  color: var(--surface-fg-muted);
  font-size: 0.9rem;
  line-height: 1.5;
}

.home-cert-note strong {
  display: block;
  margin-bottom: 0.25rem;
  color: var(--surface-fg);
}

.home-continue {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  grid-template-areas:
    "label label label"
    "course detail action";
  align-items: baseline;
  gap: 0.35rem 1.25rem;
  margin-top: 2.25rem;
  padding: 1rem 1.25rem;
  border: 1px solid var(--accent);
  border-radius: var(--mctl-radius-lg);
  background: color-mix(in srgb, var(--accent) 8%, transparent);
  color: var(--surface-fg);
  text-decoration: none;
}

.home-continue:hover,
.home-continue:focus-visible {
  background: color-mix(in srgb, var(--accent) 14%, transparent);
}

.home-continue-label {
  grid-area: label;
  color: var(--surface-fg-subtle);
}

.home-continue-course {
  grid-area: course;
  font-weight: 600;
}

.home-continue-detail {
  grid-area: detail;
  color: var(--surface-fg-muted);
  font-size: 0.9rem;
}

.home-continue strong {
  grid-area: action;
  color: var(--accent-text);
  font-family: var(--font-mono);
  font-size: var(--text-caption-size);
}

.home-courses {
  margin-top: 3rem;
}

.home-section-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 1rem;
}

.step-list {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 1.5rem;
  margin: 0;
  padding: 0;
  list-style: none;
}

.step-list li {
  padding-top: 1rem;
  border-top: 1px solid var(--surface-line);
}

.step-index {
  color: var(--accent-text);
}

.step-list h3 {
  margin: 0.4rem 0 0.35rem;
  font-size: 1rem;
  font-weight: 600;
}

.step-list p {
  margin: 0;
  color: var(--surface-fg-muted);
  font-size: 0.9rem;
  line-height: 1.5;
}

@media (max-width: 800px) {
  .step-list {
    grid-template-columns: 1fr;
    gap: 1rem;
  }

  .home-continue {
    grid-template-columns: minmax(0, 1fr) auto;
    grid-template-areas:
      "label label"
      "course action"
      "detail detail";
  }
}

@media (max-width: 560px) {
  .home-facts {
    gap: 0.75rem 1.5rem;
    margin-top: 1.25rem;
  }

  .home-facts dd {
    font-size: 1.2rem;
  }

  .home-cert-note {
    margin-top: 1.25rem;
    padding: 0.85rem 1rem;
  }

  .home-courses {
    margin-top: 2rem;
  }
}
</style>
