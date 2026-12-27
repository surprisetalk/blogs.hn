import { ageS, page, refreshAgeS, SKEW_S } from "./status.ts";
import { statsOf } from "./refresh.ts";

// Runs the real status command with no network permission, so the pre-commit hook stays offline. The four network
// conditions score 0. snitch's hourly run of deno task status grades production.
Deno.test("status grades five conditions and exits 1 exactly when one is below 1.0", async () => {
  const { code, stdout, stderr } = await new Deno.Command("deno", {
    args: ["run", "--no-prompt", "--allow-run=git", "status.ts"],
    cwd: import.meta.dirname,
    stdout: "piped",
    stderr: "piped",
  }).output();
  const err = new TextDecoder().decode(stderr);
  const json: Record<string, Record<string, number>> = JSON.parse(
    new TextDecoder().decode(stdout),
  );
  const keys = Object.keys(json).sort();
  if (
    JSON.stringify(keys) !== JSON.stringify([
      "A refresh ran in the last 8 days.",
      "No pull request waits over 14 days.",
      "The front page lists 1000 blogs.",
      "The site rebuilt within 3 hours.",
      "blogs.hn loads in under 1 s.",
    ])
  ) throw new Error(`unexpected conditions: ${keys}\n${err}`);
  const scores = Object.values(json).map((c) => c["0"]);
  if (!scores.every((x) => Number.isFinite(x) && x >= 0)) {
    throw new Error(`expected finite scores >= 0, received ${scores}\n${err}`);
  }
  const want = scores.some((x) => x < 1) ? 1 : 0;
  if (code !== want) {
    throw new Error(`expected exit ${want}, received ${code}\n${err}`);
  }
});

Deno.test("build.js output carries what status reads, keeps $ patterns literal, and lists each tag and city", async () => {
  const dir = await Deno.makeTempDir();
  try {
    for (const f of ["build.js", "template.html", "style.css"]) {
      await Deno.copyFile(`${import.meta.dirname}/${f}`, `${dir}/${f}`);
    }
    // A real HN title: String.replace read "$`" as "the text before the match".
    const title = "Why do regexes use `$` and `^` as $& anchors?";
    await Deno.writeTextFile(
      `${dir}/blogs.json`,
      JSON.stringify([{
        url: "https://example.com",
        title: "Example",
        tags: ["ai"],
        city: "Zürich, CH",
        desc: "A description long enough to qualify for the front page.",
        feed: "https://example.com/feed.xml",
        active_at: new Date().toISOString(),
        hn: [{
          id: "1",
          title,
          url: "https://example.com/a",
          points: 1,
          comments: 1,
          created_at: "2020-01-01T00:00:00.000Z",
        }],
      }, {
        // Its city folds to the same slug as the first blog's.
        url: "https://example.org",
        title: "Example",
        desc: "A description long enough to qualify for the front page.",
        feed: "https://example.org/feed.xml",
        active_at: new Date().toISOString(),
        city: "Zurich, CH",
      }, {
        url: "https://untitled.example",
        feed: "https://untitled.example/feed.xml",
      }, {
        url: "https://example.net",
        title: "Example",
        desc: "A description long enough to qualify for the front page.",
        feed: "https://example.net/feed.xml",
        active_at: new Date().toISOString(),
        city: "Wrocław, PL",
      }]),
    );
    const { code, stderr } = await new Deno.Command("node", {
      args: ["build.js"],
      cwd: dir,
      stderr: "piped",
    }).output();
    if (code !== 0) throw new Error(new TextDecoder().decode(stderr));
    const html = await Deno.readTextFile(`${dir}/dist/index.html`);
    const p = page(html);
    if (p.blogs !== 3) throw new Error(`expected 3 blogs, received ${p.blogs}`);
    if (p.built === undefined || ageS(p.built, "built", SKEW_S) > 60) {
      throw new Error(`expected a fresh build stamp, received ${p.built}`);
    }
    if (html.split("<!doctype html>").length !== 2) {
      throw new Error(
        "expected one <!doctype html>, received a pasted template",
      );
    }
    if (!html.includes(title.replace("&", "&amp;"))) {
      throw new Error(
        `expected the title verbatim, received a page without it`,
      );
    }
    if (!html.includes('<a href="/c/ai">#ai</a>')) {
      throw new Error("expected the card to link /c/ai");
    }
    if (!html.includes('<nav class="small"><a href="/c/ai">ai</a></nav>')) {
      throw new Error("expected the strip to link /c/ai");
    }
    const opml = await Deno.readTextFile(`${dir}/dist/blogs.hn.opml`);
    if (
      !opml.includes('text="https://untitled.example"') ||
      opml.split("<outline ").length !== 5
    ) {
      throw new Error(
        `expected the OPML to carry all 4 feeds, the untitled one by its URL, received ${opml}`,
      );
    }
    const ai = await Deno.readTextFile(`${dir}/dist/c/ai.html`);
    if (page(ai).blogs !== 1 || !ai.includes("<strong>ai</strong>")) {
      throw new Error("expected dist/c/ai.html to list the blog and mark ai");
    }
    const zurich = await Deno.readTextFile(`${dir}/dist/city/zurich-ch.html`);
    if (page(zurich).blogs !== 2 || !html.includes('href="/city/zurich-ch"')) {
      throw new Error("expected the card to link dist/city/zurich-ch.html");
    }
    const titled = async (file: string, title: string, path: string) => {
      const h = await Deno.readTextFile(`${dir}/dist/${file}`);
      for (
        const want of [
          `<title>${title}</title>`,
          `<link rel="canonical" href="https://blogs.hn${path}" />`,
        ]
      ) {
        if (!h.includes(want)) {
          throw new Error(`expected ${want} in dist/${file}`);
        }
      }
      return h;
    };
    await titled("index.html", "blogs.hn", "/");
    await titled("c/ai.html", "ai blogs - blogs.hn", "/c/ai");
    await titled("404.html", "Not found - blogs.hn", "/404");
    const all = await titled("all.html", "All blogs - blogs.hn", "/all");
    if (all.split("<li>").length !== 5) {
      throw new Error("expected dist/all.html to list all 4 blogs");
    }
    const index = await titled(
      "city/index.html",
      "Cities - blogs.hn",
      "/city/",
    );
    if (!index.includes('<a href="/city/wroclaw-pl">Wrocław, PL</a> 1')) {
      throw new Error("expected dist/city/index.html to list Wrocław");
    }
    if (!html.includes('href="/city/wroclaw-pl"')) {
      throw new Error("expected the card to link /city/wroclaw-pl");
    }
    if (!zurich.includes("<strong>Zurich, CH / Zürich, CH</strong>")) {
      throw new Error("expected the city page to name both spellings");
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

// refresh.ts admits feed dates up to a day ahead, for feeds with a wrong time zone.
Deno.test("status accepts an active_at that refresh.ts writes from a feed dated 2 h ahead", () => {
  const stats = statsOf([Date.now() + 2 * 3_600_000]);
  if (!stats) throw new Error("expected statsOf to keep a date 2 h ahead");
  refreshAgeS(Array(100).fill(stats));
});
